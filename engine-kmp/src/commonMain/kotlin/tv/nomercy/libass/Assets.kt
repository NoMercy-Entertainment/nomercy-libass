// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import tv.nomercy.player.video.ass.fonts.TwoTierFontCache
import tv.nomercy.player.video.subtitles.AssFontNames
import tv.nomercy.player.video.subtitles.FontManifest

private const val SCAN_BATCH = 512
private const val LF = 10
private const val CR = 13

internal expect fun fontConcurrency(): Int

internal data class ResolvedTrack(
	val refs: List<AssetRef>,
)

// Keep a large script in its original UTF-8 array. Decode at most one line at
// a time for the metadata readers, handling LF, CRLF and legacy CR scripts.
internal fun ByteArray.assLines(): Sequence<String> =
	sequence {
		var start = 0
		var i = 0
		while (i < size) {
			val ch = this@assLines[i++].toInt()
			if (ch != LF && ch != CR) continue
			yield(decodeToString(start, i - 1))
			if (ch == CR && this@assLines.getOrNull(i)?.toInt() == LF) i++
			start = i
		}
		if (start < size) yield(decodeToString(start, size))
	}

internal class Assets(
	private val fetch: RendererFetch,
	private val disk: TwoTierFontCache? = null,
	private val position: FontPosition = FontPosition(),
	private val report: (RendererError) -> Unit,
) {
	private val cache = linkedMapOf<String, ByteArray>()
	private var size = 0
	var files: List<String> = emptyList()
		private set

	fun close() {
		files = emptyList()
		cache.clear()
		size = 0
	}

	private fun remember(
		url: String,
		data: ByteArray,
	) {
		size -= cache.remove(url)?.size ?: 0
		while (size > Defaults.MAX_FONT_BYTES - data.size) {
			val oldest = cache.keys.first()
			size -= checkNotNull(cache.remove(oldest)).size
		}
		cache[url] = data
		size += data.size
	}

	// Start the warning clock only after the script can draw. Keep the
	// same deadline across manifest lookup and all downloads for this load.
	suspend fun install(
		track: TrackInput,
		ready: (ByteArray) -> Unit,
		attach: (String, ByteArray) -> Unit,
		active: () -> Boolean,
	) = coroutineScope {
		val order = FontOrder(position)
		var warning: Job? = null
		try {
			val resolved =
				resolve(track, order) { bytes ->
					ready(bytes)
					if (track.fonts.manifestUrl != null || track.fonts.urls.isNotEmpty()) {
						warning = launch(start = CoroutineStart.UNDISPATCHED) { warnIfLate(active) }
					}
				}
			load(resolved.refs, attach, order, active)
		} finally {
			warning?.cancel()
		}
	}

	private suspend fun warnIfLate(active: () -> Boolean) {
		delay(Defaults.MAX_FONT_WAIT_MS.toLong())
		if (active()) report(RendererError(Failure.FONT_LATE))
	}

	suspend fun resolve(
		track: TrackInput,
		order: FontOrder? = null,
		ready: (ByteArray) -> Unit = {},
	): ResolvedTrack =
		coroutineScope {
			val refs = mutableListOf<AssetRef>()
			val manifest = track.fonts.manifestUrl?.takeIf { track.fonts.urls.isEmpty() }
			val list =
				manifest?.let {
					async(start = CoroutineStart.UNDISPATCHED) { read(it, Failure.FONT_MANIFEST_INVALID) }
				}
			val bytes = subtitle(track.source, refs)
			ready(bytes)
			val urls = track.fonts.urls.toMutableSet()
			if (manifest != null && list != null) {
				val wanted = scan(bytes, order)
				if (wanted.isNotEmpty()) {
					list.await()?.let { urls += selectFonts(manifest, it.decodeToString(), wanted, order) }
				} else {
					list.cancel()
				}
			}
			ResolvedTrack(refs + urls.map { AssetRef(it, AssetKind.Font) })
		}

	private suspend fun subtitle(
		source: TrackSource,
		refs: MutableList<AssetRef>,
	): ByteArray =
		when (source) {
			is TrackSource.Text -> source.text.encodeToByteArray()
			is TrackSource.Url -> {
				refs += AssetRef(source.url, AssetKind.Subtitle)
				fetch.fetch(source.url, AssetKind.Subtitle)
			}
		}

	private suspend fun scan(
		bytes: ByteArray,
		order: FontOrder?,
	): Set<String> {
		val scanner = AssFontNames.Scanner(order)
		var count = 0
		for (line in bytes.assLines()) {
			scanner.read(line)
			if (++count % SCAN_BATCH == 0) yield()
		}
		return scanner.fonts.mapTo(mutableSetOf()) { it.lowercase() }
	}

	private fun selectFonts(
		url: String,
		json: String,
		wanted: Set<String>,
		order: FontOrder?,
	): Collection<String> {
		val paths = FontManifest.parseOrNull(json, url)
		if (paths == null) {
			report(RendererError(Failure.FONT_MANIFEST_INVALID))
			return emptyList()
		}
		val families = FontManifest.families(json)
		if (paths.keys.any { families[it].isNullOrEmpty() }) return paths.values
		val selected = mutableListOf<String>()
		for ((file, path) in paths) {
			val names = families.getValue(file)
			if (names.none { it.lowercase() in wanted }) continue
			order?.candidate(path, names)
			selected += path
		}
		return selected
	}

	private suspend fun read(
		url: String,
		failure: Failure,
	): ByteArray? =
		runCatching { fetch.fetch(url, AssetKind.Font) }.getOrElse { cause ->
			when (cause) {
				is CancellationException -> throw cause
				is RendererError -> report(cause)
				is Exception -> report(RendererError(failure, cause))
				else -> throw cause
			}
			null
		}

	suspend fun load(
		refs: List<AssetRef>,
		attach: (String, ByteArray) -> Unit = { _, _ -> },
		order: FontOrder? = null,
		active: () -> Boolean,
	): List<Pair<String, ByteArray>> =
		coroutineScope {
			val batch = FontBatch(active, report, attach, if (disk == null) ::remember else null)
			val fonts = refs.filter { it.kind == AssetKind.Font }
			val queue = order?.queue(fonts) ?: fonts.iterator()
			val workers = List(minOf(fonts.size, fontConcurrency())) { async { consume(queue, batch) } }
			workers.forEach { it.await() }
			batch.checkActive()
			files = batch.attached
			batch.result
		}

	private suspend fun consume(
		queue: Iterator<AssetRef>,
		batch: FontBatch,
	) {
		while (queue.hasNext()) {
			batch.checkActive()
			val url = queue.next().url
			val stored = cache[url] ?: disk?.get(url)?.bytes
			val bytes = stored ?: read(url, Failure.FONT_MISSING) ?: continue
			if (batch.accept(url, bytes) && stored == null) disk?.put(url, bytes)
		}
	}
}

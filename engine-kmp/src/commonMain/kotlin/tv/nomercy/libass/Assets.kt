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
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import tv.nomercy.libass.AssFontNames
import tv.nomercy.libass.FontManifest
import tv.nomercy.libass.fontFileKey
import tv.nomercy.libass.fonts.TwoTierFontCache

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

private fun FontOrder.candidates(
	urls: List<String>,
	listed: Map<String, List<String>>,
) {
	for (url in urls) listed[fontFileKey(url)]?.let { candidate(url, it) }
}

internal class Assets(
	private val fetch: RendererFetch,
	private val disk: TwoTierFontCache? = null,
	private val position: FontPosition = FontPosition(),
	private val options: LibassEngineOptions = LibassEngineOptions(),
	private val report: (RendererError) -> Unit,
) {
	// The run that left files for later keeps its budget and what it already has.
	private class Later(
		val order: FontOrder,
		val batch: FontBatch,
	)

	private val limits = options.limits()
	private val cache = FontMemory(limits.maxFontBytes)
	private val key: (String) -> String = options.cacheKey ?: { it }
	private var later: Later? = null
	var files: List<String> = emptyList()
		private set

	fun close() {
		forgetLater()
		files = emptyList()
		clearMemory()
	}

	fun clearMemory() {
		cache.clear()
		disk?.clearMemory()
	}

	fun forgetLater() {
		later = null
	}

	// The deferred files the position calls for now.
	fun due(): List<AssetRef> = later?.order?.wake().orEmpty()

	// Loads files that were deferred, and names the ones that reached the renderer.
	suspend fun loadLater(refs: List<AssetRef>): List<String> {
		val batch = later?.batch ?: return emptyList()
		val before = batch.attached.size
		consume(refs.iterator(), batch)
		return batch.attached.drop(before)
	}

	// Start the warning clock only after the script can draw. Keep the
	// same deadline across manifest lookup and all downloads for this load.
	suspend fun install(
		track: TrackInput,
		ready: (ByteArray) -> Unit,
		attach: (String, ByteArray) -> Unit,
		active: () -> Boolean,
	) = coroutineScope {
		forgetLater()
		val order = FontOrder(position, timed = track.source !is TrackSource.Header)
		var warning: Job? = null
		try {
			val resolved =
				resolve(track, order) { bytes ->
					ready(bytes)
					val named = track.fonts.urls + options.fallbackFonts
					if (track.fonts.manifestUrl != null || named.isNotEmpty()) {
						warning = launch(start = CoroutineStart.UNDISPATCHED) { warnIfLate(active) }
					}
				}
			load(resolved.refs, attach, order, active)
		} finally {
			warning?.cancel()
		}
	}

	private suspend fun warnIfLate(active: () -> Boolean) {
		delay(limits.maxFontWaitMs.toLong())
		if (active()) report(RendererError(Failure.FONT_LATE))
	}

	suspend fun resolve(
		track: TrackInput,
		order: FontOrder? = null,
		ready: (ByteArray) -> Unit = {},
	): ResolvedTrack =
		coroutineScope {
			val refs = mutableListOf<AssetRef>()
			val direct = track.fonts.urls
			val list =
				track.fonts.manifestUrl?.let {
					async(start = CoroutineStart.UNDISPATCHED) { read(it, Failure.FONT_MANIFEST_INVALID) }
				}
			val bytes = subtitle(track.source, refs)
			ready(bytes)
			var urls = direct
			if (list != null) {
				// The lines of a header track are not here yet and can name any font: null takes them all.
				val wanted = if (track.source is TrackSource.Header) null else scan(bytes, order)
				// Direct files can load without the manifest, so a slow one only holds them until the font limit.
				val json =
					when {
						direct.isNotEmpty() -> withTimeoutOrNull(limits.maxFontWaitMs.toLong()) { list.await() }
						wanted == null || wanted.isNotEmpty() -> list.await()
						else -> null
					}
				list.cancel()
				json?.let { urls = selectFonts(track.fonts, it.decodeToString(), wanted, order) }
			}
			val wantedFiles = (urls + options.fallbackFonts).distinct()
			ResolvedTrack(refs + wantedFiles.map { AssetRef(it, AssetKind.Font) })
		}

	private suspend fun subtitle(
		source: TrackSource,
		refs: MutableList<AssetRef>,
	): ByteArray =
		when (source) {
			is TrackSource.Text -> source.text.encodeToByteArray()
			is TrackSource.Header -> source.header.encodeToByteArray()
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
		fonts: FontSources,
		json: String,
		wanted: Set<String>?,
		order: FontOrder?,
	): List<String> {
		val files = FontManifest.files(json, fonts.manifestUrl.orEmpty())
		if (files == null) {
			report(RendererError(Failure.FONT_MANIFEST_INVALID))
			return fonts.urls
		}
		val named = files.values.none { it.isEmpty() }

		fun needed(families: List<String>) = !named || wanted == null || families.any { it.lowercase() in wanted }

		val listed = files.entries.groupBy({ fontFileKey(it.key) }, { it.value }).mapValues { it.value.flatten() }
		val provided = fonts.urls.mapTo(mutableSetOf(), ::fontFileKey)
		val given = fonts.urls.filter { url -> listed[fontFileKey(url)]?.let(::needed) ?: true }
		val added = files.filter { (url, families) -> needed(families) && fontFileKey(url) !in provided }.keys
		val selected = given + added
		if (named) order?.candidates(selected, listed)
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
			val keep: ((String, ByteArray) -> Unit)? =
				if (disk == null) ({ url, data -> cache[key(url)] = data }) else null
			val batch = FontBatch(active, report, attach, keep, limits.maxFontBytes)
			val fonts = refs.filter { it.kind == AssetKind.Font }
			val queue = order?.queue(fonts) ?: fonts.iterator()
			val workers = List(minOf(fonts.size, fontConcurrency())) { async { consume(queue, batch) } }
			workers.forEach { it.await() }
			batch.checkActive()
			files = batch.attached
			later = order?.takeIf { it.deferred.isNotEmpty() }?.let { Later(it, batch) }
			batch.result
		}

	private suspend fun consume(
		queue: Iterator<AssetRef>,
		batch: FontBatch,
	) {
		while (queue.hasNext()) {
			batch.checkActive()
			val url = queue.next().url
			val stored = cache[key(url)] ?: disk?.get(key(url))?.bytes
			val bytes = stored ?: read(url, Failure.FONT_MISSING) ?: continue
			if (batch.accept(url, bytes) && stored == null) disk?.put(key(url), bytes)
		}
	}
}

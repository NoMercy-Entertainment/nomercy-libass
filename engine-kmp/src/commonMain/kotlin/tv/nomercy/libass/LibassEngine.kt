// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import tv.nomercy.libass.AssRenderer
import tv.nomercy.libass.ByteTrackRenderer
import tv.nomercy.libass.TtfNameParser
import tv.nomercy.libass.assHeader
import tv.nomercy.libass.fonts.TwoTierFontCache
import tv.nomercy.libass.looksLikeAssScript

private const val CODE_RADIX = 16

private fun AssRenderer.headerFeed(header: ByteArray): EventTrackRenderer {
	checkHeader(header.assLines())
	return this as? EventTrackRenderer
		?: throw RendererError(Failure.TRACK_INVALID, "parts-unsupported")
}

private fun AssRenderer.unshippedLetterErrors(timeMs: Long): List<RendererError> =
	(this as? ScriptFontRenderer)?.takeUnshippedLetters().orEmpty().map { letter ->
		val code = letter.code.toString(CODE_RADIX).uppercase()
		val cause = IllegalStateException("No font has U+$code, asked of ${letter.font} at $timeMs ms")
		RendererError(Failure.FONT_MISSING_CHARACTER, cause)
	}

/** Confine calls to one dispatcher. Fetches may suspend and be superseded. */
public class LibassEngine(
	private val native: AssRenderer,
	cache: TwoTierFontCache? = null,
	options: LibassEngineOptions = LibassEngineOptions(),
	fetch: RendererFetch,
) : TrackRenderer {
	/** Optional informational notices. Missing metadata is never a rendering failure. */
	public var onDiagnostic: ((String) -> Unit)? = null
	private var unknownMatrix = false
	private val listeners = mutableSetOf<(RendererError) -> Unit>()
	private val limits = options.limits()
	private val output =
		FrameOutput(
			native,
			::report,
			{ onDiagnostic?.invoke(it) },
			MaskBudget(limits.maxFrameMaskBytes, limits = limits),
			limits,
		)
	private val assets = Assets(fetch, cache, output.fontPosition, options, ::report)
	private val late = LateFonts(assets, { loadedFonts = loadedFonts + it }, ::report)
	private val loads = PendingFetches()
	private val inspections = PendingFetches()
	private var installed = false
	private var clearBeforeUse = false

	@kotlin.concurrent.Volatile
	public var loadedFonts: List<String> = emptyList()
		private set

	private fun install(bytes: ByteArray) {
		if (native is ByteTrackRenderer) {
			native.loadTrackBytes(bytes)
		} else {
			native.loadTrack(bytes.decodeToString())
		}
	}

	// A font can arrive while the first subtitle fetch is suspended. Clear
	// the previous selection before the first native write, only once.
	private fun prepareFonts() {
		if (!clearBeforeUse) return
		native.clearFonts()
		clearBeforeUse = false
	}

	public fun addFontLate(
		file: String,
		data: ByteArray,
	) {
		checkOpen()
		if (data.size > limits.maxFontBytes) return report(RendererError(Failure.FONT_UNREADABLE))
		val name = TtfNameParser.extractFontName(data, TtfNameParser.fallbackNameFor(file))
		prepareFonts()
		native.addFont(name, data)
		loadedFonts = loadedFonts + file
		fontCount++
		output.invalidate()
	}

	private var token = 0L
	private var status = RendererState.Idle
	private var model: Boundaries? = null
	private var fontCount = 0

	// Set while the open track takes its lines later.
	private var feed: EventTrackRenderer? = null
	private val held = HeldEvents()

	private fun openFeed(): EventTrackRenderer {
		if (status == RendererState.Closed) throw RendererError(Failure.ENGINE_CLOSED, "engine-closed")
		return feed ?: throw RendererError(Failure.TRACK_NOT_OPEN, "no-header-track")
	}

	private fun eventsChanged() {
		model?.replace(held.all)
		output.invalidate()
	}

	override suspend fun addEvents(events: List<TrackEvent>) {
		val target = openFeed()
		checkEvents(events)
		target.addEvents(events)
		held.add(events)
		eventsChanged()
	}

	override suspend fun dropEventsBefore(positionMs: Long) {
		val target = openFeed()
		if (positionMs < 0) {
			val facts = mapOf("positionMs" to positionMs)
			throw RendererError(Failure.TRACK_EVENT_INVALID, "position-invalid", facts)
		}
		target.dropEventsBefore(positionMs)
		held.dropBefore(positionMs)
		eventsChanged()
	}

	override suspend fun clearEvents() {
		openFeed().clearEvents()
		held.clear()
		eventsChanged()
	}

	private fun report(error: RendererError) {
		listeners.toList().forEach { it(error) }
	}

	override fun on(handler: (RendererError) -> Unit): () -> Unit {
		if (status == RendererState.Closed) return {}
		listeners += handler
		return { listeners.remove(handler) }
	}

	override fun stats(): RendererStats =
		RendererStats(
			token,
			output.generation,
			fontCount,
			output.frames,
			loadedFonts,
			(native as? ScriptFontRenderer)?.selectedFaces().orEmpty(),
		)

	override suspend fun clearMemory(): Unit = assets.clearMemory()

	override fun state(): RendererState = status

	override suspend fun clearTrack() {
		if (status == RendererState.Idle && fontCount == 0) return
		reset(blank = true)
	}

	private fun reset(blank: Boolean) {
		if (status == RendererState.Closed) return
		token++
		loads.cancelAll()
		late.close()
		assets.forgetLater()
		output.fontPosition.at = 0L
		output.invalidate()
		model = null
		feed = null
		held.clear()
		fontCount = 0
		status = RendererState.Idle
		loadedFonts = emptyList()
		installed = false
		clearBeforeUse = false
		if (blank) {
			native.clearFonts()
			native.loadTrack("")
		}
	}

	override suspend fun close() {
		if (status == RendererState.Closed) return
		clearTrack()
		status = RendererState.Closed
		inspections.cancelAll()
		assets.close()
		native.release()
		listeners.clear()
		onDiagnostic = null
	}

	private fun checkOpen() {
		if (status == RendererState.Closed) throw RendererError(Failure.ENGINE_CLOSED)
	}

	override suspend fun fontsFor(track: TrackInput): List<AssetRef> {
		checkOpen()
		return inspections.run { assets.resolve(track).refs }
	}

	override suspend fun loadTrack(track: TrackInput): LoadResult {
		checkOpen()
		currentCoroutineContext().ensureActive()
		val replacing = installed
		reset(blank = replacing)
		clearBeforeUse = !replacing
		val current = token
		status = RendererState.Loading
		late.open(currentCoroutineContext())
		return runCatching { loads.run { load(track, current) } }.getOrElse { cause -> fail(current, cause) }
	}

	private suspend fun load(
		track: TrackInput,
		current: Long,
	): LoadResult {
		assets.install(
			track,
			ready = { installTrack(current, it, track) },
			attach = { name, bytes ->
				native.addFont(name, bytes)
				fontCount++
				output.invalidate()
			},
		) { current == token }
		currentCoroutineContext().ensureActive()
		requireCurrent(current)
		loadedFonts = loadedFonts + assets.files
		// The position may have moved while the first run was on its way.
		late.fetchDue()
		return LoadResult(token, model?.events ?: 0, fontCount)
	}

	private fun requireCurrent(current: Long) {
		if (current != token) throw RendererError(Failure.TRACK_SUPERSEDED)
	}

	private fun installTrack(
		current: Long,
		bytes: ByteArray,
		track: TrackInput,
	) {
		requireCurrent(current)
		val parts = if (track.source is TrackSource.Header) native.headerFeed(bytes) else null
		if (parts == null && !looksLikeAssScript(bytes.assHeader())) throw RendererError(Failure.TRACK_INVALID)
		prepareFonts()
		(native as? ScriptFontRenderer)?.trackLanguage(track.language)
		installed = true
		if (parts == null) install(bytes) else parts.loadHeader(bytes)
		if (!native.hasTrack()) throw RendererError(Failure.TRACK_INVALID)
		model = Boundaries(bytes.assLines())
		feed = parts
		// Native drawing can start while manifest and font I/O suspend.
		status = RendererState.Ready
	}

	private suspend fun fail(
		current: Long,
		cause: Throwable,
	): Nothing {
		if (cause is CancellationException) {
			if (token == current) {
				reset(blank = installed || fontCount > 0)
				report(RendererError(Failure.TRACK_ABORTED, cause))
				throw cause
			}
			// Only a still-active caller should receive TRACK_SUPERSEDED.
			currentCoroutineContext().ensureActive()
		}
		val error = cause.asRendererError(current != token)
		if (token == current) {
			if (installed || fontCount > 0) reset(blank = true)
			clearBeforeUse = false
			status = RendererState.Failed
		}
		report(error)
		throw error
	}

	private inline fun configure(update: (FrameOutput) -> Unit) {
		if (status != RendererState.Closed) update(output)
	}

	override fun setSurface(surface: Surface): Unit =
		configure {
			it.setSurface(surface)
			val notify = !unknownMatrix && surface.sourceMatrix == null
			unknownMatrix = surface.sourceMatrix == null
			if (notify) onDiagnostic?.invoke("color/video-matrix-unknown")
		}

	override fun setFontScale(scale: Double): Unit = configure { it.setFontScale(scale) }

	override fun setPlan(ranges: List<PlannedRange>): Unit = configure { it.setPlan(ranges) }

	override fun setTargetFps(fps: Double?): Unit = configure { it.setTargetFps(fps) }

	override suspend fun render(time: PresentationTime): RenderedFrame =
		draw(time).also {
			native.unshippedLetterErrors(time.mediaTimeMs).forEach(::report)
			late.fetchDue()
		}

	private fun draw(time: PresentationTime): RenderedFrame =
		runCatching { output.render(token, model, time) }.getOrElse { cause ->
			val error = cause.asRendererError(superseded = false)
			if (error.failure != Failure.ENGINE_OUT_OF_MEMORY) throw cause
			reset(blank = true)
			status = RendererState.Failed
			val empty = RenderedFrame.Empty(token, output.generation, null)
			report(error)
			empty
		}
}

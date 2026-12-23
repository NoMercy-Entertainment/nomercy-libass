// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer
import tv.nomercy.player.video.subtitles.AssSize
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

// libass on the JVM, over JNA.
//
// Every native call is serialized. libass contexts are not thread-safe, and a
// render racing an add is a native crash whose Kotlin stack names neither.
// The cache budget is a PARAMETER, not a constant, because the two platforms
// that share this renderer do not share a heap. A 265MB television box and a
// desktop cannot afford the same glyph cache, and the numbers production found
// live per tier — see MemoryTier on Android.
internal class NativeAssRenderer(
	private val lib: LibAss,
	private val library: Pointer,
	private val glyphMax: Int,
	private val bitmapCacheMegabytes: Int,
	private val parallelMasks: Boolean = false,
	private val nanoTime: () -> Long = System::nanoTime,
) : AssRenderer,
	ByteTrackRenderer {
	// A ReentrantLock, not `synchronized`, because [render] needs `tryLock` —
	// see there for why. Every other call still takes it unconditionally: they
	// run off the frame-render path (from the plugin's own suspend functions),
	// so blocking briefly there costs nothing a viewer can see.
	init {
		lib.assSetExtractFonts(library, 1)
	}

	private val lock = ReentrantLock()
	private val dropped = AtomicLong()

	override fun droppedRenders(): Long = dropped.get()

	private var renderer: Pointer? = null
	private val source = NativeAssTrack(lib, library)
	private val geometry = NativeAssGeometry(lib)
	private val arrivals = NativeFontQueue()
	private var lastTime = 0L
	private var lastStill: AssFrame? = null
	private val fallback = FallbackFamily()
	private var drawingGroups: AssDrawingGroups? = null
	private var grouped: GroupedMasks? = null
	internal var lastGrouped = false
		private set

	private fun releaseGroups() {
		grouped?.close()
		grouped = null
	}

	private var fontsDirty = false
	private var released: Boolean = false

	override fun addFont(
		name: String,
		data: ByteArray,
	) {
		if (arrivals.offer(name, data)) return
		// Large fonts and full batches retain the synchronous path and
		// registration order without increasing the queue's memory limit.
		lock.withLock {
			if (released) return
			receiveFonts(direct = false)
			registerFont(name, data)
		}
	}

	// Only the native lock owner may drain pending fonts. Detach first so
	// font I/O can continue while libass consumes the previous batch.
	private fun receiveFonts(direct: Boolean) {
		for ((name, data) in arrivals.take(direct)) registerFont(name, data)
	}

	private fun registerFont(
		name: String,
		data: ByteArray,
	) {
		releaseGroups()
		lib.assAddFont(library, name, data, data.size)
		directOwner = null
		fallback.add(name)
		fontsDirty = true
		lastStill = null
		imageReader.clear()
	}

	// Drops every font the library holds. A queue advancing to a title with its
	// own attached fonts otherwise resolves against the previous one's, and that
	// failure is silent — the cue renders in a face that exists rather than the
	// one the disc carried.
	override fun clearFonts(): Unit =
		lock.withLock {
			if (released) return
			arrivals.clear()
			// ass_clear_fonts requires every track and renderer to be released first.
			disposeRenderer()
			fontsDirty = false
			lib.assClearFonts(library)
			fallback.clear()
		}

	override fun hasTrack(): Boolean = lock.withLock { source.present }

	override fun loadTrack(assContent: String): Unit = loadTrackBytes(assContent.encodeToByteArray())

	// Keeps [content] itself, not a copy: the caller hands it over.
	override fun loadTrackBytes(content: ByteArray): Unit =
		lock.withLock {
			if (released) return
			receiveFonts(direct = false)
			disposeTrack()
			source.forget()
			val header = content.assHeader()
			if (!looksLikeAssScript(header)) return
			fallback.select(header)
			fontsDirty = renderer != null
			geometry.prime(header)
			if (!source.load(content)) return
			val allowGroups = parallelMasks && bitmapCacheMegabytes == TV_CACHE_MIB
			if (allowGroups && source.spans != null) {
				drawingGroups = AssDrawingGroups.index(content)
			}
			renderer?.let(geometry::applySize)
		}

	override fun storageSize(): AssSize? = lock.withLock { geometry.storage() }

	override fun storageSize(
		width: Int,
		height: Int,
	): Unit =
		lock.withLock {
			if (released) return
			// A host that knows the decoded size outranks the script, and keeps
			// outranking it: the next track must not quietly take the answer back.
			lastStill = null
			directOwner = null
			releaseGroups()
			geometry.storage(width, height)
			renderer?.let(geometry::applySize)
		}

	override fun fontScale(scale: Double): Unit =
		lock.withLock {
			if (released) return
			lastStill = null
			directOwner = null
			releaseGroups()
			geometry.scale(scale)
			renderer?.let(geometry::applyFontScale)
		}

	override fun frameSize(
		width: Int,
		height: Int,
	): Unit =
		lock.withLock {
			if (released) return
			lastStill = null
			directOwner = null
			releaseGroups()
			geometry.frame(width, height)
			renderer?.let(geometry::applySize)
		}

	// Called every drawn frame, on the same dispatcher a subtitle switch's
	// clearFonts()+addFont()×N+loadTrack() runs on — and that sequence can hold
	// the lock for real wall-clock time (parsing a script, decoding fonts over
	// JNI). Blocking here waited for it, which starved every other frame queued
	// on the same pool behind this call and read on screen as playback
	// stuttering on every subtitle switch, ASS or VTT alike (a VTT selection
	// still calls clearTrack(), same lock). `tryLock` instead: a frame that
	// lands mid-switch is answered `changed = false`, which the caller already
	// treats as "keep what's on screen" — exactly right for one dropped
	// subtitle redraw, and it costs the video nothing.
	override fun render(timeMillis: Long): AssFrame? {
		if (!lock.tryLock()) {
			dropped.incrementAndGet()
			return AssFrame(images = emptyList(), changed = false)
		}
		try {
			if (released) return null
			receiveFonts(direct = false)
			val fontsChanged = fontsDirty
			val target: Pointer = activeRenderer() ?: return null
			val loaded: Pointer = source.active() ?: return null

			releaseGroups()
			setBudget(target, bitmapCacheMegabytes)
			val spans = source.spans
			val previous = lastStill
			if (previous != null && spans?.sameStill(lastTime, timeMillis) == true) return previous
			lastStill = null
			val afterDirect = directOwner != null || comparisonAhead
			comparisonAhead = false
			directOwner = null
			val changed = IntArray(1)
			val head: Pointer? = lib.assRenderFrame(target, loaded, timeMillis, changed)
			val frame =
				AssFrame(
					images = imageReader.read(head),
					changed = afterDirect || fontsChanged || changed[0] != 0,
				)
			if (spans != null && spans.sameStill(timeMillis, timeMillis)) {
				lastTime = timeMillis
				lastStill = frame.copy(changed = false)
			}
			return frame
		} finally {
			lock.unlock()
		}
	}

	// The texture token is deliberately separate from the surface so the
	// renderer never retains a released direct buffer. Ordinary render() calls
	// and geometry changes also invalidate this token.
	@Volatile private var directOwner: Any? = null

	@Volatile
	internal var appliedMiB = bitmapCacheMegabytes
		private set

	private fun setBudget(
		target: Pointer,
		limit: Int,
	) {
		if (limit == appliedMiB) return
		lib.assSetCacheLimits(target, glyphMax, limit)
		appliedMiB = limit
	}

	// Only the native comparison state advances during a preview. The CPU
	// buffer, uploaded texture and lastTime still describe the displayed cue.
	private var restoredStill = false
	private var comparisonAhead = false

	private class Preview(
		val owner: Any,
		val spans: StaticAssSpans,
		val ms: Long,
		val next: Long,
		val cache: DirectMaskBudget?,
		val samples: LongArray?,
		val clips: LongArray?,
		val save: ((Long, Long) -> Boolean)?,
	) {
		@Volatile var cancelled = false
	}

	private val previewGate = Any()
	private var warming: Preview? = null

	private fun ready(
		id: Any,
		index: StaticAssSpans,
		ms: Long,
	): Boolean =
		directOwner === id &&
			source.spans === index &&
			!comparisonAhead &&
			!fontsDirty &&
			index.sameStill(lastTime, ms) &&
			arrivals.isEmpty()

	internal fun cachePreview(
		id: Any,
		ms: Long,
		cache: DirectMaskBudget? = null,
		queue: MaskReadAhead? = null,
		pack: ((Long, java.nio.ByteBuffer, Int, Int) -> Int)? = null,
	): (() -> Long?)? {
		if (!lock.tryLock()) return null
		try {
			val index = source.spans ?: return null
			if (!ready(id, index, ms) || queue?.hasLaterStill(ms) == true) return null
			val clips =
				if (cache?.adaptive == true &&
					queue != null &&
					pack != null
				) {
					index.upcomingBlurredClip(ms)
				} else {
					null
				}
			val ticket = if (clips != null) queue?.beginStills() else null
			val save: ((Long, Long) -> Boolean)? =
				if (ticket != null && queue != null && pack != null) {
					{
						pts,
						address,
						->
						queue.saveStill(ticket, pts) { bytes, start, size -> pack(address, bytes, start, size) }
					}
				} else {
					null
				}
			val still = if (save == null) index.upcomingStill(ms) else clips?.last()
			val next = still ?: index.upcomingMotion(ms) ?: return null
			val samples =
				if (still != null) {
					null
				} else {
					if (bitmapCacheMegabytes != TV_CACHE_MIB || !geometry.fullHd) return null
					cache?.samples(ms, next) ?: return null
				}
			val job = Preview(id, index, ms, next, cache, samples, clips, save)
			return { warm(job) }
		} finally {
			lock.unlock()
		}
	}

	private fun warm(job: Preview): Long? =
		synchronized(job) {
			// Publish the job atomically with acquiring the native lock. Never
			// hold the gate during rasterization or while waiting for a draw.
			synchronized(previewGate) {
				if (!lock.tryLock()) return null
				if (!ready(job.owner, job.spans, job.ms) ||
					(job.samples != null && job.cache?.last != job.ms)
				) {
					lock.unlock()
					return null
				}
				warming = job
			}
			try {
				val target = checkNotNull(renderer)
				val loaded = checkNotNull(source.pointer)
				comparisonAhead = true
				val samples = job.samples
				if (job.clips != null && job.save != null) {
					val began = System.nanoTime()
					for (pts in job.clips) {
						if (job.cancelled ||
							System.nanoTime() - began >= 300_000_000L ||
							!arrivals.isEmpty()
						) {
							return null
						}
						val image = lib.assRenderFrame(target, loaded, pts, null)
						if (!job.save.invoke(pts, Pointer.nativeValue(image))) return null
					}
				} else if (samples == null) {
					lib.assRenderFrame(target, loaded, job.next, null)
				} else {
					val began = System.nanoTime()
					val cache = checkNotNull(job.cache)
					cache.retain(samples[samples.lastIndex])
					releaseGroups()
					setBudget(target, cache.peakMiB)
					var warmed = 0
					for (pts in samples) {
						// One native call cannot be interrupted. Never start the
						// next one when a real draw is waiting or a font arrived.
						if (job.cancelled ||
							System.nanoTime() - began >= 200_000_000L ||
							!arrivals.isEmpty()
						) {
							break
						}
						lib.assRenderFrame(target, loaded, pts, null)
						warmed++
					}
					if (warmed == 0) return null
				}
				job.next
			} finally {
				synchronized(previewGate) {
					warming = null
					lock.unlock()
				}
			}
		}

	// A speculative draw borrows the native renderer for one timestamp
	// only. Owner publication follows any geometry, track or font change.
	internal fun acceptsMasks(id: Any): Boolean = directOwner === id && arrivals.isEmpty()

	private val pressure = RasterPressure()

	internal fun maskReplayed(
		id: Any,
		ms: Long,
		changed: Boolean,
	) = pressure.replayed(id, ms, changed)

	private fun canReadAhead(
		id: Any,
		ms: Long,
	): Boolean =
		!parallelMasks &&
			bitmapCacheMegabytes == TV_CACHE_MIB &&
			acceptsMasks(id) &&
			geometry.fullHd &&
			(source.spans?.nearBurst(ms) == true || pressure.covers(id, ms))

	internal fun shouldStartAhead(
		id: Any,
		ms: Long,
	): Boolean = canReadAhead(id, ms) && (source.spans?.sameStill(ms, ms) == false || pressure.covers(id, ms))

	internal fun copyAhead(
		id: Any,
		ms: Long,
		change: IntArray,
		copy: (Long) -> Int,
	): Int {
		if (!lock.tryLock()) return -1
		try {
			if (!canReadAhead(id, ms)) return -1
			val target = renderer ?: return -1
			val loaded = source.pointer ?: return -1
			comparisonAhead = true
			val image = lib.assRenderFrame(target, loaded, ms, change)
			return copy(Pointer.nativeValue(image))
		} finally {
			lock.unlock()
		}
	}

	internal fun drawDirect(
		id: Any,
		ms: Long,
		cache: DirectMaskBudget? = null,
		replaceGroups: ((LongArray) -> Unit)? = null,
		queue: MaskReadAhead? = null,
		repaint: Boolean = false,
		replace: (Long) -> Unit,
	): Boolean {
		if (!lock.tryLock()) {
			val job = synchronized(previewGate) { warming }
			if (job != null) {
				// Keep displaying the valid still while the worker is busy.
				if (!repaint &&
					id === job.owner &&
					job.spans.sameStill(job.ms, ms) &&
					arrivals.isEmpty()
				) {
					return true
				}
				// A seek or a font arrival must draw the real PTS. Wait only
				// for this preview, never for a track load or unrelated I/O.
				job.cancelled = true
				synchronized(job) { }
			}
			if (!lock.tryLock()) {
				dropped.incrementAndGet()
				return false
			}
		}
		try {
			if (!released) receiveFonts(direct = true)
			val sameOwner = !fontsDirty && id === directOwner
			if (!sameOwner) queue?.discardPending()
			// The producer may be comparing against a much later image.
			// Recompose after replay even when the owner is unchanged.
			val same = sameOwner && !repaint
			cache?.observe(ms, same)
			lastGrouped = false
			val plan = drawingGroups
			val monitor =
				cache?.adaptive == true &&
					bitmapCacheMegabytes == TV_CACHE_MIB &&
					!parallelMasks &&
					queue != null &&
					sameOwner
			val limit =
				if (pressure.keepPeak(id, ms, monitor)) {
					checkNotNull(cache).peakMiB
				} else {
					cache?.limit(bitmapCacheMegabytes, ms) ?: bitmapCacheMegabytes
				}
			val eligible =
				plan != null &&
					replaceGroups != null &&
					limit == GROUP_CACHE_MIB &&
					cache?.adaptive == true &&
					geometry.fullHd &&
					plan.near(ms)
			if (grouped != null && !eligible) releaseGroups()
			val intervals = source.spans
			if (same && intervals?.sameStill(lastTime, ms) == true) return true
			if (sameOwner && intervals != null && queue?.restoreStill(intervals, ms) == true) {
				// A stored still has no native comparison baseline. Permit
				// another preview but force the next real composition.
				comparisonAhead = false
				restoredStill = true
				lastTime = ms
				return true
			}
			directOwner = null
			lastStill = null
			imageReader.clear()
			val target = if (released) null else activeRenderer()
			val loaded = if (target == null) null else source.active()
			if (target == null || loaded == null) {
				replace(0L)
				return true
			}
			val changed = IntArray(1)
			setBudget(target, limit)
			if (eligible && plan.contains(ms)) {
				val heads = drawGroups(plan, ms)
				if (heads != null) {
					replaceGroups(heads)
					lastGrouped = true
					// The single renderer still compares with the image from
					// before this interval. Force replacement on the next draw.
					comparisonAhead = true
					lastTime = ms
					directOwner = id
					return true
				}
			}
			val start = if (monitor) nanoTime() else 0L
			val head = lib.assRenderFrame(target, loaded, ms, changed)
			val elapsed = if (monitor) nanoTime() - start else 0L
			val expand = pressure.observe(if (monitor) id else null, ms, elapsed, changed[0] != 0)
			if (!same || comparisonAhead || restoredStill || changed[0] != 0) replace(Pointer.nativeValue(head))
			// The replacement must finish reading the native image before a cache change.
			if (expand) setBudget(target, checkNotNull(cache).peakMiB)
			restoredStill = false
			comparisonAhead = false
			lastTime = ms
			directOwner = id
			return true
		} finally {
			lock.unlock()
		}
	}

	private fun drawGroups(
		plan: AssDrawingGroups,
		ms: Long,
	): LongArray? {
		try {
			if (grouped == null) {
				grouped =
					GroupedMasks.create(lib, library, plan) { part ->
						refreshFonts(part)
						geometry.applyFontScale(part)
						geometry.applySize(part)
					}
			}
			grouped?.let { return it.draw(ms) }
		} catch (_: Exception) {
			// A refused part or unavailable worker falls back to the original
			// complete track at this same timestamp. Never upload partial work.
		}
		releaseGroups()
		drawingGroups = null
		return null
	}

	private val imageReader = AssImageReader()

	// Refresh the selector once for all fonts that arrived between pictures.
	// ass_set_fonts clears the glyph and bitmap caches while keeping the parsed
	// track, its embedded fonts, the geometry and the viewer's scale intact.
	private fun refreshFonts(target: Pointer) {
		lib.assSetFonts(target, FallbackFont.path, fallback.family("sans-serif"))
		fontsDirty = false
	}

	private fun activeRenderer(): Pointer? {
		renderer?.let {
			if (fontsDirty) refreshFonts(it)
			return it
		}

		val created: Pointer = lib.assRendererInit(library) ?: return null
		refreshFonts(created)

		// Before anything is drawn. libass defaults to 128MB of bitmap cache,
		// which is a number chosen for a desktop with headroom to spare — and
		// this renderer ends up inside consumer applications with budgets of
		// their own. The pair matches Android's largest tier: the glyph count
		// has to track the megabytes or the count evicts first and every
		// eviction sends FreeType back over a glyph it already had.
		lib.assSetCacheLimits(created, glyphMax, bitmapCacheMegabytes)
		appliedMiB = bitmapCacheMegabytes
		geometry.applyFontScale(created)
		geometry.applySize(created)
		renderer = created
		return created
	}

	private fun disposeTrack() {
		releaseGroups()
		drawingGroups = null
		comparisonAhead = false
		lastStill = null
		directOwner = null
		imageReader.clear()
		source.dispose()
	}

	private fun disposeRenderer() {
		disposeTrack()
		renderer?.let { lib.assRendererDone(it) }
		renderer = null
	}

	override fun release(): Unit =
		lock.withLock {
			if (released) return
			released = true
			arrivals.clear()
			disposeRenderer()
			source.forget()
			lib.assLibraryDone(library)
		}

	private companion object {
		const val TV_CACHE_MIB = 8
		const val GROUP_CACHE_MIB = 15
	}
}

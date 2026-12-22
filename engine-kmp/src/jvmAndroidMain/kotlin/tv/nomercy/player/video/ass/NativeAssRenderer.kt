// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.ass.render.RenderGeometry
import tv.nomercy.player.video.subtitles.AssRenderer
import tv.nomercy.player.video.subtitles.AssSize
import tv.nomercy.player.video.subtitles.AssFrame
import com.sun.jna.Pointer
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
) : AssRenderer, ByteTrackRenderer {

    // A ReentrantLock, not `synchronized`, because [render] needs `tryLock` —
    // see there for why. Every other call still takes it unconditionally: they
    // run off the frame-render path (from the plugin's own suspend functions),
    // so blocking briefly there costs nothing a viewer can see.
    init { lib.ass_set_extract_fonts(library, 1) }

    private val lock = ReentrantLock()
    private val dropped = AtomicLong()

    override fun droppedRenders(): Long = dropped.get()

    private var renderer: Pointer? = null
    private var track: Pointer? = null
    // Bytes, not a String: a 72 MB script is 144 MB as UTF-16, and this copy is
    // kept for the whole time the track is loaded.
    private var trackBytes: ByteArray? = null
    private var staticSpans: StaticAssSpans? = null
    private var lastTime = 0L
    private var lastStill: AssFrame? = null
    private var width: Int = 0
    private var height: Int = 0
    // Zero until a host or a track says otherwise, and zero means "the frame",
    // which is libass's own default rather than a guess of ours.
    private var storageWidth: Int = 0
    private var storageHeight: Int = 0
    private var hostStorage: Boolean = false
    private var fontScale: Double = 1.0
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

    // A loader waiting on the native image list cannot fetch the next
    // font. Conversely a GL draw which loses tryLock to addFont can go
    // blank. Hand off a bounded set to the next direct draw instead.
    // Never wait on the native lock while holding this monitor.
    private val arrivals = mutableListOf<Pair<String, ByteArray>>()
    private var directDelivery = false

    override fun addFont(name: String, data: ByteArray) {
        synchronized(arrivals) {
            if (directDelivery && arrivals.size < MAX_ARRIVALS &&
                data.size <= MAX_ARRIVAL_BYTES - arrivals.sumOf { it.second.size }
            ) {
                arrivals.add(name to data.copyOf())
                return
            }
        }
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
        val batch = synchronized(arrivals) {
            directDelivery = direct
            if (arrivals.isEmpty()) return
            arrivals.toList().also { arrivals.clear() }
        }
        for ((name, data) in batch) registerFont(name, data)
    }

    private fun discardArrivals() = synchronized(arrivals) {
        directDelivery = false
        arrivals.clear()
    }

    private fun registerFont(name: String, data: ByteArray) {
        releaseGroups()
        lib.ass_add_font(library, name, data, data.size)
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
    override fun clearFonts(): Unit = lock.withLock {
        if (released) return
        discardArrivals()
        // ass_clear_fonts requires every track and renderer to be released first.
        disposeRenderer()
        fontsDirty = false
        lib.ass_clear_fonts(library)
        fallback.clear()
    }

    // Read off the content it was last handed, which it already keeps. An empty
    // script is how this renderer is told to draw nothing, and without a way to
    // ask, the layer could not tell "no cue due" from "no track at all" and kept
    // the last rasterised frame painted over the next film.
    override fun hasTrack(): Boolean = lock.withLock { trackBytes != null }

    override fun loadTrack(assContent: String): Unit = loadTrackBytes(assContent.encodeToByteArray())

    // Keeps [content] itself, not a copy: the caller hands it over.
    override fun loadTrackBytes(content: ByteArray): Unit = lock.withLock {
        if (released) return
        receiveFonts(direct = false)
        // Only the header is decoded; the guard and the PlayRes keys live there.
        val header: String = content.assHeader()
        // Structural gate before ass_read_memory — see AssContentGuard.
        if (!looksLikeAssScript(header)) {
            staticSpans = null
            trackBytes = null
            disposeTrack()
            return
        }
        fallback.select(header)
        fontsDirty = renderer != null
        trackBytes = content
        // Primed from the script, because one title ships tracks authored in
        // different spaces — No Game No Life's alternative track is 1280x720
        // where its full one is 1920x1080 — and a storage size left on the
        // previous track's value lays the new one out in the wrong coordinates.
        if (!hostStorage) {
            val primed: Pair<Int, Int>? = RenderGeometry.primeStorageFromScript(
                playRes(header, "PlayResX:"),
                playRes(header, "PlayResY:"),
            )
            storageWidth = primed?.first ?: 0
            storageHeight = primed?.second ?: 0
        }
        disposeTrack()
        // Parsed now, on the caller's thread, and not on the first frame. The
        // parse used to be lazy inside render(): a script that passed the
        // structural gate and was then refused by libass left hasTrack() true
        // with nothing to draw, so the layer read the null from render() as
        // "nothing changed" and kept the previous track's last cue on screen,
        // re-trying the parse on every frame. A refusal is a track of none.
        staticSpans = StaticAssSpans.index(content)
        if (activeTrack() == null) return
        if (parallelMasks && bitmapCacheMegabytes == 8 && staticSpans != null) {
            drawingGroups = AssDrawingGroups.index(content)
        }
        renderer?.let { applySize(it) }
    }

    override fun storageSize(): AssSize? = lock.withLock {
        if (storageWidth > 0 && storageHeight > 0) AssSize(storageWidth, storageHeight) else null
    }

    override fun storageSize(width: Int, height: Int): Unit = lock.withLock {
        if (released) return
        // A host that knows the decoded size outranks the script, and keeps
        // outranking it: the next track must not quietly take the answer back.
        lastStill = null
        directOwner = null
        releaseGroups()
        hostStorage = width > 0 && height > 0
        storageWidth = width.coerceAtLeast(0)
        storageHeight = height.coerceAtLeast(0)
        renderer?.let { applySize(it) }
    }

    // The header only. The full parse walks thirteen thousand events on a track
    // like this one, and this runs on the thread that is about to draw a frame.
    private fun playRes(header: String, key: String): Int =
        header.lineSequence()
            .take(HEADER_LINES)
            .firstOrNull { it.trimStart().startsWith(key, ignoreCase = true) }
            ?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0

    override fun fontScale(scale: Double): Unit = lock.withLock {
        if (released) return
        lastStill = null
        directOwner = null
        releaseGroups()
        fontScale = scale
        renderer?.let { applyFontScale(it) }
    }

    override fun frameSize(width: Int, height: Int): Unit = lock.withLock {
        if (released) return
        lastStill = null
        directOwner = null
        releaseGroups()
        this.width = width.coerceAtLeast(1)
        this.height = height.coerceAtLeast(1)
        renderer?.let { applySize(it) }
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
            val loaded: Pointer = activeTrack() ?: return null

            releaseGroups()
            setBudget(target, bitmapCacheMegabytes)
            val spans = staticSpans
            val previous = lastStill
            if (previous != null && spans?.sameStill(lastTime, timeMillis) == true) return previous
            lastStill = null
            val afterDirect = directOwner != null || comparisonAhead
            comparisonAhead = false
            directOwner = null
            val changed = IntArray(1)
            val head: Pointer? = lib.ass_render_frame(target, loaded, timeMillis, changed)
            val frame = AssFrame(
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

    private fun setBudget(target: Pointer, limit: Int) {
        if (limit == appliedMiB) return
        lib.ass_set_cache_limits(target, glyphMax, limit)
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

    private fun ready(id: Any, index: StaticAssSpans, ms: Long): Boolean =
        directOwner === id && staticSpans === index && !comparisonAhead && !fontsDirty &&
            index.sameStill(lastTime, ms) && synchronized(arrivals) { arrivals.isEmpty() }

    internal fun cachePreview(
        id: Any,
        ms: Long,
        cache: DirectMaskBudget? = null,
        queue: MaskReadAhead? = null,
        pack: ((Long, java.nio.ByteBuffer, Int, Int) -> Int)? = null,
    ): (() -> Long?)? {
        if (!lock.tryLock()) return null
        try {
            val index = staticSpans ?: return null
            if (!ready(id, index, ms) || queue?.hasLaterStill(ms) == true) return null
            val clips = if (cache?.adaptive == true && queue != null && pack != null) index.upcomingBlurredClip(ms) else null
            val ticket = if (clips != null) queue?.beginStills() else null
            val save: ((Long, Long) -> Boolean)? = if (ticket != null && queue != null && pack != null) {
                { pts, address -> queue.saveStill(ticket, pts) { bytes, start, size -> pack(address, bytes, start, size) } }
            } else null
            val still = if (save == null) index.upcomingStill(ms) else clips?.last()
            val next = still ?: index.upcomingMotion(ms) ?: return null
            val samples = if (still != null) null else {
                if (bitmapCacheMegabytes != 8 || width != 1920 || height != 1080) return null
                cache?.samples(ms, next) ?: return null
            }
            val job = Preview(id, index, ms, next, cache, samples, clips, save)
            return { warm(job) }
        } finally {
            lock.unlock()
        }
    }

    private fun warm(job: Preview): Long? = synchronized(job) {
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
            val loaded = checkNotNull(track)
            comparisonAhead = true
            val samples = job.samples
            if (job.clips != null && job.save != null) {
                val began = System.nanoTime()
                for (pts in job.clips) {
                    if (job.cancelled || System.nanoTime() - began >= 300_000_000L ||
                        synchronized(arrivals) { arrivals.isNotEmpty() }
                    ) return null
                    val image = lib.ass_render_frame(target, loaded, pts, null)
                    if (!job.save.invoke(pts, Pointer.nativeValue(image))) return null
                }
            } else if (samples == null) {
                lib.ass_render_frame(target, loaded, job.next, null)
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
                    if (job.cancelled || System.nanoTime() - began >= 200_000_000L ||
                        synchronized(arrivals) { arrivals.isNotEmpty() }
                    ) break
                    lib.ass_render_frame(target, loaded, pts, null)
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
    internal fun acceptsMasks(id: Any): Boolean =
        directOwner === id && synchronized(arrivals) { arrivals.isEmpty() }

    private val pressure = RasterPressure()

    internal fun maskReplayed(id: Any, ms: Long, changed: Boolean) =
        pressure.replayed(id, ms, changed)

    private fun canReadAhead(id: Any, ms: Long): Boolean =
        !parallelMasks && bitmapCacheMegabytes == 8 && acceptsMasks(id) &&
            width == 1920 && height == 1080 &&
            (staticSpans?.nearBurst(ms) == true || pressure.covers(id, ms))

    internal fun shouldStartAhead(id: Any, ms: Long): Boolean =
        canReadAhead(id, ms) && (staticSpans?.sameStill(ms, ms) == false || pressure.covers(id, ms))

    internal fun copyAhead(id: Any, ms: Long, change: IntArray, copy: (Long) -> Int): Int {
        if (!lock.tryLock()) return -1
        try {
            if (!canReadAhead(id, ms)) return -1
            val target = renderer ?: return -1
            val loaded = track ?: return -1
            comparisonAhead = true
            val image = lib.ass_render_frame(target, loaded, ms, change)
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
                if (!repaint && id === job.owner && job.spans.sameStill(job.ms, ms) &&
                    synchronized(arrivals) { arrivals.isEmpty() }
                ) return true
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
            val monitor = cache?.adaptive == true && bitmapCacheMegabytes == 8 &&
                !parallelMasks && queue != null && sameOwner
            val limit = if (pressure.keepPeak(id, ms, monitor)) {
                checkNotNull(cache).peakMiB
            } else {
                cache?.limit(bitmapCacheMegabytes, ms) ?: bitmapCacheMegabytes
            }
            val eligible = plan != null && replaceGroups != null && limit == 15 &&
                cache?.adaptive == true && width == 1920 && height == 1080 && plan.near(ms)
            if (grouped != null && !eligible) releaseGroups()
            val intervals = staticSpans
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
            val loaded = if (target == null) null else activeTrack()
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
            val head = lib.ass_render_frame(target, loaded, ms, changed)
            val elapsed = if (monitor) nanoTime() - start else 0L
            val expand = pressure.observe(id, ms, elapsed, changed[0] != 0, monitor)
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

    private fun drawGroups(plan: AssDrawingGroups, ms: Long): LongArray? {
        try {
            if (grouped == null) {
                grouped = GroupedMasks.create(lib, library, plan) { part ->
                    refreshFonts(part)
                    applyFontScale(part)
                    applySize(part)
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

    private fun applySize(target: Pointer) {
        if (width == 0 || height == 0) return
        val storedWidth: Int = if (storageWidth > 0) storageWidth else width
        val storedHeight: Int = if (storageHeight > 0) storageHeight else height
        lib.ass_set_storage_size(target, storedWidth, storedHeight)
        lib.ass_set_frame_size(target, width, height)
    }

    private fun applyFontScale(target: Pointer) {
        lib.ass_set_selective_style_override_enabled(target, OVERRIDE_SELECTIVE_FONT_SCALE)
        lib.ass_set_font_scale(target, fontScale)
    }

    // Refresh the selector once for all fonts that arrived between pictures.
    // ass_set_fonts clears the glyph and bitmap caches while keeping the parsed
    // track, its embedded fonts, the geometry and the viewer's scale intact.
    private fun refreshFonts(target: Pointer) {
        lib.ass_set_fonts(target, FallbackFont.path, fallback.family("sans-serif"), FONT_PROVIDER_NONE, null, 1)
        fontsDirty = false
    }

    private fun activeRenderer(): Pointer? {
        renderer?.let {
            if (fontsDirty) refreshFonts(it)
            return it
        }

        val created: Pointer = lib.ass_renderer_init(library) ?: return null
        refreshFonts(created)

        // Before anything is drawn. libass defaults to 128MB of bitmap cache,
        // which is a number chosen for a desktop with headroom to spare — and
        // this renderer ends up inside consumer applications with budgets of
        // their own. The pair matches Android's largest tier: the glyph count
        // has to track the megabytes or the count evicts first and every
        // eviction sends FreeType back over a glyph it already had.
        lib.ass_set_cache_limits(created, glyphMax, bitmapCacheMegabytes)
        appliedMiB = bitmapCacheMegabytes
        applyFontScale(created)
        applySize(created)
        renderer = created
        return created
    }

    // The parsed track belongs to the library. Clearing fonts releases the track.
    //
    // A refusal drops the content as well, so hasTrack() says false and the
    // layer blanks instead of freezing the last cue.
    private fun activeTrack(): Pointer? {
        track?.let { return it }

        val content: ByteArray = trackBytes ?: return null
        // Backstop for whatever looksLikeAssScript doesn't catch — JNA exceptions are catchable here.
        val loaded: Pointer? = runCatching {
            lib.ass_read_memory(library, content, content.size, null)
        }.getOrNull()
        if (loaded == null) {
            staticSpans = null
            trackBytes = null
            return null
        }
        track = loaded
        return loaded
    }

    private fun disposeTrack() {
        releaseGroups()
        drawingGroups = null
        comparisonAhead = false
        lastStill = null
        directOwner = null
        imageReader.clear()
        track?.let { lib.ass_free_track(it) }
        track = null
    }

    private fun disposeRenderer() {
        disposeTrack()
        renderer?.let { lib.ass_renderer_done(it) }
        renderer = null
    }

    override fun release(): Unit = lock.withLock {
        if (released) return
        released = true
        discardArrivals()
        disposeRenderer()
        staticSpans = null
        trackBytes = null
        lib.ass_library_done(library)
    }

    private companion object {
        const val MAX_ARRIVALS = 8
        const val MAX_ARRIVAL_BYTES = 2 * 1024 * 1024

        // Every ASS header ends well inside this; [Events] on the densest track
        // here is line 40.
        const val HEADER_LINES = 200
    }
}

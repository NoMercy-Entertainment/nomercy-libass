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
// The renderer is built lazily and thrown away when a font arrives after it,
// exactly as on Android and for the same reason: libass builds its font provider
// when the renderer is initialised, so a font added afterwards is one it has
// already decided not to use. The failure is a cue in a fallback face with
// nothing reported.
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
    private var released: Boolean = false

    override fun addFont(name: String, data: ByteArray): Unit = lock.withLock {
        if (released) return
        lib.ass_add_font(library, name, data, data.size)
        fallback.add(name)
        disposeRenderer()
    }

    // Drops every font the library holds. A queue advancing to a title with its
    // own attached fonts otherwise resolves against the previous one's, and that
    // failure is silent — the cue renders in a face that exists rather than the
    // one the disc carried.
    override fun clearFonts(): Unit = lock.withLock {
        if (released) return
        lib.ass_clear_fonts(library)
        fallback.clear()
        disposeRenderer()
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
        fontScale = scale
        renderer?.let { applyFontScale(it) }
    }

    override fun frameSize(width: Int, height: Int): Unit = lock.withLock {
        if (released) return
        lastStill = null
        directOwner = null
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
            val target: Pointer = activeRenderer() ?: return null
            val loaded: Pointer = activeTrack() ?: return null

            val spans = staticSpans
            val previous = lastStill
            if (previous != null && spans?.sameStill(lastTime, timeMillis) == true) return previous
            lastStill = null
            val afterDirect = directOwner != null
            directOwner = null
            val changed = IntArray(1)
            val head: Pointer? = lib.ass_render_frame(target, loaded, timeMillis, changed)
            val frame = AssFrame(
                images = imageReader.read(head),
                changed = afterDirect || changed[0] != 0,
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
    private var directOwner: Any? = null

    internal fun drawDirect(id: Any, ms: Long, replace: (Long) -> Unit): Boolean {
        if (!lock.tryLock()) {
            dropped.incrementAndGet()
            return false
        }
        try {
            val same = id === directOwner
            if (same && staticSpans?.sameStill(lastTime, ms) == true) return true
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
            val head = lib.ass_render_frame(target, loaded, ms, changed)
            if (!same || changed[0] != 0) replace(Pointer.nativeValue(head))
            lastTime = ms
            directOwner = id
            return true
        } finally {
            lock.unlock()
        }
    }

    private val imageReader = AssImageReader()

    private fun applySize(target: Pointer) {
        if (width == 0 || height == 0) return
        val storedWidth: Int = if (storageWidth > 0) storageWidth else width
        val storedHeight: Int = if (storageHeight > 0) storageHeight else height
        lib.ass_set_storage_size(target, storedWidth, storedHeight)
        lib.ass_set_frame_size(target, width, height)
    }

    // The renderer is rebuilt when a font arrives, so the scale is kept here and
    // applied to every new one rather than set once on the first.
    private fun applyFontScale(target: Pointer) {
        lib.ass_set_selective_style_override_enabled(target, OVERRIDE_SELECTIVE_FONT_SCALE)
        lib.ass_set_font_scale(target, fontScale)
    }

    private fun activeRenderer(): Pointer? {
        renderer?.let { return it }

        val created: Pointer = lib.ass_renderer_init(library) ?: return null
        // Not optional. Without a font provider libass renders nothing, and
        // every other call still succeeds.
        // The carried face as the fallback, and the system provider on top of it.
        //
        // A machine whose provider answers nothing renders every cue as no
        // glyphs at all, silently. Passing a path here is what makes the
        // difference: with it, all three render gates draw; without it they
        // fail with "failed to find any fallback with glyph 0x0" on a box
        // where fontconfig resolves the same family perfectly at the shell.
        lib.ass_set_fonts(created, FallbackFont.path, fallback.family("sans-serif"), FONT_PROVIDER_NONE, null, 1)

        // Before anything is drawn. libass defaults to 128MB of bitmap cache,
        // which is a number chosen for a desktop with headroom to spare — and
        // this renderer ends up inside consumer applications with budgets of
        // their own. The pair matches Android's largest tier: the glyph count
        // has to track the megabytes or the count evicts first and every
        // eviction sends FreeType back over a glyph it already had.
        lib.ass_set_cache_limits(created, glyphMax, bitmapCacheMegabytes)
        applyFontScale(created)
        applySize(created)
        renderer = created
        return created
    }

    // The parsed track, parsing it if a font arrival threw the last parse away.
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
        lastStill = null
        directOwner = null
        imageReader.clear()
        track?.let { lib.ass_free_track(it) }
        track = null
    }

    private fun disposeRenderer() {
        // A track belongs to the renderer that drew it, so it goes first;
        // keeping one across a rebuild is a pointer into a context that no
        // longer exists.
        disposeTrack()
        renderer?.let { lib.ass_renderer_done(it) }
        renderer = null
    }

    override fun release(): Unit = lock.withLock {
        if (released) return
        released = true
        disposeRenderer()
        staticSpans = null
        trackBytes = null
        lib.ass_library_done(library)
    }

    private companion object {
        // Every ASS header ends well inside this; [Events] on the densest track
        // here is line 40.
        const val HEADER_LINES = 200
    }
}

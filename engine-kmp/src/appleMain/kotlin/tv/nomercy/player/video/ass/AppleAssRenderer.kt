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
import tv.nomercy.player.video.subtitles.AssImage
import kotlinx.cinterop.CPointer
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.IntVar
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.alloc
import kotlinx.cinterop.cstr
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.pointed
import kotlinx.cinterop.ptr
import kotlinx.cinterop.refTo
import kotlinx.cinterop.usePinned
import kotlinx.cinterop.value
import libass.ASS_Image
import libass.ASS_Library
import libass.ASS_Renderer
import libass.ASS_Track
import libass.ass_set_extract_fonts
import libass.nm_fallback
import libass.ass_add_font
import libass.ass_clear_fonts
import libass.ass_free_track
import libass.ass_library_done
import libass.ass_library_init
import libass.ass_read_memory
import libass.ass_render_frame
import libass.ass_renderer_done
import libass.ass_renderer_init
import libass.ass_set_cache_limits
import libass.ass_set_font_scale
import libass.ass_set_fonts
import libass.ass_set_frame_size
import libass.ass_set_selective_style_override_enabled
import libass.ass_set_storage_size
import platform.posix.memcpy

// libass on Apple, over Kotlin/Native cinterop.
//
// The third binding to the same C library and the third time the same two rules
// apply: the renderer is built lazily so fonts added later are not ignored, and
// the image list is copied out because libass owns it until the next render.
// Writing that three ways in three languages is what the shared contract is for.
//
@OptIn(ExperimentalForeignApi::class)
internal class AppleAssRenderer(
    private val library: CPointer<ASS_Library>,
) : AssRenderer, ByteTrackRenderer {

    init {
        ass_set_extract_fonts(library, 1)
        nm_fallback(library)
    }

    private var renderer: CPointer<ASS_Renderer>? = null
    private var track: CPointer<ASS_Track>? = null
    // Bytes, not a String: the script is kept for as long as the track is loaded.
    private var trackBytes: ByteArray? = null
    private var width: Int = 0
    private var height: Int = 0
    // Zero until a host or a track says otherwise, and zero means "the frame",
    // which is libass's own default rather than a guess of ours.
    private var storageWidth: Int = 0
    private var storageHeight: Int = 0
    private var hostStorage: Boolean = false
    private var fontScale: Double = 1.0
    private val fallback = FallbackFamily()
    private var fontsDirty = false
    private var released: Boolean = false

    override fun addFont(name: String, data: ByteArray) {
        if (released || data.isEmpty()) return
        memScoped {
            ass_add_font(library, name.cstr.ptr, data.refTo(0), data.size)
        }
        fallback.add(name)
        fontsDirty = true
    }

    // Drops every font the library holds. A queue advancing to a title with
    // its own attached fonts otherwise resolves against the previous one's,
    // and that failure is silent: the cue renders in a face that exists
    // rather than the one the disc carried.
    override fun clearFonts() {
        if (released) return
        // ass_clear_fonts requires every track and renderer to be released first.
        disposeRenderer()
        fontsDirty = false
        ass_clear_fonts(library)
        nm_fallback(library)
        fallback.clear()
    }

    override fun loadTrack(assContent: String) = loadTrackBytes(assContent.encodeToByteArray())

    override fun loadTrackBytes(content: ByteArray) {
        if (released) return
        val header: String = content.assHeader()
        // Structural gate before ass_read_memory — see AssContentGuard.
        // Primary defence here: a libass trap generally isn't catchable
        // from Kotlin/Native, unlike the JVM binding's runCatching.
        if (!looksLikeAssScript(header)) {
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
        renderer?.let(::applySize)
    }

    override fun storageSize(): AssSize? =
        if (storageWidth > 0 && storageHeight > 0) AssSize(storageWidth, storageHeight) else null

    override fun storageSize(width: Int, height: Int) {
        if (released) return
        // A host that knows the decoded size outranks the script, and keeps
        // outranking it: the next track must not quietly take the answer back.
        hostStorage = width > 0 && height > 0
        storageWidth = width.coerceAtLeast(0)
        storageHeight = height.coerceAtLeast(0)
        renderer?.let(::applySize)
    }

    // The header only. The full parse walks thirteen thousand events on a track
    // like this one, and this runs on the thread that is about to draw a frame.
    private fun playRes(header: String, key: String): Int =
        header.lineSequence()
            .take(HEADER_LINES)
            .firstOrNull { it.trimStart().startsWith(key, ignoreCase = true) }
            ?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0

    override fun fontScale(scale: Double) {
        if (released) return
        fontScale = scale
        renderer?.let { applyFontScale(it) }
    }

    override fun frameSize(width: Int, height: Int) {
        if (released) return
        this.width = width.coerceAtLeast(1)
        this.height = height.coerceAtLeast(1)
        renderer?.let(::applySize)
    }

    override fun render(timeMillis: Long): AssFrame? {
        if (released) return null
        val fontsChanged = fontsDirty
        val target: CPointer<ASS_Renderer> = activeRenderer() ?: return null
        val loaded: CPointer<ASS_Track> = activeTrack() ?: return null

        return memScoped {
            val changed = alloc<IntVar>()
            val head: CPointer<ASS_Image>? = ass_render_frame(target, loaded, timeMillis, changed.ptr)
            AssFrame(
                images = if (head == null) emptyList() else walk(head),
                changed = fontsChanged || changed.value != 0,
            )
        }
    }

    private fun walk(head: CPointer<ASS_Image>): List<AssImage> {
        val images: MutableList<AssImage> = mutableListOf()
        var cursor: CPointer<ASS_Image>? = head

        while (cursor != null) {
            val image = cursor.pointed
            val pixels = copyCoverage(image.stride, image.h, image.w) { dest, count ->
                image.bitmap?.let { bitmap ->
                    dest.usePinned { pinned -> memcpy(pinned.addressOf(0), bitmap, count.toULong()) }
                }
            }
            images += AssImage(
                x = image.dst_x,
                y = image.dst_y,
                width = image.w,
                height = image.h,
                stride = image.stride,
                colour = image.color.toInt(),
                pixels = pixels,
            )
            cursor = image.next
        }
        return images
    }

    private fun applySize(target: CPointer<ASS_Renderer>) {
        if (width == 0 || height == 0) return
        val storedWidth: Int = if (storageWidth > 0) storageWidth else width
        val storedHeight: Int = if (storageHeight > 0) storageHeight else height
        ass_set_storage_size(target, storedWidth, storedHeight)
        ass_set_frame_size(target, width, height)
    }

    private fun applyFontScale(target: CPointer<ASS_Renderer>) {
        ass_set_selective_style_override_enabled(target, OVERRIDE_SELECTIVE_FONT_SCALE)
        ass_set_font_scale(target, fontScale)
    }

    // Refresh the selector once for all fonts that arrived between pictures.
    // ass_set_fonts clears the glyph and bitmap caches while keeping the parsed
    // track, its embedded fonts, the geometry and the viewer's scale intact.
    private fun refreshFonts(target: CPointer<ASS_Renderer>) {
        ass_set_fonts(target, null, fallback.family("Roboto"), FONT_PROVIDER_NONE, null, 1)
        fontsDirty = false
    }

    private fun activeRenderer(): CPointer<ASS_Renderer>? {
        renderer?.let {
            if (fontsDirty) refreshFonts(it)
            return it
        }

        val created: CPointer<ASS_Renderer> = ass_renderer_init(library) ?: return null
        refreshFonts(created)

        // Before anything is drawn. libass defaults to 128MB of bitmap cache,
        // and the Apple target that matters most here is a television box with
        // a memory ceiling far below a phone's. The pair matches the other two
        // bindings: the glyph count has to track the megabytes, or the count
        // evicts first and every eviction re-rasterizes a glyph already held.
        ass_set_cache_limits(created, APPLE_GLYPH_MAX, APPLE_BITMAP_CACHE_MEGABYTES)
        applyFontScale(created)
        applySize(created)
        renderer = created
        return created
    }

    private fun activeTrack(): CPointer<ASS_Track>? {
        track?.let { return it }

        val content: ByteArray = trackBytes ?: return null
        if (content.isEmpty()) return null

        val loaded: CPointer<ASS_Track>? = memScoped {
            ass_read_memory(library, content.refTo(0), content.size.toULong(), null)
        }
        track = loaded
        return loaded
    }

    private fun disposeTrack() {
        track?.let { ass_free_track(it) }
        track = null
    }

    private fun disposeRenderer() {
        disposeTrack()
        renderer?.let { ass_renderer_done(it) }
        renderer = null
    }

    override fun release() {
        if (released) return
        released = true
        disposeRenderer()
        trackBytes = null
        ass_library_done(library)
    }
}

internal const val FONT_PROVIDER_NONE: Int = 0

// ASS_OVERRIDE_BIT_SELECTIVE_FONT_SCALE: ass_set_font_scale on dialogue only.
private const val OVERRIDE_SELECTIVE_FONT_SCALE: Int = 1 shl 1

// A television box, not a desktop. tvOS gives an application far less than
// macOS would and the same build serves both it and the phone.
private const val APPLE_GLYPH_MAX: Int = 4_000
private const val APPLE_BITMAP_CACHE_MEGABYTES: Int = 1

// Every ASS header ends well inside this; [Events] on the densest track here is
// line 40.
//
// A top-level constant beside its neighbours. It was a `private companion
// object` sitting OUTSIDE the class it belonged to, which is a syntax error —
// and one only macOS could see, because appleMain compiles nowhere else. It
// reached CI as "Name expected" and had never failed a local build.
private const val HEADER_LINES: Int = 200

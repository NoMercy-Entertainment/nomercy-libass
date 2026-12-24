// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlinx.cinterop.CPointer
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.IntVar
import kotlinx.cinterop.alloc
import kotlinx.cinterop.cstr
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.ptr
import kotlinx.cinterop.refTo
import kotlinx.cinterop.value
import libass.ASS_Library
import libass.ASS_Renderer
import libass.ASS_Track
import libass.ass_add_font
import libass.ass_clear_fonts
import libass.ass_free_track
import libass.ass_library_done
import libass.ass_read_memory
import libass.ass_render_frame
import libass.ass_renderer_done
import libass.ass_renderer_init
import libass.ass_set_cache_limits
import libass.ass_set_extract_fonts
import libass.ass_set_fonts
import libass.nm_fallback
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer
import tv.nomercy.player.video.subtitles.AssSize

@OptIn(ExperimentalForeignApi::class)
internal class AppleAssRenderer(
	private val library: CPointer<ASS_Library>,
) : AssRenderer,
	ByteTrackRenderer {
	init {
		ass_set_extract_fonts(library, 1)
		nm_fallback(library)
	}

	private var renderer: CPointer<ASS_Renderer>? = null
	private var track: CPointer<ASS_Track>? = null

	// Bytes, not a String: the script is kept for as long as the track is loaded.
	private var trackBytes: ByteArray? = null
	private val geometry = AppleAssGeometry()
	private val fallback = FallbackFamily()
	private var fontsDirty = false
	private var released: Boolean = false

	override fun addFont(
		name: String,
		data: ByteArray,
	) {
		if (released || data.isEmpty()) return
		memScoped {
			ass_add_font(library, name.cstr.ptr, data.refTo(0), data.size)
		}
		fallback.add(name)
		fontsDirty = true
	}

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
		disposeTrack()
		trackBytes = null
		val header = content.assHeader()
		if (!looksLikeAssScript(header)) return
		// A refused replacement must not leave the old mask or retry parsing on every draw.
		trackBytes = content
		if (activeTrack() == null) return
		fallback.select(header)
		fontsDirty = renderer != null
		geometry.prime(header)
		renderer?.let(geometry::applySize)
	}

	override fun hasTrack(): Boolean = trackBytes != null

	override fun storageSize(): AssSize? = geometry.storageSize()

	override fun storageSize(
		width: Int,
		height: Int,
	) {
		if (released) return
		geometry.storageSize(width, height)
		renderer?.let(geometry::applySize)
	}

	override fun fontScale(scale: Double) {
		if (released) return
		geometry.fontScale = scale
		renderer?.let(geometry::applyFontScale)
	}

	override fun pictureSize(
		width: Int,
		height: Int,
	) {
		if (released) return
		geometry.picture = AssSize(width, height)
		renderer?.let(geometry::applySize)
	}

	override fun frameSize(
		width: Int,
		height: Int,
	) {
		if (released) return
		geometry.frameSize(width, height)
		renderer?.let(geometry::applySize)
	}

	override fun render(timeMillis: Long): AssFrame? {
		val fontsChanged = fontsDirty
		val loaded = activeTrack() ?: return null
		val target = activeRenderer() ?: return null

		return memScoped {
			val changed = alloc<IntVar>()
			val head = ass_render_frame(target, loaded, timeMillis, changed.ptr)
			AssFrame(
				images = if (head == null) emptyList() else copyAppleMasks(head),
				changed = fontsChanged || changed.value != 0,
			)
		}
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

		// Bound glyph and bitmap memory together on television devices.
		ass_set_cache_limits(created, APPLE_GLYPH_MAX, APPLE_BITMAP_CACHE_MEGABYTES)
		geometry.applyFontScale(created)
		geometry.applySize(created)
		renderer = created
		return created
	}

	private fun activeTrack(): CPointer<ASS_Track>? {
		track?.let { return it }
		// clearFonts frees the native track. Restore from the same UTF-8 bytes only once.
		val content = trackBytes ?: return null
		trackBytes = null
		track =
			memScoped {
				ass_read_memory(library, content.refTo(0), content.size.toULong(), null)
			}
		if (track != null) trackBytes = content
		return track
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

// A television box, not a desktop. tvOS gives an application far less than
// macOS would and the same build serves both it and the phone.
private const val APPLE_GLYPH_MAX: Int = 4_000
private const val APPLE_BITMAP_CACHE_MEGABYTES: Int = 1

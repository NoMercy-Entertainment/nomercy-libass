// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.cinterop.ByteVar
import kotlinx.cinterop.COpaquePointer
import kotlinx.cinterop.CPointer
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.IntVar
import kotlinx.cinterop.StableRef
import kotlinx.cinterop.alloc
import kotlinx.cinterop.asStableRef
import kotlinx.cinterop.cstr
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.ptr
import kotlinx.cinterop.refTo
import kotlinx.cinterop.staticCFunction
import kotlinx.cinterop.toKString
import kotlinx.cinterop.value
import libass.ASS_Library
import libass.ASS_Renderer
import libass.ASS_Track
import libass.ass_add_font
import libass.ass_clear_fonts
import libass.ass_flush_events
import libass.ass_free_track
import libass.ass_library_done
import libass.ass_new_track
import libass.ass_process_chunk
import libass.ass_process_codec_private
import libass.ass_prune_events
import libass.ass_read_memory
import libass.ass_render_frame
import libass.ass_renderer_done
import libass.ass_renderer_init
import libass.ass_set_cache_limits
import libass.ass_set_extract_fonts
import libass.ass_set_fonts
import libass.nm_fallback
import libass.nm_listen
import libass.nm_script_font
import tv.nomercy.libass.AssFrame
import tv.nomercy.libass.AssRenderer
import tv.nomercy.libass.AssSize

@OptIn(ExperimentalForeignApi::class)
internal class AppleAssRenderer(
	private val library: CPointer<ASS_Library>,
) : AssRenderer,
	ByteTrackRenderer,
	EventTrackRenderer,
	ScriptFontRenderer {
	private val scripts = ScriptFonts()
	private val listener = StableRef.create(scripts)

	init {
		nm_listen(library, staticCFunction(::heard), listener.asCPointer())
		ass_set_extract_fonts(library, 1)
		nm_fallback(library)
	}

	override fun trackLanguage(language: String?) {
		scripts.language = language
	}

	override fun takeUnshippedLetters(): List<MissingCharacter> = scripts.takeUnshipped()

	override fun selectedFaces(): List<SelectedFace> = scripts.faces

	override fun takePiecesLeftOut(): Boolean = scripts.takePiecesLeftOut()

	private fun receiveFonts() {
		for (file in scripts.take()) {
			if (nm_script_font(library, file) == 0) {
				scripts.lost(file)
				continue
			}
			fallback.add(SCRIPT_FONT_FAMILY)
			fontsDirty = true
		}
	}

	private var renderer: CPointer<ASS_Renderer>? = null
	private var track: CPointer<ASS_Track>? = null

	// Bytes, not a String: the script is kept for as long as the track is loaded.
	private var trackBytes: ByteArray? = null

	// Set for a track in parts: [trackBytes] is then its header, and these are its lines.
	private var held: HeldEvents? = null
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
		scripts.forgetFaces()
	}

	override fun clearFonts() {
		if (released) return
		// ass_clear_fonts requires every track and renderer to be released first.
		disposeRenderer()
		fontsDirty = false
		ass_clear_fonts(library)
		nm_fallback(library)
		fallback.clear()
		scripts.clear()
	}

	override fun loadTrack(assContent: String) = loadTrackBytes(assContent.encodeToByteArray())

	override fun loadTrackBytes(content: ByteArray) {
		if (released) return
		disposeTrack()
		trackBytes = null
		held = null
		val script = content.withoutTinyPlayRes()
		val header = script.assHeader()
		if (!looksLikeAssScript(header)) return
		// A refused replacement must not leave the old mask or retry parsing on every draw.
		trackBytes = script
		if (activeTrack() == null) return
		chineseLetter(script.assLines(), scripts.language)?.let(scripts::miss)
		configureTrack(header)
	}

	override fun loadHeader(header: ByteArray) {
		if (released) return
		disposeTrack()
		held = HeldEvents()
		trackBytes = header.withoutTinyPlayRes()
		val text = trackBytes?.assHeader() ?: return
		if (activeTrack() == null) return
		configureTrack(text)
	}

	private fun configureTrack(header: String) {
		fallback.select(header)
		fontsDirty = renderer != null
		geometry.prime(header)
		renderer?.let(geometry::applySize)
	}

	override fun addEvents(events: List<TrackEvent>) {
		if (released) return
		val target = activeTrack() ?: return
		held?.add(events)
		for (event in events) feed(target, event)
		chineseLetter(events.dialogueLines(), scripts.language)?.let(scripts::miss)
	}

	override fun dropEventsBefore(positionMs: Long) {
		if (released) return
		val target = activeTrack() ?: return
		ass_prune_events(target, positionMs)
		held?.dropBefore(positionMs)
	}

	override fun clearEvents() {
		if (released) return
		val target = activeTrack() ?: return
		ass_flush_events(target)
		held?.clear()
	}

	private fun feed(
		target: CPointer<ASS_Track>,
		event: TrackEvent,
	) {
		val data = event.data.encodeToByteArray()
		ass_process_chunk(target, data.refTo(0), data.size, event.startMs, event.durationMs)
	}

	// A new header track with every held line, as it was before the font reset.
	private fun reopen(
		header: ByteArray,
		lines: HeldEvents,
	): CPointer<ASS_Track>? {
		val target = ass_new_track(library) ?: return null
		ass_process_codec_private(target, header.refTo(0), header.size)
		for (event in lines.all) feed(target, event)
		return target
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

	// A letter no font has calls for a shipped one. It is linked in, so the line is
	// drawn again at once. Each font is asked once, which ends the loop.
	override fun render(timeMillis: Long): AssFrame? {
		var frame = drawFrame(timeMillis)
		while (frame != null && scripts.waiting) frame = drawFrame(timeMillis)
		return frame
	}

	private fun drawFrame(timeMillis: Long): AssFrame? {
		receiveFonts()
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
		val lines = held
		track =
			if (lines != null) {
				reopen(content, lines)
			} else {
				memScoped {
					ass_read_memory(library, content.refTo(0), content.size.toULong(), null)
				}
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
		listener.dispose()
	}
}

@OptIn(ExperimentalForeignApi::class)
private fun heard(
	message: CPointer<ByteVar>?,
	context: COpaquePointer?,
) {
	val scripts = context?.asStableRef<ScriptFonts>()?.get() ?: return
	scripts.hear(message?.toKString().orEmpty())
}

internal const val FONT_PROVIDER_NONE: Int = 0

// A television box, not a desktop. tvOS gives an application far less than
// macOS would and the same build serves both it and the phone.
private const val APPLE_GLYPH_MAX: Int = 4_000
private const val APPLE_BITMAP_CACHE_MEGABYTES: Int = 1

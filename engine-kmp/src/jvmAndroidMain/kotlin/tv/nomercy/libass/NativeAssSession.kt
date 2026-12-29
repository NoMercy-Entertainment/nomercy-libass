// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Pointer
import tv.nomercy.libass.AssFrame
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock

internal const val TV_CACHE_MIB = 8

/** The pointers and cache state governed by one native lock. */
internal class NativeAssSession(
	val lib: LibAss,
	val library: Pointer,
	private val glyphMax: Int,
	val bitmapCacheMegabytes: Int,
	val parallelMasks: Boolean,
	val nanoTime: () -> Long,
) {
	val scripts = ScriptFonts()

	// Held here: libass keeps only the native pointer to it.
	private val messages = AssLog(scripts::miss)

	init {
		lib.assSetMessageCb(library, messages, null)
		lib.assSetExtractFonts(library, 1)
	}

	val lock = ReentrantLock()
	val dropped = AtomicLong()

	var renderer: Pointer? = null
		private set
	val source = NativeAssTrack(lib, library)
	val geometry = NativeAssGeometry(lib)
	val arrivals = NativeFontQueue()
	var lastTime = 0L
	var lastStill: AssFrame? = null
	val fallback = FallbackFamily()
	var drawingGroups: AssDrawingGroups? = null
	private var grouped: GroupedMasks? = null

	fun releaseGroups() {
		grouped?.close()
		grouped = null
	}

	var fontsDirty = false
	var released: Boolean = false

	// Keep only the token so a released texture can be collected.
	@Volatile var directOwner: Any? = null

	@Volatile
	internal var appliedMiB = bitmapCacheMegabytes
		private set

	fun setBudget(
		target: Pointer,
		limit: Int,
	) {
		if (limit == appliedMiB) return
		lib.assSetCacheLimits(target, glyphMax, limit)
		appliedMiB = limit
	}

	// Only the native comparison state advances during a preview. The CPU
	// buffer, uploaded texture and lastTime still describe the displayed cue.
	var restoredStill = false
	var comparisonAhead = false

	val imageReader = AssImageReader()
	val pressure = RasterPressure()
	val tvSurface: Boolean get() = bitmapCacheMegabytes == TV_CACHE_MIB && geometry.fullHd

	fun acceptsMasks(id: Any): Boolean = directOwner === id && !fontsWaiting()

	fun fontsWaiting(): Boolean = !arrivals.isEmpty() || scripts.waiting

	fun invalidate() {
		lastStill = null
		directOwner = null
		releaseGroups()
	}

	// libass can give a new line the memory of a dropped one, so nothing kept by address holds.
	fun eventsChanged() {
		invalidate()
		comparisonAhead = false
		imageReader.clear()
	}

	// Only the native lock owner may drain pending fonts. Detach first so
	// font I/O can continue while libass consumes the previous batch.
	fun receiveFonts(direct: Boolean) {
		for ((name, data) in arrivals.take(direct)) registerFont(name, data)
		for (file in scripts.take()) {
			val data = shippedFontBytes(file)
			if (data == null) {
				scripts.lost(file)
				continue
			}
			registerFont(file, data)
			fallback.add(SCRIPT_FONT_FAMILY)
		}
	}

	fun registerFont(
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

	fun drawGroups(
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

	private fun refreshFonts(target: Pointer) {
		lib.assSetFonts(target, FallbackFont.path, fallback.family("sans-serif"))
		fontsDirty = false
	}

	fun activeRenderer(): Pointer? {
		renderer?.let {
			if (fontsDirty) refreshFonts(it)
			return it
		}

		val created: Pointer = lib.assRendererInit(library) ?: return null
		refreshFonts(created)

		// Set the device budget before libass can allocate its default cache.
		lib.assSetCacheLimits(created, glyphMax, bitmapCacheMegabytes)
		appliedMiB = bitmapCacheMegabytes
		geometry.applyFontScale(created)
		geometry.applySize(created)
		renderer = created
		return created
	}

	// A letter no font has calls for a shipped one. It is local, so the line is drawn
	// again at once. Each font is asked once, which ends the loop.
	fun renderFrame(timeMillis: Long): AssFrame? {
		var frame = drawFrame(timeMillis)
		while (frame != null && scripts.waiting) frame = drawFrame(timeMillis)
		return frame
	}

	private fun drawFrame(timeMillis: Long): AssFrame? {
		receiveFonts(direct = false)
		val fontsChanged = fontsDirty
		val target = activeRenderer()
		val loaded = if (target == null) null else source.active()
		if (target == null || loaded == null) return null

		releaseGroups()
		setBudget(target, bitmapCacheMegabytes)
		val spans = source.spans
		val previous = lastStill
		if (previous != null && spans?.sameStill(lastTime, timeMillis) == true) return previous
		return raster(target, loaded, timeMillis, fontsChanged)
	}

	private fun raster(
		target: Pointer,
		loaded: Pointer,
		timeMillis: Long,
		fontsChanged: Boolean,
	): AssFrame {
		val spans = source.spans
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
	}

	fun disposeTrack(forget: Boolean = false) {
		releaseGroups()
		drawingGroups = null
		comparisonAhead = false
		lastStill = null
		directOwner = null
		imageReader.clear()
		if (forget) source.forget() else source.dispose()
	}

	fun disposeRenderer(forget: Boolean = false) {
		disposeTrack(forget)
		renderer?.let { lib.assRendererDone(it) }
		renderer = null
	}
}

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
import tv.nomercy.libass.AssRenderer
import tv.nomercy.libass.AssSize
import kotlin.concurrent.withLock

/** Serializes native mutations. Drawing skips a busy track load instead of blocking playback. */
internal class NativeAssRenderer(
	lib: LibAss,
	library: Pointer,
	glyphMax: Int,
	bitmapCacheMegabytes: Int,
	parallelMasks: Boolean = false,
	nanoTime: () -> Long = System::nanoTime,
) : AssRenderer,
	ByteTrackRenderer,
	EventTrackRenderer,
	ScriptFontRenderer {
	private val session = NativeAssSession(lib, library, glyphMax, bitmapCacheMegabytes, parallelMasks, nanoTime)
	private val reader = NativeMaskReader(session)
	private val previews = NativeAssPreview(session)
	private val direct = DirectMaskDraw(session, previews)

	internal val lastGrouped: Boolean get() = direct.lastGrouped
	internal val appliedMiB: Int get() = session.appliedMiB

	private inline fun <T> locked(action: NativeAssSession.() -> T): T = session.lock.withLock { session.action() }

	override fun droppedRenders(): Long = session.dropped.get()

	override fun trackLanguage(language: String?): Unit = locked { scripts.language = language }

	// Never waits for a mask or preview worker: what it keeps is taken after a later picture.
	override fun takeUnshippedLetters(): List<MissingCharacter> {
		if (!session.lock.tryLock()) return emptyList()
		return try {
			session.scripts.takeUnshipped()
		} finally {
			session.lock.unlock()
		}
	}

	override fun selectedFaces(): List<SelectedFace> = session.scripts.faces

	override fun takePiecesLeftOut(): Boolean = session.scripts.takePiecesLeftOut()

	override fun reportCuts(listener: () -> Unit) {
		session.scripts.onCutShown = listener
	}

	override fun addFont(
		name: String,
		data: ByteArray,
	) {
		if (session.arrivals.offer(name, data)) return
		locked {
			if (released) return
			receiveFonts(direct = false)
			registerFont(name, data)
		}
	}

	override fun clearFonts(): Unit =
		locked {
			if (released) return
			arrivals.clear()
			// ass_clear_fonts requires every track and renderer to be released first.
			disposeRenderer()
			fontsDirty = false
			lib.assClearFonts(library)
			fallback.clear()
			scripts.clear()
		}

	override fun hasTrack(): Boolean = locked { source.present }

	override fun loadTrack(assContent: String): Unit = loadTrackBytes(assContent.encodeToByteArray())

	// Keeps [content] itself, not a copy: the caller hands it over.
	override fun loadTrackBytes(content: ByteArray): Unit =
		locked {
			if (released) return
			receiveFonts(direct = false)
			disposeTrack(forget = true)
			val script = content.withoutTinyPlayRes()
			val header = script.assHeader()
			if (!looksLikeAssScript(header)) return
			fallback.select(header)
			fontsDirty = renderer != null
			geometry.prime(header)
			if (!source.load(script)) return
			chineseLetter(script.assLines(), scripts.language)?.let(scripts::miss)
			val allowGroups = parallelMasks && bitmapCacheMegabytes == TV_CACHE_MIB
			if (allowGroups && source.spans != null) {
				groups.plan = AssDrawingGroups.index(script)
			}
			renderer?.let(geometry::applySize)
		}

	override fun loadHeader(header: ByteArray): Unit =
		locked {
			if (released) return
			receiveFonts(direct = false)
			disposeTrack(forget = true)
			val script = header.withoutTinyPlayRes()
			val text = script.assHeader()
			fallback.select(text)
			fontsDirty = renderer != null
			geometry.prime(text)
			if (!source.open(script)) return
			renderer?.let(geometry::applySize)
		}

	private inline fun changeEvents(change: NativeAssSession.() -> Unit): Unit =
		locked {
			if (released) return
			change()
			eventsChanged()
		}

	override fun addEvents(events: List<TrackEvent>): Unit =
		changeEvents {
			source.add(events)
			chineseLetter(events.dialogueLines(), scripts.language)?.let(scripts::miss)
		}

	override fun dropEventsBefore(positionMs: Long): Unit = changeEvents { source.dropBefore(positionMs) }

	override fun clearEvents(): Unit = changeEvents { source.flush() }

	override fun storageSize(): AssSize? = locked { geometry.storage() }

	override fun storageSize(
		width: Int,
		height: Int,
	): Unit =
		locked {
			if (released) return
			invalidate()
			geometry.storage(width, height)
			renderer?.let(geometry::applySize)
		}

	override fun fontScale(scale: Double): Unit =
		locked {
			if (released) return
			invalidate()
			geometry.scale(scale)
			renderer?.let(geometry::applyFontScale)
		}

	override fun pictureSize(
		width: Int,
		height: Int,
	): Unit =
		locked {
			if (released) return
			invalidate()
			geometry.picture = AssSize(width, height)
			renderer?.let(geometry::applySize)
		}

	override fun frameSize(
		width: Int,
		height: Int,
	): Unit =
		locked {
			if (released) return
			invalidate()
			geometry.frame(width, height)
			renderer?.let(geometry::applySize)
		}

	override fun render(timeMillis: Long): AssFrame? {
		if (!session.lock.tryLock()) {
			session.dropped.incrementAndGet()
			return busyFrame
		}
		return try {
			if (session.released) null else session.renderFrame(timeMillis)
		} finally {
			session.lock.unlock()
		}
	}

	internal fun cachePreview(
		id: Any,
		ms: Long,
		cache: DirectMaskBudget? = null,
		queue: MaskReadAhead? = null,
		pack: MaskPacker? = null,
	): (() -> Long?)? = previews.schedule(id, ms, cache, queue, pack)

	internal fun acceptsMasks(id: Any): Boolean = session.acceptsMasks(id)

	internal fun maskReplayed(
		id: Any,
		ms: Long,
		changed: Boolean,
	) {
		session.pressure.replayed(id, ms, changed)
		if (changed) session.scripts.pictureShown()
	}

	internal fun shouldStartAhead(
		id: Any,
		ms: Long,
	): Boolean = reader.shouldStartAhead(id, ms)

	internal fun copyAhead(
		id: Any,
		ms: Long,
		change: IntArray,
		copy: (Long) -> Int,
	): Int = reader.copyAhead(id, ms, change, copy)

	internal fun drawDirect(
		id: Any,
		ms: Long,
		cache: DirectMaskBudget? = null,
		replaceGroups: ((LongArray) -> Unit)? = null,
		queue: MaskReadAhead? = null,
		repaint: Boolean = false,
		replace: (Long) -> Unit,
	): Boolean {
		var shown = false
		// A null stays null: the drawer groups only when there is somewhere to send groups.
		val groups =
			replaceGroups?.let { send ->
				{ heads: LongArray ->
					shown = true
					send(heads)
				}
			}
		val drawn =
			direct.draw(id, ms, cache, groups, queue, repaint) { address ->
				shown = true
				replace(address)
			}
		if (shown) session.scripts.pictureShown()
		return drawn
	}

	override fun release(): Unit =
		locked {
			if (released) return
			released = true
			arrivals.clear()
			disposeRenderer(forget = true)
			lib.assLibraryDone(library)
		}
}

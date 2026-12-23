// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

// libass packs a colour as 0xRRGGBBAA and its last byte is INVERSE alpha: zero
// is opaque and 255 is invisible. Reading it as ordinary alpha draws every
// subtitle at exactly the transparency it should not have, which for the common
// fully-opaque case means drawing nothing at all.
public fun assArgbOf(libassColour: Int): Int {
	val red: Int = (libassColour ushr RED_BYTE) and BYTE_MASK
	val green: Int = (libassColour ushr GREEN_BYTE) and BYTE_MASK
	val blue: Int = (libassColour ushr BLUE_BYTE) and BYTE_MASK
	val alpha: Int = BYTE_MASK - (libassColour and BYTE_MASK)

	return (alpha shl ALPHA_SHIFT) or (red shl RED_SHIFT) or (green shl GREEN_SHIFT) or blue
}

/**
 * Lays libass's glyph runs over each other into one frame of ARGB pixels.
 *
 * libass hands back a run of glyphs at a time — an 8-bit coverage mask, a
 * colour, and a position in frame coordinates — and something has to lay those
 * over each other in order. Doing it per-surface is how two surfaces come to
 * disagree about which glyph is on top; an outline drawn over the glyph it
 * outlines is the visible version of that.
 *
 * The pixels are PREMULTIPLIED. Straight alpha would need a divide per channel
 * per pixel to get back out of the blend, and both toolkits this feeds want
 * premultiplied anyway — Skia converts to it before drawing and an Android
 * ARGB_8888 bitmap already is it. The conversion was being done twice, once
 * here and once by the toolkit, to arrive back where the blend started.
 *
 * Allocating per call. [AssFrameCompositor] is the one to hold when frames
 * arrive in a sequence, which is what a player does; this exists for a caller
 * with a single frame and for tests, where a fresh buffer is the clearer
 * contract.
 */
public fun compositeAssFrame(
	images: List<AssImage>,
	width: Int,
	height: Int,
): IntArray = AssFrameCompositor().composite(images, width, height)

/**
 * The same compositing, across a sequence of frames.
 *
 * Two slots rotate so the compositor never overwrites the frame just returned.
 * On each reuse it clears the rows that held the previous image in that slot.
 * Callers serialize access, including during cancellation or resize.
 */
public class AssFrameCompositor {
	private var buffers: Array<IntArray> = emptyArray()
	private var current: Int = 0
	private var width: Int = 0
	private var height: Int = 0
	private var generation: Int = 0

	// Each buffer holds its own history across rotations.
	private var drawn: Array<AssChangedRows> = emptyArray()

	// Valid until the next render. Includes both cleared and drawn pixels.
	private var changed: AssChangedRows = AssChangedRows.none()
	private val painter = AssBandPainter()

	/**
	 * The pixels, and everything a surface needs to avoid copying all of them.
	 *
	 * One value rather than three properties read after the fact: a caller that
	 * takes the pixels from one frame and the region from the next draws a
	 * subtitle half a frame late, and nothing about three separate properties
	 * says they may not be mixed.
	 */
	public fun render(
		images: List<AssImage>,
		frameWidth: Int,
		frameHeight: Int,
	): AssSurfaceFrame {
		val pixels: IntArray = composite(images, frameWidth, frameHeight)
		return AssSurfaceFrame(pixels, current, generation, changed)
	}

	/**
	 * The same as [render], with the blending spread over [bands] strips.
	 *
	 * Eight by default. Each strip writes disjoint rows in script order.
	 */
	public suspend fun renderParallel(
		images: List<AssImage>,
		frameWidth: Int,
		frameHeight: Int,
		bands: Int = DEFAULT_BANDS,
	): AssSurfaceFrame {
		val pixels: IntArray = compositeParallel(images, frameWidth, frameHeight, bands)
		return AssSurfaceFrame(pixels, current, generation, changed)
	}

	public fun composite(
		images: List<AssImage>,
		frameWidth: Int,
		frameHeight: Int,
	): IntArray {
		val surface = beginFrame(frameWidth, frameHeight)
		val stale = drawn[current]
		painter.paint(surface, images, stale)
		changed.absorb(stale)
		return surface.pixels
	}

	/**
	 * The same frame, composited across [bands] horizontal strips at once.
	 *
	 * Each strip owns disjoint rows and blends the runs in libass order.
	 */
	public suspend fun compositeParallel(
		images: List<AssImage>,
		frameWidth: Int,
		frameHeight: Int,
		bands: Int,
	): IntArray {
		if (bands <= 1) return composite(images, frameWidth, frameHeight)

		val surface = beginFrame(frameWidth, frameHeight)
		val stale = drawn[current]
		var finished = false
		try {
			painter.paintParallel(surface, images, stale, bands)
			finished = true
		} finally {
			// A cancelled strip can leave untracked pixels. Force the next upload to refresh every row.
			if (!finished) {
				surface.pixels.fill(0)
				generation++
			}
		}
		changed.absorb(stale)
		return surface.pixels
	}

	private fun beginFrame(
		frameWidth: Int,
		frameHeight: Int,
	): AssPixelSurface {
		resize(frameWidth.coerceAtLeast(1), frameHeight.coerceAtLeast(1))
		current = (current + 1) % BUFFER_COUNT
		val pixels = buffers[current]
		val stale = drawn[current]
		clear(pixels, stale)

		// Track the previous contents of this slot even when the new frame is empty.
		changed.replaceWith(stale)
		stale.reset()
		return AssPixelSurface(pixels, width, height)
	}

	private fun sized(
		frameWidth: Int,
		frameHeight: Int,
	): Boolean = frameWidth == width && frameHeight == height

	private fun resize(
		frameWidth: Int,
		frameHeight: Int,
	) {
		if (buffers.isNotEmpty() && sized(frameWidth, frameHeight)) return

		width = frameWidth
		height = frameHeight
		// Recreate the dirty rows before publishing the replacement buffers.
		drawn = Array(BUFFER_COUNT) { AssChangedRows.forHeight(frameHeight) }
		changed = AssChangedRows.forHeight(frameHeight)
		current = 0
		buffers = Array(BUFFER_COUNT) { IntArray(frameWidth * frameHeight) }
		// A resize invalidates copies even when the dimensions later return to the same size.
		generation++
	}

	// Clear only the span previously touched on each row.
	private fun clear(
		pixels: IntArray,
		region: AssChangedRows,
	) {
		if (region.isEmpty) return
		for (y in region.top..region.bottom) {
			val left: Int = region.leftAt(y)
			if (left > region.rightAt(y)) continue
			val start: Int = y * width
			pixels.fill(0, start + left, start + region.rightAt(y) + 1)
		}
	}
}

private const val BUFFER_COUNT = 2

// Eight, measured rather than picked. Four left No Game No Life's ending
// missing 32 frames in 4688 at 60fps; eight missed none, and its worst frame
// went from 35.8ms to 10.7ms. A machine with fewer cores than this just runs
// the strips in turn — the work is the same, only the concurrency changes.
private const val DEFAULT_BANDS = 8

private const val RED_BYTE = 24
private const val GREEN_BYTE = 16
private const val BLUE_BYTE = 8

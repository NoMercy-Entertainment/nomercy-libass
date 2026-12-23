// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

internal class AssBandPainter(
	private val dispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
	private val serialPalette = RunPalette()

	fun paint(
		surface: AssPixelSurface,
		images: List<AssImage>,
		written: AssChangedRows,
	) {
		paint(surface, images, Band(written, 0, surface.height - 1, serialPalette))
	}

	suspend fun paintParallel(
		surface: AssPixelSurface,
		images: List<AssImage>,
		written: AssChangedRows,
		bands: Int,
	) {
		val count = minOf(bands, surface.height)
		val rows = (surface.height - 1) / count + 1
		val spans = bandRows(count, surface.height)
		spread(surface, images, Strips(count, rows, spans))
		for (band in spans) written.absorb(band)
	}

	// The caller takes the first strip itself and hands away the rest.
	//
	// A frame ends when its LAST strip does, so every strip that has to be
	// picked up by another thread is one more chance for the frame to wait on a
	// worker the operating system has not scheduled yet. Handing away all eight
	// and idling means the fastest possible frame still costs a dispatch and a
	// wake-up; doing one strip here removes both from the critical path and
	// leaves the caller busy instead of parked.
	private suspend fun spread(
		surface: AssPixelSurface,
		images: List<AssImage>,
		strips: Strips,
	) {
		coroutineScope {
			for (band in 1 until strips.count) {
				val top: Int = band * strips.rows
				val bottom: Int = minOf(top + strips.rows, surface.height) - 1
				if (top > bottom) continue

				launch(dispatcher) {
					paint(surface, images, Band(strips.spans[band], top, bottom, palettes[band]))
				}
			}

			val firstBottom: Int = minOf(strips.rows, surface.height) - 1
			if (firstBottom >= 0) {
				paint(surface, images, Band(strips.spans[0], 0, firstBottom, palettes[0]))
			}
		}
	}

	private fun paint(
		surface: AssPixelSurface,
		images: List<AssImage>,
		band: Band,
	) {
		for (image in images) blit(surface, image, band)
	}

	private var bandSpans: Array<AssChangedRows> = emptyArray()
	private var palettes: Array<RunPalette> = emptyArray()

	private fun bandRows(
		strips: Int,
		frameHeight: Int,
	): Array<AssChangedRows> {
		if (bandSpans.size != strips || bandSpans.firstOrNull()?.capacity != frameHeight) {
			bandSpans = Array(strips) { AssChangedRows.forHeight(frameHeight) }
			palettes = Array(strips) { RunPalette() }
		}
		for (band in bandSpans) band.reset()
		return bandSpans
	}

	private fun blit(
		surface: AssPixelSurface,
		image: AssImage,
		band: Band,
	) {
		if (!image.hasReadableMask()) return

		val colour: Int = assArgbOf(image.colour)
		val tintAlpha: Int = (colour ushr ALPHA_SHIFT) and BYTE_MASK
		if (tintAlpha == 0) return

		val area: Area = clip(surface, image, band) ?: return
		val table: IntArray = band.palette.of(colour, tintAlpha)

		blendRows(surface, image, area, table)
	}

	private fun blendRows(
		surface: AssPixelSurface,
		image: AssImage,
		area: Area,
		table: IntArray,
	) {
		val coverage = image.pixels
		val pixels = surface.pixels
		val left = area.left
		val right = area.right
		for (y in area.top..area.bottom) {
			val sourceRow = (y - image.y) * image.stride - image.x
			val targetRow = y * surface.width
			for (x in left..right) {
				val source = table[coverage[sourceRow + x].toInt() and BYTE_MASK]
				blendPixel(pixels, targetRow + x, source)
			}
			area.written.include(y, left, right)
		}
	}

	private fun blendPixel(
		pixels: IntArray,
		offset: Int,
		source: Int,
	) {
		if (source == 0) return
		val destination = pixels[offset]
		pixels[offset] = if (destination == 0) source else over(source, destination)
	}

	// libass only guarantees the visible bytes of the final row.
	private fun AssImage.hasReadableMask(): Boolean {
		if (height <= 0 || width !in 1..stride) return false
		val bytes = (height - 1).toLong() * stride + width
		return bytes <= pixels.size
	}

	// The part of a run that lands on this band of this surface, or null when
	// none of it does — which is most runs for most bands.
	private fun clip(
		surface: AssPixelSurface,
		image: AssImage,
		band: Band,
	): Area? {
		if (image.x >= surface.width || image.y > band.bottom) return null

		val left: Int = maxOf(image.x, 0)
		val top: Int = maxOf(maxOf(image.y, 0), band.top)
		val right: Int = minOf(image.x.toLong() + image.width, surface.width.toLong()).toInt() - 1
		val bottom: Int = minOf(image.y.toLong() + image.height - 1, band.bottom.toLong()).toInt()

		return if (left > right || top > bottom) null else Area(left, top, right, bottom, band.written)
	}
}

// The buffer being drawn into, and its dimensions.
//
// Together because they are never apart: every one of these was travelling as
// three arguments beside four more describing the band, and a blend function
// with eight parameters is one whose call sites cannot be read.
internal class AssPixelSurface(
	val pixels: IntArray,
	val width: Int,
	val height: Int,
)

// One horizontal strip: the rows it owns, the spans it has written, and the
// colour table it is allowed to refill. The table is per band and never shared
// — two threads refilling one race on the colour it currently holds, and the
// failure is a run drawn in another band's colour with nothing thrown.
private class Band(
	val written: AssChangedRows,
	val top: Int,
	val bottom: Int,
	val palette: RunPalette,
)

// How a frame is divided: how many strips, how many rows each holds, and the
// span set each one writes into.
private class Strips(
	val count: Int,
	val rows: Int,
	val spans: Array<AssChangedRows>,
)

// The rectangle of a run that actually lands on a band, in surface pixels.
private class Area(
	val left: Int,
	val top: Int,
	val right: Int,
	val bottom: Int,
	val written: AssChangedRows,
)

// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import org.junit.Test
import java.nio.ByteOrder
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val DRAWING_COUNT = 30
private const val RESIZED_HEIGHT = 720
private const val RESIZED_WIDTH = 1280
private const val GROUP_END_MS = 2500L
private const val GROUP_SAMPLE_MS = 2240L
private const val LARGER_SCALE = 1.3

class DirectDrawingGroupsTest : DirectSurfaceFixture() {
	@Test
	fun drawingGroupsPreserveLayerOrderAndTheExactHandoffAtBothEdges() {
		val renderer = directTestRenderer(parallelMasks = true)
		val control = directTestRenderer()
		try {
			DrawingGroups(renderer, control).verify()
		} finally {
			renderer.release()
			control.release()
		}
	}

	private fun layeredScript(): String =
		skeletonAss(TEST_SERIF) +
			buildString {
				appendLine(
					"""Dialogue: 3,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,{\an7\pos(40,40)\clip(0,0,1920,1080)}Top""",
				)
				repeat(DRAWING_COUNT) { i ->
					val color = if (i % 2 == 0) "00FF00" else "0000FF"
					appendLine(
						"Dialogue: 2,0:00:02.00,0:00:02.50,Skeleton,,0,0,0,fx," +
							"""{\an7\move($i,10,70,100)\1c&H$color&\alpha&H80&\p1}m 0 0 l 0 100 80 20""",
					)
				}
			}

	private inner class DrawingGroups(
		private val renderer: NativeAssRenderer,
		private val control: NativeAssRenderer,
	) {
		private val candidates = listOf(renderer, control)
		private val actual = IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
		private val expected = IntArray(actual.size)
		private val surface = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true)
		private val reference = DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true)
		private var narrower = false

		private fun compare(
			ms: Long,
			grouped: Boolean,
		) {
			assertTrue(surface.prepare(renderer, ms))
			surface.uploadRegions { x, y, columns, count, buffer ->
				narrower = narrower || columns < SURFACE_WIDTH
				assertTrue(x >= 0 && columns > 0 && x + columns <= SURFACE_WIDTH)
				assertTrue(buffer.remaining() == ((count - 1) * SURFACE_WIDTH + columns) * PIXEL_BYTES)
				val view = buffer.order(ByteOrder.nativeOrder()).asIntBuffer()
				repeat(count) { row ->
					view.position(row * SURFACE_WIDTH)
					view.get(actual, (y + row) * SURFACE_WIDTH + x, columns)
				}
			}
			reference.drawRows(control, ms, expected, SURFACE_WIDTH)
			assertTrue(renderer.lastGrouped == grouped)
			assertTrue(actual.contentEquals(expected), "Changed pixels at $ms")
		}

		fun verify() {
			loadCandidates(candidates, layeredScript())
			compare(TWO_SECONDS_MS - 1, false)
			compare(TWO_SECONDS_MS, true)
			compare(GROUP_END_MS - 1, true)
			compare(GROUP_END_MS, false)
			compare(GROUP_SAMPLE_MS, true)
			val face = serifBytes()
			for (r in candidates) r.addFont(TEST_SERIF, face)
			compare(GROUP_SAMPLE_MS, true)
			for (r in candidates) {
				r.fontScale(LARGER_SCALE)
				r.storageSize(RESIZED_WIDTH, RESIZED_HEIGHT)
			}
			compare(GROUP_SAMPLE_MS, true)
			for (r in candidates) r.loadTrack(skeletonAss())
			compare(GROUP_SAMPLE_MS, false)
			compare(END_MS, false)
			assertFalse(actual.any { it != 0 })
			assertTrue(narrower)
		}
	}
}

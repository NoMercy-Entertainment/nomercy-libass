// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import android.util.Log
import org.junit.Test
import tv.nomercy.player.video.subtitles.AssImage
import tv.nomercy.player.video.subtitles.AssRenderer
import java.util.zip.CRC32
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val PASSES = 3
private const val FRAMES = 48
private const val STEP_MS = 42L
private const val SIGN_COUNT = 20
private const val LAYERS_PER_SIGN = 3
private const val COLUMNS = 4
private const val LEFT = 170
private const val TOP = 180
private const val COLUMN_WIDTH = 440
private const val ROW_HEIGHT = 185
private const val TRAVEL = 160
private const val NANOS_PER_MICRO = 1000
private const val P95 = 95
private const val PERCENT = 100

// Keep the fixture local. Measure only render(), including the native image
// transfer. The pixel checksum and the timing summary are outside that window.
class DenseSignRenderTest {
	@Test
	fun animatedLayersSurviveRepeatedCuts() {
		val renderer = platformRenderer()
		try {
			renderer.frameSize(SURFACE_WIDTH, SURFACE_HEIGHT)
			renderer.loadTrack(signs())
			val durations = mutableListOf<Long>()
			val checksums = List(PASSES) { pass -> replay(renderer, if (pass == 0) null else durations) }
			assertEquals(1, checksums.distinct().size, "Visible pixels or placement changed on replay")
			durations.sort()
			Log.i(
				"AssDenseSign",
				"frames=${durations.size} crc=${checksums.first()} medianUs=${durations[durations.size / 2] / NANOS_PER_MICRO} " +
					"p95Us=${durations[(durations.size * P95 - 1) / PERCENT] / NANOS_PER_MICRO}",
			)
		} finally {
			renderer.release()
		}
	}

	private fun replay(
		renderer: AssRenderer,
		durations: MutableList<Long>?,
	): Long {
		val crc = CRC32()
		repeat(FRAMES) { index ->
			val start = System.nanoTime()
			val frame = renderer.render(CUE_START_MS + index * STEP_MS)
			val elapsed = System.nanoTime() - start
			durations?.add(elapsed)
			val images = assertNotNull(frame).images
			assertTrue(images.size >= SIGN_COUNT * LAYERS_PER_SIGN, "Expected 20 signs with shadow, outline and fill")
			for (image in images) crc.record(image)
		}
		val clear = assertNotNull(renderer.render(END_MS))
		assertTrue(clear.changed && clear.images.isEmpty())
		return crc.value
	}

	private fun CRC32.record(image: AssImage) {
		for (value in intArrayOf(image.x, image.y, image.width, image.height, image.colour)) {
			repeat(Int.SIZE_BYTES) { update(value ushr (Byte.SIZE_BITS * it)) }
		}
		repeat(image.height) { y -> update(image.pixels, y * image.stride, image.width) }
	}

	private fun signs(): String =
		buildString {
			append(skeletonAss().substringBefore("Dialogue:"))
			repeat(SIGN_COUNT) { index ->
				val x = LEFT + index % COLUMNS * COLUMN_WIDTH
				val y = TOP + index / COLUMNS * ROW_HEIGHT
				append("Dialogue: $index,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,")
				appendLine("""{\move($x,$y,${x + TRAVEL},$y)\bord3\shad2\fs52}Sign $index""")
			}
		}
}

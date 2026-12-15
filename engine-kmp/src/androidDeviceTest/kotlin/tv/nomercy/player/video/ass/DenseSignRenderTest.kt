// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test
import java.util.zip.CRC32
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

// Keep the fixture local. Measure only render(), including the native image
// transfer. The pixel checksum and the timing summary are outside that window.
class DenseSignRenderTest {
    @Test
    fun animatedLayersSurviveRepeatedCuts() {
        val context = AssPlatformContext(InstrumentationRegistry.getInstrumentation().targetContext)
        val renderer = assertNotNull(AssRenderers.create(context))
        try {
            renderer.frameSize(1920, 1080)
            renderer.loadTrack(signs())
            val durations = mutableListOf<Long>()
            val checksums = List(3) { pass ->
                val crc = CRC32()
                repeat(48) { index ->
                    val start = System.nanoTime()
                    val frame = renderer.render(1000L + index * 42)
                    val elapsed = System.nanoTime() - start
                    if (pass > 0) durations += elapsed
                    val images = assertNotNull(frame).images
                    assertTrue(images.size >= 60, "Expected 20 signs with shadow, outline and fill")
                    for (image in images) {
                        for (value in intArrayOf(image.x, image.y, image.width, image.height, image.colour)) {
                            repeat(4) { crc.update(value ushr (8 * it)) }
                        }
                        repeat(image.height) { y -> crc.update(image.pixels, y * image.stride, image.width) }
                    }
                }
                val clear = assertNotNull(renderer.render(5000L))
                assertTrue(clear.changed && clear.images.isEmpty())
                crc.value
            }
            assertEquals(1, checksums.distinct().size, "Visible pixels or placement changed on replay")
            durations.sort()
            Log.i(
                "AssDenseSign",
                "frames=${durations.size} crc=${checksums.first()} medianUs=${durations[durations.size / 2] / 1000} " +
                    "p95Us=${durations[(durations.size * 95 - 1) / 100] / 1000}",
            )
        } finally {
            renderer.release()
        }
    }

    private fun signs(): String = buildString {
        append(skeletonAss().substringBefore("Dialogue:"))
        repeat(20) { index ->
            val x = 170 + index % 4 * 440
            val y = 180 + index / 4 * 185
            append("Dialogue: $index,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,")
            appendLine("""{\move($x,$y,${x + 160},$y)\bord3\shad2\fs52}Sign $index""")
        }
    }
}

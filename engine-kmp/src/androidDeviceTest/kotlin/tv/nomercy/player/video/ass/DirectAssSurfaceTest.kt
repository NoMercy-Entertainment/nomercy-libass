// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeTrue
import org.junit.Test
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import java.nio.ByteOrder
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.test.assertFalse

class DirectAssSurfaceTest {
    @Test
    fun exactColoursOverlapsSeeksAndClear() {
        assumeTrue(DirectAssSurface.available)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val renderer = assertNotNull(AssRenderers.create(AssPlatformContext(context)))
        try {
            val width = 639
            val height = 359
            renderer.frameSize(width, height)
            renderer.storageSize(width, height)
            renderer.loadTrack(skeletonAss().replace("Hello from libass",
                """{\c&H1188FF&\3c&H12EF34&\bord4\alpha&H3A&\move(20,280,1700,920)}Colour""") +
                """Dialogue: 1,0:00:02.00,0:00:03.00,Skeleton,,0,0,0,,{\c&HFA1234&\alpha&H64&\pos(600,500)}Overlap""")
            val first = DirectAssSurface(width, height)
            val second = DirectAssSurface(width, height)
            val actual = IntArray(width * height) { -1 }
            val compositor = AssFrameCompositor()
            fun upload() {
                first.upload { y, count, buffer ->
                    buffer.order(ByteOrder.nativeOrder()).asIntBuffer().get(actual, y * width, count * width)
                }
            }
            for (ms in listOf(0L, 1000L, 2500L, 4321L, 5000L, 2010L, 1300L)) {
                assertTrue(first.prepare(renderer, 1750))
                assertTrue(second.prepare(renderer, ms))
                assertTrue(first.prepare(renderer, ms))
                upload()
                val frame = assertNotNull(renderer.render(ms))
                val expected = compositor.composite(frame.images.map { run ->
                    val c = run.colour
                    run.copy(colour = (c and 0x00ff00ff) or ((c ushr 16) and 0xff00) or ((c and 0xff00) shl 16))
                }, width, height)
                assertTrue(expected.contentEquals(actual), "RGBA mismatch at $ms")
                assertTrue(first.visible == (ms in 1000L until 5000L))
            }
            assertTrue(first.prepare(null, 1300))
            upload()
            assertFalse(first.visible)
            assertTrue(actual.all { it == 0 })
            assertTrue(first.prepare(renderer, 1300))
            upload()
            assertTrue(actual.any { it != 0 })
            renderer.loadTrack("")
            assertTrue(first.prepare(renderer, 1300))
            upload()
            assertTrue(actual.all { it == 0 })
        } finally {
            renderer.release()
        }
    }
}

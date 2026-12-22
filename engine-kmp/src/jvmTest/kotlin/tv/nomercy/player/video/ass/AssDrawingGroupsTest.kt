// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import com.sun.jna.Native
import com.sun.jna.Pointer
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AssDrawingGroupsTest {
    private val lines = List(30) { i ->
        """Dialogue: 2,0:00:02.00,0:00:02.50,Skeleton,,0,0,0,fx,{\blur2.4\an8\move($i,-68.00,77.37,40)\p1}m 0 0 l 0 100 80 20"""
    }
    private val above = """Dialogue: 3,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,{\clip(0,0,1920,1080)}Top"""
    private val script = skeletonAss() + above + "\n" + lines.joinToString("\n")

    @Test
    fun onlySplitsACompleteOrderedLayer() {
        val plan = assertNotNull(AssDrawingGroups.index(script.encodeToByteArray()))
        assertFalse(plan.contains(1999))
        assertTrue(plan.contains(2000))
        assertTrue(plan.contains(2499))
        assertFalse(plan.contains(2500))
        val parts = plan.scripts.map { it.decodeToString().lines().filter { s -> s.startsWith("Dialogue:") } }
        assertEquals(listOf(7, 12, 13), parts.map { it.size })
        assertEquals(lines, parts.flatten().filter { it.startsWith("Dialogue: 2,") })
        assertTrue(parts.first().first().endsWith("Hello from libass"))
        assertTrue(above in parts.last())
    }

    @Test
    fun unsafeAndSparseGroupsKeepTheOriginalTrack() {
        for (text in listOf(
            script.replaceFirst("\\move", "\\pos"),
            script + "\n" + above.replace("Dialogue: 3,", "Dialogue: 2,"),
            script + "\n[Fonts]\nfontname: embedded_0.ttf",
            script.replace("\\an8", "\\t(\\blur4)"),
            script.replace("02.50", "04.00"),
            skeletonAss() + lines.take(23).joinToString("\n"),
        )) {
            assertNull(AssDrawingGroups.index(text.encodeToByteArray()))
        }
    }

    private class Faults(lib: LibAss) : LibAss by lib {
        val starts = AtomicInteger()
        val finished = AtomicInteger()
        var failAt = -1
        var throwOnWorker = false
        private val native = lib

        override fun ass_renderer_init(library: Pointer): Pointer? =
            if (starts.incrementAndGet() == failAt) null else native.ass_renderer_init(library)

        override fun ass_renderer_done(renderer: Pointer) {
            finished.incrementAndGet()
            native.ass_renderer_done(renderer)
        }

        override fun ass_render_frame(renderer: Pointer, track: Pointer, now: Long, detectChange: IntArray?): Pointer? {
            if (throwOnWorker && detectChange == null) error("test failure")
            return native.ass_render_frame(renderer, track, now, detectChange)
        }
    }

    @Test
    fun partialSetupOrFailureNeverPublishesPartialMasks() {
        if (!LibassRequirement.isRequired() && AssRenderers.whyUnavailable() != null) return
        for (failure in listOf(3, -1)) {
            val lib = Faults(Native.load("nomercy_ass", LibAss::class.java))
            lib.failAt = failure
            lib.throwOnWorker = failure == -1
            val renderer = NativeAssRenderer(lib, assertNotNull(lib.ass_library_init()), 1000, 8, true)
            try {
                renderer.frameSize(1920, 1080)
                renderer.loadTrack(script)
                val cache = DirectMaskBudget(1920, 1080, true, true)
                var pictures = 0
                assertTrue(renderer.drawDirect(Any(), 2010L, cache, { error("partial result") }) {
                    assertTrue(it != 0L)
                    pictures++
                })
                assertEquals(1, pictures)
                assertEquals(if (failure == 3) 3 else 4, lib.starts.get())
            } finally {
                renderer.release()
            }
            assertEquals(lib.starts.get() - if (failure == 3) 1 else 0, lib.finished.get())
        }
    }
}

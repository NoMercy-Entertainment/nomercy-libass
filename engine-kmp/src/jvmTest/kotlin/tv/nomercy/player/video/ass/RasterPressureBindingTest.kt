// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import java.lang.reflect.Proxy
import kotlin.test.Test

class RasterPressureBindingTest {
    @Test
    fun retainOnlyDuringContinuousAnimation() {
        var clock = 0L
        val handle = Pointer.createConstant(1L)
        val limits = mutableListOf<Int>()
        val renders = mutableListOf<Pair<Long, Int>>()
        val lib = Proxy.newProxyInstance(LibAss::class.java.classLoader, arrayOf(LibAss::class.java)) { _, method, args ->
            when (method.name) {
                "ass_renderer_init", "ass_read_memory" -> handle
                "ass_set_cache_limits" -> {
                    limits.add(args[2] as Int)
                    null
                }
                "ass_render_frame" -> {
                    val pts = args[2] as Long
                    renders.add(pts to limits.last())
                    if (pts in 58_600L..58_683L) clock += 25_000_000L
                    if (pts in 58_600L..61_832L) (args[3] as IntArray)[0] = 1
                    null
                }
                else -> null
            }
        } as LibAss
        val renderer = NativeAssRenderer(lib, handle, 1000, 8, nanoTime = { clock })
        try {
            renderer.frameSize(1920, 1080)
            renderer.loadTrack(
                "[Script Info]\nPlayResX: 1920\nPlayResY: 1080\n[Events]\n" +
                    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
                    "Dialogue: 0,0:00:00.00,0:02:00.00,Default,,0,0,0,,{\\move(1,2,12,25)}Test\n"
            )
            val owner = Any()
            val budget = DirectMaskBudget(1920, 1080, spareTexture = false, allowMotionCache = true)
            val queue = MaskReadAhead(1024)
            fun draw(ms: Long, repaint: Boolean = false) {
                var replaced = false
                check(renderer.drawDirect(owner, ms, budget, null, queue, repaint) { replaced = true })
                if (repaint) check(replaced) { "A replay must force fresh pixels" }
            }
            draw(58_558)
            draw(58_600)
            draw(58_641)
            draw(58_683)
            check(limits == listOf(8, 24))
            // Complete several exact masks before the first normal draw. This
            // spans more than the 100 ms continuity threshold for direct draws.
            for (ms in listOf(58_725L, 58_766L, 58_808L)) {
                check(renderer.copyAhead(owner, ms, queue.change) { 1 } == 1)
                renderer.maskReplayed(owner, ms, queue.change[0] != 0)
            }
            draw(58_850, repaint = true)
            check(renders.last() == (58_850L to 24)) { "Peak lost after replay: $renders" }
            for (i in 1L..70L) {
                val ms = 58_850 + 42 * i
                check(renderer.copyAhead(owner, ms, queue.change) { 1 } == 1) { "Lost active opening at $ms" }
                renderer.maskReplayed(owner, ms, queue.change[0] != 0)
            }
            draw(61_832, repaint = true)
            check(renders.last() == (61_832L to 24))
            draw(65_000)
            check(renders.last() == (65_000L to 8))
            check(limits == listOf(8, 24, 8))
        } finally {
            renderer.release()
        }
    }
}

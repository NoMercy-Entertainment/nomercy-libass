// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Test
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import java.io.File
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

// ep-profile.py supplies the track and exact presentation times on demand.
// The normal test suite exercises the same path with an in-memory cue.
class EpisodeProfileTest {
    @Test
    fun replay() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val token = InstrumentationRegistry.getArguments().getString("episodeRun")
        val dir = token?.let {
            require(it.matches(Regex("episode-[a-f0-9]{16}")))
            File(ctx.filesDir, it)
        }
        val renderer = assertNotNull(AssRenderers.create(AssPlatformContext(ctx)))
        try {
            dir?.resolve("fonts.txt")?.forEachLine { name ->
                require(name == File(name).name)
                renderer.addFont(name, dir.resolve(name).readBytes())
            }
            renderer.frameSize(1920, 1080)
            renderer.storageSize(1920, 1080)
            renderer.loadTrack(dir?.resolve("track.ass")?.readText() ?: skeletonAss())
            assertTrue(renderer.hasTrack())
            val times = dir?.resolve("times.txt")?.readLines()?.map { it.toLong() }
                ?: listOf(1000L, 1042L, 5000L)
            val compositor = AssFrameCompositor()
            val stamped = InstrumentationRegistry.getArguments().getString("counter") == "true"
            val rows = StringBuilder("time_ms,images,changed,render_ns,blend_ns,pixel_hash,stamp\n")
            var visible = false
            var stamp = -1
            runBlocking {
                for ((index, time) in times.withIndex()) {
                    val begin = System.nanoTime()
                    val frame = assertNotNull(renderer.render(time))
                    val copied = System.nanoTime()
                    val pixels = if (frame.changed) {
                        compositor.renderParallel(frame.images, 1920, 1080).pixels
                    } else {
                        null
                    }
                    val end = System.nanoTime()
                    // Sample outside both timing windows. The compositor recycles its buffers.
                    val hash = if (index % 24 == 0 && pixels != null) pixels.contentHashCode() else ""
                    if (stamped && pixels != null) stamp = readStamp(pixels)
                    rows.append("$time,${frame.images.size},${frame.changed},")
                    rows.appendLine("${copied - begin},${end - copied},$hash,$stamp")
                    if (frame.images.isNotEmpty()) visible = true
                    if (dir == null && time == 5000L) assertTrue(assertNotNull(pixels).all { it == 0 })
                }
            }
            assertTrue(visible, "No images in the sampled intervals")
            dir?.resolve("profile.csv")?.writeText(rows.toString())
        } finally {
            renderer.release()
        }
    }

    // Centre of each 48px binary square from conformance/tools/frame-counter/epcommon.py.
    // Reject transparent pixels and ambiguous colours instead of reading them as zero.
    private fun readStamp(pixels: IntArray): Int {
        var stamp = 0
        repeat(16) { bit ->
            val argb = pixels[(195 + 24) * 1920 + 1122 + 24 + bit * 48]
            val digit = when (argb) {
                0xff000000.toInt() -> 0
                0xffffffff.toInt() -> 1
                else -> return -1
            }
            stamp = stamp * 2 + digit
        }
        return stamp
    }
}

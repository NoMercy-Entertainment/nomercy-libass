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
import tv.nomercy.player.video.subtitles.AssRenderer
import java.io.File
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val PACKED = "compare-packed"
private const val SECOND_FRAME_MS = 1042L
private const val HASH_INTERVAL = 24
private const val COUNTER_BITS = 16
private const val COUNTER_LEFT = 1122
private const val COUNTER_TOP = 195
private const val SQUARE = 48
private const val OPAQUE_BLACK = 0xff000000.toInt()
private const val OPAQUE_WHITE = 0xffffffff.toInt()

// ep-profile.py supplies the track and exact presentation times on demand.
// The normal test suite exercises the same path with an in-memory cue.
class EpisodeProfileTest {
	@Test
	fun replay() {
		val args = InstrumentationRegistry.getArguments()
		val dir = episodeDirectory(args.getString("episodeRun"))
		val mode = args.getString("surface") ?: "default"
		val renderer = if (mode == PACKED) directTestRenderer() else platformRenderer()
		var reference: AssRenderer? = null
		try {
			// A reference render on the speculative renderer would itself
			// invalidate its read-ahead queue. Use a separate libass track.
			if (mode == PACKED) reference = platformRenderer()
			for (target in listOfNotNull(renderer, reference)) target.loadEpisode(dir)
			val times =
				dir?.resolve("times.txt")?.readLines()?.map { it.toLong() }
					?: listOf(CUE_START_MS, SECOND_FRAME_MS, END_MS)
			val profile = Profile(renderer, reference, mode, args.getString("counter") == "true")
			runBlocking {
				for ((index, time) in times.withIndex()) profile.sample(index, time, dir == null)
			}
			assertTrue(profile.visible, "No images in the sampled intervals")
			dir?.resolve("profile.csv")?.writeText(profile.rows.toString())
		} finally {
			try {
				reference?.release()
			} finally {
				renderer.release()
			}
		}
	}

	private fun episodeDirectory(token: String?): File? {
		if (token == null) return null
		require(token.matches(Regex("episode-[a-f0-9]{16}")))
		return File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, token)
	}

	private fun AssRenderer.loadEpisode(dir: File?) {
		dir?.resolve("fonts.txt")?.forEachLine { name ->
			require(name == File(name).name)
			addFont(name, dir.resolve(name).readBytes())
		}
		frameSize(SURFACE_WIDTH, SURFACE_HEIGHT)
		storageSize(SURFACE_WIDTH, SURFACE_HEIGHT)
		loadTrack(dir?.resolve("track.ass")?.readText() ?: skeletonAss())
		assertTrue(hasTrack())
	}
}

private class Profile(
	private val renderer: AssRenderer,
	private val reference: AssRenderer?,
	private val mode: String,
	private val stamped: Boolean,
) {
	private val compositor = AssFrameCompositor()
	private val packed = mode == PACKED
	private val direct =
		when (mode) {
			"default" -> null
			PACKED -> DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT, true, true).apply { enableReadAhead() }
			"compare", "direct" -> DirectAssSurface(SURFACE_WIDTH, SURFACE_HEIGHT)
			else -> error("Unknown surface mode")
		}
	private val actual = if (direct == null) null else IntArray(SURFACE_WIDTH * SURFACE_HEIGHT)
	private var stamp = -1
	var visible = false
		private set
	val rows = StringBuilder("time_ms,images,changed,render_ns,blend_ns,pixel_hash,stamp")

	init {
		rows.appendLine(
			if (packed) ",verified_pixels,replayed,uploads,upload_pixels,plan_ns,staged_pixels,draw_copy_pixels" else "",
		)
	}

	suspend fun sample(
		index: Int,
		time: Long,
		fixture: Boolean,
	) {
		if (direct != null && actual != null) {
			sampleSurface(direct, actual, time)
		} else {
			sampleCompositor(index, time, fixture)
		}
	}

	private fun sampleSurface(
		surface: DirectAssSurface,
		pixels: IntArray,
		time: Long,
	) {
		val begin = System.nanoTime()
		assertTrue(surface.prepare(renderer, time))
		val end = System.nanoTime()
		var uploads = 0
		var uploadPixels = 0
		var planNs = 0L
		val uploaded =
			if (packed) {
				val start = System.nanoTime()
				surface.preparePackedUpload()
				planNs = System.nanoTime() - start
				surface.uploadPacked { x, y, columns, count, buffer ->
					PackedRegion(x, y, columns, count).copyInto(pixels, buffer)
					uploads++
					uploadPixels += columns * count
				}
				uploads > 0
			} else {
				surface.readRows(pixels, SURFACE_WIDTH)
			}
		if (packed || mode == "compare") {
			val expected = compositor.referencePixels(reference ?: renderer, time, SURFACE_WIDTH, SURFACE_HEIGHT)
			assertTrue(expected.contentEquals(pixels), "RGBA mismatch at $time ms")
		}
		if (surface.visible) visible = true
		if (stamped) stamp = readStamp(pixels)
		rows.append("$time,-1,$uploaded,${end - begin},0,,$stamp")
		if (packed) {
			rows.append(",${pixels.size},${surface.replayed},$uploads,$uploadPixels,$planNs")
			rows.append(",${surface.stagedPixels},${surface.drawCopyPixels}")
		}
		rows.appendLine()
		if (packed) surface.cachePreview(time)?.invoke()
	}

	private suspend fun sampleCompositor(
		index: Int,
		time: Long,
		fixture: Boolean,
	) {
		val begin = System.nanoTime()
		val frame = assertNotNull(renderer.render(time))
		val copied = System.nanoTime()
		val pixels =
			if (frame.changed) {
				compositor.renderParallel(frame.images, SURFACE_WIDTH, SURFACE_HEIGHT).pixels
			} else {
				null
			}
		val end = System.nanoTime()
		// Sample outside both timing windows. The compositor recycles its buffers.
		val hash = if (index % HASH_INTERVAL == 0 && pixels != null) pixels.contentHashCode() else ""
		if (stamped && pixels != null) stamp = readStamp(pixels)
		rows.append("$time,${frame.images.size},${frame.changed},")
		rows.appendLine("${copied - begin},${end - copied},$hash,$stamp")
		if (frame.images.isNotEmpty()) visible = true
		if (fixture && time == END_MS) assertTrue(assertNotNull(pixels).all { it == 0 })
	}

	// Centre of each 48px binary square from conformance/tools/frame-counter/epcommon.py.
	// Reject transparent pixels and ambiguous colours instead of reading them as zero.
	private fun readStamp(pixels: IntArray): Int {
		var stamp = 0
		repeat(COUNTER_BITS) { bit ->
			val row = COUNTER_TOP + SQUARE / 2
			val column = COUNTER_LEFT + SQUARE / 2 + bit * SQUARE
			val argb = pixels[row * SURFACE_WIDTH + column]
			val digit =
				when (argb) {
					OPAQUE_BLACK -> 0
					OPAQUE_WHITE -> 1
					else -> return -1
				}
			stamp = stamp * 2 + digit
		}
		return stamp
	}
}

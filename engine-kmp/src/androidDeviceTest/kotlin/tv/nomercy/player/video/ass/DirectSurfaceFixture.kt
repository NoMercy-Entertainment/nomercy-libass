// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeTrue
import org.junit.Before
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

internal const val SURFACE_WIDTH = 1920
internal const val SURFACE_HEIGHT = 1080
internal const val SMALL_WIDTH = 320
internal const val SMALL_HEIGHT = 180
internal const val PREVIEW_WIDTH = 640
internal const val PREVIEW_HEIGHT = 360
internal const val CUE_START_MS = 1000L
internal const val TWO_SECONDS_MS = 2000L
internal const val THREE_SECONDS_MS = 3000L
internal const val END_MS = 5000L
internal const val VISIBLE_MS = 1100L
internal const val TWO_AND_HALF_SECONDS_MS = 2500L
internal const val PIXEL_BYTES = 4
internal const val QUARTER_MIB = 256 * 1024
internal const val MIB = 1024 * 1024
internal const val FRAME_INTERVAL_NUMERATOR = 1001L
internal const val FRAME_INTERVAL_DENOMINATOR = 24
internal const val MICROS_PER_MILLI = 1000L
internal const val TEST_SERIF = "DejaVu Serif"

abstract class DirectSurfaceFixture {
	@Before
	fun requireSurface() {
		assumeTrue(DirectAssSurface.available)
	}

	protected fun serifBytes(): ByteArray =
		assertNotNull(javaClass.getResourceAsStream("/tv/nomercy/player/video/ass/TestFaceSerif.ttf"))
			.use { it.readBytes() }
}

internal fun platformRenderer(): AssRenderer {
	val context = InstrumentationRegistry.getInstrumentation().targetContext
	return assertNotNull(AssRenderers.create(AssPlatformContext(context)))
}

internal fun AssRenderer.configureFrame(
	width: Int,
	height: Int,
) {
	frameSize(width, height)
	storageSize(width, height)
}

internal fun AssRenderer.configureStorageFirst() {
	storageSize(SURFACE_WIDTH, SURFACE_HEIGHT)
	frameSize(SURFACE_WIDTH, SURFACE_HEIGHT)
}

internal fun loadCandidates(
	renderers: List<NativeAssRenderer>,
	script: String,
) {
	for (renderer in renderers) {
		renderer.configureStorageFirst()
		renderer.loadTrack(script)
	}
}

internal fun DirectAssSurface.drawRows(
	renderer: AssRenderer,
	ms: Long,
	out: IntArray,
	width: Int,
): IntArray {
	assertTrue(prepare(renderer, ms))
	readRows(out, width)
	return out
}

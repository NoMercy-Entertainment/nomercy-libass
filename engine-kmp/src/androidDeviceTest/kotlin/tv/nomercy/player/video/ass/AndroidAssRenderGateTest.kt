// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test
import tv.nomercy.player.video.subtitles.AssImage
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

// Exercise the Android binding with the instrumented application's context.
class AndroidAssRenderGateTest {
	private fun renderer(): AssRenderer {
		val context = AssPlatformContext(InstrumentationRegistry.getInstrumentation().targetContext)
		return assertNotNull(
			AssRenderers.create(context),
			"no renderer on a platform that reports itself available: ${AssRenderers.whyUnavailable()}",
		)
	}

	@Test
	fun oneCueRasterizesVisiblePixelsAtItsOwnTimestamp() = renderer().verifyVisibleCue()

	@Test
	fun nothingIsDrawnBeforeTheCueStarts() = renderer().verifyBeforeCue()

	@Test
	fun cueClearsAtItsEndAndReturnsAfterSeekingBack() = renderer().verifyCueBoundary()

	@Test
	fun theImagesCarryCoverageAndAPosition() = renderer().verifyImageLayout()

	@Test
	fun aReleasedRendererDrawsNothingRatherThanCrashing() = renderer().verifyReleased()

	@Test
	fun theCuesFontNameChangesWhatIsDrawn() {
		verifyAttachedFaces(::renderer)
		// Unattached names resolve to the one bundled fallback on every device.
		assertEquals(draw(null, "Droid Sans Mono"), draw(null, SKELETON_FONT))
	}

	@Test
	fun theNameGivenToAddFontIsNotWhatACueMatchesOn() {
		// The finding that cost this gate two runs, kept as a test so it cannot
		// be un-learned. libass matches a style's Fontname against the family
		// recorded inside the font file; the name passed to addFont is only a
		// label for the embedded blob. Attaching a real font under an invented
		// name therefore resolves nothing, which is exactly why the app carries
		// a TTF name parser instead of trusting the manifest's filename.
		val realFont = testFace("TestFaceSerif.ttf")

		val underAnInventedName: List<AssImage> = draw(attach = realFont, font = SKELETON_FONT)
		val notAttachedAtAll: List<AssImage> = draw(attach = null, font = SKELETON_FONT)

		assertEquals(
			notAttachedAtAll,
			underAnInventedName,
			"attaching under an invented name resolved it: the alias matters after all, and " +
				"the font pipeline can stop parsing TTF name tables",
		)
	}

	private fun draw(
		attach: ByteArray?,
		font: String,
	): List<AssImage> {
		val renderer: AssRenderer = renderer()
		try {
			attach?.let { renderer.addFont(font, it) }
			renderer.frameSize(GATE_WIDTH, GATE_HEIGHT)
			renderer.loadTrack(skeletonAss(font))
			return renderer.render(INSIDE_CUE_MILLIS)?.images.orEmpty()
		} finally {
			renderer.release()
		}
	}
}

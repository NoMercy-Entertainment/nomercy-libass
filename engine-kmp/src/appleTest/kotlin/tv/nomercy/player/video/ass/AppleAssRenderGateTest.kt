// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.test.Test
import kotlin.test.assertNotNull

// Exercise the cinterop binding against the shared renderer assertions.
class AppleAssRenderGateTest {
	private fun renderer(): AssRenderer =
		assertNotNull(
			AssRenderers.create(AssPlatformContext()),
			"libass is linked in on Apple and still refused to start: ${AssRenderers.whyUnavailable()}",
		)

	@Test
	fun nativeBindingRendersAndResetsTheFontLibrary() = renderer().verifyNativeBindings()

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
}

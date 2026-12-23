// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import kotlin.test.Test
import kotlin.test.assertNotNull

// LibassRequirement fails on hosts where the native library is mandatory.
class JvmAssRenderGateTest {
	@Test
	fun oneCueRasterizesVisiblePixelsAtItsOwnTimestamp() {
		LibassRequirement.rendererOrSkip()?.verifyVisibleCue()
	}

	@Test
	fun nothingIsDrawnBeforeTheCueStarts() {
		LibassRequirement.rendererOrSkip()?.verifyBeforeCue()
	}

	@Test
	fun cueClearsAtItsEndAndReturnsAfterSeekingBack() {
		LibassRequirement.rendererOrSkip()?.verifyCueBoundary()
	}

	@Test
	fun theImagesCarryCoverageAndAPosition() {
		LibassRequirement.rendererOrSkip()?.verifyImageLayout()
	}

	@Test
	fun aReleasedRendererDrawsNothingRatherThanCrashing() {
		LibassRequirement.rendererOrSkip()?.verifyReleased()
	}

	@Test
	fun theCuesFontNameChangesWhatIsDrawn() {
		verifyAttachedFaces { assertNotNull(LibassRequirement.rendererOrSkip()) }
	}
}

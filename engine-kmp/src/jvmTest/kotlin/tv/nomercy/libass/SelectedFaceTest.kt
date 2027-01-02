// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

// A second line on screen in another family, as a decorative effect layer is.
private const val EFFECT_LINE =
	"Dialogue: 1,0:00:01.00,0:00:05.00,Skeleton,,0,0,0,,{\\an8\\fn$SANS_FAMILY}Effect\n"

class SelectedFaceTest {
	@Test
	fun dialogueKeepsItsOwnFaceBesideAnEffectLine() {
		val lib = recordingBinding() ?: return
		runTest {
			val native = lib.createRenderer()
			val engine = LibassEngine(native) { _, _ -> error("Unexpected fetch") }
			try {
				native.frameSize(1280, 720)
				engine.loadTrack(TrackInput("mixed", TrackSource.Text(skeletonAss(SERIF_FAMILY) + EFFECT_LINE)))
				engine.addFontLate("DejaVuSans.ttf", testFaceBytes(SANS_FACE))
				engine.addFontLate("DejaVuSerif.ttf", testFaceBytes(SERIF_FACE))
				assertNotNull(native.render(INSIDE_CUE_MILLIS))

				val faces = engine.stats().selectedFaces
				val dialogue = faces.filter { it.family == SERIF_FAMILY }
				val effect = faces.filter { it.family == SANS_FAMILY }

				assertTrue(dialogue.isNotEmpty() && dialogue.all { "Serif" in it.face }, faces.toString())
				assertTrue(effect.isNotEmpty() && effect.none { "Serif" in it.face }, faces.toString())
			} finally {
				engine.close()
			}
		}
	}
}

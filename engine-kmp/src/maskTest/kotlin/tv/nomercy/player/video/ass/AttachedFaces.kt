// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

internal fun testFace(name: String): ByteArray =
	assertNotNull(
		AssRenderer::class.java.getResourceAsStream("/tv/nomercy/player/video/ass/$name"),
	).use { it.readBytes() }

internal fun verifyAttachedFaces(create: () -> AssRenderer) {
	val faces = mapOf("DejaVu Sans" to testFace("TestFaceSans.ttf"), "DejaVu Serif" to testFace("TestFaceSerif.ttf"))
	val images =
		faces.keys.map { font ->
			val renderer = create()
			try {
				faces.forEach { (name, data) -> renderer.addFont(name, data) }
				renderer.frameSize(1920, 1080)
				renderer.loadTrack(skeletonAss(font))
				assertNotNull(renderer.render(INSIDE_CUE_MILLIS)).images.also { assertTrue(it.isNotEmpty()) }
			} finally {
				renderer.release()
			}
		}
	assertTrue(images.first() != images.last(), "different attached faces produced identical masks")
}

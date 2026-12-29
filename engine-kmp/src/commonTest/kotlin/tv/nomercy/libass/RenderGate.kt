// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.libass.AssRenderer
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

internal const val GATE_WIDTH = 1920
internal const val GATE_HEIGHT = 1080

internal const val CUE_START_MS = 1_000L
private const val CUE_END_MS = 5_000L

private fun AssRenderer.withCue(check: AssRenderer.() -> Unit) {
	try {
		frameSize(GATE_WIDTH, GATE_HEIGHT)
		loadTrack(skeletonAss())
		check()
	} finally {
		release()
	}
}

internal fun AssRenderer.verifyVisibleCue() =
	withCue {
		val frame = assertNotNull(render(INSIDE_CUE_MILLIS), "libass drew nothing inside the cue's own time range")
		assertTrue(frame.images.isNotEmpty(), "the frame carried no images")
		assertTrue(
			frame.images.any { image -> image.pixels.any { it.toInt() != 0 } },
			"every image was fully transparent: the cue laid out but never rasterized",
		)
	}

internal fun AssRenderer.verifyBeforeCue() =
	withCue {
		assertEquals(emptyList(), render(BEFORE_CUE_MILLIS)?.images.orEmpty(), "a cue drew before its start time")
	}

internal fun AssRenderer.verifyImageLayout() =
	withCue {
		val frame = assertNotNull(render(INSIDE_CUE_MILLIS))
		assertTrue(frame.images.isNotEmpty(), "no images to check")
		for (image in frame.images) {
			assertTrue(image.width in 1..GATE_WIDTH, "image width ${image.width} is not on the frame")
			assertTrue(image.height in 1..GATE_HEIGHT, "image height ${image.height} is not on the frame")
			assertTrue(image.stride >= image.width, "stride ${image.stride} is narrower than the image")
			assertTrue(image.x in -GATE_WIDTH..GATE_WIDTH, "image x ${image.x} is nowhere near the frame")
			assertTrue(image.y in -GATE_HEIGHT..GATE_HEIGHT, "image y ${image.y} is nowhere near the frame")
			assertEquals(image.stride * image.height, image.pixels.size, "the coverage buffer is the wrong size")
		}
	}

internal fun AssRenderer.verifyCueBoundary() =
	withCue {
		val last = assertNotNull(render(CUE_END_MS - 1))
		assertTrue(last.images.isNotEmpty(), "cue vanished before its end")
		val cleared = assertNotNull(render(CUE_END_MS), "missing clear at the cue end")
		assertTrue(cleared.changed, "the previous mask would stay on the surface")
		assertTrue(cleared.images.isEmpty(), "cue remained at its exclusive end")
		val first = assertNotNull(render(CUE_START_MS))
		assertTrue(first.changed && first.images.isNotEmpty(), "seeking back did not restore the cue")
	}

internal fun AssRenderer.verifyReleased() {
	withCue { assertNotNull(render(INSIDE_CUE_MILLIS)) }
	assertEquals(null, render(INSIDE_CUE_MILLIS))
}

// Creation installs the bundled face on Apple. The JNA test supplies a font
// explicitly because its bundled fallback is read from a file.
internal fun AssRenderer.verifyNativeBindings(attachment: ByteArray? = null) {
	try {
		assertFalse(hasTrack(), "a new renderer cannot have an active track")
		if (attachment != null) addFont("DejaVu Sans.ttf", attachment)
		loadTrack(skeletonAss("DejaVu Sans"))
		assertTrue(hasTrack(), "a valid track must be active before the first draw")
		storageSize(GATE_WIDTH, GATE_HEIGHT)
		frameSize(GATE_WIDTH, GATE_HEIGHT)
		val original = visibleWidth()
		fontScale(2.0)
		assertTrue(visibleWidth() > original, "font scale did not reach libass")
		clearFonts()
		assertTrue(hasTrack(), "a font reset must preserve the accepted script")
		fontScale(1.0)
		assertTrue(visibleWidth() > 0, "the track did not survive the font reset")
		assertTrue(assertNotNull(render(CUE_END_MS)).images.isEmpty())
		loadTrack("[Script Info]\n[Events]\n")
		assertFalse(hasTrack(), "libass rejected a script without a style section")
		assertEquals(null, render(INSIDE_CUE_MILLIS))
		loadTrack(skeletonAss())
		assertTrue(visibleWidth() > 0, "a valid replacement did not render")
		loadTrack("")
		assertFalse(hasTrack(), "a cleared track remained active")
		verifyFedTrack()
	} finally {
		release()
	}
	assertFalse(hasTrack(), "a released renderer retained its track")
}

private fun AssRenderer.verifyFedTrack() {
	val feed = assertIs<EventTrackRenderer>(this)
	val script = skeletonAss()
	feed.loadHeader(script.substringBefore("Dialogue:").encodeToByteArray())
	val line = TrackEvent(0, CUE_START_MS, CUE_END_MS - CUE_START_MS, "0,0,Skeleton,,0,0,0,,Hello from libass")
	feed.addEvents(listOf(line))
	assertTrue(visibleWidth() > 0, "an added line did not render")
	feed.dropEventsBefore(CUE_END_MS + 1)
	assertTrue(assertNotNull(render(INSIDE_CUE_MILLIS)).images.isEmpty(), "a dropped line remained")
	feed.addEvents(listOf(line))
	assertTrue(visibleWidth() > 0, "a dropped line could not be added again")
	feed.clearEvents()
	assertTrue(assertNotNull(render(INSIDE_CUE_MILLIS)).images.isEmpty(), "a cleared line remained")
}

private fun AssRenderer.visibleWidth(): Int =
	assertNotNull(render(INSIDE_CUE_MILLIS))
		.images
		.filter { image -> image.pixels.any { it.toInt() != 0 } }
		.maxOf { it.width }

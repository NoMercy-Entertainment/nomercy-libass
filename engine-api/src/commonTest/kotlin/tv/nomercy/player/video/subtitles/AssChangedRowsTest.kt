// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class AssChangedRowsTest {
	// The buffer is reused, so the frame before it has to be gone. It was not
	// possible to get this wrong when every frame allocated.
	@Test
	fun aReusedCompositorDoesNotLeakThePreviousFrame() {
		val compositor = AssFrameCompositor()
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)

		compositor.composite(listOf(glyphRun(At(0, 0, 4, 4), white, 255)), 8, 8)
		// Three frames, because the buffers rotate: the second frame writes the
		// other buffer and only the third comes back to the one the first used.
		compositor.composite(listOf(glyphRun(At(4, 4, 4, 4), white, 255)), 8, 8)
		val third: IntArray = compositor.composite(listOf(glyphRun(At(4, 4, 4, 4), white, 255)), 8, 8)

		assertEquals(0, third[0], "the first frame's glyph is still in the buffer")
		assertEquals(0xFFFFFFFF.toInt(), third[4 * 8 + 4])
	}

	// The frame handed out last is on screen and being drawn from. Writing the
	// next one into it repaints a frame the toolkit already owns.
	@Test
	fun consecutiveFramesAreDifferentBuffers() {
		val compositor = AssFrameCompositor()
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)

		val first: IntArray = compositor.composite(listOf(glyphRun(At(0, 0, 2, 2), white, 255)), 4, 4)
		val second: IntArray = compositor.composite(emptyList(), 4, 4)

		assertNotEquals(0, first[0], "the frame handed out earlier was cleared underneath its owner")
		assertTrue(second.all { it == 0 })
	}

	// A surface copying only what was DRAWN keeps the previous occupant of the
	// buffer wherever the new frame does not reach, which on screen is a
	// subtitle that has gone still showing.
	@Test
	fun theChangedRegionCoversWhatWasClearedAsWellAsWhatWasDrawn() {
		val compositor = AssFrameCompositor()
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)

		compositor.render(listOf(glyphRun(At(0, 0, 2, 2), white, 255)), 16, 16)
		compositor.render(emptyList(), 16, 16)
		// Back to the buffer the first frame used, drawing somewhere else.
		val third: AssSurfaceFrame = compositor.render(listOf(glyphRun(At(10, 10, 2, 2), white, 255)), 16, 16)

		assertEquals(0, third.changed.top, "the rows the first frame dirtied were left out")
		assertEquals(11, third.changed.bottom)
		assertEquals(0, third.changed.leftAt(0))
		assertEquals(1, third.changed.rightAt(0))
		assertEquals(10, third.changed.leftAt(10))
		assertEquals(11, third.changed.rightAt(10))
	}

	// The whole reason the region is a span per row. A sign in one corner and a
	// lyric in the other are enclosed by the entire screen, and a surface
	// copying that rectangle pays for the empty middle on every frame.
	@Test
	fun twoDistantRunsLeaveTheRowsBetweenThemUntouched() {
		val compositor = AssFrameCompositor()
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)

		val frame: AssSurfaceFrame =
			compositor.render(
				listOf(glyphRun(At(0, 0, 2, 2), white, 255), glyphRun(At(60, 60, 2, 2), white, 255)),
				64,
				64,
			)

		assertEquals(0, frame.changed.top)
		assertEquals(61, frame.changed.bottom)
		assertTrue(
			frame.changed.leftAt(30) > frame.changed.rightAt(30),
			"a row with nothing on it was reported as changed",
		)
	}

	// A row's span is the extent of everything on it, not of the last thing.
	@Test
	fun aRowTouchedByTwoRunsSpansBoth() {
		val compositor = AssFrameCompositor()
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)

		val frame: AssSurfaceFrame =
			compositor.render(
				listOf(glyphRun(At(2, 0, 2, 1), white, 255), glyphRun(At(20, 0, 2, 1), white, 255)),
				32,
				32,
			)

		assertEquals(2, frame.changed.leftAt(0))
		assertEquals(21, frame.changed.rightAt(0))
	}

	@Test
	fun aFrameThatDrewNothingIntoACleanBufferReportsNoChangedRegion() {
		val compositor = AssFrameCompositor()

		compositor.render(emptyList(), 8, 8)
		val second: AssSurfaceFrame = compositor.render(emptyList(), 8, 8)

		assertTrue(second.changed.isEmpty)
	}

	@Test
	fun consecutiveFramesReportDifferentSlots() {
		val compositor = AssFrameCompositor()

		val first: AssSurfaceFrame = compositor.render(emptyList(), 8, 8)
		val second: AssSurfaceFrame = compositor.render(emptyList(), 8, 8)

		assertNotEquals(first.slot, second.slot)
	}

	// A surface keeping its own copy per buffer has to throw it away on a
	// resize. Comparing sizes would miss a resize that came back to the same
	// one.
	@Test
	fun aResizeAdvancesTheGeneration() {
		val compositor = AssFrameCompositor()

		val before: AssSurfaceFrame = compositor.render(emptyList(), 8, 8)
		val other: AssSurfaceFrame = compositor.render(emptyList(), 16, 16)
		val back: AssSurfaceFrame = compositor.render(emptyList(), 8, 8)

		assertNotEquals(before.generation, other.generation)
		assertNotEquals(other.generation, back.generation)
	}
}

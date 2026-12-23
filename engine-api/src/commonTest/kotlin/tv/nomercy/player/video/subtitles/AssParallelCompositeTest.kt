// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

class AssParallelCompositeTest {
	@Test
	fun sparseOverlappingRunsRetainEveryPixelAcrossBufferRotation() =
		runTest {
			val serial = AssFrameCompositor()
			val parallel = AssFrameCompositor()
			val random = kotlin.random.Random(17473)
			repeat(24) { frame ->
				val runs =
					List(if (frame % 5 == 0) 0 else 60) { index ->
						val w = random.nextInt(1, 120)
						val h = random.nextInt(1, 12)
						val stride = w + index % 4
						AssImage(
							x = random.nextInt(-16, 110),
							y = random.nextInt(-8, 8) + if (index % 3 == 0) 120 else 10,
							width = w,
							height = h,
							stride = stride,
							colour = random.nextInt(),
							pixels = random.nextBytes(stride * h),
						)
					}
				val reference = serial.render(runs, 128, 128)
				val actual = parallel.renderParallel(runs, 128, 128)
				assertTrue(reference.pixels.contentEquals(actual.pixels))
				for (y in 0 until 128) {
					assertEquals(reference.changed.leftAt(y), actual.changed.leftAt(y))
					assertEquals(reference.changed.rightAt(y), actual.changed.rightAt(y))
				}
			}
		}

	// The parallel path exists to be faster, and it is only allowed to be
	// faster if it draws the same thing. Overlapping runs in different colours
	// straddling several band boundaries is the case that catches a band
	// applying runs out of order or sharing a colour table with its neighbour.
	@Test
	fun compositingInBandsDrawsTheSamePixelsAsCompositingInOnePass() =
		runTest {
			val images: List<AssImage> =
				listOf(
					glyphRun(At(0, 0, 40, 40), libassColour(0xFF, 0x00, 0x00, 255), 200),
					glyphRun(At(10, 8, 40, 40), libassColour(0x00, 0xFF, 0x00, 180), 255),
					glyphRun(At(5, 20, 50, 30), libassColour(0x00, 0x00, 0xFF, 120), 90),
					glyphRun(At(30, 1, 20, 60), libassColour(0xFF, 0xFF, 0x00, 255), 40),
				)

			val serial: IntArray = AssFrameCompositor().composite(images, 64, 64).copyOf()
			val parallel: IntArray = AssFrameCompositor().compositeParallel(images, 64, 64, bands = 8)

			assertTrue(serial.contentEquals(parallel), "the banded frame differs from the single-pass frame")
		}

	@Test
	fun compositingInBandsReportsTheSameChangedRows() =
		runTest {
			val images: List<AssImage> =
				listOf(
					glyphRun(At(2, 3, 8, 8), libassColour(0xFF, 0xFF, 0xFF, 255), 255),
					glyphRun(At(40, 50, 8, 8), libassColour(0xFF, 0x00, 0x00, 255), 255),
				)

			val serial: AssSurfaceFrame = AssFrameCompositor().render(images, 64, 64)
			val banded = AssFrameCompositor()
			banded.compositeParallel(images, 64, 64, bands = 8)
			val parallel: AssSurfaceFrame = banded.render(images, 64, 64)

			assertEquals(serial.changed.top, parallel.changed.top)
			assertEquals(serial.changed.bottom, parallel.changed.bottom)
			assertEquals(serial.changed.leftAt(5), parallel.changed.leftAt(5))
			assertEquals(serial.changed.rightAt(55), parallel.changed.rightAt(55))
		}

	// The layer's loop restarts on every episode and resize, so a cancel can land
	// mid-blend. Pixels it left untracked were never cleared and came back in pieces.
	@Test
	fun aCanceledBandedFrameLeavesNothingBehind() =
		runTest {
			val compositor = AssFrameCompositor()
			val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)
			val line: List<AssImage> = listOf(glyphRun(At(0, 0, 8, 8), white, 255))

			compositor.compositeParallel(line, 8, 8, bands = 8)
			runCatching {
				coroutineScope {
					cancel()
					compositor.compositeParallel(line, 8, 8, bands = 8)
				}
			}
			compositor.compositeParallel(emptyList(), 8, 8, bands = 8)
			val after: AssSurfaceFrame = compositor.renderParallel(emptyList(), 8, 8, bands = 8)

			assertTrue(after.pixels.all { it == 0 }, "a canceled frame left pixels nothing clears")
		}

	@Test
	fun aResizedSurfaceStartsFromACleanBuffer() {
		val compositor = AssFrameCompositor()
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)

		compositor.composite(listOf(glyphRun(At(0, 0, 4, 4), white, 255)), 8, 8)
		val resized: IntArray = compositor.composite(emptyList(), 16, 16)

		assertEquals(16 * 16, resized.size)
		assertTrue(resized.all { it == 0 })
	}

	@Test
	fun twoLoopsHandingOverThroughAMutexEachGetAWholeFrame() = runTest(timeout = 60.seconds) { checkHandover() }

	private suspend fun checkHandover(dispatcher: CoroutineDispatcher = Dispatchers.Default) {
		// The phone's crash was a resize starting a second rasterising loop
		// while the first was still inside a blend — cancellation cannot land
		// until the blend returns — and both then drove one compositor.
		//
		// This is the contract that fixes it: the layer serialises, and the
		// compositor is correct for a handover on a DIFFERENT thread from the
		// one that sized it. Racing them unserialised is not the contract and
		// is not tested here; the compositor does not offer it, and asserting
		// it produced a test that failed roughly one run in eight.
		val white: Int = libassColour(0xFF, 0xFF, 0xFF, 255)
		val images: List<AssImage> = listOf(glyphRun(At(0, 0, 8, 8), white, 255))
		val turn = Mutex()

		repeat(200) {
			val compositor = AssFrameCompositor()
			val sizes: MutableList<Int> = mutableListOf()
			coroutineScope {
				repeat(2) {
					launch(dispatcher) {
						val frame: IntArray =
							turn.withLock {
								compositor.compositeParallel(images, 64, 64, bands = 4)
							}
						turn.withLock { sizes.add(frame.size) }
					}
				}
			}
			assertEquals(listOf(64 * 64, 64 * 64), sizes, "a frame came back the wrong size")
		}
	}
}

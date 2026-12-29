// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.management.OperatingSystemMXBean
import kotlinx.coroutines.test.runTest
import java.lang.management.ManagementFactory
import kotlin.test.Test
import kotlin.test.assertTrue

private const val WINDOWS = 50
private const val SEEKS = 20
private const val WARM_WINDOWS = 5
private const val SEEK_STRIDE = 17
private const val WINDOW_MS = 10_000L
private const val LINES_PER_WINDOW = 300
private const val LINE_STEP_MS = 10L
private const val POINTS = 40
private const val GROWTH_LIMIT_MIB = 256L
private const val MIB = 1024L * 1024L

/** A made-up big track: 50 windows of 10 seconds with 300 different drawings each. */
private val header =
	"""
	[Script Info]
	ScriptType: v4.00+
	PlayResX: 1920
	PlayResY: 1080

	[V4+ Styles]
	Format: Name, Fontname, Fontsize, PrimaryColour
	Style: Sign,Roboto,48,&H00FFFFFF

	[Events]
	Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
	""".trimIndent() + "\n"

private fun drawing(number: Int): String {
	val size = 80 + number % 160
	val points = (0 until POINTS).joinToString(" ") { "${(it * 37 + number) % size} ${(it * 53 + number * 3) % size}" }
	val tags = """{\an7\pos(${number * 131 % 1700},${number * 71 % 900})\blur${number % 4}\frz${number % 360}\p1}"""
	return "${tags}m 0 0 l $points"
}

private fun window(index: Int): List<TrackEvent> =
	(0 until LINES_PER_WINDOW).map { line ->
		val number = index * LINES_PER_WINDOW + line
		val start = index * WINDOW_MS + line * LINE_STEP_MS
		TrackEvent(number, start, (index + 1) * WINDOW_MS - start, "$number,0,Sign,,0,0,0,,${drawing(number)}")
	}

/** What the process holds outside the Java heap and its classes: where libass lives. */
private fun committed(): Long {
	System.gc()
	val system = ManagementFactory.getOperatingSystemMXBean() as OperatingSystemMXBean
	val java = ManagementFactory.getMemoryMXBean()
	return system.committedVirtualMemorySize - java.heapMemoryUsage.committed - java.nonHeapMemoryUsage.committed
}

private suspend fun LibassEngine.playWindow(index: Int): Long {
	val from = index * WINDOW_MS
	addEvents(window(index))
	dropEventsBefore(from)
	for (at in listOf(from + 1000, from + 5000, from + 9500)) render(PresentationTime(at, 1.0, 0))
	return committed()
}

class PartsMemoryTest {
	@Test
	fun windowsOfABigTrackStayUnderTheMemoryLimit() =
		runTest {
			val renderer = newTestRenderer() ?: return@runTest
			val engine = LibassEngine(renderer) { _, _ -> error("Unexpected fetch") }
			try {
				engine.setSurface(pictureSurface())
				engine.loadTrack(TrackInput("big", TrackSource.Header(header)))
				// The first windows settle the VM, the caches and the fonts.
				repeat(WARM_WINDOWS) { engine.playWindow(it) }
				val before = engine.playWindow(WARM_WINDOWS)
				val played = (WARM_WINDOWS until WINDOWS).maxOf { engine.playWindow(it) }
				val sought =
					(0 until SEEKS).maxOf {
						engine.clearEvents()
						engine.playWindow(it * SEEK_STRIDE % WINDOWS)
					}
				val playedMib = (played - before) / MIB
				val soughtMib = (sought - before) / MIB
				val at = "from ${before / MIB} MiB"
				println("track in parts memory growth $at: 50 windows $playedMib MiB, 20 seeks $soughtMib MiB")
				assertTrue(maxOf(playedMib, soughtMib) < GROWTH_LIMIT_MIB, "grew $playedMib and $soughtMib MiB")
			} finally {
				engine.close()
			}
		}
}

// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.bench

import com.sun.jna.Pointer
import kotlinx.coroutines.runBlocking
import tv.nomercy.player.video.ass.AssImageReader
import tv.nomercy.player.video.ass.LibAss
import tv.nomercy.player.video.subtitles.AssChangedRows
import tv.nomercy.player.video.subtitles.AssFrameCompositor
import tv.nomercy.player.video.subtitles.AssImage
import tv.nomercy.player.video.subtitles.AssSurfaceFrame
import java.io.File

// What a moving ASS subtitle actually costs on the desktop, measured on the
// real tracks that are slow rather than on a synthetic one.
//
// Isolated on purpose: no video decode, no Compose, no window. A player that
// drops frames during an anime opening has three candidate causes — libass
// itself, the copy out of libass's linked list, and our own compositor — and
// they are only separable when nothing else is competing for the CPU. Timing
// them inside a running player measures the scheduler.
//
// Run it with:
//   ./gradlew :engine-kmp:assBenchmark
//
// -Dnomercy.bench.libass=<path to libass-9.dll/.so/.dylib>
// -Dnomercy.bench.assets=<directory holding the staged tracks>
object AssRenderBenchmark {
	private const val FRAME_WIDTH = 1920
	private const val FRAME_HEIGHT = 1080

	// The desktop's production budget, from AssRenderers.jvm.kt. A benchmark
	// that picked its own numbers would measure a renderer nobody ships.
	private const val GLYPH_MAX = 6_000
	private const val BITMAP_CACHE_MEGABYTES = 32
	private const val NO_RIN = "no-rin"
	private const val BYTES_PER_PIXEL = 4

	// Windows chosen from the tracks themselves, by counting how many dialogue
	// lines carrying \k, \move, \t or \fad are live in each second. These are
	// the peaks, not a sample of the middle.
	private val scenarios: List<Scenario> =
		listOf(
			Scenario("no-rin OP", NO_RIN, 60_000, 120_000),
			Scenario("no-rin heavy typeset", NO_RIN, 930_000, 960_000),
			Scenario("no-rin ED", NO_RIN, 1_405_000, 1_420_000),
			Scenario("ngnl-e07 OP", "ngnl-e07", 80_000, 180_000),
			Scenario("ngnl-e07 ED (SPLAT)", "ngnl-e07", 1_350_000, 1_425_000),
		)

	@JvmStatic
	fun main(arguments: Array<String>) {
		val libraryPath: String =
			System.getProperty("nomercy.bench.libass")
				?: error("-Dnomercy.bench.libass=<path to the libass shared library> is required")
		val assets = File(System.getProperty("nomercy.bench.assets") ?: error("-Dnomercy.bench.assets is required"))

		val lib: LibAss = LibAss.load(libraryPath)
		println("libass loaded from $libraryPath")
		println(
			"surface ${FRAME_WIDTH}x$FRAME_HEIGHT, cache ${GLYPH_MAX} glyphs / ${BITMAP_CACHE_MEGABYTES}MB, " +
				"compositing in $bands band(s)",
		)
		println(
			"jvm ${System.getProperty("java.version")} on ${System.getProperty("os.name")}, " +
				"${Runtime.getRuntime().availableProcessors()} cores",
		)

		val only: String = System.getProperty("nomercy.bench.only").orEmpty()
		val selected: List<Scenario> = scenarios.filter { only.isEmpty() || it.label.contains(only) }
		check(selected.isNotEmpty()) { "no scenario matches '$only'" }

		for (scenario in selected) {
			runScenario(lib, assets.resolve(scenario.asset), scenario)
		}
	}

	private fun runScenario(
		lib: LibAss,
		assetDirectory: File,
		scenario: Scenario,
	) {
		val script = assetDirectory.resolve("track.ass").readBytes()
		lib.withProbe(assetDirectory.resolve("fonts"), script) { session ->
			lib.assSetCacheLimits(session.renderer, GLYPH_MAX, BITMAP_CACHE_MEGABYTES)
			lib.assSetStorageSize(session.renderer, FRAME_WIDTH, FRAME_HEIGHT)
			lib.assSetFrameSize(session.renderer, FRAME_WIDTH, FRAME_HEIGHT)
			measure(session, scenario)
		}
	}

	private fun measure(
		session: ProbeSession,
		scenario: Scenario,
	) {
		val compositor = AssFrameCompositor()
		val surfaces = Array(2) { ByteArray(FRAME_WIDTH * FRAME_HEIGHT * BYTES_PER_PIXEL) }
		// Prime the JIT and glyph cache with one discarded 60 fps pass.
		val reader = AssImageReader()
		val warm = BenchmarkSamples(scenario, 60)
		reader.step(session, compositor, surfaces, warm)
		for (fps in intArrayOf(60, 120)) {
			val samples = BenchmarkSamples(scenario, fps)
			reader.step(session, compositor, surfaces, samples)
			samples.report(FRAME_WIDTH.toLong() * FRAME_HEIGHT)
		}
	}

	private fun AssImageReader.step(
		session: ProbeSession,
		compositor: AssFrameCompositor,
		surfaces: Array<ByteArray>,
		samples: BenchmarkSamples,
	) {
		val changed = IntArray(1)
		for (index in 0 until samples.count) {
			val timeMs = samples.timeMs(index)
			val nativeStart: Long = System.nanoTime()
			val head: Pointer? = session.lib.assRenderFrame(session.renderer, session.track, timeMs, changed)
			val nativeNs: Long = System.nanoTime() - nativeStart

			val copyStart: Long = System.nanoTime()
			val images: List<AssImage> = read(head)
			val copyNs: Long = System.nanoTime() - copyStart

			// Exactly what AssSubtitleLayer does: an unchanged frame is not
			// composited at all, so counting it would flatter the average.
			var compositeNs = 0L
			var uploadNs = 0L
			if (changed[0] != 0) {
				val compositeStart: Long = System.nanoTime()
				val composited: AssSurfaceFrame =
					runBlocking {
						compositor.renderParallel(images, FRAME_WIDTH, FRAME_HEIGHT, bands)
					}
				compositeNs = System.nanoTime() - compositeStart

				val uploadStart: Long = System.nanoTime()
				toBgraBytes(composited.pixels, surfaces[composited.slot], composited.changed, FRAME_WIDTH)
				uploadNs = System.nanoTime() - uploadStart

				samples.surface(changedPixels(composited.changed))
			}
			samples.readMasks(nativeNs, copyNs, images.size)
			samples.finishFrame(compositeNs, uploadNs)
		}
	}

	// Convert only the changed rows for the desktop upload.
	private fun toBgraBytes(
		pixels: IntArray,
		bytes: ByteArray,
		changed: AssChangedRows,
		stride: Int,
	) {
		if (changed.isEmpty) return

		for (y in changed.top..changed.bottom) {
			val left: Int = changed.leftAt(y)
			val right: Int = changed.rightAt(y)
			if (left > right) continue

			var source: Int = y * stride + left
			var target: Int = source * BYTES_PER_PIXEL

			repeat(right - left + 1) {
				val pixel: Int = pixels[source++]
				bytes[target++] = pixel.toByte()
				bytes[target++] = (pixel ushr 8).toByte()
				bytes[target++] = (pixel ushr 16).toByte()
				bytes[target++] = (pixel ushr 24).toByte()
			}
		}
	}

	// How much of the surface the changed rows actually cover, which is the
	// number that says whether spanning by row was worth doing.
	private fun changedPixels(changed: AssChangedRows): Long {
		if (changed.isEmpty) return 0L
		var total = 0L
		for (y in changed.top..changed.bottom) {
			val span: Int = changed.rightAt(y) - changed.leftAt(y) + 1
			if (span > 0) total += span
		}
		return total
	}

	// How many strips the compositor blends at once. Settable because the
	// number that helps a 32-core desktop is not the number that helps a
	// television, and the only honest way to pick one is to measure both.
	private val bands: Int = System.getProperty("nomercy.bench.bands")?.toIntOrNull() ?: 8
}

// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.bench

internal data class Scenario(
	val label: String,
	val asset: String,
	val startMs: Long,
	val endMs: Long,
)

/** Keep an inclusive time window. Derive each sample from its index to avoid accumulating rounded steps. */
internal class BenchmarkSamples(
	private val scenario: Scenario,
	private val fps: Int,
) {
	val count = ((scenario.endMs - scenario.startMs) * fps / 1000).toInt() + 1
	val budgetNs = 1_000_000_000L / fps
	private val native = LongArray(count)
	private val copy = LongArray(count)
	private val composite = LongArray(count)
	private val upload = LongArray(count)
	private var frames = 0
	private var changedFrames = 0
	private var runs = 0L
	private var peakRuns = 0
	private var converted = 0L
	private var surfaceFrames = 0

	fun timeMs(index: Int): Long = scenario.startMs + index * 1000L / fps

	fun surface(pixels: Long) {
		converted += pixels
		surfaceFrames++
	}

	fun readMasks(
		nativeNs: Long,
		copyNs: Long,
		images: Int,
	) {
		native[frames] = nativeNs
		copy[frames] = copyNs
		runs += images
		peakRuns = maxOf(peakRuns, images)
	}

	fun finishFrame(
		compositeNs: Long,
		uploadNs: Long,
	) {
		composite[frames] = compositeNs
		upload[frames] = uploadNs
		frames++
		if (compositeNs > 0) changedFrames++
	}

	fun report(surface: Long) {
		check(frames == count)
		val stepMs = "%.3f".format(1000.0 / fps)
		val totals = LongArray(frames) { native[it] + copy[it] + composite[it] + upload[it] }
		val missed: Int = totals.count { it > budgetNs }

		println()
		println("--- ${scenario.label} @ ${fps}fps (${scenario.startMs / 1000}s..${scenario.endMs / 1000}s) ---")
		println("frames=$frames changed=$changedFrames glyph-runs total=$runs peak=$peakRuns")
		if (surfaceFrames > 0) {
			val average: Long = converted / surfaceFrames
			println(
				"  changed area avg ${average / 1000}k px of ${surface / 1000}k " +
					"(${"%.1f".format(average * 100.0 / surface)}% of the frame)",
			)
		}
		line("libass  ", native, frames)
		line("copy-out", copy, frames)
		line("composite", composite, frames)
		line("argb->bgra", upload, frames)
		line("TOTAL   ", totals, frames)
		val worst: Double = totals.max() / 1_000_000.0
		println(
			"  budget ${stepMs}ms -> MISSED $missed/$frames frames " +
				"(${"%.1f".format(missed * 100.0 / frames)}%), worst ${"%.2f".format(worst)}ms",
		)
	}

	private fun line(
		label: String,
		samples: LongArray,
		frames: Int,
	) {
		val sorted: LongArray = samples.copyOf(frames).also { it.sort() }

		fun at(fraction: Double): Double = sorted[(fraction * (sorted.size - 1)).toInt()] / 1_000_000.0
		println(
			"  $label p50=${"%7.3f".format(at(0.50))}ms  p95=${"%7.3f".format(at(0.95))}ms  " +
				"p99=${"%7.3f".format(at(0.99))}ms  max=${"%7.3f".format(at(1.0))}ms",
		)
	}
}

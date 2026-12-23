// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.math.roundToInt

private const val MILLIS_PER_SECOND = 1000

internal class FrameOutput(
	private val native: AssRenderer,
) {
	var generation = 0L
		private set
	var frames = 0L
		private set
	private var surface: Surface? = null
	private var scale = 1.0
	private var previous: PresentationTime? = null
	private var targetFps: Double? = null
	private var plan: List<PlannedRange> = emptyList()

	fun invalidate() {
		generation++
		previous = null
	}

	fun setSurface(surface: Surface) {
		this.surface = surface
		invalidate()
	}

	fun setFontScale(scale: Double) {
		if (scale == this.scale) return
		if (scale.isFinite() && scale > 0) {
			this.scale = scale
			invalidate()
		}
	}

	fun setPlan(ranges: List<PlannedRange>) {
		if (plan != ranges) {
			plan = ranges.toList()
			invalidate()
		}
	}

	fun setTargetFps(fps: Double?) {
		targetFps = fps?.takeIf { it > 0 }
		invalidate()
	}

	private fun configure(): Boolean {
		val target = surface ?: return false
		val size = target.maskSize() ?: return false
		native.storageSize(target.sourceVideo.width, target.sourceVideo.height)
		native.frameSize(size.width, size.height)
		native.fontScale(scale)
		return true
	}

	private fun Surface.maskSize(): Size? {
		val width = videoRect.width * density
		val height = videoRect.height * density
		if (width <= 0 || height <= 0) return null
		val ratio = minOf(1.0, screen.width / width, screen.height / height)
		val w = (width * ratio).roundToInt()
		val h = (height * ratio).roundToInt()
		return if (minOf(w, h) < Defaults.MIN_SURFACE_PX) null else Size(w, h)
	}

	fun render(
		token: Long,
		model: Boundaries?,
		time: PresentationTime,
	): RenderedFrame {
		val current = model ?: return RenderedFrame.Empty(token, generation, null)
		val next = current.nextBoundaryAfter(time.mediaTimeMs)
		val last = previous
		val force = last == null || last.discontinuity != time.discontinuity
		return when {
			force && !configure() -> RenderedFrame.Held(token, generation, next, HoldReason.SurfaceTooSmall)
			!force && skipWithinCue(last, time, current, next) ->
				RenderedFrame.Unchanged(token, generation, next)
			else -> draw(token, time, next, force)
		}
	}

	private fun skipWithinCue(
		last: PresentationTime,
		time: PresentationTime,
		current: Boundaries,
		next: Long?,
	): Boolean {
		if (time.mediaTimeMs == last.mediaTimeMs) return true
		val cap = targetFps ?: return false
		val elapsed = time.mediaTimeMs - last.mediaTimeMs
		val interval = (MILLIS_PER_SECOND / cap - Defaults.SCHEDULE_TOLERANCE_MS) * time.rate
		return time.rate > 0 && elapsed >= 0 && elapsed < interval && current.nextBoundaryAfter(last.mediaTimeMs) == next
	}

	private fun draw(
		token: Long,
		time: PresentationTime,
		next: Long?,
		force: Boolean,
	): RenderedFrame {
		val frame = native.render(time.mediaTimeMs) ?: return RenderedFrame.Empty(token, generation, next)
		previous = time
		frames++
		return when {
			!force && !frame.changed -> RenderedFrame.Unchanged(token, generation, next)
			frame.images.isEmpty() -> RenderedFrame.Empty(token, generation, next)
			else -> {
				val bytes = frame.images.sumOf { it.pixels.size.toLong() }
				if (bytes > Defaults.MAX_FRAME_MASK_BYTES) {
					// A rejected mask was never painted. Force a retry at the same timestamp.
					previous = null
					throw RendererError(Failure.ENGINE_OUT_OF_MEMORY)
				}
				val images = frame.images.map { it.copy(pixels = it.pixels.copyOf()) }
				RenderedFrame.Frame(token, generation, next, images, 0)
			}
		}
	}
}

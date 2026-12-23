// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.ass.busyFrame
import tv.nomercy.player.video.subtitles.AssFrame
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.math.roundToInt

private const val MILLIS_PER_SECOND = 1000

internal class FrameOutput(
	private val native: AssRenderer,
	private val report: (RendererError) -> Unit,
	private val diagnostic: (String) -> Unit,
	private val budget: MaskBudget = MaskBudget(),
) {
	var generation = 0L
		private set
	var frames = 0L
		private set
	private var surface: Surface? = null
	private var hiddenToken: Long? = null
	private var scale = 1.0
	private var convertColor = false
	private var configureSurface = true
	private var previous: PresentationTime? = null
	private var previousBoundary: Long? = null
	private var targetFps: Double? = null
	val fontPosition = FontPosition()

	fun invalidate() {
		generation++
		configureSurface = true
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
		if (fontPosition.plan != ranges) {
			fontPosition.plan = ranges.toList()
			invalidate()
		}
	}

	fun setTargetFps(fps: Double?) {
		targetFps = fps?.takeIf { it.isFinite() && it > 0 }
		invalidate()
		if (fps != null && targetFps == null) diagnostic("libass:ctx.fps/invalid")
	}

	private fun configure(
		token: Long,
		tv601: Boolean,
	): Boolean {
		val target = surface ?: return false
		val size = target.maskSize()
		if (size == null) {
			if (hiddenToken != token) {
				hiddenToken = token
				report(RendererError(Failure.SURFACE_TOO_SMALL))
			}
			return false
		}
		hiddenToken = null
		convertColor = tv601 && target.sourceMatrix == VideoMatrix.Bt709 && target.sourceRange == VideoRange.Tv
		native.storageSize(target.sourceVideo.width, target.sourceVideo.height)
		budget.configure(token, size)
		setRaster(budget.raster ?: size)
		native.fontScale(scale)
		configureSurface = false
		return true
	}

	private fun setRaster(size: Size) {
		native.frameSize(size.width, size.height)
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
		fontPosition.at = time.mediaTimeMs
		val current = model ?: return RenderedFrame.Empty(token, generation, null)
		val next = current.nextBoundaryAfter(time.mediaTimeMs)
		val last = previous
		val force = last == null || last.discontinuity != time.discontinuity
		return when {
			configureSurface && !configure(token, current.tv601) ->
				RenderedFrame.Held(token, generation, next, HoldReason.SurfaceTooSmall)
			!force && skipWithinCue(last, time, next) ->
				RenderedFrame.Unchanged(token, generation, next)
			else -> draw(token, time, next, force)
		}
	}

	private fun skipWithinCue(
		last: PresentationTime,
		time: PresentationTime,
		next: Long?,
	): Boolean {
		if (time.mediaTimeMs == last.mediaTimeMs) return true
		val cap = targetFps ?: return false
		val elapsed = time.mediaTimeMs - last.mediaTimeMs
		val interval = (MILLIS_PER_SECOND / cap - Defaults.SCHEDULE_TOLERANCE_MS) * time.rate
		return time.rate > 0 && elapsed >= 0 && elapsed < interval && previousBoundary == next
	}

	private fun missed(
		token: Long,
		next: Long?,
		force: Boolean,
		busy: Boolean,
	): RenderedFrame {
		val keep =
			when {
				force || previousBoundary != next -> false
				// The renderer still owns its lock. Calling hasTrack here would wait for it.
				busy -> true
				else -> native.hasTrack()
			}
		if (keep) return RenderedFrame.Unchanged(token, generation, next)
		// The cleared layer needs a full redraw even if libass saw the same time elsewhere.
		previous = null
		return RenderedFrame.Empty(token, generation, next)
	}

	private fun SubtitleImage.snapshot(): SubtitleImage =
		copy(
			colour = if (convertColor) tv601To709(colour) else colour,
			pixels = pixels.copyOf(),
		)

	private fun accepted(
		token: Long,
		next: Long?,
		redraw: Boolean,
		frame: AssFrame,
	): RenderedFrame {
		previousBoundary = next
		frames++
		return when {
			!redraw && !frame.changed -> RenderedFrame.Unchanged(token, generation, next)
			frame.images.isEmpty() -> RenderedFrame.Empty(token, generation, next)
			else -> RenderedFrame.Frame(token, generation, next, frame.images.map { it.snapshot() }, 0, budget.raster)
		}
	}

	private fun draw(
		token: Long,
		time: PresentationTime,
		next: Long?,
		force: Boolean,
	): RenderedFrame {
		val recovered = budget.recover(force || next != previousBoundary)
		recovered?.let(::setRaster)
		var redraw = force || recovered != null
		var notified = false
		while (true) {
			val frame = native.render(time.mediaTimeMs)
			if (frame == null || frame === busyFrame) {
				return missed(token, next, redraw, frame === busyFrame)
			}
			if (frame.images.sumOf { it.pixels.size.toLong() } <= budget.limit) {
				previous = time
				return accepted(token, next, redraw, frame)
			}
			previous = null
			if (!notified) diagnostic("memory/frame-over-cap")
			notified = true
			if (!budget.reduce()) throw RendererError(Failure.ENGINE_OUT_OF_MEMORY)
			setRaster(checkNotNull(budget.raster))
			redraw = true
		}
	}
}

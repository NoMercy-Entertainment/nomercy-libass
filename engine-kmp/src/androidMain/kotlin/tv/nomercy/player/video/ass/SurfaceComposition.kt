// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import java.nio.ByteBuffer

private const val US_PER_MS = 1000L
private const val MIN_FILM_FPS = 23.975f
private const val MAX_FILM_FPS = 23.977f

/** Owns the subtitle selection, queued masks and their lifetime across previews. */
internal abstract class SurfaceComposition(
	private val cache: DirectMaskBudget,
	private val buffers: SurfaceBuffers,
) {
	private var ahead: MaskReadAhead? = null
	internal var replayed = false
		private set

	private var id = Any()
	private var owner: AssRenderer? = null

	protected abstract fun pack(
		address: Long,
		data: ByteBuffer,
		offset: Int,
		size: Int,
	): Int

	protected abstract fun replay(
		data: ByteBuffer,
		offset: Int,
		size: Int,
	): Boolean

	protected abstract fun compose(
		address: Long,
		append: Boolean,
	): Int

	fun enableReadAhead(inputs: AssInputTimes? = null) {
		if (cache.adaptive && ahead == null) {
			ahead = MaskReadAhead(inputs = inputs, restore = ::restoreStill)
			buffers.staging.adaptive = true
		}
	}

	val hasPreparedMasks: Boolean get() = ahead?.hasPreparedMasks() == true

	fun cancelReadAhead() {
		ahead?.reset()
	}

	fun validPreview(renderer: AssRenderer?): Boolean =
		renderer is NativeAssRenderer && renderer === owner && renderer.acceptsMasks(id)

	/** False means the track is being replaced. Retry this PTS on the actual draw. */
	fun prepare(
		renderer: AssRenderer?,
		ms: Long,
	): Boolean {
		if (renderer !== owner) {
			ahead?.reset()
			replayed = false
			id = Any()
			owner = renderer
		}
		if (renderer == null) {
			replace(0L)
			return true
		}
		require(renderer is NativeAssRenderer)
		if (readQueued(renderer, ms)) return true
		val repaint = replayed
		replayed = false
		val drawn = renderer.drawDirect(id, ms, cache, ::replaceGroups, ahead, repaint, ::replace)
		if (!drawn) {
			// A font or track replacement can race a preview. Clear on a miss.
			ahead?.reset()
			id = Any()
			replace(0L)
		}
		return drawn
	}

	private fun readQueued(
		renderer: NativeAssRenderer,
		ms: Long,
	): Boolean {
		val queue = ahead ?: return false
		val hit =
			queue.read(ms, renderer.acceptsMasks(id)) { bytes, offset, length ->
				renderer.acceptsMasks(id) && replay(bytes, offset, length)
			}
		if (hit) {
			renderer.maskReplayed(id, ms, queue.replayChanged)
			replayed = true
			buffers.markDirty()
		}
		return hit
	}

	fun cachePreview(ms: Long): (() -> Long?)? {
		val renderer = owner as? NativeAssRenderer ?: return null
		val token = id
		val queue = ahead
		if (queue != null && renderer.shouldStartAhead(token, ms)) {
			queue
				.task(ms) { pts, data, offset, length ->
					renderer.copyAhead(token, pts, queue.change) { address -> pack(address, data, offset, length) }
				}?.let { return it }
		}
		return renderer.cachePreview(token, ms, cache, queue, ::pack)
	}

	fun pausedPreview(
		timeUs: Long,
		frameRate: Float,
	): (() -> Long?)? {
		val queue = ahead
		val renderer = owner as? NativeAssRenderer
		if (renderer == null || queue == null) return null
		val token = id
		if (frameRate !in MIN_FILM_FPS..MAX_FILM_FPS || !renderer.shouldStartAhead(token, timeUs / US_PER_MS)) return null
		return queue.prime(timeUs) { pts, data, offset, length ->
			renderer.copyAhead(token, pts, queue.change) { address -> pack(address, data, offset, length) }
		}
	}

	private fun restoreStill(
		bytes: ByteBuffer,
		start: Int,
		length: Int,
	): Boolean {
		if (!replay(bytes, start, length)) return false
		buffers.markDirty()
		return true
	}

	private fun replace(address: Long) {
		val area = compose(address, false)
		finish(area)
	}

	private fun replaceGroups(addresses: LongArray) {
		var area = 0
		for (i in addresses.indices) {
			val part = compose(addresses[i], i > 0)
			check(part >= 0)
			area = minOf(buffers.width * buffers.height, area + part)
		}
		finish(area)
	}

	private fun finish(area: Int) {
		check(area >= 0)
		cache.composed(area)
		buffers.markDirty()
	}
}

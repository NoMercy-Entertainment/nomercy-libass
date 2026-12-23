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

private const val MAX_WIDTH = 1920
private const val MAX_HEIGHT = 1080

/**
 * One reusable, premultiplied RGBA buffer for an SDR texture. Only the
 * serialized TV path may use this. No mask pointer escapes the renderer lock.
 */
public class DirectAssSurface(
	private val width: Int,
	private val height: Int,
	spareTexture: Boolean,
	allowMotionCache: Boolean,
) : SurfaceUpload {
	public constructor(width: Int, height: Int) : this(width, height, false, false)

	init {
		check(available)
		require(width in 1..MAX_WIDTH && height in 1..MAX_HEIGHT)
	}

	private val buffers =
		object : SurfaceBuffers(width, height, allowMotionCache) {
			override fun compare(
				snapshot: ByteBuffer,
				valid: Boolean,
			): Boolean = updateRows(snapshot = snapshot, valid = valid)

			override fun copy(
				target: ByteBuffer,
				offset: Int,
				bytes: Int,
				count: Int,
			): Boolean = copyUpload(target = target, offset = offset, bytes = bytes, count = count)
		}

	private val frames =
		object : SurfaceComposition(DirectMaskBudget(width, height, spareTexture, allowMotionCache), buffers) {
			override fun pack(
				address: Long,
				data: ByteBuffer,
				offset: Int,
				size: Int,
			): Int = packMasks(address, data, offset, size)

			override fun replay(
				data: ByteBuffer,
				offset: Int,
				size: Int,
			): Boolean = replayMasks(data, offset, size)

			override fun compose(
				address: Long,
				append: Boolean,
			): Int = composeLayer(address, append = append)
		}

	public val visible: Boolean get() = buffers.visible
	internal val replayed: Boolean get() = frames.replayed
	internal val stagedPixels: Int get() = buffers.staging.stagedPixels
	internal val drawCopyPixels: Int get() = buffers.staging.drawCopyPixels

	/** Experimental. Call once at creation, only with the memory guard enabled. */
	public fun enableReadAhead() {
		frames.enableReadAhead()
	}

	/** Prefer submitted media times to extrapolation, including the first cycle. */
	public fun enableReadAhead(inputs: AssInputTimes) {
		frames.enableReadAhead(inputs)
	}

	/** True when a paused preview filled the queue and a retry is unnecessary. */
	public fun hasPreparedMasks(): Boolean = frames.hasPreparedMasks

	/** Stop requesting future frames when the overlay releases its texture. */
	public fun cancelReadAhead() {
		frames.cancelReadAhead()
	}

	/** Recheck a prepared texture after a track, geometry or font change. */
	public fun validPreview(renderer: AssRenderer?): Boolean = frames.validPreview(renderer)

	/** False means the track is being replaced. Retry this PTS on the actual draw. */
	public fun prepare(
		renderer: AssRenderer?,
		ms: Long,
	): Boolean = frames.prepare(renderer, ms)

	/**
	 * Capture optional work under the surface lock. Invoke on the preview
	 * worker AFTER releasing that lock. Returns the warmed PTS or null if
	 * superseded. The optional queue owns its bytes. No native image
	 * pointer is retained and the worker never writes the output pixels.
	 */
	public fun cachePreview(ms: Long): (() -> Long?)? = frames.cachePreview(ms)

	/**
	 * Fill from the current paused frame when the player supplies presentation times.
	 * Capture under the owner lock and invoke on the preparation worker.
	 * A stale job cannot move the queue past a different displayed frame.
	 */
	public fun pausedPreview(
		timeUs: Long,
		frameRate: Float,
	): (() -> Long?)? = frames.pausedPreview(timeUs, frameRate)

	public override fun upload(write: (y: Int, count: Int, pixels: ByteBuffer) -> Unit) {
		buffers.upload(write)
	}

	public override fun uploadRegions(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit) {
		buffers.uploadRegions(write)
	}

	public override fun preparePackedUpload() {
		buffers.preparePackedUpload()
	}

	public override fun uploadPacked(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit) {
		buffers.uploadPacked(write)
	}

	// Bind JNI operations to this surface's own buffers. The native entry
	// points and parameter order must continue to match ass_surface.c.
	private external fun packMasks(
		address: Long,
		data: ByteBuffer,
		offset: Int,
		size: Int,
	): Int

	private external fun replayMasks(
		data: ByteBuffer,
		offset: Int,
		size: Int,
		pixels: ByteBuffer = buffers.rgba,
		rows: ByteBuffer = buffers.rows,
	): Boolean

	private external fun composeLayer(
		address: Long,
		pixels: ByteBuffer = buffers.rgba,
		rows: ByteBuffer = buffers.rows,
		width: Int = this.width,
		height: Int = this.height,
		append: Boolean,
	): Int

	private external fun updateRows(
		source: ByteBuffer = buffers.rgba,
		occupied: ByteBuffer = buffers.rows,
		width: Int = this.width,
		height: Int = this.height,
		snapshot: ByteBuffer,
		valid: Boolean,
	): Boolean

	private external fun copyUpload(
		source: ByteBuffer = buffers.rgba,
		target: ByteBuffer,
		offset: Int,
		stride: Int = width * RGBA_BYTES,
		bytes: Int,
		count: Int,
	): Boolean

	public companion object {
		/** Opt in only on builds packaging the companion JNI library. */
		public val available: Boolean by lazy {
			try {
				System.loadLibrary("nm_ass_surface")
				true
			} catch (_: UnsatisfiedLinkError) {
				false
			}
		}

		public fun supports(renderer: AssRenderer?): Boolean = renderer is NativeAssRenderer && available
	}
}

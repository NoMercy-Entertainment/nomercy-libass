// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.nio.ByteBuffer
import java.nio.ByteOrder

internal const val RGBA_BYTES = 4
internal const val ROW_BYTES = 1 + Int.SIZE_BYTES
internal const val TILED_ROW_BYTES = ROW_BYTES + Long.SIZE_BYTES
internal const val HISTORY_ROW_BYTES = 2 * Int.SIZE_BYTES + Long.SIZE_BYTES
internal const val SURFACE_MIB = 1024 * 1024

internal interface SurfaceUpload {
	/**
	 * Upload the union of the previous GPU image and the current CPU image.
	 * Skipped previews affect neither the upload history nor the texture.
	 * The supplied buffer is borrowed only for the duration of [write].
	 */
	fun upload(write: (y: Int, count: Int, pixels: ByteBuffer) -> Unit)

	/**
	 * Upload changed rectangles to a texture with unpack row length set to the
	 * surface width in pixels. The borrowed view starts at (x, y). The stride
	 * stays unchanged, including when a rectangle spans several rows.
	 */
	fun uploadRegions(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit)

	/**
	 * Optional CPU work for the serialized preview worker. The GL thread
	 * still owns all texture writes. Preparing another image invalidates
	 * this plan without committing its coverage to the texture.
	 */
	fun preparePackedUpload()

	/**
	 * Submit contiguous rectangles without GL_UNPACK_ROW_LENGTH. Use this on
	 * drivers that split a strided transfer into a separate write per row.
	 * Full rows still use the original buffer. With motion caching enabled, retain at most 1 MiB
	 * of submitted pixels and 32 bytes per row for exact comparisons and
	 * the old, current and changed groups of 32 columns. A prepared plan
	 * uses another eight bytes per row and reuses the same staging block.
	 * The block is 256 KiB, or up to 1 MiB with adaptive read-ahead.
	 * Borrow the view only in [write].
	 */
	fun uploadPacked(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit)
}

/** Keep the texture history independent of unsubmitted CPU previews. */
internal abstract class SurfaceBuffers(
	val width: Int,
	val height: Int,
	allowMotionCache: Boolean,
) : SurfaceUpload {
	val rgba: ByteBuffer = ByteBuffer.allocateDirect(width * height * RGBA_BYTES)
	val columns = if (allowMotionCache) PackedColumns(height) else null
	val rows: ByteBuffer =
		ByteBuffer
			.allocateDirect(height * (if (columns == null) ROW_BYTES else TILED_ROW_BYTES))
			.order(ByteOrder.nativeOrder())

	val staging = SurfaceStaging(this)
	private val coverage = SurfaceRows(this)
	private var history: ByteBuffer? = null
	private var historyValid = false
	private var dirty = true
	val visible: Boolean get() = coverage.visible

	abstract fun compare(
		snapshot: ByteBuffer,
		valid: Boolean,
	): Boolean

	abstract fun copy(
		target: ByteBuffer,
		offset: Int,
		bytes: Int,
		count: Int,
	): Boolean

	fun markDirty() {
		staging.discard()
		coverage.scan()
		dirty = true
	}

	override fun upload(write: (y: Int, count: Int, pixels: ByteBuffer) -> Unit) {
		transfer(regions = false) { _, y, _, count, pixels -> write(y, count, pixels) }
	}

	override fun uploadRegions(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit) {
		transfer(regions = true, write = write)
	}

	override fun preparePackedUpload() {
		if (columns == null || !dirty) return
		if (!staging.prepared) {
			staging.begin()
			transfer(regions = true, diff = true, preview = true) { x, y, w, h, _ ->
				staging.add(UploadRect(x, y, x + w, y + h))
			}
			staging.stage()
		}
	}

	override fun uploadPacked(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit) {
		staging.startDraw()
		if (staging.prepared) {
			submit(compared = true) { staging.drawPrepared(write) }
		} else {
			transfer(regions = true, diff = columns != null) { x, y, w, h, source ->
				staging.draw(UploadRect(x, y, x + w, y + h), source, -1, write)
			}
		}
	}

	private fun snapshot(valid: Boolean): ByteBuffer {
		val pixels = minOf(width * height * RGBA_BYTES, SURFACE_MIB - height * Long.SIZE_BYTES)
		val size = pixels + height * HISTORY_ROW_BYTES
		val snapshot =
			history ?: ByteBuffer.allocateDirect(size).order(ByteOrder.nativeOrder()).also { history = it }
		check(compare(snapshot, valid))
		return snapshot
	}

	private inline fun transfer(
		regions: Boolean,
		diff: Boolean = false,
		preview: Boolean = false,
		write: (Int, Int, Int, Int, ByteBuffer) -> Unit,
	) {
		if (!dirty) return
		staging.discard()
		// The snapshot can be overwritten before submission. Only compare
		// with it after the corresponding texture write has succeeded.
		val valid = historyValid
		historyValid = false
		val changes = if (diff) snapshot(valid) else null
		submit(diff, preview) {
			val view = rgba.duplicate()
			coverage.visit(regions, changes, valid) { part ->
				select(view, part)
				write(part.left, part.top, part.width, part.height, view)
			}
		}
	}

	fun select(
		view: ByteBuffer,
		part: UploadRect,
	) {
		view.clear()
		view.position((part.top * width + part.left) * RGBA_BYTES)
		view.limit(((part.bottom - 1) * width + part.right) * RGBA_BYTES)
	}

	private inline fun submit(
		compared: Boolean,
		preview: Boolean = false,
		write: () -> Unit,
	) {
		var complete = false
		try {
			write()
			complete = true
		} finally {
			// A partial write can leave stale pixels anywhere on the texture.
			if (!complete && !preview) coverage.invalidate()
		}
		if (!preview) {
			coverage.commit()
			historyValid = compared
			dirty = false
		}
	}
}

// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Pointer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.FutureTask
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** The parts of a track that are drawn side by side, built when first needed. */
internal class GroupedDrawing(
	private val lib: LibAss,
	private val library: Pointer,
	private val configure: (Pointer) -> Unit,
) {
	var plan: AssDrawingGroups? = null
	private var masks: GroupedMasks? = null

	fun release() {
		masks?.close()
		masks = null
	}

	fun draw(
		wanted: AssDrawingGroups,
		ms: Long,
	): LongArray? {
		try {
			if (masks == null) masks = GroupedMasks.create(lib, library, wanted, configure)
			masks?.let { return it.draw(ms) }
		} catch (_: Exception) {
			// A refused part or unavailable worker falls back to the original
			// complete track at this same timestamp. Never upload partial work.
		}
		release()
		plan = null
		return null
	}
}

/**
 * All calls are serialized by NativeAssRenderer. Only the font blobs are
 * shared, read-only until every task has finished. Each part owns a distinct
 * parser, renderer, FreeType instance and output list.
 */
internal class GroupedMasks private constructor(
	private val lib: LibAss,
) {
	private val tracks = ArrayList<Pointer>(PARTS)
	private val renderers = ArrayList<Pointer>(PARTS)
	private val workers =
		ThreadPoolExecutor(WORKERS, WORKERS, 2L, TimeUnit.SECONDS, ArrayBlockingQueue(WORKERS)).apply {
			allowCoreThreadTimeOut(true)
		}

	private fun render(
		part: Int,
		ms: Long,
	): Long = Pointer.nativeValue(lib.assRenderFrame(renderers[part], tracks[part], ms, null))

	// Future.get() can throw on interruption before the worker has finished.
	// Always drain both tasks before releasing the native lock or disposing.
	fun draw(ms: Long): LongArray {
		val tasks = List(WORKERS) { i -> FutureTask { render(i + 1, ms) } }
		var started = 0
		val heads = LongArray(PARTS)
		try {
			for (task in tasks) {
				workers.execute(task)
				started++
			}
			heads[0] = render(0, ms)
		} finally {
			drain(tasks, started)
		}
		heads[1] = tasks[0].get()
		heads[2] = tasks[1].get()
		return heads
	}

	private fun drain(
		tasks: List<FutureTask<Long>>,
		started: Int,
	) {
		var interrupted = false
		try {
			for (i in 0 until started) {
				interrupted = awaitDone(tasks[i]) || interrupted
			}
		} finally {
			if (interrupted) Thread.currentThread().interrupt()
		}
	}

	private fun awaitDone(task: FutureTask<Long>): Boolean {
		var interrupted = false
		while (!task.isDone) {
			try {
				task.get()
			} catch (_: InterruptedException) {
				interrupted = true
			} catch (_: java.util.concurrent.ExecutionException) {
				// draw() reads the failure after joining the other worker.
				break
			}
		}
		return interrupted
	}

	fun close() {
		workers.shutdown()
		tracks.forEach(lib::assFreeTrack)
		renderers.forEach(lib::assRendererDone)
	}

	companion object {
		private const val PARTS = 3
		private const val WORKERS = PARTS - 1
		private const val GLYPHS_PER_PART = 500
		private const val BITMAP_MIB_PER_PART = 4

		fun create(
			lib: LibAss,
			library: Pointer,
			plan: AssDrawingGroups,
			configure: (Pointer) -> Unit,
		): GroupedMasks? {
			val masks = GroupedMasks(lib)
			var complete = false
			try {
				for (script in plan.scripts) {
					val track = lib.assReadMemory(library, script, SizeT(script.size), null) ?: return null
					masks.tracks.add(track)
					val target = lib.assRendererInit(library) ?: return null
					masks.renderers.add(target)
					configure(target)
					// Keep the combined bitmap limit below 32 MiB with the
					// normal 15 MiB direct cache. Never retain these at peak.
					lib.assSetCacheLimits(target, GLYPHS_PER_PART, BITMAP_MIB_PER_PART)
				}
				complete = true
				return masks
			} finally {
				if (!complete) masks.close()
			}
		}
	}
}

// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.FutureTask
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * All calls are serialized by NativeAssRenderer. Only the font blobs are
 * shared, read-only until every task has finished. Each part owns a distinct
 * parser, renderer, FreeType instance and output list.
 */
internal class GroupedMasks private constructor(
	private val lib: LibAss,
) {
	private val tracks = ArrayList<Pointer>(3)
	private val renderers = ArrayList<Pointer>(3)
	private val workers =
		ThreadPoolExecutor(2, 2, 2L, TimeUnit.SECONDS, ArrayBlockingQueue(2)).apply {
			allowCoreThreadTimeOut(true)
		}

	private fun render(
		part: Int,
		ms: Long,
	): Long = Pointer.nativeValue(lib.assRenderFrame(renderers[part], tracks[part], ms, null))

	// Future.get() can throw on interruption before the worker has finished.
	// Always drain both tasks before releasing the native lock or disposing.
	fun draw(ms: Long): LongArray {
		val tasks = List(2) { i -> FutureTask { render(i + 1, ms) } }
		var started = 0
		var interrupted = false
		val heads = LongArray(3)
		try {
			for (task in tasks) {
				workers.execute(task)
				started++
			}
			heads[0] = render(0, ms)
		} finally {
			try {
				for (i in 0 until started) {
					while (!tasks[i].isDone) {
						try {
							tasks[i].get()
						} catch (_: InterruptedException) {
							interrupted = true
						} catch (_: java.util.concurrent.ExecutionException) {
							// Propagate only after joining the other worker.
						}
					}
				}
			} finally {
				if (interrupted) Thread.currentThread().interrupt()
			}
		}
		heads[1] = tasks[0].get()
		heads[2] = tasks[1].get()
		return heads
	}

	fun close() {
		workers.shutdown()
		tracks.forEach(lib::assFreeTrack)
		renderers.forEach(lib::assRendererDone)
	}

	companion object {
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
					val track = lib.assReadMemory(library, script, script.size, null) ?: return null
					masks.tracks.add(track)
					val target = lib.assRendererInit(library) ?: return null
					masks.renderers.add(target)
					configure(target)
					// Keep the combined bitmap limit below 32 MiB with the
					// normal 15 MiB direct cache. Never retain these at peak.
					lib.assSetCacheLimits(target, 500, 4)
				}
				complete = true
				return masks
			} finally {
				if (!complete) masks.close()
			}
		}
	}
}

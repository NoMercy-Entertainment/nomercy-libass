// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import java.nio.ByteBuffer

internal typealias MaskPacker = (Long, ByteBuffer, Int, Int) -> Int

/** A preview may advance libass's comparison state, never the displayed frame. */
internal class NativeAssPreview(
	private val session: NativeAssSession,
) {
	private class Stills(
		val clips: LongArray,
		val save: (Long, Long) -> Boolean,
	)

	private class Preview(
		val owner: Any,
		val spans: StaticAssSpans,
		val ms: Long,
		val next: Long,
		val cache: DirectMaskBudget?,
		val samples: LongArray? = null,
		val stills: Stills? = null,
	) {
		@Volatile var cancelled = false
	}

	private val gate = Any()
	private var warming: Preview? = null

	private fun ready(
		id: Any,
		index: StaticAssSpans,
		ms: Long,
	): Boolean =
		session.acceptsMasks(id) &&
			session.source.spans === index &&
			!session.comparisonAhead &&
			!session.fontsDirty &&
			index.sameStill(session.lastTime, ms)

	fun schedule(
		id: Any,
		ms: Long,
		cache: DirectMaskBudget? = null,
		queue: MaskReadAhead? = null,
		pack: MaskPacker? = null,
	): (() -> Long?)? {
		if (!session.lock.tryLock()) return null
		try {
			val index = session.source.spans?.takeIf { ready(id, it, ms) }
			if (index == null || queue?.hasLaterStill(ms) == true) return null
			val stills = if (cache?.adaptive == true) capture(index, ms, queue, pack) else null
			val next = stills?.clips?.last() ?: index.upcomingStill(ms)
			val job =
				if (next != null) {
					Preview(id, index, ms, next, cache, stills = stills)
				} else {
					motion(id, index, ms, cache)
				}
			return if (job == null) null else ({ warm(job) })
		} finally {
			session.lock.unlock()
		}
	}

	private fun capture(
		index: StaticAssSpans,
		ms: Long,
		queue: MaskReadAhead?,
		pack: MaskPacker?,
	): Stills? {
		if (queue == null || pack == null) return null
		val clips = index.upcomingBlurredClip(ms) ?: return null
		val ticket = queue.beginStills()
		return ticket?.let { token ->
			Stills(clips) { pts, address ->
				queue.saveStill(token, pts) { bytes, start, size -> pack(address, bytes, start, size) }
			}
		}
	}

	private fun motion(
		id: Any,
		index: StaticAssSpans,
		ms: Long,
		cache: DirectMaskBudget?,
	): Preview? {
		if (!session.tvSurface || cache == null) return null
		val next = index.upcomingMotion(ms) ?: return null
		return cache.samples(ms, next)?.let { Preview(id, index, ms, next, cache, it) }
	}

	// Publish only while holding the native lock. Never block on that
	// lock while holding the gate used by an actual draw.
	private fun begin(job: Preview): Boolean =
		synchronized(gate) {
			if (!session.lock.tryLock()) return false
			val stale = job.samples != null && job.cache?.last != job.ms
			if (stale || !ready(job.owner, job.spans, job.ms)) {
				session.lock.unlock()
				return false
			}
			warming = job
			true
		}

	private fun warm(job: Preview): Long? =
		synchronized(job) {
			if (!begin(job)) return null
			try {
				val target = checkNotNull(session.renderer)
				val loaded = checkNotNull(session.source.pointer)
				session.comparisonAhead = true
				when {
					job.stills != null -> warmStills(job, job.stills, target, loaded)
					job.samples != null -> warmMotion(job, job.samples, target, loaded)
					else -> {
						session.lib.assRenderFrame(target, loaded, job.next, null)
						job.next
					}
				}
			} finally {
				synchronized(gate) {
					warming = null
					session.lock.unlock()
				}
			}
		}

	private fun stop(
		job: Preview,
		began: Long,
		budget: Long,
	): Boolean = job.cancelled || !session.arrivals.isEmpty() || System.nanoTime() - began >= budget

	private fun warmStills(
		job: Preview,
		stills: Stills,
		target: Pointer,
		loaded: Pointer,
	): Long? {
		val began = System.nanoTime()
		for (pts in stills.clips) {
			if (stop(job, began, STILL_NS)) return null
			val image = session.lib.assRenderFrame(target, loaded, pts, null)
			if (!stills.save(pts, Pointer.nativeValue(image))) return null
		}
		return job.next
	}

	private fun warmMotion(
		job: Preview,
		samples: LongArray,
		target: Pointer,
		loaded: Pointer,
	): Long? {
		val began = System.nanoTime()
		val cache = checkNotNull(job.cache)
		cache.retain(samples.last())
		session.releaseGroups()
		session.setBudget(target, cache.peakMiB)
		var warmed = false
		for (pts in samples) {
			if (stop(job, began, MOTION_NS)) break
			session.lib.assRenderFrame(target, loaded, pts, null)
			warmed = true
		}
		return if (warmed) job.next else null
	}

	// Only wait for a speculative call, never a track load or unrelated I/O.
	fun keepStill(
		id: Any,
		ms: Long,
		repaint: Boolean,
	): Boolean {
		val job = synchronized(gate) { warming } ?: return false
		val unchanged = !repaint && id === job.owner
		val valid = unchanged && session.arrivals.isEmpty()
		if (valid && job.spans.sameStill(job.ms, ms)) return true
		job.cancelled = true
		synchronized(job) { }
		return false
	}

	private companion object {
		const val STILL_NS = 300_000_000L
		const val MOTION_NS = 200_000_000L
	}
}

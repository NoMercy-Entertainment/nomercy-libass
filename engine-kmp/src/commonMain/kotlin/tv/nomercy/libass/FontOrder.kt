// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.libass.AssFontNames

private val STYLE_RESET = Regex("""\\r([^\\}]+)""")

internal class FontPosition(
	private val limits: GovernorOptions = GovernorOptions(),
) {
	var at = 0L
	var plan: List<PlannedRange> = emptyList()

	// The immediate window only affects priority. A cue never waits for a font.
	fun priority(
		start: Long,
		end: Long,
	): Long {
		if (end <= at) return Long.MAX_VALUE
		if (start <= at) return Long.MIN_VALUE
		val skipped =
			plan.any { range ->
				val inside = range.startMs <= start && end <= range.endMs
				inside && at < range.startMs
			}
		val lead = start - at
		return when {
			skipped -> Long.MAX_VALUE
			lead <= limits.blockingWindowMs -> lead - limits.blockingWindowMs - 1
			lead < limits.prefetchLeadMs -> lead
			else -> Long.MAX_VALUE
		}
	}
}

// Keep only timestamp pairs while downloads are pending, never dialogue or drawing text.
private class Uses {
	private var times = LongArray(16)
	private var size = 0

	fun add(
		start: Long,
		end: Long,
	) {
		val sameStart = size > 0 && times[size - 2] == start
		if (sameStart && times[size - 1] == end) return
		if (size == times.size) times = times.copyOf(size * 2)
		times[size++] = start
		times[size++] = end
	}

	fun priority(position: FontPosition): Long {
		var rank = Long.MAX_VALUE
		for (i in 0 until size step 2) {
			rank = minOf(rank, position.priority(times[i], times[i + 1]))
			if (rank == Long.MIN_VALUE) break
		}
		return rank
	}
}

private const val MS_PER_SECOND = 1000L

internal class FontOrder(
	private val position: FontPosition,
	// False for a track in parts: its lines are not known yet, so nothing can wait.
	private val timed: Boolean = true,
) : AssFontNames.Observer {
	/** Files no line needs yet, by address. */
	val deferred = linkedMapOf<String, AssetRef>()
	private var checkedSecond = -1L
	private var checkedPlan: List<PlannedRange>? = null
	private val fields = AssEventFormat()
	private val styles = mutableMapOf<String, Uses>()
	private val uses = mutableMapOf<String, Uses>()
	private val families = mutableMapOf<String, List<String>>()

	private fun usesFor(name: String): Uses = uses.getOrPut(name.lowercase()) { Uses() }

	override fun style(
		line: String,
		family: String,
	) {
		val name =
			line
				.substringAfter(':')
				.substringBefore(',')
				.trim()
				.lowercase()
		styles[name] = usesFor(family)
	}

	override fun format(line: String) = fields.readFormat(line)

	override fun dialogue(
		line: String,
		overrides: List<String>,
	) {
		val start = fields.start(line) ?: return
		val end = fields.end(line) ?: return
		if (end <= start) return
		val style =
			fields
				.style(line)
				?.trim()
				?.removePrefix("*")
				?.lowercase()
		(styles[style] ?: styles["default"])?.add(start, end)
		for (name in overrides) usesFor(name).add(start, end)
		for (reset in STYLE_RESET.findAll(line)) {
			styles[reset.groupValues[1].trim().lowercase()]?.add(start, end)
		}
	}

	fun candidate(
		url: String,
		names: List<String>,
	) {
		families[url] = names.map { it.lowercase() }
	}

	// All workers share one iterator on the engine dispatcher. Only unclaimed
	// files are re-ordered when the player supplies a new time or skip plan.
	fun queue(refs: List<AssetRef>): Iterator<AssetRef> {
		if (families.isEmpty()) return refs.iterator()
		return iterator {
			val pending = refs.indices.toMutableList()
			var at: Long? = null
			var plan: List<PlannedRange>? = null
			var ranks = emptyMap<String, Long>()
			while (pending.isNotEmpty()) {
				if (at != position.at || plan !== position.plan) {
					at = position.at
					plan = position.plan
					ranks = ranks()
					val order = compareByDescending<Int> { priority(refs[it].url, ranks) }.thenByDescending { it }
					pending.sortWith(order)
				}
				// The last one is the soonest due: when it can wait, so can every other.
				if (timed && priority(refs[pending.last()].url, ranks) == Long.MAX_VALUE) {
					pending.forEach { deferred[refs[it].url] = refs[it] }
					pending.clear()
				} else {
					val next = refs[pending.removeAt(pending.lastIndex)]
					deferred.remove(next.url)
					yield(next)
				}
			}
		}
	}

	/** The deferred files the position calls for now. Looked at once a second of playback. */
	fun wake(): List<AssetRef> {
		val second = position.at / MS_PER_SECOND
		val seen = second == checkedSecond && position.plan === checkedPlan
		if (deferred.isEmpty() || seen) return emptyList()
		checkedSecond = second
		checkedPlan = position.plan
		val ranks = ranks()
		val due = deferred.values.filter { priority(it.url, ranks) < Long.MAX_VALUE }
		due.forEach { deferred.remove(it.url) }
		return due
	}

	private fun ranks(): Map<String, Long> = uses.mapValues { it.value.priority(position) }

	// Files without families have no timing. Keep them ahead of prefetch, as on web.
	private fun priority(
		url: String,
		ranks: Map<String, Long>,
	): Long = families[url]?.minOfOrNull { ranks[it] ?: Long.MAX_VALUE } ?: 0L
}

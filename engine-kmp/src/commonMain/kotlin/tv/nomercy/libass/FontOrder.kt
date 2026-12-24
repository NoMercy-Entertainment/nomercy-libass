// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.subtitles.AssFontNames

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

internal class FontOrder(
	private val position: FontPosition,
) : AssFontNames.Observer {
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
			while (pending.isNotEmpty()) {
				if (at != position.at || plan !== position.plan) {
					at = position.at
					plan = position.plan
					val ranks = uses.mapValues { it.value.priority(position) }
					val order = compareByDescending<Int> { priority(refs[it].url, ranks) }.thenByDescending { it }
					pending.sortWith(order)
				}
				yield(refs[pending.removeAt(pending.lastIndex)])
			}
		}
	}

	// Files without families have no timing. Keep them ahead of prefetch, as on web.
	private fun priority(
		url: String,
		ranks: Map<String, Long>,
	): Long = families[url]?.minOfOrNull { ranks[it] ?: Long.MAX_VALUE } ?: 0L
}

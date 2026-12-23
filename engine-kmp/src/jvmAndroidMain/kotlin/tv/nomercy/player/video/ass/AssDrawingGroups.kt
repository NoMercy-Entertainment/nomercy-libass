// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import tv.nomercy.player.video.ass.AssDrawingScript.Row
import tv.nomercy.player.video.ass.AssDrawingScript.Span

/**
 * Only split a complete, explicitly positioned layer. Retain the original
 * dialogue lines and their relative order. libass still handles every tag.
 * Each other layer stays together, including any collision handling.
 */
internal class AssDrawingGroups private constructor(
	val scripts: List<ByteArray>,
	private val windows: List<LongRange>,
) {
	fun contains(ms: Long): Boolean = windows.any { ms in it }

	fun near(ms: Long): Boolean = windows.any { ms >= it.first - WARM_UP_MS && ms <= it.last }

	companion object {
		private const val WARM_UP_MS = 4000L
		private const val MAX_GROUPS = 64
		private const val MIN_DRAWINGS = 24
		private const val FIRST_SHARE = 5

		fun index(content: ByteArray): AssDrawingGroups? {
			val script = AssDrawingScript.read(content) ?: return null
			val windows = assignGroups(script.rows) ?: return null
			return script.scripts(content)?.let { AssDrawingGroups(it, windows) }
		}

		private fun assignGroups(rows: List<Row>): List<LongRange>? {
			val candidates =
				rows
					.filter { it.drawing }
					.groupingBy { it.span }
					.eachCount()
					.filterValues { it >= MIN_DRAWINGS }
					.keys
					.sortedBy { it.start }
			if (candidates.size > MAX_GROUPS) return null
			return windowsFor(rows, candidates)
		}

		private fun windowsFor(
			rows: List<Row>,
			candidates: List<Span>,
		): List<LongRange>? {
			val windows = ArrayList<LongRange>()
			for (cluster in candidates) {
				if (windows.isNotEmpty() && windows.last().last >= cluster.start) return null
				val active = rows.filter { it.span.start < cluster.end && it.span.end > cluster.start }
				val middle = active.filter { it.span.layer == cluster.layer }
				// Only explicitly moving drawings are exempt from collision placement.
				if (middle.any { it.span != cluster || !it.drawing }) continue
				if (!assignLayers(active, cluster.layer, middle.size)) return null
				windows.add(cluster.start until cluster.end)
			}
			return windows.takeIf { it.isNotEmpty() }
		}

		private fun assignLayers(
			rows: List<Row>,
			layer: Int,
			count: Int,
		): Boolean {
			// Leave room on the first worker for the lower text layers.
			val first = count / FIRST_SHARE
			val second = first + (count - first) / 2
			var index = 0
			for (row in rows) {
				val part =
					when {
						row.span.layer < layer -> 0
						row.span.layer > layer -> 2
						else -> drawingPart(index++, first, second)
					}
				if (row.part != -1 && row.part != part) return false
				row.part = part
			}
			return true
		}

		private fun drawingPart(
			index: Int,
			first: Int,
			second: Int,
		): Int =
			when {
				index < first -> 0
				index < second -> 1
				else -> 2
			}
	}
}

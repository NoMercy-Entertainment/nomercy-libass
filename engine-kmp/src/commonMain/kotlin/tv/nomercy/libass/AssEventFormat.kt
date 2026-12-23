// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import tv.nomercy.player.video.ass.timing.AssTrackModel

// Read individual fields without splitting a potentially large vector drawing.
internal class AssEventFormat {
	private var startField = 1
	private var endField = 2
	private var styleField = 3

	fun readFormat(line: String) {
		val fields = line.substringAfter(':').split(',').map { it.trim().lowercase() }
		val start = fields.indexOf("start")
		val end = fields.indexOf("end")
		if (start >= 0 && end >= 0) {
			startField = start
			endField = end
			styleField = fields.indexOf("style")
		}
	}

	fun start(line: String): Long? = field(line, startField)?.let(AssTrackModel::parseTime)

	fun end(line: String): Long? = field(line, endField)?.let(AssTrackModel::parseTime)

	fun style(line: String): String? = if (styleField < 0) null else field(line, styleField)

	private fun field(
		line: String,
		field: Int,
	): String? {
		var start = line.indexOf(':') + 1
		repeat(field) {
			start = line.indexOf(',', start) + 1
			if (start == 0) return null
		}
		val comma = line.indexOf(',', start)
		val stop = if (comma < 0) line.length else comma
		return line.substring(start, stop)
	}
}

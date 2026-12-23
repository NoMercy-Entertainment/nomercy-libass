// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

private const val STYLE_PREFIX_LENGTH = 6
private val FONT_OVERRIDE = Regex("""\\fn([^\\}]+)""")

// Which fonts an .ass file actually asks for.
//
// A faithful port of the Android extractor rather than a fresh reading of the
// spec, because the Android one has been in front of real files for a year and
// this must not disagree with it.
public object AssFontNames {
	// Fonts are named in two places and both matter. A style names one for every
	// line that uses it; an inline \fn override names one for a single line, and
	// a file whose styles all say Arial can still need three others.
	public fun parse(content: String): List<String> {
		val scanner = Scanner()
		content.lineSequence().forEach(scanner::read)
		return scanner.fonts.toList()
	}

	internal interface Observer {
		fun style(
			line: String,
			family: String,
		)

		fun format(line: String)

		fun dialogue(
			line: String,
			overrides: List<String>,
		)
	}

	internal class Scanner(
		private val observer: Observer? = null,
	) {
		val fonts = linkedSetOf<String>()
		private var section = Section.Other

		fun read(raw: String) {
			val line = raw.removePrefix("\uFEFF").trim()
			val heading = sectionOf(line)
			if (heading != null) {
				section = heading
				return
			}
			when (section) {
				Section.Styles -> {
					if (line.startsWith("Style:", ignoreCase = true)) {
						val family = styleFont(line) ?: return
						fonts.add(family)
						observer?.style(line, family)
					}
				}

				Section.Events -> event(line)
				Section.Other -> Unit
			}
		}

		private fun event(line: String) {
			if (line.startsWith("Format:", ignoreCase = true)) {
				observer?.format(line)
			} else if (isEventLine(line)) {
				val names = FONT_OVERRIDE.findAll(line).mapNotNull { keep(it.groupValues[1]) }.toList()
				fonts.addAll(names)
				if (line.startsWith("Dialogue:", ignoreCase = true)) observer?.dialogue(line, names)
			}
		}
	}

	private enum class Section { Styles, Events, Other }

	private fun sectionOf(line: String): Section? =
		when {
			line.equals("[V4+ Styles]", ignoreCase = true) -> Section.Styles
			line.equals("[V4 Styles]", ignoreCase = true) -> Section.Styles
			line.equals("[Events]", ignoreCase = true) -> Section.Events
			line.startsWith("[") && line.endsWith("]") -> Section.Other
			else -> null
		}

	// Style: Name,Fontname,Fontsize,... — the font is the second field, and a
	// style line with fewer is malformed rather than fontless.
	private fun styleFont(line: String): String? {
		val fields: List<String> = line.substring(STYLE_PREFIX_LENGTH).split(',')
		if (fields.size < 2) return null
		return keep(fields[1])
	}

	private fun isEventLine(line: String): Boolean =
		line.startsWith("Dialogue:", ignoreCase = true) || line.startsWith("Comment:", ignoreCase = true)

	// Arial is skipped on purpose. It is libass's own fallback and every player
	// already has it, so fetching it costs a request that can only return what
	// was going to be used anyway.
	private fun keep(candidate: String): String? {
		val name: String = candidate.trim()
		return if (name.isEmpty() || name == "Arial") null else name
	}
}

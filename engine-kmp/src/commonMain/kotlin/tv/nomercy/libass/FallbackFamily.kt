// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

// libass resolves each exact face first. Its single default family
// should follow the dialogue style when a matching face is available.
internal class FallbackFamily {
	private val families = mutableSetOf<String>()
	private var desired = "sans"

	fun add(name: String) {
		families += name
	}

	fun clear() {
		families.clear()
	}

	fun select(header: String) {
		val styles =
			header
				.lineSequence()
				.map { it.trim() }
				.filter { it.startsWith("Style:", ignoreCase = true) }
				.map { it.substringAfter(':').split(',', limit = 3) }
				.filter { it.size >= 2 }
				.toList()
		val dialogue = styles.firstOrNull { it.first().trim().equals("default", ignoreCase = true) }
		desired = style((dialogue ?: styles.firstOrNull())?.get(1).orEmpty())
	}

	// Once a shipped script font is in, it is the default, so libass searches it for letters.
	fun family(bundled: String): String =
		when {
			SCRIPT_FONT_FAMILY in families -> SCRIPT_FONT_FAMILY
			desired == "sans" -> bundled
			else -> families.firstOrNull { style(it) == desired } ?: bundled
		}

	private fun style(name: String): String {
		val lower = name.lowercase()
		return when {
			mono.containsMatchIn(lower) -> "mono"
			"sans" !in lower && serif.containsMatchIn(lower) -> "serif"
			else -> "sans"
		}
	}

	private companion object {
		val mono = Regex("mono|courier|consolas|cousine|menlo|typewriter|inconsolata")
		val serif = Regex("serif|times|georgia|garamond|gelasio|baskerville|palatino|cambria|mincho")
	}
}

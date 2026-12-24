// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private val FONT_EXTENSIONS = setOf(".ttf", ".otf", ".woff", ".woff2", ".ttc", ".eot")
private val PATH_KEYS = listOf("url", "file", "file_name", "path", "href")

// Where a font file lives, from a manifest whose shape is not guaranteed.
//
// A fonts.json in the wild is an array of paths, or an array of objects with the
// path under one of several key names, or a map of name to path, or an object
// with an array somewhere inside it. Every one of those has been seen. Reading
// them all is not indulgence: a manifest this cannot read is a subtitle that
// renders in the wrong typeface with nothing reported, and the shape varies by
// who produced the file rather than by anything under our control.
//
// A faithful port of the Android loader, which has been in front of real
// manifests.
public object FontManifest {
	private val lenient =
		Json {
			ignoreUnknownKeys = true
			isLenient = true
		}

	// Font file name, lowercased, to the URL it resolves to.
	//
	// Keyed by file name rather than by the manifest's own key, because the name
	// is what an .ass file's font reference eventually matches against and the
	// manifest key is whatever the producer felt like.
	public fun parse(
		manifestJson: String,
		manifestUrl: String,
	): Map<String, String> = files(manifestJson, manifestUrl).orEmpty().keys.associateBy { fileNameOf(it).lowercase() }

	// The engine uses full URLs. Different directories or versions can carry
	// distinct faces with the same basename. Merge aliases only for the same URL.
	internal fun files(
		manifestJson: String,
		manifestUrl: String,
	): Map<String, List<String>>? {
		val root = runCatching { lenient.parseToJsonElement(manifestJson) }.getOrNull() ?: return null
		if (root is JsonArray && root.isEmpty()) return emptyMap()

		val path = pathOf(manifestUrl)
		return collectFiles(root, path.take(path.lastIndexOf('/') + 1)).ifEmpty { null }
	}

	private fun collectFiles(
		root: JsonElement,
		base: String,
	): Map<String, List<String>> {
		val entries = linkedMapOf<String, MutableList<String>>()
		val items = if (root is JsonArray) root else listOf(root)
		var named = root is JsonArray
		for (entry in items) {
			val names = familyNamesOf(entry as? JsonObject)
			val paths = pathsIn(entry).filter(::looksLikeAFont)
			if (paths.isNotEmpty() && names.isEmpty()) named = false
			for (path in paths) {
				val url = resolve(path, base)
				entries.getOrPut(url) { mutableListOf() }.addAll(names)
			}
		}
		return if (named) entries else entries.mapValues { emptyList() }
	}

	// Keep the filename view for callers of the original public API.
	public fun families(manifestJson: String): Map<String, List<String>> {
		val entries = files(manifestJson, "").orEmpty()
		if (entries.values.any { it.isEmpty() }) return emptyMap()
		return entries.mapKeys { fileNameOf(it.key).lowercase() }
	}

	private fun familyNamesOf(obj: JsonObject?): List<String> =
		(obj?.takeIf { pathOfEntry(it) != null }?.get("family") as? JsonArray)
			?.mapNotNull { name -> (name as? JsonPrimitive)?.takeIf { it.isString }?.content }
			.orEmpty()

	// Everything the manifest could reasonably be, flattened to paths.
	private fun pathsIn(element: JsonElement): List<String> =
		when (element) {
			is JsonPrimitive -> if (element.isString) listOf(element.content) else emptyList()
			is JsonArray -> element.flatMap(::pathsIn)
			is JsonObject -> pathsInObject(element)
		}

	// An object naming its path under one of the known keys is one entry.
	private fun pathOfEntry(obj: JsonObject): String? =
		PATH_KEYS.firstNotNullOfOrNull { key ->
			(obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
		}

	// Otherwise it is a container: a map of name to path, or an object with
	// the real list nested somewhere inside.
	private fun pathsInObject(obj: JsonObject): List<String> =
		pathOfEntry(obj)?.let(::listOf) ?: obj.values.flatMap(::pathsIn)

	// Filtered by extension because a manifest carries more than fonts —
	// stylesheets, thumbnails, the subtitle itself — and handing libass a PNG
	// fails in a way that surfaces as a missing glyph.
	private fun looksLikeAFont(path: String): Boolean {
		val name: String = fileNameOf(path).lowercase()
		return FONT_EXTENSIONS.any { name.endsWith(it) }
	}

	private fun pathOf(url: String): String = url.substringBefore('?').substringBefore('#')

	private fun fileNameOf(path: String): String = pathOf(path).substringAfterLast('/')

	// A manifest may list absolute URLs or paths relative to itself. Resolving
	// against the manifest's own location is what makes both work without the
	// caller having to know which it got.
	private fun resolve(
		path: String,
		base: String,
	): String {
		if (path.startsWith("http://", ignoreCase = true) || path.startsWith("https://", ignoreCase = true)) return path
		return base + path.removePrefix("/")
	}
}

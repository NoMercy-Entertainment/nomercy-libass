// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import tv.nomercy.player.video.ass.AssPlatformContext
import tv.nomercy.player.video.ass.AssRenderers
import tv.nomercy.player.video.subtitles.AssFontNames
import tv.nomercy.player.video.subtitles.FontManifest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val MANIFEST_FIELD = "manifest"

internal fun fixture(name: String): String = requireNotNull(ContractTest::class.java.getResource("/$name")).readText()

class ContractTest {
	@Test
	fun sharedNameTables() {
		for (case in Json.parseToJsonElement(fixture("name-table.json")).jsonArray) {
			val row = case.jsonObject
			val bytes =
				java.util.Base64
					.getDecoder()
					.decode(row.getValue("bytes").jsonPrimitive.content)
			val actual =
				tv.nomercy.player.video.subtitles.TtfNameParser
					.extractFontNames(bytes, "")
			val expected = row.getValue("names").jsonArray.map { it.jsonPrimitive.content }
			assertEquals(expected, actual.filter { it.isNotBlank() }.map { it.lowercase() })
		}
	}

	@Test
	fun sharedFontCases() {
		for (case in Json.parseToJsonElement(fixture("fonts.json")).jsonArray) {
			val row: JsonObject = case.jsonObject

			fun values(key: String) = row.getValue(key).jsonArray.map { it.jsonPrimitive.content }
			assertEquals(values("names"), AssFontNames.parse(row.getValue("script").jsonPrimitive.content))
			val paths = FontManifest.parse(row.getValue(MANIFEST_FIELD).toString(), "https://example.org/fonts.json")
			assertEquals(values("paths").map { "https://example.org/$it" }, paths.values.toList())
		}
	}

	@Test
	fun sharedFontLocations() {
		val input = Json.parseToJsonElement(fixture("font-sources.json")).jsonObject
		for (case in input.getValue("locations").jsonArray) {
			val row = case.jsonObject
			val manifest = row.getValue(MANIFEST_FIELD).jsonPrimitive.content
			val files = FontManifest.parse("[${row.getValue("file")}]", manifest)
			assertEquals(row.getValue("expected").jsonPrimitive.content, files.values.single(), manifest)
		}
	}

	@Test
	fun sharedFontSourceSelection() =
		runTest {
			val input = Json.parseToJsonElement(fixture("font-sources.json")).jsonObject
			val source = TrackSource.Text(input.getValue("script").jsonPrimitive.content)
			val base = "https://example.org/files/"
			val manifest = base + "fonts.json"
			val mismatches = mutableListOf<String>()
			for (case in input.getValue("cases").jsonArray) {
				val row = case.jsonObject

				val expected = row.getValue("expected").jsonArray.map { base + it.jsonPrimitive.content }
				val direct = row["direct"]?.jsonArray.orEmpty().map { base + it.jsonPrimitive.content }
				val fonts = FontSources(manifest, direct)
				val assets =
					Assets({ url, _ ->
						assertEquals(manifest, url)
						row.getValue(MANIFEST_FIELD).toString().encodeToByteArray()
					}) { throw it }
				val actual = assets.resolve(TrackInput("id", source, fonts)).refs.map { it.url }
				if (actual != expected) mismatches += row.getValue("description").jsonPrimitive.content
			}
			assertTrue(mismatches.isEmpty(), mismatches.joinToString())
		}

	@Test
	fun realLibraryRendersAndClears() {
		val native = assertNotNull(AssRenderers.create(AssPlatformContext()), AssRenderers.whyUnavailable())
		try {
			native.frameSize(320, 180)
			native.loadTrack(fixture("move.ass"))
			val first = assertNotNull(native.render(10)).images.first().x
			assertTrue(assertNotNull(native.render(8000)).images.first().x > first)
			assertTrue(assertNotNull(native.render(10000)).images.isEmpty())
		} finally {
			native.release()
		}
	}
}

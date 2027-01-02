// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass.fonts

import okio.Path.Companion.toPath
import okio.fakefilesystem.FakeFileSystem
import tv.nomercy.libass.fontWithNames
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

// The cache, driven against a filesystem the test owns.
//
// A real directory would race whatever else is writing to temp and would make
// the eviction rules untestable — thirty days cannot be waited for. A fake
// filesystem lets the rules be driven to their edges, which is where they are
// wrong.
class TwoTierFontCacheTest {
	private val fs = FakeFileSystem()
	private val cache = TwoTierFontCache(fs, "/cache".toPath())

	@Test
	fun aFontComesBackUnderTheNameAScriptWillAskFor() {
		cache.put("whatever-the-file-was-called.ttf", fontCacheBytes(1), assName = "Gandhi Sans")

		assertEquals("Gandhi Sans", cache.get("whatever-the-file-was-called.ttf")?.registerName)
	}

	@Test
	fun listsStoredFontsAndDeletesOneByItsName() {
		cache.put("One.ttf", fontCacheBytes(1, size = 32), assName = "One")
		cache.put("Two.ttf", fontCacheBytes(2, size = 48), assName = "Two")

		assertEquals(
			listOf(StoredFile("One.ttf", 32, listOf("One")), StoredFile("Two.ttf", 48, listOf("Two"))),
			cache.list(),
		)

		cache.delete("One.ttf")

		assertEquals(listOf("Two.ttf"), cache.list().map { it.url })
		assertEquals(1, fs.list("/cache/fonts".toPath()).size)
	}

	@Test
	fun clearingTheMemoryKeepsTheFilesAndReadsThemAgain() {
		cache.put("one.ttf", fontCacheBytes(1), assName = "One")

		cache.clearMemory()

		assertEquals("One", cache.get("one.ttf")?.registerName)
	}

	@Test
	fun theSameFontUnderTwoNamesIsStoredOnce() {
		// An anime series attaches the same three fonts to every episode, often
		// under slightly different filenames. Keyed by name that is twelve
		// copies on disk; keyed by content it is one.
		val shared: ByteArray = fontCacheBytes(7)
		cache.put("ep01-font.ttf", shared, assName = "Shared")
		cache.put("ep02-font.ttf", shared, assName = "Shared")

		val files: Int = fs.list("/cache/fonts".toPath()).size

		assertEquals(1, files, "the same bytes were written twice")
	}

	@Test
	fun differentFontsAreStoredSeparately() {
		cache.put("a.ttf", fontCacheBytes(1), assName = "A")
		cache.put("b.ttf", fontCacheBytes(2), assName = "B")

		assertEquals(2, fs.list("/cache/fonts".toPath()).size)
	}

	@Test
	fun oneFaceUnderSeveralPathsIsRegisteredOnce() {
		cache.put("regular.ttf", fontCacheBytes(1), assName = "Gandhi Sans")
		cache.put("also-regular.otf", fontCacheBytes(1), assName = "Another alias")
		val renderer = RecordingRenderer()

		cache.registerInto(renderer, requiredFamilies = emptySet(), nowMs = 1_000)

		assertEquals(listOf("Gandhi Sans"), renderer.added)
	}

	@Test
	fun aFamilyRequestIncludesRegularEvenWhenItalicWasRegisteredFirst() {
		cache.put("italic.ttf", fontWithNames("Marker SD Italic", "Marker SD"))
		cache.put("regular.ttf", fontWithNames("Marker SD", "Marker SD"))
		val renderer = RecordingRenderer()

		repeat(2) { cache.registerInto(renderer, setOf("Marker SD"), nowMs = 1_000) }

		assertEquals(listOf("Marker SD Italic", "Marker SD"), renderer.added)
	}

	@Test
	fun aFileWithTwoNamesIsHandedToTheRendererOnce() {
		cache.put("face.ttf", fontWithNames("Face Bold", "Face Family"))
		val renderer = RecordingRenderer()

		cache.registerInto(renderer, requiredFamilies = emptySet(), nowMs = 1_000)

		assertEquals(1, renderer.added.size, "one file went to libass as ${renderer.added}")
	}

	@Test
	fun putKeepsNoFontBytesOnTheHeap() {
		// The disk is the cache of the bytes; memory only remembers the names.
		cache.put("heavy.ttf", fontCacheBytes(3, size = 256), assName = "Heavy")
		fs.deleteRecursively("/cache/fonts".toPath(), mustExist = false)

		assertNull(cache.get("heavy.ttf"), "the bytes were still held in memory")
	}

	@Test
	fun registeringTwiceIntoTheSameRendererIsFree() {
		cache.put("a.ttf", fontCacheBytes(1), assName = "A")
		val renderer = RecordingRenderer()

		cache.registerInto(renderer, emptySet(), nowMs = 1_000)
		cache.registerInto(renderer, emptySet(), nowMs = 2_000)

		assertEquals(1, renderer.added.size, "the same font was pushed twice")
	}

	@Test
	fun aRebuiltRendererGetsEveryFontAgain() {
		// The failure this guards is a title whose first styled line renders in
		// the wrong typeface after the surface was recreated — a rotation, a
		// return from background — because the cache still believed the old
		// renderer's registrations counted.
		cache.put("a.ttf", fontCacheBytes(1), assName = "A")
		cache.registerInto(RecordingRenderer(), emptySet(), nowMs = 1_000)

		cache.rendererChanged()
		val rebuilt = RecordingRenderer()
		cache.registerInto(rebuilt, emptySet(), nowMs = 2_000)

		assertEquals(listOf("A"), rebuilt.added, "a rebuilt renderer was left without its fonts")
	}

	@Test
	fun onlyTheFamiliesAScriptAsksForAreRegistered() {
		// A cache holding a season's worth of fonts should not push all of them
		// at an episode using two. Each one costs a parse and native memory.
		cache.put("used.ttf", fontCacheBytes(1), assName = "Used")
		cache.put("unused.ttf", fontCacheBytes(2), assName = "Unused")
		val renderer = RecordingRenderer()

		cache.registerInto(renderer, requiredFamilies = setOf("Used"), nowMs = 1_000)

		assertEquals(listOf("Used"), renderer.added)
	}
}

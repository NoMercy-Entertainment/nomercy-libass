// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass.fonts

import okio.Path
import okio.Path.Companion.toPath
import okio.fakefilesystem.FakeFileSystem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FontEvictionTest {
	private val fs = FakeFileSystem()
	private val cache = TwoTierFontCache(fs, "/cache".toPath())

	private fun writtenFile(name: String): Path {
		val file = "/cache/fonts/$name".toPath()
		fs.createDirectories(requireNotNull(file.parent))
		fs.write(file) { write(fontCacheBytes(3)) }
		return file
	}

	@Test
	fun expiringAnAliasKeepsTheSharedFileUntilTheLastAliasExpires() {
		cache.put("old.ttf", fontCacheBytes(1), assName = "Old")
		cache.put("current.ttf", fontCacheBytes(1), assName = "Current")
		val renderer = RecordingRenderer()
		cache.registerInto(renderer, emptySet(), nowMs = 0)
		cache.registerInto(renderer, setOf("Current"), nowMs = THIRTY_ONE_DAYS_MS)
		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS)

		assertNull(cache.get("old.ttf"))
		assertEquals("Current", cache.get("current.ttf")?.registerName)
		cache.rendererChanged()
		val rebuilt = RecordingRenderer()
		cache.registerInto(rebuilt, setOf("Current"), nowMs = THIRTY_ONE_DAYS_MS)
		assertEquals(listOf("Current"), rebuilt.added)

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS * 2)
		assertTrue(fs.list("/cache/fonts".toPath()).isEmpty())
	}

	@Test
	fun aFontNobodyHasNeededForAMonthIsDropped() {
		cache.put("old.ttf", fontCacheBytes(1), assName = "Old")
		cache.registerInto(RecordingRenderer(), emptySet(), nowMs = 0)

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS)

		assertNull(cache.get("old.ttf"))
		assertTrue(fs.list("/cache/fonts".toPath()).isEmpty(), "the file outlived its index entry")
	}

	// Kotlin/Native invalidates a copied map entry once its map changes; the JVM does not.
	@Test
	fun fontsThatExpireTogetherAreAllDropped() {
		cache.put("first.ttf", fontCacheBytes(1), assName = "First")
		cache.put("second.ttf", fontCacheBytes(2), assName = "Second")
		cache.registerInto(RecordingRenderer(), emptySet(), nowMs = 0)

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS)

		assertTrue(cache.families().isEmpty())
		assertTrue(fs.list("/cache/fonts".toPath()).isEmpty())
	}

	@Test
	fun aFontUsedYesterdayIsKept() {
		cache.put("recent.ttf", fontCacheBytes(1), assName = "Recent")
		cache.registerInto(RecordingRenderer(), emptySet(), nowMs = THIRTY_ONE_DAYS_MS)

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS + ONE_DAY_MS)

		assertEquals("Recent", cache.get("recent.ttf")?.registerName)
	}

	@Test
	fun aNewFontSurvivesEvictionBeforeRegistration() {
		cache.put("new.ttf", fontCacheBytes(1), assName = "New")

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS)

		assertEquals("New", cache.get("new.ttf")?.registerName)
		assertEquals(1, fs.list("/cache/fonts".toPath()).size)
	}

	@Test
	fun anAdoptedFontSurvivesEvictionBeforeRegistration() {
		val orphan = writtenFile("${"a".repeat(SHA256_HEX)}.ttf")
		cache.adoptOrphans()

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS)

		assertTrue(cache.families().isNotEmpty())
		assertTrue(fs.exists(orphan))
	}

	@Test
	fun aRepeatedRegistrationRefreshesTheLastUsedTime() {
		cache.put("again.ttf", fontCacheBytes(1), assName = "Again")
		val renderer = RecordingRenderer()
		cache.registerInto(renderer, emptySet(), nowMs = ONE_DAY_MS)
		cache.registerInto(renderer, emptySet(), nowMs = THIRTY_ONE_DAYS_MS)

		cache.evictStale(nowMs = THIRTY_ONE_DAYS_MS + ONE_DAY_MS)

		assertEquals("Again", cache.get("again.ttf")?.registerName)
		assertEquals(1, renderer.added.size)
	}

	@Test
	fun aFileLeftBehindByAForceKillIsAdoptedRatherThanDeleted() {
		// The font was written and the process died before the index reached
		// disk. Deleting it throws away something already downloaded and makes
		// the next play fetch it again; adopting it costs one name parse.
		val orphan = writtenFile("${"a".repeat(SHA256_HEX)}.ttf")

		cache.adoptOrphans()

		assertTrue(cache.families().isNotEmpty(), "the orphan was not adopted")
		assertTrue(fs.exists(orphan), "the orphan was deleted rather than adopted")
	}

	@Test
	fun aFileThatIsNotContentAddressedIsLeftAlone() {
		// The cache directory is not necessarily only ours, and a file that does
		// not look like something this class wrote is not this class's to adopt
		// or to delete.
		val stranger = writtenFile("notes.txt")

		cache.adoptOrphans()

		assertTrue(cache.families().isEmpty(), "a stray file was adopted as a font")
		assertTrue(fs.exists(stranger))
	}

	@Test
	fun aFontDeletedUnderneathUsIsAMissRatherThanACrash() {
		// A disk cleaner, a sync, a user clearing storage. Reading a path that
		// is gone would throw on the next episode of whatever they were
		// watching.
		cache.put("gone.ttf", fontCacheBytes(1), assName = "Gone")
		val path = fs.list("/cache/fonts".toPath()).first()
		fs.delete(path)

		// The memory tier still holds it, so this proves the disk path — the
		// second lookup after a cache that has been rebuilt from its index.
		val cold = TwoTierFontCache(fs, "/cache".toPath())
		cold.adoptOrphans()

		assertNull(cold.get("gone.ttf"))
	}

	@Test
	fun anEmptyFontIsRefused() {
		// A zero-byte attachment is a download that failed. Storing it means a
		// hash of nothing in the index and a font that registers as empty.
		cache.put("empty.ttf", ByteArray(0), assName = "Empty")

		assertNull(cache.get("empty.ttf"))
		assertTrue(cache.families().isEmpty())
	}
}

private const val SHA256_HEX = 64
private const val ONE_DAY_MS = 24L * 60 * 60 * 1000
private const val THIRTY_ONE_DAYS_MS = 31L * ONE_DAY_MS

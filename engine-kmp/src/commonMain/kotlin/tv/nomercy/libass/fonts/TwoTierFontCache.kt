// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass.fonts

import okio.FileSystem
import okio.Path
import tv.nomercy.libass.AssRenderer
import tv.nomercy.libass.TtfNameParser

/** One stored font, as [TwoTierFontCache.list] names it. */
public data class StoredFile(
	val url: String,
	val size: Long,
	val families: List<String>,
)

// Fonts, kept in memory and on disk, keyed by what is in them.
//
// An anime series ships the same three fonts attached to every episode. Keyed by
// filename that is twelve copies of the same bytes; keyed by content hash it is
// one, and the second episode registers instantly because the file is already
// there.
//
// Two tiers because the two costs are different. Reading a font off disk is
// milliseconds and parsing its name table is more; holding the parsed result in
// memory turns the second episode of a binge into no work at all, and the disk
// tier is what survives the app being killed.
//
// okio rather than per-platform file APIs, so the eviction and recovery rules
// are written once and can be driven against a filesystem the tests own.
public class TwoTierFontCache(
	fileSystem: FileSystem,
	cacheDir: Path,
) {
	private val files = FontFiles(fileSystem, cacheDir)

	// L1: the resolved family for a font already looked at this session.
	private val memory: MutableMap<String, List<String>> = mutableMapOf()

	// What is on disk, by normalized display name.
	private val index: MutableMap<String, IndexEntry> = mutableMapOf()

	// Content digests already handed to the current renderer.
	private val registered: MutableSet<String> = mutableSetOf()

	private class IndexEntry(
		val url: String,
		val path: Path,
		val assName: String?,
		var lastUsedMs: Long?,
	)

	/** Every stored font, also those a past run of the app left on disk. */
	public fun list(): List<StoredFile> {
		adoptOrphans()
		return index.entries
			.filter { files.exists(it.value.path) }
			.map { StoredFile(it.value.url, files.size(it.value.path), memory[it.key] ?: listOf(it.value.url)) }
	}

	/** Removes a font by the address [list] names it with. A file two names share stays for the other. */
	public fun delete(url: String) {
		val key: String = normalize(url)
		val entry = index.remove(key) ?: return
		memory.remove(key)
		if (index.values.none { it.path == entry.path }) files.delete(entry.path)
	}

	/** Drops what is held in memory; the files stay, and the next use reads them again. */
	public fun clearMemory() {
		memory.clear()
	}

	public fun put(
		displayName: String,
		bytes: ByteArray,
		assName: String? = null,
	) {
		if (bytes.isEmpty()) return

		val path = files.put(displayName, bytes)
		val key: String = normalize(displayName)
		index[key] = IndexEntry(displayName, path, assName, lastUsedMs = null)
		// Names only. The disk holds the bytes; a 23 MB face kept here as well
		// is what filled a 190 MB TV heap.
		memory[key] = canonicalFamilies(displayName, bytes, assName)
	}

	/** The names a cached file answers to, without keeping its bytes. */
	public fun namesOf(displayName: String): List<String>? {
		val key: String = normalize(displayName)
		val entry: IndexEntry = index[key] ?: return null
		if (!files.exists(entry.path)) {
			index.remove(key)
			memory.remove(key)
			return null
		}
		return memory[key] ?: get(displayName)?.registerNames
	}

	public fun get(displayName: String): CachedFont? {
		val key: String = normalize(displayName)

		val entry: IndexEntry = index[key] ?: return null
		if (!files.exists(entry.path)) {
			// The file went away underneath us — a cache clear, a sync, a user
			// with a disk cleaner. Dropping the index entry is what stops the
			// same miss being paid on every episode afterwards.
			index.remove(key)
			memory.remove(key)
			return null
		}

		val bytes: ByteArray = files.read(entry.path)
		val names: List<String> = memory[key] ?: canonicalFamilies(displayName, bytes, entry.assName)
		memory[key] = names
		return CachedFont(names, bytes)
	}

	/** All faces of a requested family are eligible, including different weights. */
	public fun registerInto(
		renderer: AssRenderer,
		requiredFamilies: Set<String>,
		nowMs: Long,
	) {
		val required = requiredFamilies.mapTo(mutableSetOf(), ::normalize)
		for (name in index.keys.toList()) {
			val loaded = if (name in memory) null else get(name)
			val names = memory[name] ?: continue
			if (required.isEmpty() || names.any { normalize(it) in required }) {
				registerFace(renderer, name, loaded, nowMs)
			}
		}
	}

	private fun registerFace(
		renderer: AssRenderer,
		name: String,
		loaded: CachedFont?,
		nowMs: Long,
	) {
		val entry = index[name] ?: return
		// Even a repeat request extends the lifetime of this alias.
		entry.lastUsedMs = nowMs
		val digest = entry.path.name.substringBefore('.')
		if (digest in registered) return

		// libass copies the bytes on each call and indexes all names itself.
		val font = loaded ?: get(name) ?: return
		renderer.addFont(font.registerName, font.bytes)
		registered.add(digest)
	}

	// A renderer that was torn down needs every font again, so the record of
	// what it already has must not outlive it. Forgetting this is a title whose
	// first styled line renders unstyled after a rotation.
	public fun rendererChanged() {
		registered.clear()
	}

	// Thirty days since last use. A font nobody has needed in a month is a show
	// that was watched and finished, and keeping it costs the disk of a series
	// nobody is returning to.
	public fun evictStale(
		nowMs: Long,
		maxAgeMs: Long = THIRTY_DAYS_MS,
	) {
		val expired = mutableSetOf<Path>()
		val retained = mutableSetOf<Path>()
		// Keys, not entries: Kotlin/Native refuses to read a copied entry once the map changed.
		for (key in index.keys.toList()) {
			val entry = index.getValue(key)
			val lastUsed = entry.lastUsedMs
			if (lastUsed != null && nowMs - lastUsed >= maxAgeMs) {
				index.remove(key)
				memory.remove(key)
				expired.add(entry.path)
			} else {
				// Start the age window on first eviction for never-used fonts.
				entry.lastUsedMs = lastUsed ?: nowMs
				retained.add(entry.path)
			}
		}
		// A file can be shared by multiple display names.
		for (path in expired - retained) files.delete(path)
	}

	public fun adoptOrphans() {
		val known = index.values.mapTo(mutableSetOf()) { it.path }
		for (path in files.orphans(known)) {
			val bytes = files.read(path)
			if (bytes.isEmpty()) continue

			val family = TtfNameParser.extractFontName(bytes, path.name.substringBefore('.'))
			index[normalize(family)] = IndexEntry(family, path, assName = null, lastUsedMs = null)
		}
	}

	public fun families(): Set<String> = index.keys.toSet()

	// Case and surrounding space only. Anything cleverer — stripping weights,
	// collapsing hyphens — would merge "Roboto Light" into "Roboto" and render
	// half a show in the wrong weight.
	private fun normalize(name: String): String = name.trim().lowercase()
}

private const val THIRTY_DAYS_MS = 30L * 24 * 60 * 60 * 1000

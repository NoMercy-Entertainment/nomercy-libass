// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass.fonts

import okio.FileSystem
import okio.HashingSink
import okio.Path
import okio.blackholeSink
import okio.buffer

internal class FontFiles(
	private val fileSystem: FileSystem,
	cacheDir: Path,
) {
	private val fontsDir = cacheDir / "fonts"

	fun put(
		displayName: String,
		bytes: ByteArray,
	): Path {
		val digest: String = sha256Hex(bytes)
		val path: Path = fontsDir / (digest + extensionOf(displayName))

		fileSystem.createDirectories(fontsDir)
		if (!fileSystem.exists(path)) {
			fileSystem.write(path) { write(bytes) }
		}
		return path
	}

	fun exists(path: Path): Boolean = fileSystem.exists(path)

	fun read(path: Path): ByteArray = fileSystem.read(path) { readByteArray() }

	fun size(path: Path): Long = fileSystem.metadata(path).size ?: 0L

	fun delete(path: Path) {
		if (exists(path)) fileSystem.delete(path)
	}

	fun orphans(known: Set<Path>): List<Path> {
		if (!exists(fontsDir)) return emptyList()
		return fileSystem.list(fontsDir).filter { path -> path !in known && isContentAddressed(path.name) }
	}

	// Chunked, so hashing a large font costs no second copy of it.
	private fun sha256Hex(bytes: ByteArray): String {
		val hashing = HashingSink.sha256(blackholeSink())
		// try/finally, not use(): okio's sink is AutoCloseable on the JVM only, so use() does not resolve on Kotlin/Native.
		val sink = hashing.buffer()
		try {
			var offset = 0
			while (offset < bytes.size) {
				val count: Int = minOf(HASH_CHUNK_BYTES, bytes.size - offset)
				sink.write(bytes, offset, count)
				offset += count
			}
		} finally {
			sink.close()
		}
		return hashing.hash.hex()
	}

	private fun extensionOf(displayName: String): String {
		val dot: Int = displayName.lastIndexOf('.')

		return if (dot in 0 until displayName.length - 1) displayName.substring(dot).lowercase() else DEFAULT_EXT
	}

	private fun isContentAddressed(name: String): Boolean {
		val digest: String = name.substringBefore('.')

		return digest.length == SHA256_HEX_LENGTH && digest.all { it in '0'..'9' || it in 'a'..'f' }
	}
}

private const val DEFAULT_EXT = ".ttf"
private const val SHA256_HEX_LENGTH = 64
private const val HASH_CHUNK_BYTES = 64 * 1024

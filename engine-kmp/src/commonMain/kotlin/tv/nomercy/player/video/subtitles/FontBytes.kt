// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.subtitles

// A bounds-checked window onto font bytes.
//
// Every read here can fall off the end, because the bytes arrive as an
// attachment inside a media file and an attachment can be truncated, empty, or
// not a font at all. Threading that check through the parser made every
// function a chain of null tests; keeping it in one place lets the parser read
// like the format specification it implements.
internal class FontBytes(
	private val bytes: ByteArray,
) {
	val size: Int get() = bytes.size

	fun uint16(at: Int): Int {
		if (at < 0 || at > bytes.size - UINT16_BYTES) return MISSING

		return ((bytes[at].toInt() and BYTE_MASK) shl BITS_PER_BYTE) or (bytes[at + 1].toInt() and BYTE_MASK)
	}

	fun int32(at: Int): Int {
		if (at < 0 || at > bytes.size - INT32_BYTES) return MISSING

		var value = 0
		for (index in 0 until INT32_BYTES) {
			value = (value shl BITS_PER_BYTE) or (bytes[at + index].toInt() and BYTE_MASK)
		}
		return value
	}

	fun slice(
		at: Int,
		length: Int,
	): ByteArray? {
		if (!holds(at, length)) return null

		return bytes.copyOfRange(at, at + length)
	}

	private fun holds(
		at: Int,
		length: Int,
	): Boolean = at >= 0 && length > 0 && at <= bytes.size - length
}

internal const val HEADER_BYTES = 12
internal const val TABLE_COUNT_OFFSET = 4
internal const val TABLE_DIRECTORY_OFFSET = 12
internal const val TABLE_ENTRY_BYTES = 16
internal const val OFFSET_FIELD = 8
internal const val LENGTH_FIELD = 12
internal const val BYTE_MASK = 0xFF
internal const val BITS_PER_BYTE = 8
internal const val UINT16_BYTES = 2
internal const val INT32_BYTES = 4
internal const val MISSING = -1

private const val TRUE_TYPE = 0x00010000
private const val OPEN_TYPE = 0x4F54544F

// A standalone SFNT can have zero padding outside the last table. Never
// trim a table, a collection, an unfamiliar format or a truncated attachment.
internal fun ByteArray.fontPayloadLength(): Int {
	val font = FontBytes(this)
	val tag = font.int32(0)
	if (tag != TRUE_TYPE && tag != OPEN_TYPE) return size
	val end = font.endOfTables() ?: return size
	return if ((end until size).all { this[it] == 0.toByte() }) end else size
}

private fun FontBytes.endOfTables(): Int? {
	val count = uint16(TABLE_COUNT_OFFSET)
	if (count !in 1..(size - HEADER_BYTES) / TABLE_ENTRY_BYTES) return null
	val directoryEnd = HEADER_BYTES + count * TABLE_ENTRY_BYTES
	var end = directoryEnd
	for (index in 0 until count) {
		val entry = TABLE_DIRECTORY_OFFSET + index * TABLE_ENTRY_BYTES
		val offset = int32(entry + OFFSET_FIELD)
		val length = int32(entry + LENGTH_FIELD)
		if (length < 0 || offset !in directoryEnd..size - length) return null
		end = maxOf(end, offset + length)
	}
	return end
}

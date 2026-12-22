// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

// A minimal sfnt holding only a name table, enough for TtfNameParser: ID 4 is
// the full name and ID 1 the family. [padding] makes two files of one face
// differ in bytes, as ArialUnicodeMS.ttf and arialuni.ttf do.
fun fontWithNames(
	fullName: String,
	family: String,
	padding: Int = 0,
): ByteArray {
	val full: ByteArray = utf16Be(fullName)
	val fam: ByteArray = utf16Be(family)
	val records = 2
	val stringsAt: Int = NAME_HEADER + records * NAME_RECORD
	val tableLength: Int = stringsAt + full.size + fam.size
	val out: MutableList<Byte> = mutableListOf()

	fun u16(value: Int) {
		out += (value shr 8).toByte()
		out += value.toByte()
	}

	fun u32(value: Int) {
		u16(value ushr 16)
		u16(value and 0xFFFF)
	}

	u32(0x00010000)
	u16(1)
	repeat(3) { u16(0) }
	u32(0x6E616D65)
	u32(0)
	u32(DIRECTORY_END)
	u32(tableLength)
	u16(0)
	u16(records)
	u16(stringsAt)
	for ((id, bytes, offset) in listOf(Triple(4, full, 0), Triple(1, fam, full.size))) {
		u16(WINDOWS)
		u16(1)
		u16(0x0409)
		u16(id)
		u16(bytes.size)
		u16(offset)
	}
	out += full.toList()
	out += fam.toList()
	repeat(padding) { out += 0 }
	return out.toByteArray()
}

private fun utf16Be(text: String): ByteArray =
	text.flatMap { listOf((it.code shr 8).toByte(), it.code.toByte()) }.toByteArray()

private const val NAME_HEADER = 6
private const val NAME_RECORD = 12
private const val DIRECTORY_END = 28
private const val WINDOWS = 3

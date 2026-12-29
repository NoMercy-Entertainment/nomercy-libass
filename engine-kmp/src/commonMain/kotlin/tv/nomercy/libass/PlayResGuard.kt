// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------
package tv.nomercy.libass

private val playResKeys = listOf("PlayResX:", "PlayResY:").map(String::encodeToByteArray)
private val byteOrderMark = "\uFEFF".encodeToByteArray()
private val usualDigits = 3..6
private const val VERTICAL_TAB = 0x0B
private const val FORM_FEED = 0x0C

/**
 * A tiny picture size makes libass scale each letter by hundreds: gigabytes for one frame.
 * Zeros read as "not given", so libass fills in its own default.
 * Returns this instance when there is nothing to change.
 */
internal fun ByteArray.withoutTinyPlayRes(): ByteArray {
	var guarded = this
	var line = 0
	while (line < size) {
		val tiny = tinySizeAt(line)
		if (tiny != null) guarded = guarded.zeroed(tiny, original = this)
		line = nextLine(line)
	}
	return guarded
}

/** The bytes with [range] written as zeros. [original] is never written to. */
private fun ByteArray.zeroed(
	range: IntRange,
	original: ByteArray,
): ByteArray {
	val copy = if (this === original) copyOf() else this
	copy.fill('0'.code.toByte(), range.first, range.last + 1)
	return copy
}

/** Where this line writes a size no real picture has. */
private fun ByteArray.tinySizeAt(line: Int): IntRange? {
	val value = playResValueAt(line) ?: return null
	val end = endOfToken(value)
	return if (end > value && !isUsualSize(value)) value until end else null
}

private fun ByteArray.nextLine(from: Int): Int {
	var index = from
	while (index < size && !isLineBreak(index)) index++
	return index + 1
}

private fun ByteArray.playResValueAt(line: Int): Int? {
	var index = line
	while (index < size) {
		index =
			when {
				isAt(index, byteOrderMark) -> index + byteOrderMark.size
				isBlank(index) -> index + 1
				else -> break
			}
	}
	val key = playResKeys.firstOrNull { isAt(index, it) } ?: return null
	var value = index + key.size
	while (value < size && isGap(value)) value++
	return value
}

private fun ByteArray.isUsualSize(value: Int): Boolean {
	var index = value
	if (this[index] == '+'.code.toByte()) index++
	while (index < size && this[index] == '0'.code.toByte()) index++
	var digits = 0
	while (index < size && this[index].toInt().toChar() in '0'..'9') {
		digits++
		index++
	}
	return digits in usualDigits
}

private fun ByteArray.endOfToken(from: Int): Int {
	var index = from
	while (index < size && !endsToken(index)) index++
	return index
}

private fun ByteArray.isAt(
	index: Int,
	expected: ByteArray,
): Boolean = index + expected.size <= size && expected.indices.all { this[index + it] == expected[it] }

private fun ByteArray.isBlank(index: Int): Boolean = this[index].toInt().toChar().let { it == ' ' || it == '\t' }

private fun ByteArray.isPageBreak(index: Int): Boolean =
	this[index].toInt().let { it == VERTICAL_TAB || it == FORM_FEED }

private fun ByteArray.isGap(index: Int): Boolean = isBlank(index) || isPageBreak(index)

private fun ByteArray.endsToken(index: Int): Boolean = isGap(index) || isLineBreak(index)

private fun ByteArray.isLineBreak(index: Int): Boolean = this[index].toInt().toChar().let { it == '\r' || it == '\n' }

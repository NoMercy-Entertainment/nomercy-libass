// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

// The final row of an ASS_Image ends after its visible pixels. Reading
// trailing padding there can cross the end of the native allocation.
internal fun readableBytes(stride: Int, height: Int, width: Int): Int =
    if (height <= 0 || width !in 1..stride || stride > Int.MAX_VALUE / height) 0
    else stride * (height - 1) + width

// Keep the full stride in the destination so compositors can index each row.
internal inline fun copyCoverage(
    stride: Int,
    height: Int,
    width: Int,
    allocate: (Int) -> ByteArray = { ByteArray(it) },
    copy: (ByteArray, Int) -> Unit,
): ByteArray {
    val count = readableBytes(stride, height, width)
    if (count == 0) return ByteArray(0)
    val pixels = allocate(stride * height)
    copy(pixels, count)
    // A previous, wider mask may have used the same storage. Never read
    // the missing tail from native memory or carry it into the new frame.
    if (count < pixels.size) pixels.fill(0, fromIndex = count)
    return pixels
}

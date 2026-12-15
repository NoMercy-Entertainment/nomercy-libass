// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Pointer
import tv.nomercy.player.video.subtitles.AssImage

// Use JNA's field order and native alignment once per ABI. Constructing and
// reflectively reading a Structure for every image adds work for every sign.
// Only copied pixels and scalar fields survive the next ass_render_frame call.
internal class AssImageReader {
    private companion object {
        private val layout = AssImageStruct()
        val widthOffset = layout.offset("w")
        val heightOffset = layout.offset("h")
        val strideOffset = layout.offset("stride")
        val bitmapOffset = layout.offset("bitmap")
        val colourOffset = layout.offset("color")
        val xOffset = layout.offset("dstX")
        val yOffset = layout.offset("dstY")
        val nextOffset = layout.offset("next")
    }

    private val coverage = mutableListOf<ByteArray>()

    // One instance per renderer. The caller holds its render lock throughout.
    fun read(head: Pointer?): List<AssImage> {
        if (head == null) return emptyList()
        val images = mutableListOf<AssImage>()
        var cursor: Pointer? = head
        while (cursor != null) {
            val node = cursor
            val width = node.getInt(widthOffset)
            val height = node.getInt(heightOffset)
            val stride = node.getInt(strideOffset)
            val pixels = copyCoverage(stride, height, width, { size -> borrow(images.size, size) }) { dest, count ->
                node.getPointer(bitmapOffset)?.read(0, dest, 0, count) ?: dest.fill(0)
            }
            images += AssImage(
                x = node.getInt(xOffset),
                y = node.getInt(yOffset),
                width = width,
                height = height,
                stride = stride,
                colour = node.getInt(colourOffset),
                pixels = pixels,
            )
            cursor = node.getPointer(nextOffset)
        }
        return images
    }

    // Reuse coverage by position with exactly the declared stride * height.
    private fun borrow(run: Int, size: Int): ByteArray {
        while (coverage.size <= run) coverage += ByteArray(0)
        val held = coverage[run]
        if (held.size == size) return held
        return ByteArray(size).also { coverage[run] = it }
    }
}

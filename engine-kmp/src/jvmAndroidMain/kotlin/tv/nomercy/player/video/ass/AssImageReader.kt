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
        // Bound the work per run even on scripts with thousands of masks.
        const val LOOKAHEAD = 16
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

    fun clear() {
        coverage.clear()
    }

    // One instance per renderer. The caller holds its render lock throughout.
    fun read(head: Pointer?): List<AssImage> {
        if (head == null) {
            clear()
            return emptyList()
        }
        var used = 0
        val images = mutableListOf<AssImage>()
        var cursor: Pointer? = head
        while (cursor != null) {
            val node = cursor
            val width = node.getInt(widthOffset)
            val height = node.getInt(heightOffset)
            val stride = node.getInt(strideOffset)
            val pixels = copyCoverage(stride, height, width, { size -> borrow(used++, size) }) { dest, count ->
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
        // A brief, expensive scene must not pin all its masks until the
        // next equally large scene. Zero-area nodes never borrow a buffer.
        if (used < coverage.size) coverage.subList(used, coverage.size).clear()
        return images
    }

    // A change in one glyph can shift many runs by one slot. Only search
    // unclaimed buffers, so two masks in the current picture can never alias.
    private fun borrow(run: Int, size: Int): ByteArray {
        if (run == coverage.size) return ByteArray(size).also { coverage.add(it) }
        val held = coverage[run]
        if (held.size == size) return held
        val end = minOf(coverage.size, run + 1 + LOOKAHEAD)
        for (next in run + 1 until end) {
            val spare = coverage[next]
            if (spare.size == size) {
                coverage[next] = held
                coverage[run] = spare
                return spare
            }
        }
        return ByteArray(size).also { coverage[run] = it }
    }
}

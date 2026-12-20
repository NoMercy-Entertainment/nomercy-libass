// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

/**
 * One bit covers 32 horizontal pixels. At most 60 bits are needed for a
 * 1920-wide surface. The native compositor marks every touched column.
 * A clear must include the last uploaded image even after skipped previews.
 */
internal class PackedColumns(height: Int) {
    private val uploaded = LongArray(height)
    private val pending = LongArray(height)
    private var active = 0L
    private var covered = 0L
    // At most 30 disjoint runs among the 60 columns.
    private val rectangles = IntArray(30 * 4)
    private var length = 0

    fun row(y: Int, pixels: Long, span: Int, change: Int, changedTiles: Long = -1L) {
        // Legacy producers may provide only the enclosing row span.
        val current = if (span == 0) 0L else if (pixels != 0L) pixels else columns(span)
        val both = uploaded[y] or current
        uploaded[y] = current
        val dirty = if (change == -1) both else both and columns(change)
        pending[y] = dirty and changedTiles
        active = active or pending[y]
        covered = covered or dirty
    }

    private fun columns(span: Int): Long {
        val first = (span ushr 16) / 32
        val end = ((span and 65535) + 31) / 32
        return (1L shl end) - (1L shl first)
    }

    fun reset() {
        covered = 0L
        active = 0L
        length = 0
    }

    // The full-width path already writes straight from the surface. For
    // packed rows never increase the number of GL calls to save pixels.
    fun split(left: Int, top: Int, right: Int, bottom: Int): Boolean {
        // An isolated unchanged tile inside one occupied run rarely pays
        // for an extra GL call. Never bridge gaps in the original coverage.
        var bits = active or ((active shl 1) and (active ushr 1) and covered)
        val original = (right - left) * (bottom - top)
        if (bits == 0L || original <= BLOCK_PIXELS) return false
        val limit = batches(right - left, bottom - top)
        var calls = 0
        var pixels = 0
        while (bits != 0L) {
            val first = bits.countTrailingZeroBits()
            val end = first + (bits ushr first).inv().countTrailingZeroBits()
            val group = (1L shl end) - (1L shl first)
            bits = bits and group.inv()
            val x = maxOf(left, first * 32)
            val stop = minOf(right, end * 32)
            var y = top
            var last = bottom
            while (y < last && pending[y] and group == 0L) y++
            while (last > y && pending[last - 1] and group == 0L) last--
            if (x >= stop || y >= last) return false
            calls += batches(stop - x, last - y)
            if (calls > limit) return false
            pixels += (stop - x) * (last - y)
            rectangles[length++] = x
            rectangles[length++] = y
            rectangles[length++] = stop
            rectangles[length++] = last
        }
        return pixels < original
    }

    inline fun forEach(write: (Int, Int, Int, Int) -> Unit) {
        var i = 0
        while (i < length) {
            write(rectangles[i], rectangles[i + 1], rectangles[i + 2], rectangles[i + 3])
            i += 4
        }
    }

    // A tall rectangle already needs several contiguous transfers. Balance
    // their heights and tighten each one to the tiles it actually touches.
    // The pending bits include the previous texture, so erases count too.
    inline fun plan(left: Int, top: Int, right: Int, bottom: Int, capacity: Int,
                    write: (Int, Int, Int, Int) -> Unit) {
        if (split(left, top, right, bottom)) {
            forEach { x, y, end, stop -> bands(x, y, end, stop, capacity, write) }
        } else {
            bands(left, top, right, bottom, capacity, write)
        }
    }

    private inline fun bands(
        left: Int, top: Int, right: Int, bottom: Int, capacity: Int,
        write: (Int, Int, Int, Int) -> Unit,
    ) {
        val maxRows = capacity / (right - left)
        if (bottom - top <= maxRows) {
            write(left, top, right, bottom)
            return
        }
        val count = 1 + (bottom - top - 1) / maxRows
        val mask = columns((left shl 16) or right)
        var y = top
        for (i in 1..count) {
            val end = top + (bottom - top) * i / count
            var touched = 0L
            for (row in y until end) touched = touched or pending[row]
            touched = touched and mask
            if (touched != 0L) {
                val x0 = maxOf(left, touched.countTrailingZeroBits() * 32)
                val x1 = minOf(right, (64 - touched.countLeadingZeroBits()) * 32)
                write(x0, y, x1, end)
            }
            y = end
        }
    }

    private fun batches(width: Int, rows: Int): Int = 1 + (rows - 1) / (BLOCK_PIXELS / width)

    companion object {
        const val BLOCK_PIXELS = 256 * 1024 / 4
    }
}

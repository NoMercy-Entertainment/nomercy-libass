// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Memory
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue

class AssImageReaderTest {
    private fun masks(reader: AssImageReader, vararg widths: Int): List<ByteArray> {
        val chain = widths.map { width ->
            AssImageStruct().apply {
                w = width
                h = 1
                stride = width
            }
        }
        chain.forEachIndexed { index, node ->
            node.next = chain.getOrNull(index + 1)?.pointer
            node.write()
        }
        return try {
            reader.read(chain.firstOrNull()?.pointer).map { it.pixels }
        } finally {
            // Keep each native node alive until the reader reaches the end.
            java.lang.ref.Reference.reachabilityFence(chain)
        }
    }

    @Test
    fun reorderedMasksReuseStorageWithoutAliasingRuns() {
        val reader = AssImageReader()
        val before = masks(reader, 2, 5, 2)
        val after = masks(reader, 5, 2, 2)
        assertSame(before[1], after[0])
        assertSame(before[0], after[1])
        assertSame(before[2], after[2])
        assertNotSame(after[1], after[2])
    }

    @Test
    fun smallerOrEmptyFramesRetireUnusedCoverage() {
        val reader = AssImageReader()
        val full = masks(reader, 3, 5)
        val short = masks(reader, 3)
        assertSame(full[0], short[0])
        val again = masks(reader, 3, 5)
        assertNotSame(full[1], again[1])
        assertTrue(reader.read(null).isEmpty())
        val restarted = masks(reader, 3, 5)
        assertNotSame(again[0], restarted[0])
        assertNotSame(again[1], restarted[1])
    }

    @Test
    fun emptyNodesDoNotReserveMasksFromPreviousPictures() {
        val reader = AssImageReader()
        val before = masks(reader, 7, 9)
        val after = masks(reader, 0, 7)
        assertEquals(0, after[0].size)
        assertSame(before[0], after[1])
        assertNotSame(before[1], masks(reader, 7, 9)[1])
    }

    @Test
    fun readsLinkedRunsWithNativeAlignmentAndNoFinalRowPadding() {
        val reader = AssImageReader()
        assertTrue(reader.read(null).isEmpty())
        Memory(6).use { coverage ->
            coverage.write(0, byteArrayOf(11, 12, 0, 0, 21, 22), 0, 6)
            val last = AssImageStruct().apply {
                w = 1
                h = 1
                stride = 1
                dstX = 701
                dstY = -3
                color = 0xff220040.toInt()
                bitmap = coverage.share(5)
                write()
            }
            val first = AssImageStruct().apply {
                w = 2
                h = 2
                stride = 4
                dstX = -19
                dstY = 201
                color = 0x11223344
                bitmap = coverage
                next = last.pointer
                write()
            }
            val images = reader.read(first.pointer)
            assertEquals(2, images.size)
            for ((image, node) in images.zip(listOf(first, last))) {
                assertEquals(node.w, image.width)
                assertEquals(node.h, image.height)
                assertEquals(node.stride, image.stride)
                assertEquals(node.dstX, image.x)
                assertEquals(node.dstY, image.y)
                assertEquals(node.color, image.colour)
            }
            assertContentEquals(byteArrayOf(11, 12, 0, 0, 21, 22, 0, 0), images.first().pixels)
            assertContentEquals(byteArrayOf(22), images.last().pixels)
            first.next = null
            first.bitmap = null
            first.write()
            val blank = reader.read(first.pointer).single()
            assertSame(images.first().pixels, blank.pixels)
            assertContentEquals(ByteArray(8), blank.pixels)
        }
    }
}

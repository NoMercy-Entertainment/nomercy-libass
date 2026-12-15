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
import kotlin.test.assertSame
import kotlin.test.assertTrue

class AssImageReaderTest {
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

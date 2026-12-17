// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PackedColumnsTest {
    private val plan = PackedColumns(1080)

    private fun span(start: Int, end: Int) = (start shl 16) or end

    private fun rectangles(): List<List<Int>> {
        val parts = mutableListOf<List<Int>>()
        plan.forEach { x, y, end, bottom -> parts.add(listOf(x, y, end, bottom)) }
        return parts
    }

    @Test
    fun cutsEmptyColumnsAndTrimsTheEndsWithoutLosingAnErase() {
        for (y in 0 until 360) {
            val left = y < 160
            plan.row(y, if (left) 1L else 0L, if (left) span(3, 32) else 0, -1)
        }
        plan.reset()
        for (y in 0 until 360) {
            val right = y >= 100
            plan.row(y, if (right) 1L shl 59 else 0L, if (right) span(1890, 1919) else 0, -1)
        }
        assertTrue(plan.split(3, 0, 1919, 360))
        assertEquals(listOf(listOf(3, 0, 32, 160), listOf(1888, 100, 1919, 360)), rectangles())
    }

    @Test
    fun omitsUnchangedTilesInsideAnOccupiedRowButKeepsTheWholeErase() {
        val all = (1L shl 54) - 1
        val affected = 5L or (3L shl 52)
        val area = span(4, 1720)
        for (y in 0 until 180) plan.row(y, all, area, area, affected)
        assertTrue(plan.split(4, 0, 1720, 180))
        assertEquals(listOf(listOf(4, 0, 96, 180), listOf(1664, 0, 1720, 180)), rectangles())
        plan.reset()
        for (y in 0 until 180) plan.row(y, 0L, 0, -1)
        assertFalse(plan.split(4, 0, 1720, 180))
    }

    @Test
    fun limitsSplitsToTheOriginalNumberOfBatches() {
        for (y in 0 until 100) plan.row(y, (1L shl 30) or 257L, span(0, 988), -1)
        assertFalse(plan.split(0, 0, 988, 100))
        plan.reset()
        for (y in 0 until 100) plan.row(y, 0L, 0, 0)
        assertFalse(plan.split(0, 0, 988, 100))
    }

    @Test
    fun clipsToTheChangeAndFallsBackForLegacyBounds() {
        for (y in 40 until 440) plan.row(y, 0L, span(7, 1473), -1)
        assertFalse(plan.split(7, 40, 1473, 440))
        plan.reset()
        for (y in 40 until 440) plan.row(y, 0L, 0, -1)
        plan.reset()
        for (y in 40 until 440) plan.row(y, 1L or (7L shl 7) or (1L shl 42), span(8, 1370), span(243, 1347))
        assertTrue(plan.split(243, 40, 1347, 440))
        assertEquals(listOf(listOf(243, 40, 320, 440), listOf(1344, 40, 1347, 440)), rectangles())
    }

    @Test
    fun allowsAllThirtyRunsAndDoesNotSplitSmallBlocks() {
        val mask = 0x555555555555555L
        for (y in 0 until 1080) plan.row(y, mask, span(2, 1888), -1)
        assertTrue(plan.split(2, 0, 1888, 1080))
        assertEquals(30, rectangles().size)
        assertEquals(listOf(1856, 0, 1888, 1080), rectangles().last())
        plan.reset()
        for (y in 0 until 20) plan.row(y, mask, span(2, 1888), -1)
        assertFalse(plan.split(2, 0, 1888, 20))
    }
}

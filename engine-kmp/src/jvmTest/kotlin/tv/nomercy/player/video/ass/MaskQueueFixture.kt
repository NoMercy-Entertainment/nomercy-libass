// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.nio.ByteBuffer
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

internal open class MaskQueueFixture {
	protected fun pts(index: Int) = index * 1001L / 24

	protected fun store(
		ms: Long,
		bytes: ByteBuffer,
		start: Int,
		space: Int,
	): Int {
		val n = 8 + (ms % 7).toInt()
		if (space < n) return 0
		bytes.putLong(start, ms)
		for (i in 8 until n) bytes.put(start + i, ms.toByte())
		return n
	}

	protected fun consume(
		q: MaskReadAhead,
		ms: Long,
		valid: Boolean = true,
	): Boolean =
		q.read(ms, valid) { bytes, start, n ->
			assertEquals(ms, bytes.getLong(start))
			assertEquals(8 + (ms % 7).toInt(), n)
			for (i in 8 until n) assertEquals(ms.toByte(), bytes.get(start + i))
			true
		}

	protected fun prime(q: MaskReadAhead) {
		for (i in 0..24) {
			assertFalse(consume(q, pts(i)))
			if (i < 24) assertNull(q.task(pts(i), ::store))
		}
	}
}

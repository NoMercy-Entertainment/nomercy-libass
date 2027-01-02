// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Memory
import com.sun.jna.Pointer
import kotlin.test.Test
import kotlin.test.assertEquals

private const val LEFT_OUT = "Frame exceeds the bitmap memory limit"
private const val WARNING = 2
private const val MOVING =
	"[Script Info]\nPlayResX: 1920\n[Events]\n" +
		"Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\move(0,0,100,100)}line"

class DirectCutReportTest {
	private val text = Memory(LEFT_OUT.length + 1L).apply { setString(0, LEFT_OUT) }
	private var messages: AssMessages? = null
	private var changed = 1
	private var cut = true

	private fun warn() {
		checkNotNull(messages).invoke(WARNING, text, null, null)
	}

	private val lib =
		standInLibAss { call, args ->
			if (call == "assSetMessageCb") messages = args[1] as AssMessages
			if (call == "assRenderFrame") {
				(args[3] as? IntArray)?.set(0, changed)
				if (cut) warn()
			}
		}

	@Test
	fun theDirectSurfaceReportsOncePerNewPicture() {
		val native = NativeAssRenderer(lib, Pointer(1L), glyphMax = 1, bitmapCacheMegabytes = 1)
		var reports = 0
		native.reportCuts { reports++ }
		native.frameSize(1920, 1080)
		native.loadTrack(MOVING)
		val id = Any()
		val seen = mutableListOf<Int>()

		native.drawDirect(id, 1_000) {}
		seen += reports
		changed = 0
		native.drawDirect(id, 1_040) {}
		seen += reports
		changed = 1
		cut = false
		native.drawDirect(id, 1_080) {}
		seen += reports
		cut = true
		native.drawDirect(id, 1_120) {}
		seen += reports
		warn()
		native.maskReplayed(id, 1_160, changed = true)
		seen += reports
		native.release()

		assertEquals(listOf(1, 1, 1, 2, 3), seen)
	}
}

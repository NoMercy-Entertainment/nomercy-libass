// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import okio.FileSystem
import okio.Path.Companion.toPath
import okio.SYSTEM
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

private const val WIDTH = 960
private const val HEIGHT = 540
private const val AT_MS = 1000L
private const val BACKGROUND = 0x20
private const val OPAQUE = 255
private const val RED_SHIFT = 24
private const val FIRST_LINE_TOP = 20
private const val LINE_STEP = 50
private const val UNSHIPPED_LETTER = 0x2B74

// A simulator process reads and writes the host's files; the proof picture lands here.
private val proof = "/tmp/nm-libass-proof".toPath()

private val lines =
	listOf(
		"Latin: The quick brown fox, 1234567890",
		"Simplified Chinese: 这个问题很简单，我们认识。",
		"Traditional Chinese: 這個問題很簡單，我們認識。",
		"Japanese: これは簡単な問題です。",
		"Korean: 이것은 간단한 문제입니다.",
		"Devanagari: नमस्ते दुनिया। क्षत्रिय",
		"Bengali: ওহে বিশ্ব, আমি বাংলা।",
		"Tamil: வணக்கம் உலகம்",
		"Symbols: ← → ↑ ↓ ★ ☆ ✓ ✗ ♪ ♫ ☎ ⌘",
		"Emoji: 😀 😂 ❤ 👍 🎉 🔥",
	)

private val script =
	buildString {
		appendLine("[Script Info]\nScriptType: v4.00+\nPlayResX: $WIDTH\nPlayResY: $HEIGHT\n")
		appendLine("[V4+ Styles]")
		appendLine(
			"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, " +
				"Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, " +
				"Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
		)
		appendLine(
			"Style: Default,Arial,38,&H00FFFFFF,&H000000FF,&H00000000,&H00000000," +
				"0,0,0,0,100,100,0,0,1,1,0,7,30,30,20,1\n",
		)
		appendLine("[Events]")
		appendLine("Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text")
		lines.forEachIndexed { index, text ->
			val top = FIRST_LINE_TOP + index * LINE_STEP
			appendLine("Dialogue: 0,0:00:00.00,0:00:10.00,Default,,0,0,0,,{\\pos(30,$top)}$text")
		}
	}

class AppleScriptFontTest {
	private fun draw(text: String): Pair<AssFrame, List<MissingCharacter>> {
		val renderer = assertNotNull(AssRenderers.create(AssPlatformContext()))
		renderer.storageSize(WIDTH, HEIGHT)
		renderer.frameSize(WIDTH, HEIGHT)
		renderer.loadTrack(text)
		val frame = assertNotNull(renderer.render(AT_MS))
		val unshipped = (renderer as ScriptFontRenderer).takeUnshippedLetters()
		renderer.release()
		return frame to unshipped
	}

	@Test
	fun everyScriptFindsAShippedFont() {
		val (frame, unshipped) = draw(script)

		save(frame)

		assertEquals(emptyList(), unshipped)
	}

	@Test
	fun aLetterNoShippedFontHasIsReported() {
		val (_, unshipped) = draw(script.replace("Latin:", Char(UNSHIPPED_LETTER).toString()))

		assertEquals(listOf(UNSHIPPED_LETTER), unshipped.map { it.code })
	}

	private fun save(frame: AssFrame) {
		if (!FileSystem.SYSTEM.exists(proof)) return
		val canvas = ByteArray(WIDTH * HEIGHT) { BACKGROUND.toByte() }
		// The script is white with a black outline, so coverage over gray shows every letter.
		for (image in frame.images) image.coverOnto(canvas)
		FileSystem.SYSTEM.write(proof / "every-script-apple.pgm") {
			writeUtf8("P5\n$WIDTH $HEIGHT\n$OPAQUE\n")
			write(canvas)
		}
	}

	private fun AssImage.coverOnto(canvas: ByteArray) {
		// libass packs the color, the sixth field, as RGBA, where the last byte is transparency.
		val rgba = component6()
		val red = rgba ushr RED_SHIFT
		val opacity = OPAQUE - (rgba and OPAQUE)
		for (pixel in 0 until width * height) {
			val row = pixel / width
			val column = pixel % width
			val at = (y + row) * WIDTH + x + column
			if (at !in canvas.indices) continue
			val alpha = (pixels[row * stride + column].toInt() and OPAQUE) * opacity / OPAQUE
			val under = canvas[at].toInt() and OPAQUE
			canvas[at] = (under + (red - under) * alpha / OPAQUE).toByte()
		}
	}
}

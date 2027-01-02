// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val DEVANAGARI_KA = 0x0915
private const val UNASSIGNED_SYMBOL = 0x2B74
private const val HAN_FIRST = 0x8FD9

class ScriptFontsTest {
	private fun missing(code: Int) = MissingCharacter(code, "Arial")

	@Test
	fun namesTheFontOfEachScript() {
		val table =
			mapOf(
				HAN_FIRST to "sc.otf",
				0xD55C to "kr.otf",
				DEVANAGARI_KA to "devanagari.ttf",
				0x0995 to "bengali.ttf",
				0x0BA4 to "tamil.ttf",
				0x2190 to "symbols.ttf",
				0x1F600 to "emoji.ttf",
			)

		val found = table.keys.associateWith { scriptFontCandidates(it, null).firstOrNull() }

		assertEquals(table, found)
	}

	@Test
	fun theTrackLanguagePicksTheChineseForms() {
		val found = listOf("zh", "zh-CN", "zh-TW", "zh-Hant", null).map { scriptFontCandidates(HAN_FIRST, it).first() }

		assertEquals(listOf("sc.otf", "sc.otf", "tc.otf", "tc.otf", "sc.otf"), found)
	}

	@Test
	fun invisibleCharactersAndUnknownBlocksNeedNoFont() {
		val found = listOf(0x200D, 0xFE0F, 0xE0041, 0x0041).flatMap { scriptFontCandidates(it, null) }

		assertEquals(emptyList(), found)
	}

	@Test
	fun asksOnceUntilTheFontIsTaken() {
		val fonts = ScriptFonts()

		fonts.miss(missing(DEVANAGARI_KA))
		fonts.miss(missing(DEVANAGARI_KA + 1))

		assertEquals(listOf("base.ttf", "devanagari.ttf"), fonts.take())
		assertEquals(emptyList(), fonts.take())
	}

	@Test
	fun asksTheNextFontThenReportsTheLetterOnce() {
		val fonts = ScriptFonts()
		val asked =
			List(5) {
				fonts.miss(missing(UNASSIGNED_SYMBOL))
				fonts.take()
			}

		assertEquals(listOf("base.ttf", "symbols.ttf", "symbols2.ttf", "emoji.ttf"), asked.flatten())
		assertEquals(listOf(missing(UNASSIGNED_SYMBOL)), fonts.takeUnshipped())
		assertEquals(emptyList(), fonts.takeUnshipped())
	}

	@Test
	fun aChineseTrackPutsItsFormsAheadOfTheBuiltInFace() {
		val fonts = ScriptFonts()
		fonts.language = "zh-TW"

		fonts.miss(missing(0x1F600))
		fonts.miss(missing(HAN_FIRST))

		assertEquals(listOf("tc.otf", "base.ttf", "emoji.ttf"), fonts.take())
	}

	@Test
	fun aFontThatCannotLoadReportsItsLetter() {
		val fonts = ScriptFonts()
		fonts.miss(missing(DEVANAGARI_KA))
		fonts.take()

		fonts.lost("devanagari.ttf")

		assertEquals(listOf(missing(DEVANAGARI_KA)), fonts.takeUnshipped())
	}

	@Test
	fun clearedFontsAreAskedAgain() {
		val fonts = ScriptFonts()
		fonts.miss(missing(DEVANAGARI_KA))
		fonts.take()

		fonts.clear()
		fonts.miss(missing(DEVANAGARI_KA))

		assertTrue(fonts.waiting)
	}

	@Test
	fun findsTheFirstHanLetterOfAChineseTrackOnly() {
		val lines = sequenceOf("Style: 这,Arial", "Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Hi 这个")

		assertEquals(HAN_FIRST, chineseLetter(lines, "zh-TW")?.code)
		assertNull(chineseLetter(lines, "ja"))
		assertNull(chineseLetter(lines, null))
	}

	@Test
	fun readsTheLetterFromTheLibassMessage() {
		val found = missingCharacter("Glyph 0x1F600 not found in font for (Arial, 400, 0)")

		assertEquals(MissingCharacter(0x1F600, "Arial"), found)
		assertNull(missingCharacter("fontselect: (Arial, 400, 0) -> Roboto"))
	}

	// Without a default font file, as on Apple, this is the only report.
	@Test
	fun readsTheLetterFromTheFontSelectionMessage() {
		val found = missingCharacter("fontselect: failed to find any fallback with glyph 0x2B74 for font: (Arial, 400, 0)")

		assertEquals(MissingCharacter(0x2B74, "Arial"), found)
	}

	@Test
	fun listsTheFaceLibassPickedUntilTheFontsChange() {
		val fonts = ScriptFonts()
		val line = "fontselect: (Arial, 700, 100) -> /fonts/sample.ttf, 0, SampleSans-Bold"

		fonts.hear(line)
		fonts.hear(line)

		assertEquals(listOf(SelectedFace("Arial", 700, true, "SampleSans-Bold")), fonts.faces)

		fonts.clear()

		assertTrue(fonts.faces.isEmpty())
	}

	@Test
	fun remembersOnceThatLibassLeftPiecesOut() {
		val fonts = ScriptFonts()

		fonts.hear("Frame exceeds the bitmap memory limit")

		assertTrue(fonts.takePiecesLeftOut())
		assertFalse(fonts.takePiecesLeftOut())

		fonts.hear("Frame exceeds the bitmap memory limit")
		fonts.clear()

		assertFalse(fonts.takePiecesLeftOut())
	}
}

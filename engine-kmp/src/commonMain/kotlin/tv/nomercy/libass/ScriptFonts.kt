// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

/** Every shipped script font carries this family name, so libass searches all of them. */
internal const val SCRIPT_FONT_FAMILY = "NoMercy Fallback"

/** A letter libass could not draw, and the face the line asked for. */
internal data class MissingCharacter(
	val code: Int,
	val font: String,
)

/** A renderer that draws with the shipped script fonts. */
internal interface ScriptFontRenderer {
	// The BCP 47 tag of the next track; it picks the Chinese forms of Han letters.
	fun trackLanguage(language: String?)

	// Letters no font has, each once.
	fun takeUnshippedLetters(): List<MissingCharacter>

	fun selectedFaces(): List<SelectedFace>

	// True once after libass left pieces out of a picture.
	fun takePiecesLeftOut(): Boolean

	// For pictures that reach the screen without passing FrameOutput.
	fun reportCuts(listener: () -> Unit) = Unit
}

private class Block(
	val letters: IntRange,
	val fonts: List<String>,
)

// The built-in face again, under the family name of the script fonts.
private const val BASE = "base.ttf"
private const val SC = "sc.otf"
private const val TC = "tc.otf"
private const val KR = "kr.otf"
private const val DEVANAGARI = "devanagari.ttf"
private const val BENGALI = "bengali.ttf"
private const val TAMIL = "tamil.ttf"
private const val SYMBOLS = "symbols.ttf"
private const val SYMBOLS2 = "symbols2.ttf"
private const val EMOJI = "emoji.ttf"

private val symbolFonts = listOf(SYMBOLS, SYMBOLS2, EMOJI)
private val musicalFonts = listOf(SYMBOLS, SYMBOLS2)

private val blocks =
	listOf(
		Block(0x0900..0x097F, listOf(DEVANAGARI)),
		Block(0x0980..0x09FF, listOf(BENGALI)),
		Block(0x0B80..0x0BFF, listOf(TAMIL)),
		Block(0x1100..0x11FF, listOf(KR)),
		Block(0x1CD0..0x1CFF, listOf(DEVANAGARI)),
		Block(0x2000..0x2BFF, symbolFonts),
		Block(0x3130..0x318F, listOf(KR)),
		Block(0x4DC0..0x4DFF, musicalFonts),
		Block(0xA8E0..0xA8FF, listOf(DEVANAGARI)),
		Block(0xA960..0xA97F, listOf(KR)),
		Block(0xAC00..0xD7FF, listOf(KR)),
		Block(0xFFA0..0xFFDC, listOf(KR)),
		Block(0x11FC0..0x11FFF, listOf(TAMIL)),
		Block(0x1D000..0x1D7FF, musicalFonts),
		Block(0x1F000..0x1F2FF, symbolFonts),
		Block(0x1F300..0x1FAFF, listOf(EMOJI, SYMBOLS2)),
	)

// Default_Ignorable_Code_Point: these draw nothing, so no font is wanted for them.
private val invisible =
	listOf(
		0x00AD..0x00AD,
		0x034F..0x034F,
		0x061C..0x061C,
		0x115F..0x1160,
		0x17B4..0x17B5,
		0x180B..0x180F,
		0x200B..0x200F,
		0x202A..0x202E,
		0x2060..0x206F,
		0x3164..0x3164,
		0xFE00..0xFE0F,
		0xFEFF..0xFEFF,
		0xFFA0..0xFFA0,
		0xFFF0..0xFFF8,
		0x1BCA0..0x1BCA3,
		0x1D173..0x1D17A,
		0xE0000..0xE0FFF,
	)

private val han =
	listOf(
		0x2E80..0x2FDF,
		0x3005..0x3007,
		0x3021..0x3029,
		0x3400..0x4DBF,
		0x4E00..0x9FFF,
		0xF900..0xFAFF,
		0x20000..0x3FFFF,
	)

private val chinesePunctuation = listOf(0x3000..0x303F, 0xFF00..0xFF60)

private val chinese = Regex("""^zh\b""", RegexOption.IGNORE_CASE)
private val traditional = Regex("""^zh\b.*\b(?:hant|tw|hk|mo)\b""", RegexOption.IGNORE_CASE)

// The second form is the only one libass prints without a default font file, as on Apple.
private val glyphMessage =
	Regex("""[Gg]lyph 0x([0-9A-Fa-f]+) (?:not found in font for|for font:) \((.*), -?\d+, -?\d+\)""")

private const val SUPPLEMENTARY = 0x10000
private const val SURROGATE_BITS = 10
private const val HEX = 16

private operator fun List<IntRange>.contains(code: Int): Boolean = any { code in it }

/** The shipped fonts that may hold a letter, best first. */
internal fun scriptFontCandidates(
	code: Int,
	language: String?,
): List<String> =
	when {
		code in invisible -> emptyList()
		code in han || code in chinesePunctuation ->
			if (traditional.containsMatchIn(language.orEmpty())) listOf(TC, SC) else listOf(SC, TC)

		else -> blocks.firstOrNull { code in it.letters }?.fonts.orEmpty()
	}

private fun String.letters(): Sequence<Int> =
	sequence {
		var i = 0
		while (i < length) {
			val first = this@letters[i++]
			val second = this@letters.getOrNull(i)
			if (first.isHighSurrogate() && second?.isLowSurrogate() == true) {
				i++
				val high = (first - Char.MIN_HIGH_SURROGATE) shl SURROGATE_BITS
				yield(SUPPLEMENTARY + high + (second - Char.MIN_LOW_SURROGATE))
			} else {
				yield(first.code)
			}
		}
	}

// The built-in face draws Han in Japanese forms, so libass never reports them as missing.
// A Chinese track asks for its own forms with its first Han letter.
internal fun chineseLetter(
	lines: Sequence<String>,
	language: String?,
): MissingCharacter? {
	if (!chinese.containsMatchIn(language.orEmpty())) return null
	val code =
		lines
			.filter { it.startsWith("Dialogue:") }
			.flatMap { it.letters() }
			.firstOrNull { it in han }
	return code?.let { MissingCharacter(it, "") }
}

internal fun missingCharacter(message: String): MissingCharacter? =
	glyphMessage.find(message)?.destructured?.let { (code, font) -> MissingCharacter(code.toInt(HEX), font) }

// Printed by native/patches/libass/frame-memory.patch.
private const val FRAME_OVER_LIMIT = "Frame exceeds the bitmap memory limit"

// "fontselect: (family, weight, italic) -> file or name, index, PostScript name"
private val selection = Regex("""^fontselect: \((.*), (\d+), (\d+)\) -> .*, -?\d+, (.*)$""")

internal fun selectedFace(message: String): SelectedFace? =
	selection.find(message)?.groupValues?.let { parts ->
		SelectedFace(family = parts[1], weight = parts[2].toInt(), italic = parts[3] != "0", face = parts[4])
	}

/**
 * Which shipped fonts the missing letters call for. libass reports from inside a
 * renderer call, so the renderer's own confinement or lock guards this.
 */
internal class ScriptFonts {
	var language: String? = null
	private val asked = mutableSetOf<String>()
	private val pending = mutableListOf<String>()
	private val warned = mutableSetOf<Int>()
	private val unshipped = mutableListOf<MissingCharacter>()
	private val wanted = mutableMapOf<String, MissingCharacter>()
	private var builtInGiven = false

	val waiting: Boolean get() = pending.isNotEmpty()

	// Replaced, never changed in place, so any thread may read it.
	@kotlin.concurrent.Volatile
	var faces: List<SelectedFace> = emptyList()
		private set

	@kotlin.concurrent.Volatile
	private var piecesLeftOut = false

	fun takePiecesLeftOut(): Boolean = piecesLeftOut.also { piecesLeftOut = false }

	@kotlin.concurrent.Volatile
	var onCutShown: (() -> Unit)? = null

	// Call when a new picture is up on a path that does not pass FrameOutput.
	fun pictureShown() {
		if (takePiecesLeftOut()) onCutShown?.invoke()
	}

	fun hear(message: String) {
		if (message == FRAME_OVER_LIMIT) piecesLeftOut = true
		missingCharacter(message)?.let(::miss)
		val face = selectedFace(message) ?: return
		if (face !in faces) faces = faces + face
	}

	// libass picks every face again once a font arrives.
	fun forgetFaces() {
		faces = emptyList()
	}

	// Call for every report. A letter still missing after a font moves on to the next one.
	fun miss(missing: MissingCharacter) {
		val fonts = scriptFontCandidates(missing.code, language)
		for (font in fonts) {
			if (font in pending) return
			if (asked.add(font)) {
				pending += font
				wanted[font] = missing
				return
			}
		}
		if (fonts.isNotEmpty() && warned.add(missing.code)) unshipped += missing
	}

	// The files to hand to libass now, in the order it has to search them.
	fun take(): List<String> {
		val files = pending.toList()
		pending.clear()
		if (builtInGiven || files.isEmpty()) return files
		builtInGiven = true
		return withBuiltIn(files)
	}

	// libass searches a family in the order its fonts were added. The built-in face goes
	// first, so a Japanese line keeps its forms; a Chinese track puts its own forms ahead.
	private fun withBuiltIn(files: List<String>): List<String> {
		val forms =
			files
				.firstOrNull { it == SC || it == TC }
				.takeIf { chinese.containsMatchIn(language.orEmpty()) }
		return listOfNotNull(forms, BASE) + files.filter { it != forms }
	}

	// A font that did not load holds no letter; what asked for it goes on to the next one.
	fun lost(file: String) {
		wanted.remove(file)?.let(::miss)
	}

	fun takeUnshipped(): List<MissingCharacter> = unshipped.toList().also { unshipped.clear() }

	fun clear() {
		asked.clear()
		pending.clear()
		wanted.clear()
		warned.clear()
		unshipped.clear()
		builtInGiven = false
		piecesLeftOut = false
		forgetFaces()
	}
}

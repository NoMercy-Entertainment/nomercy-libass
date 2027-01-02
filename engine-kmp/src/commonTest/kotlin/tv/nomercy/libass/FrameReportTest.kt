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

private const val LEFT_OUT = "Frame exceeds the bitmap memory limit"
private const val SCRIPT = "[Events]\nDialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Line"

/** Says what libass says when it leaves pieces out of the frame it draws. */
private class CutFrames(
	private val masks: SizedMasks = SizedMasks(),
	private val scripts: ScriptFonts = ScriptFonts(),
) : AssRenderer by masks,
	ScriptFontRenderer {
	var changed = true

	override fun render(timeMillis: Long): AssFrame {
		scripts.hear(LEFT_OUT)
		return masks.render(timeMillis).copy(changed = changed)
	}

	override fun trackLanguage(language: String?) = Unit

	override fun takeUnshippedLetters(): List<MissingCharacter> = emptyList()

	override fun selectedFaces(): List<SelectedFace> = emptyList()

	override fun takePiecesLeftOut(): Boolean = scripts.takePiecesLeftOut()

	override fun reportCuts(listener: () -> Unit) {
		scripts.onCutShown = listener
	}

	// The direct surface draws without FrameOutput and only says that a new picture is up.
	fun showDirectly(cut: Boolean) {
		if (cut) scripts.hear(LEFT_OUT)
		scripts.pictureShown()
	}
}

class FrameReportTest {
	private val size = Size(320, 180)

	private val surface = Surface(size, 1.0, size, size)
	private val model = Boundaries(SCRIPT)
	private val time = PresentationTime(999, 0.0, 0)

	private fun noticesAt(limit: Int): List<String> {
		val notices = mutableListOf<String>()
		val output = FrameOutput(CutFrames(), { throw it }, { notices.add(it) }, MaskBudget(limit))
		output.setSurface(surface)
		output.render(1, model, time)
		return notices
	}

	@Test
	fun doesNotReportAgainWhileThePictureStaysTheSame() {
		val notices = mutableListOf<String>()
		val native = CutFrames()
		val output = FrameOutput(native, { throw it }, { notices.add(it) }, MaskBudget(Int.MAX_VALUE))
		output.setSurface(surface)
		output.render(1, model, time)
		native.changed = false
		output.render(1, model, time.copy(mediaTimeMs = 1999))

		assertEquals(listOf("memory/frame-over-cap"), notices)
	}

	@Test
	fun reportsACutPictureOfTheDirectSurfaceOnce() {
		val notices = mutableListOf<String>()
		val native = CutFrames()
		FrameOutput(native, { throw it }, { notices.add(it) })
		native.showDirectly(cut = true)
		native.showDirectly(cut = false)

		assertEquals(listOf("memory/frame-over-cap"), notices)
	}

	@Test
	fun reportsPiecesLibassLeftOut() {
		assertEquals(listOf("memory/frame-over-cap"), noticesAt(Int.MAX_VALUE))
	}

	@Test
	fun reportsAPictureThatIsCutAndOverTheMaskBudgetOnce() {
		assertEquals(listOf("memory/frame-over-cap"), noticesAt(size.width * size.height / 2))
	}
}

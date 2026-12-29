// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.libass.render.JvmFrameCompositor
import java.awt.Color
import java.awt.image.BufferedImage
import java.io.File
import javax.imageio.ImageIO
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

private const val WIDTH = 960
private const val HEIGHT = 540
private const val AT_MS = 1000L
private const val BACKGROUND = 0x202020
private const val LINE_HEIGHT = 66
private const val LINE_STEP = 50
private const val JAPANESE_TOP = 3 * LINE_STEP + 16

class ScriptFontRenderTest {
	private val everyScript: String =
		assertNotNull(javaClass.getResourceAsStream("/fonts/every-script.ass")).use { it.readBytes().decodeToString() }

	private fun RecordingLibAss.draw(
		script: String,
		language: String? = null,
		picture: String? = null,
	) {
		val renderer = createRenderer()
		renderer.storageSize(WIDTH, HEIGHT)
		renderer.frameSize(WIDTH, HEIGHT)
		renderer.trackLanguage(language)
		renderer.loadTrack(script)
		val frame = assertNotNull(renderer.render(AT_MS))
		if (picture != null) save(JvmFrameCompositor().composite(frame.images, WIDTH, HEIGHT), picture)
		renderer.release()
	}

	private fun save(
		drawn: BufferedImage,
		name: String,
	) {
		val whole = BufferedImage(WIDTH, HEIGHT, BufferedImage.TYPE_INT_RGB)
		val canvas = whole.createGraphics()
		canvas.color = Color(BACKGROUND)
		canvas.fillRect(0, 0, WIDTH, HEIGHT)
		canvas.drawImage(drawn, 0, 0, null)
		canvas.dispose()
		val file = File("build/conformance/$name")
		file.parentFile.mkdirs()
		ImageIO.write(whole, "png", file)
	}

	@Test
	fun everyScriptGetsItsShippedFont() {
		val lib = recordingBinding() ?: return

		lib.draw(everyScript, picture = "every-script-jvm.png")

		val wanted =
			listOf("sc.otf", "kr.otf", "devanagari.ttf", "bengali.ttf", "tamil.ttf", "symbols.ttf", "emoji.ttf")
		assertEquals(emptyList(), wanted - lib.fonts.toSet())
	}

	@Test
	fun aLatinTrackLoadsNoShippedFont() {
		val lib = recordingBinding() ?: return
		val latin = everyScript.lines().filter { !it.startsWith("Dialogue") || "Latin" in it }.joinToString("\n")

		lib.draw(latin)

		assertEquals(emptyList(), lib.fonts)
	}

	@Test
	fun theLatinLineLooksTheSameOnceShippedFontsAreIn() {
		val lib = recordingBinding() ?: return
		val latin = everyScript.lines().filter { !it.startsWith("Dialogue") || "Latin" in it }.joinToString("\n")

		lib.draw(latin, picture = "every-script-jvm-latin.png")
		lib.draw(everyScript, picture = "every-script-jvm.png")

		assertContentEquals(band("every-script-jvm-latin.png", 0), band("every-script-jvm.png", 0))
	}

	private fun band(
		name: String,
		top: Int,
		height: Int = LINE_HEIGHT,
	): IntArray = ImageIO.read(File("build/conformance/$name")).getRGB(0, top, WIDTH, height, null, 0, WIDTH)

	@Test
	fun theJapaneseLineLooksTheSameWhateverElseIsOnScreen() {
		val lib = recordingBinding() ?: return
		val japanese = everyScript.lines().filter { !it.startsWith("Dialogue") || "Japanese" in it }.joinToString("\n")

		lib.draw(japanese, picture = "every-script-jvm-japanese.png")
		lib.draw(everyScript, picture = "every-script-jvm.png")

		assertContentEquals(
			band("every-script-jvm-japanese.png", JAPANESE_TOP, LINE_STEP),
			band("every-script-jvm.png", JAPANESE_TOP, LINE_STEP),
		)
	}

	@Test
	fun aChineseTrackTakesTheFormsOfItsLanguage() {
		val lib = recordingBinding() ?: return

		lib.draw(everyScript, language = "zh-TW", picture = "every-script-jvm-zh-tw.png")

		assertContains(lib.fonts, "tc.otf")
	}

	@Test
	fun theEngineReportsALetterNoFontHas() =
		runTest {
			val lib = recordingBinding() ?: return@runTest
			val engine = LibassEngine(lib.createRenderer()) { _, _ -> ByteArray(0) }
			val failures = mutableListOf<Failure>()
			engine.on { failures += it.failure }
			val script = everyScript.replace("Latin:", "\u2B74")

			engine.loadTrack(TrackInput("letters", TrackSource.Text(script)))
			engine.setSurface(Surface(Size(WIDTH, HEIGHT), 1.0, Size(WIDTH, HEIGHT), Size(WIDTH, HEIGHT)))
			engine.render(PresentationTime(AT_MS, 1.0, 0))
			engine.close()

			assertContains(failures, Failure.FONT_MISSING_CHARACTER)
		}
}

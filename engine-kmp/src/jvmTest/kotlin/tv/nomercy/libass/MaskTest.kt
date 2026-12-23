// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.test.runTest
import tv.nomercy.player.video.subtitles.compositeAssFrame
import java.io.File
import java.io.OutputStream
import java.nio.ByteBuffer
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.time.Duration.Companion.minutes

private const val TV_SCRIPT = "tv601"

class MaskTest {
	@Test
	fun pausedColorChange() =
		runTest {
			val engine = renderer()
			val notices = mutableListOf<String>()
			val surface = Surface(screen, 1.0, screen, screen)
			val tv = surface.copy(sourceMatrix = VideoMatrix.Bt709, sourceRange = VideoRange.Tv)
			val script = fixture("color/$TV_SCRIPT.ass")
			engine.onDiagnostic = { notices.add(it) }
			try {
				engine.loadTrack(TrackInput(TV_SCRIPT, TrackSource.Text(script)))
				engine.checkColor(surface, 0x4080c000)
				engine.checkColor(surface, 0x4080c000)
				engine.checkColor(tv, 0x397ec500)
				engine.checkColor(tv.copy(sourceRange = VideoRange.Pc), 0x4080c000)
				engine.checkColor(tv.copy(sourceMatrix = VideoMatrix.Bt601), 0x4080c000)
				engine.checkColor(tv.copy(sourceRange = null), 0x4080c000)
				engine.checkColor(tv, 0x397ec500)
				engine.loadTrack(TrackInput("none", TrackSource.Text(script.replace("TV.601", "None"))))
				engine.checkColor(tv, 0x4080c000)
				assertEquals(listOf("color/video-matrix-unknown"), notices)
			} finally {
				engine.close()
			}
		}

	private suspend fun TrackRenderer.checkColor(
		surface: Surface,
		expected: Int,
	) {
		setSurface(surface)
		val frame = assertIs<RenderedFrame.Frame>(render(PresentationTime(0, 0.0, 0)))
		assertEquals(setOf(expected), frame.images.map { it.colour }.toSet())
	}

	@Test
	fun colorReferenceFrames() =
		runTest {
			val engine = renderer()
			val dir = File("build/conformance/color").apply { mkdirs() }
			try {
				val surface = Surface(screen, 1.0, screen, screen)
				for (name in listOf("white", "half", "border", "blur", TV_SCRIPT)) {
					val tv = surface.copy(sourceMatrix = VideoMatrix.Bt709, sourceRange = VideoRange.Tv)
					engine.setSurface(if (name == TV_SCRIPT) tv else surface)
					engine.loadTrack(TrackInput(name, TrackSource.Text(fixture("color/$name.ass"))))
					val frame = assertIs<RenderedFrame.Frame>(engine.render(PresentationTime(0, 0.0, 0)))
					if (name == TV_SCRIPT) {
						assertEquals(setOf(0x397ec500), frame.images.map { it.colour }.toSet())
					}
					val pixels = ByteBuffer.allocate(screen.width * screen.height * 4)
					pixels.update(frame)
					File(dir, "$name.argb").writeBytes(pixels.array())
				}
			} finally {
				engine.close()
			}
		}

	@Test
	fun renderChunks() =
		runTest(timeout = 3.minutes) {
			val engine = renderer()
			try {
				engine.setSurface(Surface(screen, 1.0, screen, screen))
				val dir = File("build/conformance").apply { mkdirs() }
				for (chunk in chunks(::fixture)) writeFrames(engine, chunk, dir)
			} finally {
				engine.close()
			}
		}

	private suspend fun writeFrames(
		engine: TrackRenderer,
		chunk: Chunk,
		dir: File,
	) {
		val pixels = ByteBuffer.allocate(screen.width * screen.height * 4)
		val target = File(dir, chunk.stem + ".argb.z")
		writeCompressed(target) { frames ->
			File(dir, chunk.stem + ".txt").bufferedWriter().use { writer ->
				engine.checkChunk(chunk, fixture(chunk.name + ".ass")) { answer, line ->
					pixels.update(answer)
					frames.write(pixels.array())
					writer.write(line)
				}
			}
		}
	}

	private inline fun writeCompressed(
		file: File,
		write: (OutputStream) -> Unit,
	) {
		val codec = Deflater(Deflater.BEST_SPEED)
		try {
			DeflaterOutputStream(file.outputStream().buffered(), codec).use(write)
		} finally {
			codec.end()
		}
	}

	private fun ByteBuffer.update(answer: RenderedFrame) {
		when (answer) {
			is RenderedFrame.Frame -> asIntBuffer().put(compositeAssFrame(answer.images, screen.width, screen.height))
			is RenderedFrame.Empty -> array().fill(0)
			is RenderedFrame.Unchanged -> Unit
			is RenderedFrame.Held -> error("Unexpected held frame")
		}
	}
}

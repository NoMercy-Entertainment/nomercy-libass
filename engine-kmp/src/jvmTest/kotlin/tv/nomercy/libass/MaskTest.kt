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
import kotlin.time.Duration.Companion.minutes

class MaskTest {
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

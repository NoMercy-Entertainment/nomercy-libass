package tv.nomercy.libass

import java.io.File
import java.nio.ByteBuffer
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream
import tv.nomercy.player.video.subtitles.compositeAssFrame
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.time.Duration.Companion.minutes

class MaskTest {
    @Test
    fun renderChunks() = runTest(timeout = 3.minutes) {
        val engine = renderer()
        engine.setSurface(Surface(screen, 1.0, screen, screen))
        val dir = File("build/conformance").apply { mkdirs() }
        try {
            for (chunk in chunks(::fixture)) writeFrames(engine, chunk, dir)
        } finally {
            engine.close()
        }
    }

    private suspend fun writeFrames(engine: TrackRenderer, chunk: Chunk, dir: File) {
        val pixels = ByteBuffer.allocate(screen.width * screen.height * 4)
        val codec = Deflater(Deflater.BEST_SPEED)
        val target = File(dir, chunk.stem + ".argb.z")
        try {
            DeflaterOutputStream(target.outputStream().buffered(), codec).use { frames ->
                File(dir, chunk.stem + ".txt").bufferedWriter().use { writer ->
                    engine.checkChunk(chunk, fixture(chunk.name + ".ass")) { answer, line ->
                        if (answer is RenderedFrame.Frame) {
                            val image = compositeAssFrame(answer.images, screen.width, screen.height)
                            pixels.asIntBuffer().put(image)
                        }
                        if (answer is RenderedFrame.Empty) pixels.array().fill(0)
                        frames.write(pixels.array())
                        writer.write(line)
                    }
                }
            }
        } finally {
            codec.end()
        }
    }
}

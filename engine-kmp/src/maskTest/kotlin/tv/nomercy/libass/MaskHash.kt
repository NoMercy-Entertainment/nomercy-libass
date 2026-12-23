// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import java.nio.ByteBuffer
import java.security.MessageDigest

private const val HEX_DIGITS = "0123456789abcdef"
private const val NIBBLE_BITS = 4
private const val NIBBLE_MASK = 15
private const val HEADER_BYTES = 5 * Int.SIZE_BYTES
private const val CHUNK_SECONDS = 10
private const val MILLIS_PER_SECOND = 1000L
private const val SCREEN_WIDTH = 320
private const val SCREEN_HEIGHT = 180
internal val screen = Size(SCREEN_WIDTH, SCREEN_HEIGHT)

internal fun hex(bytes: ByteArray): String =
	buildString(bytes.size * 2) {
		for (byte in bytes) {
			append(HEX_DIGITS[(byte.toInt() ushr NIBBLE_BITS) and NIBBLE_MASK])
			append(HEX_DIGITS[byte.toInt() and NIBBLE_MASK])
		}
	}

internal fun maskHash(
	digest: MessageDigest,
	images: List<SubtitleImage>,
): String {
	for (image in images) {
		val header =
			ByteBuffer
				.allocate(HEADER_BYTES)
				.putInt(image.x)
				.putInt(image.y)
				.putInt(image.width)
				.putInt(image.height)
				.putInt(image.colour)
		digest.update(header.array())
		for (row in 0 until image.height) digest.update(image.pixels, row * image.stride, image.width)
	}
	return hex(digest.digest())
}

internal data class Chunk(
	val name: String,
	val fps: Int,
	val expected: String,
	val size: Size = screen,
	val matrix: VideoMatrix = VideoMatrix.Bt601,
) {
	val stem: String get() = if (size == screen) "$name-$fps" else "$name-${size.width}x${size.height}"
}

internal fun chunks(read: (String) -> String): List<Chunk> {
	val records =
		read("masks.sha256").trim().lines().map {
			val (name, rate, hash) = it.split(" ")
			Chunk(name, rate.toInt(), hash)
		}
	check(records.map { "${it.name} ${it.fps}" } == read("chunks.txt").trim().lines())
	val names = records.map { it.name }.distinct() + "fallback-size"
	val matrices =
		read("surfaces.txt").trim().lines().associate {
			val (size, matrix) = it.split(" ")
			size to
				when (matrix) {
					"bt601" -> VideoMatrix.Bt601
					"bt709" -> VideoMatrix.Bt709
					else -> error("Unknown surface matrix $matrix")
				}
		}
	check(matrices.keys == setOf("640x360", "1280x720", "1920x1080"))
	val surfaces =
		read("surfaces.sha256").trim().lines().map {
			val (name, dimensions, hash) = it.split(" ")
			val (width, height) = dimensions.split("x")
			Chunk(name, 1, hash, Size(width.toInt(), height.toInt()), matrices.getValue(dimensions))
		}
	val expected =
		matrices.keys.flatMap { size ->
			names.map { "$it-$size" }
		}
	check(surfaces.map { it.stem } == expected) { "Incomplete surface matrix" }
	return records + surfaces
}

internal suspend fun TrackRenderer.checkChunk(
	chunk: Chunk,
	text: String,
	consume: (RenderedFrame, String) -> Unit = { _, _ -> },
) {
	val digest = MessageDigest.getInstance("SHA-256")
	val sequence = MessageDigest.getInstance("SHA-256")
	val fps = chunk.fps
	setSurface(Surface(chunk.size, 1.0, chunk.size, chunk.size, chunk.matrix, VideoRange.Tv))
	loadTrack(TrackInput(chunk.name, TrackSource.Text(text)))
	var previous = ""
	var visible = false
	for (index in 0..CHUNK_SECONDS * fps) {
		val at = (index * MILLIS_PER_SECOND + fps / 2) / fps
		val answer = render(PresentationTime(at, 1.0, 0))
		previous =
			when (answer) {
				is RenderedFrame.Frame -> {
					visible = true
					maskHash(digest, answer.images)
				}
				is RenderedFrame.Unchanged -> previous
				is RenderedFrame.Empty -> "-"
				is RenderedFrame.Held -> error("Unexpected held frame")
			}
		val line = "$at $previous\n"
		sequence.update(line.encodeToByteArray())
		consume(answer, line)
	}
	check(visible && previous == "-") { chunk.stem }
	kotlin.test.assertEquals(chunk.expected, hex(sequence.digest()), chunk.stem)
}

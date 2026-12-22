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

internal fun hex(bytes: ByteArray): String =
	buildString(bytes.size * 2) {
		for (byte in bytes) {
			append(((byte.toInt() ushr 4) and 15).toString(16))
			append((byte.toInt() and 15).toString(16))
		}
	}

internal fun maskHash(
	digest: MessageDigest,
	images: List<SubtitleImage>,
): String {
	for (image in images) {
		val header =
			ByteBuffer
				.allocate(20)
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
) {
	val stem: String get() = "$name-$fps"
}

internal fun chunks(read: (String) -> String): List<Chunk> {
	val records =
		read("masks.sha256").trim().lines().map {
			val (name, rate, hash) = it.split(" ")
			Chunk(name, rate.toInt(), hash)
		}
	check(records.map { "${it.name} ${it.fps}" } == read("chunks.txt").trim().lines())
	return records
}

internal suspend fun TrackRenderer.checkChunk(
	chunk: Chunk,
	text: String,
	consume: (RenderedFrame, String) -> Unit = { _, _ -> },
) {
	val digest = MessageDigest.getInstance("SHA-256")
	val sequence = MessageDigest.getInstance("SHA-256")
	val fps = chunk.fps
	loadTrack(TrackInput(chunk.name, TrackSource.Text(text)))
	var previous = ""
	var visible = false
	for (index in 0..10 * fps) {
		val at = (index * 1000L + fps / 2) / fps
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

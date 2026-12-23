// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.bench

import com.sun.jna.Pointer
import tv.nomercy.player.video.ass.AssImageStruct
import tv.nomercy.player.video.ass.LibAss
import tv.nomercy.player.video.ass.readableBytes
import java.awt.image.BufferedImage
import java.io.File
import javax.imageio.ImageIO

// Where a cue lands, at a given surface size, with storage set two different
// ways.
//
// The layer draws subtitles too large and clips the long lines at the right
// edge. That is either libass being told the wrong geometry or the Compose
// side drawing a correct bitmap at the wrong size, and the two are only
// separable off-screen: this renders the same cue with no window involved and
// reports the extents in pixels.
object AssGeometryProbe {
	@JvmStatic
	fun main(arguments: Array<String>) {
		val libraryPath: String = given("libass") ?: error("-Pprobe.libass is required")
		val track = File(given("track") ?: error("-Pprobe.track is required"))
		val fontDir = File(given("fonts") ?: track.parentFile.resolve("fonts").path)
		val out = File(given("out") ?: track.parentFile.path)
		val timeMs: Long = given("time")?.toLong() ?: 0L
		val width = dimension("width", 1920)
		val height = dimension("height", 1080)

		val lib: LibAss = LibAss.load(libraryPath)
		val body: ByteArray = track.readBytes()
		val header: String = String(body, 0, minOf(body.size, 4096), Charsets.UTF_8)
		val playResX: Int = valueOf(header, "PlayResX:")
		val playResY: Int = valueOf(header, "PlayResY:")
		println("track ${track.name} PlayRes ${playResX}x$playResY, surface ${width}x$height, t=${timeMs}ms")

		for (storage in listOf(width to height, playResX to playResY)) {
			lib.withProbe(fontDir, body) { session ->
				lib.assSetStorageSize(session.renderer, storage.first, storage.second)
				lib.assSetFrameSize(session.renderer, width, height)
				val head = lib.assRenderFrame(session.renderer, session.track, timeMs, null)
				val label = "storage-${storage.first}x${storage.second}"
				val picture = BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB)
				if (draw(picture, head, label)) ImageIO.write(picture, "png", out.resolve("probe-$label-$timeMs.png"))
			}
		}
	}

	private fun draw(
		picture: BufferedImage,
		head: Pointer?,
		label: String,
	): Boolean {
		val width = picture.width
		var left = Int.MAX_VALUE
		var top = Int.MAX_VALUE
		var right = Int.MIN_VALUE
		var bottom = Int.MIN_VALUE
		var runs = 0

		var cursor: Pointer? = head
		while (cursor != null) {
			val image = AssImageStruct(cursor)
			runs++
			left = minOf(left, image.dstX)
			top = minOf(top, image.dstY)
			right = maxOf(right, image.dstX + image.w)
			bottom = maxOf(bottom, image.dstY + image.h)
			paint(picture, image)
			cursor = image.next
		}

		println(
			"  $label: $runs runs, extent $left,$top .. $right,$bottom" +
				(if (right > width) "  OVERFLOWS RIGHT by ${right - width}px" else ""),
		)
		return runs > 0
	}

	private fun paint(
		picture: BufferedImage,
		image: AssImageStruct,
	) {
		val size: Int = image.stride * image.h
		if (size <= 0) return
		val coverage = ByteArray(size)
		// The allocation, not the rectangle — see readableBytes.
		image.bitmap?.read(0, coverage, 0, readableBytes(image.stride, image.h, image.w))

		val rgb = image.color ushr 8
		val opacity: Int = 0xFF - (image.color and 0xFF)

		val start = maxOf(0, -image.dstX)
		val end = minOf(image.w, picture.width - image.dstX)
		for (y in 0 until image.h) {
			val row = image.dstY + y
			if (row !in 0 until picture.height) continue
			for (x in start until end) {
				val column = image.dstX + x
				val alpha = (coverage[y * image.stride + x].toInt() and 0xFF) * opacity / 0xFF
				picture.cover(column, row, alpha, rgb)
			}
		}
	}

	private fun BufferedImage.cover(
		column: Int,
		row: Int,
		alpha: Int,
		rgb: Int,
	) {
		if (alpha != 0) setRGB(column, row, (alpha shl 24) or rgb)
	}

	// A gradle property that was never passed arrives as an empty string, not
	// as an absent one, and every default below would parse that as a number.
	private fun given(name: String): String? = System.getProperty("nomercy.probe.$name")?.ifBlank { null }

	private fun dimension(
		name: String,
		default: Int,
	): Int = given(name)?.toInt() ?: default

	private fun valueOf(
		header: String,
		key: String,
	): Int =
		header
			.lineSequence()
			.firstOrNull { it.trim().startsWith(key, ignoreCase = true) }
			?.substringAfter(':')
			?.trim()
			?.toIntOrNull() ?: 0
}

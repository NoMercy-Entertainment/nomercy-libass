// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass.bench

import kotlinx.coroutines.runBlocking
import tv.nomercy.libass.AssetKind
import tv.nomercy.libass.AssetRef
import tv.nomercy.libass.Assets
import tv.nomercy.player.video.ass.AssPlatformContext
import tv.nomercy.player.video.ass.AssRenderers
import tv.nomercy.player.video.subtitles.TtfNameParser
import java.io.File
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Collections
import java.util.Random

// Optional episode regression test. The full script and font files stay local.
object AssFontOrderProbe {
    private const val REGULAR = "Marker_SD.ttf"
    private const val ITALIC = "Marker_SD_Italic.ttf"

    @JvmStatic
    fun main(args: Array<String>) = runBlocking {
        val track = input("track").readText().removePrefix("\uFEFF")
        val files = input("fonts").listFiles().orEmpty()
            .filter { it.isFile && it.extension.lowercase() in setOf("ttf", "otf") }
            .sortedBy { it.name.lowercase() }
        val fonts = files.associate { it.name to it.readBytes() }
        check(fonts.size == 53 && REGULAR in fonts && ITALIC in fonts) {
            "Expected the full 53-font episode fixture including both Marker SD files"
        }
        val samples = samples(track)
        val assets = Assets({ url, _ -> fonts.getValue(url) }) { throw it }
        suspend fun load(order: List<String>) =
            assets.load(order.map { AssetRef(it, AssetKind.Font) }) { true }

        try {
            val order = fonts.keys.toMutableList()
            val expected = fonts.values.toSet()
            val random = Random(148)
            var incomplete = 0
            repeat(10_000) {
                Collections.shuffle(order, random)
                val result = load(order)
                if (result.size != fonts.size || result.map { it.second }.toSet() != expected) incomplete++
            }
            println("Complete loads ${10_000 - incomplete}/10000")

            // Register every file directly as a control. Only exchange the
            // two related files, preserving the position of every other face.
            val direct = fonts.mapValues { (_, bytes) ->
                TtfNameParser.extractFontNames(bytes, "").first() to bytes
            }
            val reference = render(track, samples, direct.values.toList())
            // Verify that this renderer actually uses the fixture fonts.
            // Two blank outputs or the same system fallback cannot pass.
            val witness = 130130L
            val missing = render(track, setOf(witness), (direct - REGULAR).values.toList())
            check(reference.getValue(witness) != missing.getValue(witness)) {
                "Removing regular Marker SD had no effect on the reference"
            }
            var different = 0
            for (first in listOf(REGULAR, ITALIC)) {
                val names = fonts.keys.toMutableList()
                if (names.indexOf(first) != minOf(names.indexOf(REGULAR), names.indexOf(ITALIC))) {
                    Collections.swap(names, names.indexOf(REGULAR), names.indexOf(ITALIC))
                }
                val actual = render(track, samples, load(names))
                val errors = samples.filter { actual[it] != reference[it] }
                println("$first first, ${samples.size - errors.size}/${samples.size} matching masks")
                if (errors.isNotEmpty()) println("First mismatch at ${errors.first()} ms")
                different += errors.size
            }
            check(incomplete == 0 && different == 0) { "Font arrival order affected the episode" }
        } finally {
            assets.close()
        }
    }

    private fun input(name: String): File {
        val path = System.getProperty("nomercy.fontOrder.$name")
        require(!path.isNullOrBlank()) { "Provide -PfontOrder.$name" }
        return File(path)
    }

    // The local episode uses a zero-based 24000/1001 grid. Include every
    // picture in the sign scene and every explicit Marker SD override.
    private fun samples(track: String): Set<Long> {
        val result = sortedSetOf<Long>()
        fun add(start: Long, end: Long) {
            for (frame in start * 24 / 1001..end * 24 / 1001 + 1) {
                val at = frame * 1001 / 24
                if (at in start until end) result += at
            }
        }
        fun time(value: String): Long {
            val (h, m, s, cs) = value.trim().split(':', '.')
            return h.toLong() * 3600000 + m.toLong() * 60000 + s.toLong() * 1000 + cs.toLong() * 10
        }
        add(118409, 155781)
        for (line in track.lineSequence()) {
            if (line.startsWith("Dialogue:") && line.contains("\\fnMarker SD", ignoreCase = true)) {
                val fields = line.split(',', limit = 4)
                add(time(fields[1]), time(fields[2]))
            }
        }
        check(result.size == 998) { "Wrong episode track or unexpected mask coverage" }
        return result
    }

    private fun render(track: String, samples: Set<Long>, fonts: List<Pair<String, ByteArray>>): Map<Long, String> {
        val renderer = checkNotNull(AssRenderers.create(AssPlatformContext()))
        try {
            for ((name, data) in fonts) renderer.addFont(name, data)
            renderer.loadTrack(track)
            renderer.frameSize(1920, 1080)
            val digest = MessageDigest.getInstance("SHA-256")
            val header = ByteBuffer.allocate(20)
            return samples.associateWith { at ->
                val images = checkNotNull(renderer.render(at)).images
                for (image in images) {
                    header.clear()
                    header.putInt(image.x).putInt(image.y).putInt(image.width).putInt(image.height).putInt(image.colour)
                    digest.update(header.array())
                    for (row in 0 until image.height) digest.update(image.pixels, row * image.stride, image.width)
                }
                java.util.HexFormat.of().formatHex(digest.digest())
            }
        } finally {
            renderer.release()
        }
    }
}

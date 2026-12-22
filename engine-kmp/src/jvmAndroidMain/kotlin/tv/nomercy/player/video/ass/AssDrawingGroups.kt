// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import java.io.ByteArrayOutputStream

/**
 * Only split a complete, explicitly positioned layer. Retain the original
 * dialogue lines and their relative order. libass still handles every tag.
 * Each other layer stays together, including any collision handling.
 */
internal class AssDrawingGroups private constructor(
    val scripts: List<ByteArray>,
    private val windows: List<LongRange>,
) {
    fun contains(ms: Long): Boolean = windows.any { ms in it }

    private data class Span(val layer: Int, val start: Long, val end: Long)
    private class Row(val span: Span, val drawing: Boolean) {
        var part: Int = -1
    }

    fun near(ms: Long): Boolean = windows.any { ms >= it.first - 4000 && ms <= it.last }

    companion object {
        private const val MAX_ROWS = 16_384
        private const val MAX_GROUPS = 64
        private const val MAX_HEADER = 32 * 1024
        private const val MAX_SCRIPT = 1024 * 1024
        private const val MIN_DRAWINGS = 24
        private val move = Regex(
            """^\{(?:\\(?:an[1-9]|(?:bord|blur)[0-9]{1,6}(?:\.[0-9]{1,8})?)){0,6}""" +
                """\\move\(-?\d{1,6}(?:\.\d{1,8})?(?:,-?\d{1,6}(?:\.\d{1,8})?){3}\)""",
        )

        // Called only after StaticAssSpans checked encoding, event format,
        // timestamps and line lengths. Refuse attachments and non-ASS input.
        fun index(content: ByteArray): AssDrawingGroups? {
            val rows = ArrayList<Row>()
            val header = ByteArrayOutputStream()
            var events = false
            var format = false
            var styles = false
            var ass = false
            content.inputStream().bufferedReader(Charsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    if (line.trimStart().startsWith('[')) {
                        when (line) {
                            "[Script Info]", "[Aegisub Project Garbage]" -> if (events) return null
                            "[V4+ Styles]" -> if (events) return null else styles = true
                            "[Events]" -> if (!styles || !ass || events) return null else events = true
                            "[Aegisub Extradata]" -> if (events) break else return null
                            else -> return null
                        }
                    }
                    if (line == "ScriptType: v4.00+") ass = true
                    if (!format) {
                        header.write(line.encodeToByteArray())
                        header.write(10)
                        if (header.size() > MAX_HEADER) return null
                        if (events && line.startsWith("Format: ")) format = true
                        continue
                    }
                    if (!line.startsWith("Dialogue:")) continue
                    if (rows.size >= MAX_ROWS) return null
                    val fields = line.split(',', limit = 10)
                    if (fields.size != 10) return null
                    val layer = fields[0].substringAfter(':').trim().toIntOrNull() ?: return null
                    if (layer !in 0..65535) return null
                    val start = StaticAssSpans.millis(fields[1]) ?: return null
                    val end = StaticAssSpans.millis(fields[2]) ?: return null
                    val drawing = end - start in 300L..650L && (fields[8] == "fx" || fields[8].isEmpty()) &&
                        move.containsMatchIn(fields[9]) && "\\p1}" in fields[9]
                    rows.add(Row(Span(layer, start, end), drawing))
                }
            }
            val candidates = rows.filter { it.drawing }.groupingBy { it.span }.eachCount()
                .filterValues { it >= MIN_DRAWINGS }.keys.sortedBy { it.start }
            if (candidates.isEmpty() || candidates.size > MAX_GROUPS) return null
            val windows = ArrayList<LongRange>()
            for (cluster in candidates) {
                if (windows.isNotEmpty() && windows.last().last >= cluster.start) return null
                val active = rows.filter { it.span.start < cluster.end && it.span.end > cluster.start }
                val middle = active.filter { it.span.layer == cluster.layer }
                // A moving drawing is exempt from libass collision placement.
                // Any ambiguity about ordering within this layer disqualifies it.
                if (middle.any { it.span != cluster || !it.drawing }) continue
                windows.add(cluster.start until cluster.end)
                // Leave room on the first worker for the lower text layers.
                val first = middle.size / 5
                val second = first + (middle.size - first) / 2
                var index = 0
                for (row in active) {
                    val part = when {
                        row.span.layer < cluster.layer -> 0
                        row.span.layer > cluster.layer -> 2
                        else -> when (index++) {
                            in 0 until first -> 0
                            in first until second -> 1
                            else -> 2
                        }
                    }
                    if (row.part != -1 && row.part != part) return null
                    row.part = part
                }
            }
            if (windows.isEmpty()) return null
            val scripts = List(3) { ByteArrayOutputStream().also { header.writeTo(it) } }
            var bytes = 3 * header.size()
            var index = 0
            content.inputStream().bufferedReader(Charsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    if (line == "[Aegisub Extradata]") break
                    if (!line.startsWith("Dialogue:")) continue
                    val part = rows.getOrNull(index++)?.part ?: return null
                    if (part < 0) continue
                    val encoded = line.encodeToByteArray()
                    bytes += encoded.size + 1
                    if (bytes > MAX_SCRIPT) return null
                    scripts[part].write(encoded)
                    scripts[part].write(10)
                }
            }
            if (index != rows.size) return null
            return AssDrawingGroups(scripts.map { it.toByteArray() }, windows)
        }
    }
}

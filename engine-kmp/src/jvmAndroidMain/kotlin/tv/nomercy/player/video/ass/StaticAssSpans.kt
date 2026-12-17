// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.util.TreeMap

// A static vector clip may be rasterized and blurred again on every call to
// libass. Only reuse the last output within a single proven static interval.
// The native parser remains authoritative for all text, shaping and painting.
internal class StaticAssSpans private constructor(
    private val boundaries: LongArray,
    private val animated: BooleanArray,
    private val clipStarts: BooleanArray,
    private val blurredClips: Set<Long>,
    private val movingDrawings: Map<Long, Int>,
    private val bursts: LongArray,
) {
    // Spend speculative time only around groups of moving vector drawings.
    // These times control scheduling only, never which frame is displayed.
    fun nearBurst(ms: Long): Boolean {
        if (bursts.isEmpty()) return false
        val i = java.util.Arrays.binarySearch(bursts, ms - 2000L)
        val next = if (i < 0) -i - 1 else i
        return next < bursts.size && bursts[next] <= ms + 2500L
    }

    private fun indexAt(previous: Long): Int {
        // Avoid first-use initialization of Kotlin's array helpers in the
        // draw loop. On Android this took longer than a 24 fps frame.
        val result = java.util.Arrays.binarySearch(boundaries, previous)
        return if (result < 0) -result - 2 else result
    }

    // Only spend idle time on a new clipped still. Leave a quarter second
    // of slack for the preview worker to return to its regular queue.
    fun upcomingStill(ms: Long): Long? {
        val i = indexAt(ms)
        if (i < 0 || i + 2 >= boundaries.size || animated[i] || animated[i + 1] || !clipStarts[i + 1]) return null
        val next = boundaries[i + 1]
        return if (next - ms in 250L..500L) next else null
    }

    // Several brief clip changes can precede a large blurred drawing.
    // Use the last long still before that sequence. Never skip an
    // animation or advance the displayed frame across a boundary.
    fun upcomingBlurredClip(ms: Long): LongArray? {
        if (blurredClips.isEmpty()) return null
        val i = indexAt(ms)
        if (i < 0 || animated[i] || i + 2 >= boundaries.size || boundaries[i + 1] - ms !in 400L..750L) return null
        for (j in i + 1 until minOf(i + 17, boundaries.lastIndex)) {
            val next = boundaries[j]
            if (next - ms > 2000L || animated[j] || !clipStarts[j]) return null
            if (next in blurredClips) {
                // Include one nearby static update to the same artwork.
                val following = j + 1
                val include = following < boundaries.lastIndex && boundaries[following] - next <= 500L &&
                    !animated[following] && boundaries[following] - ms <= 2000L
                return boundaries.copyOfRange(i + 1, if (include) following + 1 else following)
            }
            if (boundaries[j + 1] - next > 400L) return null
        }
        return null
    }

    // A dense group can be followed immediately by a more expensive one.
    // Only borrow time from the last still before motion. Do not warm a
    // different scene across an intervening silence or ordinary dialogue.
    fun upcomingMotion(ms: Long): Long? {
        if (movingDrawings.isEmpty()) return null
        val i = indexAt(ms)
        if (i < 0 || animated[i] || i + 1 >= boundaries.size) return null
        val next = boundaries[i + 1]
        if (next - ms !in 500L..750L) return null
        val score = movingDrawings[next] ?: return null
        if (i + 2 >= boundaries.size) return next
        val second = boundaries[i + 2]
        return if (second - ms <= 3000L && (movingDrawings[second] ?: 0) > score) second else next
    }

    fun sameStill(previous: Long, now: Long): Boolean {
        val index = indexAt(previous)
        return index >= 0 && index < boundaries.size - 1 && !animated[index] &&
            now >= boundaries[index] && now < boundaries[index + 1]
    }

    companion object {
        // Keep large scripts (including per-frame measurement tracks) on the
        // existing byte-only path. Never make a second whole-script string.
        private const val MAX_BYTES = 4 * 1024 * 1024
        private const val MAX_BOUNDARIES = 32768
        private const val MAX_LINE_BYTES = 65536
        private const val FORMAT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
        private val time = Regex("""[0-9]:[0-5][0-9]:[0-5][0-9]\.[0-9]{2}""")
        private val timedTag = Regex("""\\(?:k|t|move|fad)""", RegexOption.IGNORE_CASE)

        private val drawing = Regex("""\\p[1-9]""")
        private val heavyBlur = Regex("""\\blur(?:[89]|[1-9][0-9])""")

        internal fun millis(s: String): Long? {
            if (!time.matches(s)) return null
            return s[0].digitToInt() * 3600000L + s.substring(2, 4).toInt() * 60000L +
                s.substring(5, 7).toInt() * 1000L + s.substring(8).toInt() * 10L
        }

        fun index(content: ByteArray): StaticAssSpans? {
            if (content.size > MAX_BYTES) return null
            // Bound readLine even on a malformed script without newlines.
            var length = 0
            for (byte in content) {
                if (byte == 10.toByte() || byte == 13.toByte()) length = 0
                else if (++length > MAX_LINE_BYTES) return null
            }
            val changes = TreeMap<Long, Int>()
            var events = false
            var formatSeen = false
            val clips = HashSet<Long>()
            val blurred = HashSet<Long>()
            val moves = HashMap<Long, Int>()
            val drawings = HashMap<Long, Int>()
            content.inputStream().bufferedReader(Charsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    if ('\u0000' in line || '\uFFFD' in line) return null
                    if (line.startsWith('[')) {
                        if (line.equals("[Events]", ignoreCase = true) && (events || formatSeen)) return null
                        events = line == "[Events]"
                        continue
                    }
                    if (!events) {
                        if (line.trimStart().startsWith("Dialogue:", ignoreCase = true) ||
                            line.trimStart().startsWith("Timer:", ignoreCase = true)) return null
                        continue
                    }
                    if (line.isBlank() || line.startsWith("Comment:") || line.startsWith(';')) continue
                    if (line == FORMAT && !formatSeen) {
                        formatSeen = true
                        continue
                    }
                    if (!formatSeen || !line.startsWith("Dialogue:")) return null
                    val fields = line.split(',', limit = 10)
                    if (fields.size != 10) return null
                    val start = millis(fields[1]) ?: return null
                    val end = millis(fields[2]) ?: return null
                    if (end < start) return null
                    if (end == start) continue
                    // Effect covers banner/scroll. The tag prefixes cover karaoke
                    // (including kt), transforms, motion and both forms of fade.
                    val text = fields[9]
                    val dynamic = if (fields[8].isNotBlank() || timedTag.containsMatchIn(text)) 1 else 0
                    if ("\\iclip(" in text || "\\clip(" in text) {
                        clips.add(start)
                        if (dynamic == 0 && drawing.containsMatchIn(text) && heavyBlur.containsMatchIn(text)) {
                            blurred.add(start)
                        }
                    }
                    // A hint for speculative work only. Never mark animated
                    // lines static, change their times or rewrite their text.
                    if ("\\move(" in text && drawing.containsMatchIn(text)) {
                        drawings[start] = (drawings[start] ?: 0) + 1
                        if (end - start >= 1000 && fields[8].isBlank()) {
                            moves[start] = (moves[start] ?: 0) + 1
                        }
                    }
                    changes[start] = (changes[start] ?: 0) + dynamic
                    changes[end] = (changes[end] ?: 0) - dynamic
                    if (changes.size > MAX_BOUNDARIES) return null
                }
            }
            if (clips.isEmpty()) return null
            val dense = HashMap<Long, Int>()
            var active = 0
            val keys = changes.keys.toLongArray()
            val animated = BooleanArray(keys.size) { i ->
                active += changes.getValue(keys[i])
                // Rank simultaneous starts by total active animated layers.
                if ((moves[keys[i]] ?: 0) >= 8) dense[keys[i]] = active
                active != 0
            }
            val bursts = keys.filter { (drawings[it] ?: 0) >= 8 }.toLongArray()
            return StaticAssSpans(keys, animated, BooleanArray(keys.size) { keys[it] in clips }, blurred, dense, bursts)
        }
    }
}

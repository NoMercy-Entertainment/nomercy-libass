package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import tv.nomercy.player.video.ass.fonts.TwoTierFontCache
import tv.nomercy.player.video.subtitles.AssFontNames
import tv.nomercy.player.video.subtitles.FontManifest
import tv.nomercy.player.video.subtitles.TtfNameParser

internal expect fun fontConcurrency(): Int

internal data class ResolvedTrack(val refs: List<AssetRef>)

// Keep a large script in its original UTF-8 array. Decode at most one line at
// a time for the metadata readers, handling LF, CRLF and legacy CR scripts.
internal fun ByteArray.assLines(): Sequence<String> = sequence {
    var start = 0
    var i = 0
    while (i < size) {
        val ch = this@assLines[i++].toInt()
        if (ch != 10 && ch != 13) continue
        yield(decodeToString(start, i - 1))
        if (ch == 13 && i < size && this@assLines[i].toInt() == 10) i++
        start = i
    }
    if (start < size) yield(decodeToString(start, size))
}

internal class Assets(
    private val fetch: RendererFetch,
    private val disk: TwoTierFontCache? = null,
    private val report: (RendererError) -> Unit,
) {
    private val cache = linkedMapOf<String, ByteArray>()
    private var size = 0
    var files: List<String> = emptyList()
        private set

    fun close() {
        files = emptyList()
        cache.clear()
        size = 0
    }

    private fun remember(url: String, data: ByteArray) {
        size -= cache.remove(url)?.size ?: 0
        while (size > Defaults.maxFontBytes - data.size) {
            val oldest = cache.keys.first()
            size -= checkNotNull(cache.remove(oldest)).size
        }
        cache[url] = data
        size += data.size
    }

    suspend fun resolve(track: TrackInput, ready: (ByteArray) -> Unit = {}): ResolvedTrack = coroutineScope {
        val refs = mutableListOf<AssetRef>()
        val manifest = track.fonts.manifestUrl?.takeIf { track.fonts.urls.isEmpty() }
        val list = manifest?.let {
            async(start = CoroutineStart.UNDISPATCHED) { read(it, Failure.FONT_MANIFEST_INVALID) }
        }
        val bytes = when (val source = track.source) {
            is TrackSource.Text -> source.text.encodeToByteArray()
            is TrackSource.Url -> {
                refs += AssetRef(source.url, AssetKind.Subtitle)
                fetch.fetch(source.url, AssetKind.Subtitle)
            }
        }
        ready(bytes)
        val urls = track.fonts.urls.toMutableSet()
        val wanted = if (list == null) emptySet() else AssFontNames.parse(bytes.assLines()).map { it.lowercase() }.toSet()
        manifest?.takeIf { wanted.isNotEmpty() }?.let { url ->
            val json = list?.await()?.decodeToString() ?: return@let
            val files = FontManifest.parse(json, url)
            if (files.isEmpty() && json.trim() != "[]") report(RendererError(Failure.FONT_MANIFEST_INVALID))
            val families = FontManifest.families(json)
            val complete = files.keys.all { !families[it].isNullOrEmpty() }
            for ((file, path) in files) {
                if (!complete || families[file].orEmpty().any { it.lowercase() in wanted }) urls += path
                else urls -= path
            }
        }
        ResolvedTrack(refs + urls.map { AssetRef(it, AssetKind.Font) })
    }

    private suspend fun read(url: String, failure: Failure): ByteArray? = try {
        fetch.fetch(url, AssetKind.Font)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (cause: Exception) {
        report(if (cause is RendererError) cause else RendererError(failure, cause))
        null
    }

    suspend fun load(
        refs: List<AssetRef>,
        attach: (String, ByteArray) -> Unit = { _, _ -> },
        active: () -> Boolean,
    ): List<Pair<String, ByteArray>> = coroutineScope {
        val result = mutableListOf<Pair<String, ByteArray>>()
        val attached = mutableListOf<String>()
        // A face can share every name with another face (e.g. the regular
        // family name is also an alias of the italic). Compare only equal
        // lengths and keep references to the bytes already in result.
        val seen = mutableMapOf<Int, MutableList<ByteArray>>()
        var remaining = Defaults.maxFontBytes
        val queue = refs.filter { it.kind == AssetKind.Font }.iterator()
        suspend fun consume() {
            while (queue.hasNext()) {
                if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
                val ref = queue.next()
                val file = ref.url.substringBefore('?').substringBefore('#').substringAfterLast('/').lowercase()
                val stored = cache[ref.url] ?: disk?.get(ref.url)?.bytes
                val bytes = stored ?: read(ref.url, Failure.FONT_MISSING) ?: continue
                if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
                if (seen[bytes.size]?.any { it.contentEquals(bytes) } == true) continue
                if (bytes.size > remaining) {
                    report(RendererError(Failure.ENGINE_OUT_OF_MEMORY))
                    continue
                }
                val names = TtfNameParser.extractFontNames(bytes, "").filter { it.isNotBlank() }
                if (names.isEmpty()) {
                    report(RendererError(Failure.FONT_UNREADABLE))
                    continue
                }
                if (disk == null) remember(ref.url, bytes)
                if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
                seen.getOrPut(bytes.size) { mutableListOf() }.add(bytes)
                remaining -= bytes.size
                attached += file
                result += names.first() to bytes
                attach(names.first(), bytes)
                if (stored == null) disk?.put(ref.url, bytes)
            }
        }
        val workers = List(minOf(refs.size, fontConcurrency())) { async { consume() } }
        workers.forEach { it.await() }
        if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
        files = attached
        result
    }
}

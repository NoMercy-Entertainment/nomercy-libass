package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import tv.nomercy.player.video.ass.fonts.TwoTierFontCache
import tv.nomercy.player.video.subtitles.AssFontNames
import tv.nomercy.player.video.subtitles.FontManifest
import tv.nomercy.player.video.subtitles.TtfNameParser

internal data class ResolvedTrack(val text: String, val refs: List<AssetRef>)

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

    suspend fun resolve(track: TrackInput): ResolvedTrack {
        val refs = mutableListOf<AssetRef>()
        val text = when (val source = track.source) {
            is TrackSource.Text -> source.text
            is TrackSource.Url -> {
                refs += AssetRef(source.url, AssetKind.Subtitle)
                fetch.fetch(source.url, AssetKind.Subtitle).decodeToString()
            }
        }
        val urls = track.fonts.urls.toMutableSet()
        val wanted = AssFontNames.parse(text).map { it.lowercase() }.toSet()
        track.fonts.manifestUrl?.takeIf { wanted.isNotEmpty() }?.let { url ->
            val json = read(url, Failure.FONT_MANIFEST_INVALID)?.decodeToString() ?: return@let
            val files = FontManifest.parse(json, url)
            if (files.isEmpty() && json.trim() != "[]") report(RendererError(Failure.FONT_MANIFEST_INVALID))
            val families = FontManifest.families(json)
            val complete = files.keys.all { !families[it].isNullOrEmpty() }
            for ((file, path) in files) {
                if (!complete || families[file].orEmpty().any { it.lowercase() in wanted }) urls += path
                else urls -= path
            }
        }
        return ResolvedTrack(text, refs + urls.map { AssetRef(it, AssetKind.Font) })
    }

    private suspend fun read(url: String, failure: Failure): ByteArray? = try {
        fetch.fetch(url, AssetKind.Font)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (cause: Exception) {
        report(if (cause is RendererError) cause else RendererError(failure, cause))
        null
    }

    suspend fun load(refs: List<AssetRef>, active: () -> Boolean): List<Pair<String, ByteArray>> {
        val result = mutableListOf<Pair<String, ByteArray>>()
        val attached = mutableListOf<String>()
        val seen = mutableSetOf<String>()
        var remaining = Defaults.maxFontBytes
        for (ref in refs) {
            if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
            if (ref.kind != AssetKind.Font) continue
            val file = ref.url.substringBefore('?').substringBefore('#').substringAfterLast('/').lowercase()
            val stored = cache[ref.url] ?: disk?.get(ref.url)?.bytes
            val bytes = stored ?: read(ref.url, Failure.FONT_MISSING) ?: continue
            if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
            if (bytes.size > remaining) {
                report(RendererError(Failure.ENGINE_OUT_OF_MEMORY))
                continue
            }
            val names = TtfNameParser.extractFontNames(bytes, "").filter { it.isNotBlank() }
            if (names.isEmpty()) {
                report(RendererError(Failure.FONT_UNREADABLE))
                continue
            }
            if (stored == null) disk?.put(ref.url, bytes)
            if (disk == null) remember(ref.url, bytes)
            val fresh = names.filter { seen.add(it.lowercase()) }
            if (fresh.isEmpty()) continue
            remaining -= bytes.size
            attached += file
            result += fresh.first() to bytes
        }
        if (!active()) throw RendererError(Failure.TRACK_SUPERSEDED)
        files = attached
        return result
    }
}

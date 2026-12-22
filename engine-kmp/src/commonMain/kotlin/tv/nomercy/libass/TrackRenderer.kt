package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import tv.nomercy.player.video.ass.ByteTrackRenderer
import tv.nomercy.player.video.ass.fonts.TwoTierFontCache
import tv.nomercy.player.video.subtitles.TtfNameParser
import tv.nomercy.player.video.ass.assHeader
import tv.nomercy.player.video.ass.looksLikeAssScript
import tv.nomercy.player.video.subtitles.AssRenderer
import kotlin.math.roundToInt

internal expect fun Error.isMemoryExhausted(): Boolean

public class RendererError(public val failure: Failure, cause: Throwable? = null) :
    Exception(failure.code, cause)

public interface TrackRenderer {
    public suspend fun loadTrack(track: TrackInput): LoadResult
    public suspend fun clearTrack()
    public fun setSurface(surface: Surface)
    public fun setFontScale(scale: Double)
    public fun setPlan(ranges: List<PlannedRange>)
    public fun setTargetFps(fps: Double? = null)
    public suspend fun render(time: PresentationTime): RenderedFrame
    public suspend fun fontsFor(track: TrackInput): List<AssetRef>
    public fun stats(): RendererStats
    public fun state(): RendererState
    public fun on(handler: (RendererError) -> Unit): () -> Unit
    public suspend fun close()
}

/** Confine calls to one dispatcher. Fetches may suspend and be superseded. */
public class LibassEngine(
    private val native: AssRenderer,
    cache: TwoTierFontCache? = null,
    fetch: RendererFetch,
) : TrackRenderer {
    private val listeners = mutableSetOf<(RendererError) -> Unit>()
    private val assets = Assets(fetch, cache, ::report)
    private var installed = false
    private var clearBeforeUse = false
    @kotlin.concurrent.Volatile
    public var loadedFonts: List<String> = emptyList()
        private set

    private fun install(bytes: ByteArray) {
        if (native is ByteTrackRenderer) native.loadTrackBytes(bytes)
        else native.loadTrack(bytes.decodeToString())
    }

    // A font can arrive while the first subtitle fetch is suspended. Clear
    // the previous selection before the first native write, only once.
    private fun prepareFonts() {
        if (!clearBeforeUse) return
        native.clearFonts()
        clearBeforeUse = false
    }

    public fun addFontLate(file: String, data: ByteArray) {
        checkOpen()
        val name = TtfNameParser.extractFontName(data, TtfNameParser.fallbackNameFor(file))
        prepareFonts()
        native.addFont(name, data)
        loadedFonts = loadedFonts + file
        fontCount++
        invalidate()
    }
    private var token = 0L
    private var generation = 0L
    private var status = RendererState.Idle
    private var model: Boundaries? = null
    private var surface: Surface? = null
    private var scale = 1.0
    private var fontCount = 0
    private var frames = 0L
    private var previous: PresentationTime? = null
    private var targetFps: Double? = null
    private var plan: List<PlannedRange> = emptyList()

    private fun report(error: RendererError) {
        listeners.toList().forEach { it(error) }
    }

    override fun on(handler: (RendererError) -> Unit): () -> Unit {
        listeners += handler
        return { listeners.remove(handler) }
    }

    override fun stats(): RendererStats = RendererStats(token, generation, fontCount, frames)
    override fun state(): RendererState = status

    private fun invalidate() {
        generation++
        previous = null
    }

    override suspend fun clearTrack() { reset(blank = true) }

    private fun reset(blank: Boolean) {
        if (status == RendererState.Closed) return
        token++
        invalidate()
        model = null
        fontCount = 0
        status = RendererState.Idle
        loadedFonts = emptyList()
        installed = false
        clearBeforeUse = false
        if (blank) {
            native.clearFonts()
            native.loadTrack("")
        }
    }

    override suspend fun close() {
        if (status == RendererState.Closed) return
        clearTrack()
        status = RendererState.Closed
        assets.close()
        native.release()
        listeners.clear()
    }

    private fun checkOpen() {
        if (status == RendererState.Closed) throw RendererError(Failure.ENGINE_CLOSED)
    }

    override suspend fun fontsFor(track: TrackInput): List<AssetRef> {
        checkOpen()
        return assets.resolve(track).refs
    }

    override suspend fun loadTrack(track: TrackInput): LoadResult {
        checkOpen()
        val replacing = installed
        reset(blank = replacing)
        clearBeforeUse = !replacing
        val current = token
        status = RendererState.Loading
        try {
            val resolved = assets.resolve(track) { bytes ->
                if (current != token) throw RendererError(Failure.TRACK_SUPERSEDED)
                if (!looksLikeAssScript(bytes.assHeader())) throw RendererError(Failure.TRACK_INVALID)
                prepareFonts()
                installed = true
                install(bytes)
                if (!native.hasTrack()) throw RendererError(Failure.TRACK_INVALID)
                model = Boundaries(bytes.assLines())
                // The native frame loop can draw while manifest and font I/O suspend.
                status = RendererState.Ready
            }
            assets.load(resolved.refs, attach = { name, bytes ->
                native.addFont(name, bytes)
                fontCount++
                invalidate()
            }) { current == token }
            currentCoroutineContext().ensureActive()
            if (current != token) throw RendererError(Failure.TRACK_SUPERSEDED)
            loadedFonts = loadedFonts + assets.files
            return LoadResult(token, model?.events ?: 0, fontCount)
        } catch (cancelled: CancellationException) {
            if (token == current) reset(blank = installed || fontCount > 0)
            report(RendererError(Failure.TRACK_ABORTED, cancelled))
            throw cancelled
        } catch (failure: Throwable) {
            val error = when {
                failure is Error && !failure.isMemoryExhausted() -> throw failure
                current != token -> RendererError(Failure.TRACK_SUPERSEDED, failure)
                failure is Error -> RendererError(Failure.ENGINE_OUT_OF_MEMORY, failure)
                failure is RendererError -> failure
                else -> RendererError(Failure.TRACK_INVALID, failure)
            }
            if (token == current) {
                if (installed || fontCount > 0) reset(blank = true)
                clearBeforeUse = false
                status = RendererState.Failed
            }
            report(error)
            throw error
        }
    }

    override fun setSurface(surface: Surface) {
        this.surface = surface
        invalidate()
    }

    override fun setFontScale(scale: Double) {
        if (scale.isFinite() && scale > 0 && scale != this.scale) {
            this.scale = scale
            invalidate()
        }
    }

    override fun setPlan(ranges: List<PlannedRange>) {
        if (plan != ranges) {
            plan = ranges.toList()
            invalidate()
        }
    }

    override fun setTargetFps(fps: Double?) {
        targetFps = fps?.takeIf { it > 0 }
        invalidate()
    }

    private fun configure(): Boolean {
        val surface = surface ?: return false
        val width = surface.videoRect.width * surface.density
        val height = surface.videoRect.height * surface.density
        if (width <= 0 || height <= 0) return false
        val ratio = minOf(1.0, surface.screen.width / width, surface.screen.height / height)
        val w = (width * ratio).roundToInt()
        val h = (height * ratio).roundToInt()
        if (minOf(w, h) < Defaults.minSurfacePx) return false
        native.storageSize(surface.sourceVideo.width, surface.sourceVideo.height)
        native.frameSize(w, h)
        native.fontScale(scale)
        return true
    }

    override suspend fun render(time: PresentationTime): RenderedFrame {
        val current = model ?: return RenderedFrame.Empty(token, generation, null)
        val at = time.mediaTimeMs
        val next = current.nextBoundaryAfter(at)
        val last = previous
        val force = last == null || last.discontinuity != time.discontinuity
        if (force && !configure()) {
            return RenderedFrame.Held(token, generation, next, HoldReason.SurfaceTooSmall)
        }
        val cap = targetFps
        if (!force && cap != null && time.rate > 0 &&
            at >= last.mediaTimeMs && at - last.mediaTimeMs < 1000 * time.rate / cap &&
            current.nextBoundaryAfter(last.mediaTimeMs) == next
        ) return RenderedFrame.Unchanged(token, generation, next)
        val frame = native.render(at) ?: return RenderedFrame.Empty(token, generation, next)
        previous = time
        frames++
        if (!force && !frame.changed) return RenderedFrame.Unchanged(token, generation, next)
        if (frame.images.isEmpty()) return RenderedFrame.Empty(token, generation, next)
        val bytes = frame.images.sumOf { it.pixels.size.toLong() }
        if (bytes > Defaults.maxFrameMaskBytes) throw RendererError(Failure.ENGINE_OUT_OF_MEMORY)
        val images = frame.images.map { it.copy(pixels = it.pixels.copyOf()) }
        return RenderedFrame.Frame(token, generation, next, images, 0)
    }
}

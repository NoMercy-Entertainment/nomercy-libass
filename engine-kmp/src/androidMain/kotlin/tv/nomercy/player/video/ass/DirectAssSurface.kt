// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import java.nio.ByteBuffer

/**
 * One reusable, premultiplied RGBA buffer for an SDR texture. Only the
 * serialized TV path may use this. No mask pointer escapes the renderer lock.
 */
public class DirectAssSurface(
    private val width: Int,
    private val height: Int,
    spareTexture: Boolean,
    allowMotionCache: Boolean,
) {
    public constructor(width: Int, height: Int) : this(width, height, false, false)

    init {
        check(available)
        require(width in 1..1920 && height in 1..1080)
    }

    private val cache = DirectMaskBudget(width, height, spareTexture, allowMotionCache)
    private var id = Any()
    private var owner: AssRenderer? = null
    private val rgba = ByteBuffer.allocateDirect(width * height * 4)
    private val rows = ByteBuffer.allocateDirect(height)
    // Until the first successful upload every row in the GL texture is undefined.
    private val uploaded = BooleanArray(height) { true }

    public var visible: Boolean = false
        private set

    private external fun composeLayer(
        address: Long, pixels: ByteBuffer, rows: ByteBuffer, width: Int, height: Int, append: Boolean,
    ): Int

    /** False means the track is being replaced. Retry this PTS on the actual draw. */
    public fun prepare(renderer: AssRenderer?, ms: Long): Boolean {
        if (renderer !== owner) {
            id = Any()
            owner = renderer
        }
        if (renderer == null) {
            replace(0L)
            return true
        }
        require(renderer is NativeAssRenderer)
        if (renderer.drawDirect(id, ms, cache, ::replaceGroups, ::replace)) return true
        // A preview can race a font or subtitle replacement. Never cache the
        // miss or fall through to the previous cue on a second miss at draw time.
        id = Any()
        replace(0L)
        return false
    }

    /**
     * Capture optional work under the surface lock. Invoke on the preview
     * worker AFTER releasing that lock. Returns the warmed PTS or null if
     * superseded. No surface, image pointer or pixel buffer is captured.
     */
    public fun cachePreview(ms: Long): (() -> Long?)? =
        (owner as? NativeAssRenderer)?.cachePreview(id, ms, cache)

    private var dirty = true

    private fun replace(address: Long) {
        val area = composeLayer(address, rgba, rows, width, height, false)
        finish(area)
    }

    private fun replaceGroups(addresses: LongArray) {
        var area = 0
        for (i in addresses.indices) {
            val part = composeLayer(addresses[i], rgba, rows, width, height, i > 0)
            check(part >= 0)
            area = minOf(width * height, area + part)
        }
        finish(area)
    }

    private fun finish(area: Int) {
        check(area >= 0)
        cache.composed(area)
        visible = (0 until height).any { rows.get(it).toInt() != 0 }
        dirty = true
    }

    /**
     * Upload the union of the previous GPU image and the current CPU image.
     * Skipped previews affect neither the upload history nor the texture.
     * The supplied buffer is borrowed only for the duration of [write].
     */
    public fun upload(write: (y: Int, count: Int, pixels: ByteBuffer) -> Unit) {
        if (!dirty) return
        val view = rgba.duplicate()
        var start = -1
        for (y in 0..height) {
            if (y < height && (uploaded[y] || rows.get(y).toInt() != 0)) {
                if (start == -1) start = y
            } else if (start != -1) {
                view.clear()
                view.position(start * width * 4)
                view.limit(y * width * 4)
                write(start, y - start, view)
                start = -1
            }
        }
        for (y in uploaded.indices) uploaded[y] = rows.get(y).toInt() != 0
        dirty = false
    }

    public companion object {
        /** Opt in only on builds packaging the companion JNI library. */
        public val available: Boolean by lazy {
            try {
                System.loadLibrary("nm_ass_surface")
                true
            } catch (_: UnsatisfiedLinkError) {
                false
            }
        }

        public fun supports(renderer: AssRenderer?): Boolean = renderer is NativeAssRenderer && available
    }
}

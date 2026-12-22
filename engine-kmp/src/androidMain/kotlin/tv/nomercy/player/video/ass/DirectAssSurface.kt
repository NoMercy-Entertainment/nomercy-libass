// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
package tv.nomercy.player.video.ass

import tv.nomercy.player.video.subtitles.AssRenderer
import java.nio.ByteBuffer
import java.nio.ByteOrder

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
    private var ahead: MaskReadAhead? = null
    internal var replayed = false
        private set

    /** Experimental. Call once at creation, only with the memory guard enabled. */
    public fun enableReadAhead() {
        if (cache.adaptive && ahead == null) ahead = MaskReadAhead(restore = ::restoreStill)
    }

    /** Prefer submitted media times to extrapolation, including the first cycle. */
    public fun enableReadAhead(inputs: AssInputTimes) {
        if (cache.adaptive && ahead == null) ahead = MaskReadAhead(inputs = inputs, restore = ::restoreStill)
    }

    /** True when a paused preview filled the queue and a retry is unnecessary. */
    public fun hasPreparedMasks(): Boolean = ahead?.hasPreparedMasks() == true

    /** Stop requesting future frames when the overlay releases its texture. */
    public fun cancelReadAhead() {
        ahead?.reset()
    }

    private external fun packMasks(address: Long, data: ByteBuffer, offset: Int, size: Int): Int
    private external fun replayMasks(
        data: ByteBuffer, offset: Int, size: Int, pixels: ByteBuffer, rows: ByteBuffer,
    ): Boolean

    private var id = Any()
    private var owner: AssRenderer? = null
    private val rgba = ByteBuffer.allocateDirect(width * height * 4)
    private val columns = if (allowMotionCache) PackedColumns(height) else null
    private val rows = ByteBuffer.allocateDirect(height * (if (columns == null) 5 else 13))
        .order(ByteOrder.nativeOrder())
    // Each entry is [left, right) packed into one Int. Zero means no coverage.
    // Until the first successful upload the entire GL texture is undefined.
    private var uploaded = IntArray(height) { width }
    private var pending = IntArray(height)
    // Only the last submitted texture and the current CPU image matter.
    // Previewing a different PTS must never shrink the area to erase.
    private var uploadedTop = 0
    private var uploadedEnd = height
    private var top = height
    private var endRow = 0

    public var visible: Boolean = false
        private set

    private external fun composeLayer(
        address: Long, pixels: ByteBuffer, rows: ByteBuffer, width: Int, height: Int, append: Boolean,
    ): Int

    /** Recheck a prepared texture after a track, geometry or font change. */
    public fun validPreview(renderer: AssRenderer?): Boolean =
        renderer is NativeAssRenderer && renderer === owner && renderer.acceptsMasks(id)

    /** False means the track is being replaced. Retry this PTS on the actual draw. */
    public fun prepare(renderer: AssRenderer?, ms: Long): Boolean {
        if (renderer !== owner) {
            ahead?.reset()
            replayed = false
            id = Any()
            owner = renderer
        }
        if (renderer == null) {
            replace(0L)
            return true
        }
        require(renderer is NativeAssRenderer)
        val queue = ahead
        if (queue != null) {
            val hit = queue.read(ms, renderer.acceptsMasks(id)) { bytes, offset, length ->
                renderer.acceptsMasks(id) && replayMasks(bytes, offset, length, rgba, rows)
            }
            if (hit) {
                renderer.maskReplayed(id, ms, queue.replayChanged)
                replayed = true
                markDirty()
                return true
            }
        }
        val repaint = replayed
        replayed = false
        if (renderer.drawDirect(id, ms, cache, ::replaceGroups, queue, repaint, ::replace)) return true
        queue?.reset()
        // A preview can race a font or subtitle replacement. Never cache the
        // miss or fall through to the previous cue on a second miss at draw time.
        id = Any()
        replace(0L)
        return false
    }

    /**
     * Capture optional work under the surface lock. Invoke on the preview
     * worker AFTER releasing that lock. Returns the warmed PTS or null if
     * superseded. The optional queue owns its bytes. No native image
     * pointer is retained and the worker never writes the output pixels.
     */
    public fun cachePreview(ms: Long): (() -> Long?)? {
        val renderer = owner as? NativeAssRenderer ?: return null
        val token = id
        val queue = ahead
        if (queue != null && renderer.shouldStartAhead(token, ms)) {
            queue.task(ms) { pts, data, offset, length ->
                renderer.copyAhead(token, pts, queue.change) { address -> packMasks(address, data, offset, length) }
            }?.let { return it }
        }
        return renderer.cachePreview(token, ms, cache, queue, ::packMasks)
    }

    /**
     * Fill from the current paused frame if Media3 knows the stream clock.
     * Capture under the owner lock and invoke on the preparation worker.
     * A stale job cannot move the queue past a different displayed frame.
     */
    public fun pausedPreview(timeUs: Long, frameRate: Float): (() -> Long?)? {
        val queue = ahead ?: return null
        val renderer = owner as? NativeAssRenderer ?: return null
        val token = id
        if (frameRate !in 23.975f..23.977f || !renderer.shouldStartAhead(token, timeUs / 1000L)) return null
        return queue.prime(timeUs) { pts, data, offset, length ->
            renderer.copyAhead(token, pts, queue.change) { address -> packMasks(address, data, offset, length) }
        }
    }

    private var dirty = true

    private fun restoreStill(bytes: ByteBuffer, start: Int, length: Int): Boolean {
        if (!replayMasks(bytes, start, length, rgba, rows)) return false
        markDirty()
        return true
    }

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
        markDirty()
    }

    private fun markDirty() {
        planned = -1
        // The first height bytes hold one occupancy flag per row. Scan
        // eight at once without touching the column metadata that follows.
        var first = 0
        while (first <= height - 8 && rows.getLong(first) == 0L) first += 8
        while (first < height && rows.get(first).toInt() == 0) first++
        var end = height
        while (end - first >= 8 && rows.getLong(end - 8) == 0L) end -= 8
        while (end > first && rows.get(end - 1).toInt() == 0) end--
        top = first
        endRow = if (first < height) end else 0
        visible = first < height
        dirty = true
    }

    /**
     * Upload the union of the previous GPU image and the current CPU image.
     * Skipped previews affect neither the upload history nor the texture.
     * The supplied buffer is borrowed only for the duration of [write].
     */
    public fun upload(write: (y: Int, count: Int, pixels: ByteBuffer) -> Unit) {
        transfer(false) { _, y, _, count, pixels -> write(y, count, pixels) }
    }

    /**
     * Upload changed rectangles to a texture with unpack row length set to the
     * surface width in pixels. The borrowed view starts at (x, y). The stride
     * stays unchanged, including when a rectangle spans several rows.
     */
    public fun uploadRegions(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit) {
        transfer(true, write = write)
    }

    private var staging: ByteBuffer? = null
    private var history: ByteBuffer? = null
    private var historyValid = false
    private var bounds: IntArray? = null
    private var planned = -1
    internal var stagedPixels = 0
        private set
    internal var drawCopyPixels = 0
        private set

    private external fun updateRows(
        source: ByteBuffer, occupied: ByteBuffer, width: Int, height: Int, snapshot: ByteBuffer, valid: Boolean,
    ): Boolean

    private external fun copyUpload(
        source: ByteBuffer, target: ByteBuffer, offset: Int, stride: Int, bytes: Int, count: Int,
    ): Boolean

    /**
     * Optional CPU work for the serialized preview worker. The GL thread
     * still owns all texture writes. Preparing another image invalidates
     * this plan without committing its coverage to the texture.
     */
    public fun preparePackedUpload() {
        if (columns == null || !dirty || planned >= 0) return
        // At most one rectangle per row. A split cannot exceed the
        // original number of batches, which is bounded by the row count.
        stagedPixels = 0
        val rects = bounds ?: IntArray(height * 2).also { bounds = it }
        var length = 0
        var largest = 0
        transfer(true, compare = true, preview = true) { x, y, w, h, _ ->
            if (w != width && h > 1) {
                val batch = w * minOf(h, stagingBuffer().capacity() / (w * 4))
                if (batch > stagedPixels) {
                    largest = length
                    stagedPixels = batch
                }
            }
            rects[length++] = (x shl 16) or y
            rects[length++] = (w shl 16) or h
        }
        if (stagedPixels > 0) {
            // Keep all prepacked rectangles in a prefix. They are disjoint,
            // so submit them before reusing the block for any other copies.
            val block = stagingBuffer()
            val capacity = block.capacity() / 4
            fun stage(index: Int, prefix: Int, packed: Int, pixels: Int) {
                val start = rects[index]
                val size = rects[index + 1]
                val w = size ushr 16
                val offset = ((start and 65535) * width + (start ushr 16)) * 4
                block.clear()
                block.position(packed * 4)
                // JNI addresses the start of the view, ignoring its position.
                val target = if (packed == 0) block else block.slice()
                check(copyUpload(rgba, target, offset, width * 4, w * 4, pixels / w))
                rects[index] = rects[prefix]
                rects[index + 1] = rects[prefix + 1]
                rects[prefix] = start
                rects[prefix + 1] = size
            }

            stage(largest, 0, 0, stagedPixels)
            var prefix = 2
            // A partial first rectangle will reuse the block immediately.
            if (stagedPixels == (rects[1] ushr 16) * (rects[1] and 65535)) {
                for (i in 2 until length step 2) {
                    val w = rects[i + 1] ushr 16
                    val h = rects[i + 1] and 65535
                    if (w != width && h > 1 && w * h <= capacity - stagedPixels) {
                        stage(i, prefix, stagedPixels, w * h)
                        stagedPixels += w * h
                        prefix += 2
                    }
                }
            }
        }
        planned = length
    }

    private fun stagingBuffer(): ByteBuffer {
        staging?.let { return it }
        // Motion frames on a guarded 1080p surface can otherwise require
        // over a dozen GL calls. Keep the existing split decisions so the
        // larger batch never uploads more empty space. Allocate once.
        val small = PackedColumns.BLOCK_PIXELS * 4
        val block = if (ahead == null) {
            ByteBuffer.allocateDirect(small)
        } else {
            try {
                ByteBuffer.allocateDirect(1024 * 1024)
            } catch (_: OutOfMemoryError) {
                ByteBuffer.allocateDirect(small)
            }
        }
        staging = block
        return block
    }

    /**
     * Submit contiguous rectangles without GL_UNPACK_ROW_LENGTH. Use this on
     * drivers that split a strided transfer into a separate write per row.
     * Full rows still use the original buffer. With motion caching enabled, retain at most 1 MiB
     * of submitted pixels and 32 bytes per row for exact comparisons and
     * the old, current and changed groups of 32 columns. A prepared plan
     * uses another eight bytes per row and reuses the same staging block.
     * The block is 256 KiB, or up to 1 MiB with adaptive read-ahead.
     * Borrow the view only in [write].
     */
    public fun uploadPacked(write: (x: Int, y: Int, columns: Int, count: Int, pixels: ByteBuffer) -> Unit) {
        drawCopyPixels = 0
        if (planned < 0) {
            stagedPixels = 0
            transfer(true, columns != null) { x, y, w, h, source ->
                submit(x, y, w, h, source, -1, write)
            }
            return
        }
        val rects = checkNotNull(bounds)
        val length = planned
        planned = -1
        try {
            val view = rgba.duplicate()
            var packed = 0
            for (i in 0 until length step 2) {
                val x = rects[i] ushr 16
                val y = rects[i] and 65535
                val w = rects[i + 1] ushr 16
                val h = rects[i + 1] and 65535
                view.select(x, y, x + w, y + h)
                val offset = if (packed < stagedPixels) packed * 4 else -1
                submit(x, y, w, h, view, offset, write)
                packed += w * h
            }
        } catch (error: Throwable) {
            invalidateUpload()
            throw error
        }
        commitUpload(true)
    }

    private inline fun submit(
        x: Int, y: Int, columns: Int, count: Int, source: ByteBuffer, stagedOffset: Int,
        write: (Int, Int, Int, Int, ByteBuffer) -> Unit,
    ) {
        if (columns == width || count == 1) {
            write(x, y, columns, count, source)
            return
        }
        val block = stagingBuffer()
        val bytes = columns * 4
        val capacity = block.capacity() / bytes
        var done = 0
        while (done < count) {
            val batch = minOf(capacity, count - done)
            val prepared = stagedOffset >= 0 && done == 0
            if (!prepared) {
                val offset = source.position() + done * width * 4
                check(copyUpload(source, block, offset, width * 4, bytes, batch))
                drawCopyPixels += columns * batch
            }
            block.clear()
            if (prepared) block.position(stagedOffset)
            block.limit(block.position() + bytes * batch)
            write(x, y + done, columns, batch, block)
            done += batch
        }
    }

    private fun rowSpan(y: Int): Int = when (rows.get(y).toInt()) {
        0 -> 0
        2 -> rows.getInt(height + 4 * y)
        else -> width // Legacy JNI only signals occupancy.
    }

    private fun ByteBuffer.select(x: Int, y: Int, end: Int, bottom: Int) {
        clear()
        position((y * width + x) * 4)
        limit(((bottom - 1) * width + end) * 4)
    }

    private inline fun transfer(
        regions: Boolean,
        compare: Boolean = false,
        preview: Boolean = false,
        write: (Int, Int, Int, Int, ByteBuffer) -> Unit,
    ) {
        if (!dirty) return
        // An abandoned plan may have replaced the snapshot. Until a
        // successful submission, uploaded[] is the only trusted coverage.
        planned = -1
        val valid = historyValid
        historyValid = false
        val changes = if (compare) {
            // Bounds, previous spans and a 64-bit change mask per row.
            // Charge the extra bits to the existing 1 MiB history budget.
            val size = minOf(width * height * 4, 1024 * 1024 - height * 8) + height * 16
            val snapshot = history ?: ByteBuffer.allocateDirect(size).order(ByteOrder.nativeOrder()).also { history = it }
            check(updateRows(rgba, rows, width, height, snapshot, valid))
            snapshot
        } else null
        val groups = if (changes != null) columns else null
        groups?.reset()
        val view = rgba.duplicate()
        var start = -1
        var left = width
        var right = 0
        try {
            val bottom = maxOf(endRow, uploadedEnd)
            // One sentinel row flushes the last region. Entries outside
            // the committed bounds may belong to a discarded preview.
            for (y in minOf(top, uploadedTop)..bottom) {
                val span = if (y < bottom) rowSpan(y) else 0
                if (y < bottom) pending[y] = span
                val delta = if (changes != null && y < bottom) changes.getInt(y * 4) else -1
                if (groups != null && changes != null && y < bottom) {
                    val mask = if (span == 0) 0L else rows.getLong(height * 5 + y * 8)
                    groups.row(y, mask, span, delta, changes.getLong((height + y) * 8))
                }
                val current = if (delta == -1) span else delta
                val previous = if (delta == -1 && y >= uploadedTop && y < uploadedEnd) uploaded[y] else 0
                if (current != 0 || previous != 0) {
                    if (start == -1) start = y
                    if (current != 0) left = minOf(left, current ushr 16)
                    if (previous != 0) left = minOf(left, previous ushr 16)
                    right = maxOf(right, current and 65535, previous and 65535)
                } else if (start != -1) {
                    val x = if (regions) left else 0
                    val end = if (regions) right else width
                    if (valid && groups != null && end - x < width &&
                        (end - x) * (y - start) > PackedColumns.BLOCK_PIXELS
                    ) {
                        groups.plan(x, start, end, y, stagingBuffer().capacity() / 4) { x0, y0, x1, y1 ->
                            view.select(x0, y0, x1, y1)
                            write(x0, y0, x1 - x0, y1 - y0, view)
                        }
                    } else {
                        view.select(x, start, end, y)
                        write(x, start, end - x, y - start, view)
                    }
                    groups?.reset()
                    start = -1
                    left = width
                    right = 0
                }
            }
        } catch (error: Throwable) {
            // A partial write may already have changed the texture. Retry
            // from a full image even when a new preview replaces this one.
            if (!preview) invalidateUpload()
            throw error
        }
        if (!preview) commitUpload(changes != null)
    }

    private fun invalidateUpload() {
        uploaded.fill(width)
        uploadedTop = 0
        uploadedEnd = height
    }

    private fun commitUpload(compared: Boolean) {
        uploadedTop = top
        uploadedEnd = endRow
        val old = uploaded
        uploaded = pending
        pending = old
        historyValid = compared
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

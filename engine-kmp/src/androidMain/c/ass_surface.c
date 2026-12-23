// Copyright (c) NoMercy Entertainment. SPDX-License-Identifier: Apache-2.0
#include <jni.h>
#include <stdint.h>
#include <string.h>
#if defined(__ARM_NEON)
#include <arm_neon.h>
#endif

// Public ASS_Image prefix in libass 0.17.5. We never own a node, retain a
// pointer or link a second copy of libass. Kotlin holds the lock for this call.
typedef struct Image {
    int w, h, stride;
    const uint8_t *bitmap;
    uint32_t color;
    int dst_x, dst_y;
    const struct Image *next;
} Image;

static inline uint32_t scale(uint32_t pair, uint32_t alpha) {
    const uint32_t mask = 0xff00ff;
    uint32_t p = (pair & mask) * alpha;
    return ((p + 0x10001 + ((p >> 8) & mask)) >> 8) & mask;
}

// libass uses RRGGBB and inverse alpha. Android GL expects premultiplied
// R,G,B,A bytes. Keep the coverage-opacity product until RGB is scaled.
static void palette(uint32_t *table, uint32_t color) {
    uint32_t opacity = 255 - (color & 255);
    for (unsigned i = 0; i < 256; ++i) {
        uint32_t weight = i * opacity;
        uint32_t red = (color >> 24) * weight / 65025;
        uint32_t green = ((color >> 16) & 255) * weight / 65025;
        uint32_t blue = ((color >> 8) & 255) * weight / 65025;
        table[i] = red | (green << 8) | (blue << 16) | ((weight / 255) << 24);
    }
}

#if defined(__ARM_NEON)
// Floor(x * y / 255) for all byte pairs, including 255 * 255. Rounding
// either multiply changes the premultiplied colours on overlapping glyphs.
static inline uint8x8_t product(uint8x8_t x, uint8x8_t y) {
    uint16x8_t p = vmull_u8(x, y);
    uint16x8_t biased = vaddq_u16(p, vdupq_n_u16(1));
    return vshrn_n_u16(vsraq_n_u16(biased, p, 8), 8);
}

// For eight translucent pixels, scale coverage by ink * opacity / 65025.
// The upward bias after multiplying by coverage is < 255/2^24, smaller
// than one step of 1/65025. The final shift gives the exact floor.
static inline uint8x8_t tint8(uint8x8_t mask, uint32_t ink, uint32_t opacity) {
    uint32_t factor = (((uint64_t)ink * opacity << 24) + 65024) / 65025;
    uint16x8_t m = vmovl_u8(mask);
    uint32x4_t lo = vmulq_n_u32(vmovl_u16(vget_low_u16(m)), factor);
    uint32x4_t hi = vmulq_n_u32(vmovl_u16(vget_high_u16(m)), factor);
    return vshrn_n_u16(vcombine_u16(vshrn_n_u32(lo, 16), vshrn_n_u32(hi, 16)), 8);
}

static inline void blend8(uint32_t *out, uint8x8_t mask, uint32_t color, uint32_t opacity) {
    uint8x8_t alpha = opacity == 255 ? mask : product(mask, vdup_n_u8(opacity));
    uint8x8_t inv = vmvn_u8(alpha);
    uint8x8x4_t dst = vld4_u8((const uint8_t *)out);
    for (int c = 0; c < 3; ++c) {
        uint8_t ink = color >> (24 - 8 * c);
        uint8x8_t src = opacity == 255 ? product(vdup_n_u8(ink), mask) : tint8(mask, ink, opacity);
        dst.val[c] = vadd_u8(src, product(dst.val[c], inv));
    }
    dst.val[3] = vadd_u8(alpha, product(dst.val[3], inv));
    vst4_u8((uint8_t *)out, dst);
}
#endif

static void blend(uint32_t *out, const uint8_t *in, int length, const uint32_t *table, uint32_t color) {
    int x = 0;
#if defined(__ARM_NEON)
    // With no ASS transparency the bitmap already contains the final alpha.
    // Overwrite fully covered groups without reading the previous pixels.
    if (!(color & 255)) {
        for (; x <= length - 8; x += 8) {
            uint8x8_t mask = vld1_u8(in + x);
            uint64_t coverage = vget_lane_u64(vreinterpret_u64_u8(mask), 0);
            if (!coverage) continue;
            if (coverage == UINT64_MAX) {
                uint32x4_t solid = vdupq_n_u32(table[255]);
                vst1q_u32(out + x, solid);
                vst1q_u32(out + x + 4, solid);
            } else {
                blend8(out + x, mask, color, 255);
            }
        }
    } else {
        uint32_t opacity = 255 - (color & 255);
        for (; x <= length - 8; x += 8) {
            uint8x8_t mask = vld1_u8(in + x);
            if (vget_lane_u64(vreinterpret_u64_u8(mask), 0)) blend8(out + x, mask, color, opacity);
        }
    }
#else
    (void) color;
#endif
    // A libass bitmap can be very sparse. The last row has no padding.
    while (x < length) {
#if !defined(__ARM_NEON)
        if (length - x >= 8) {
            uint64_t coverage;
            memcpy(&coverage, in + x, sizeof coverage);
            if (!coverage) {
                x += 8;
                continue;
            }
        }
#endif
        int end = length - x < 8 ? length : x + 8;
        for (; x < end; ++x) {
            uint32_t src = table[in[x]];
            if (!src) continue;
            uint32_t inv = 255 - (src >> 24);
            uint32_t dst = out[x];
            if (inv && dst) src += scale(dst, inv) | (scale(dst >> 8, inv) << 8);
            out[x] = src;
        }
    }
}

static int clip(const Image *p, int width, int height, int *left, int *top, int *cols, int *rows) {
    if (!p->bitmap || p->w <= 0 || p->h <= 0 || p->stride < p->w ||
        (p->color & 255) == 255 || p->dst_x >= width || p->dst_y >= height ||
        p->dst_x <= -p->w || p->dst_y <= -p->h) return 0;
    int x = p->dst_x < 0 ? 0 : p->dst_x;
    int y = p->dst_y < 0 ? 0 : p->dst_y;
    int w = p->w - (x - p->dst_x);
    int h = p->h - (y - p->dst_y);
    if (w > width - x) w = width - x;
    if (h > height - y) h = height - y;
    if ((size_t)(p->h - 1) > (SIZE_MAX - p->w) / p->stride) return 0;
    *left = x;
    *top = y;
    *cols = w;
    *rows = h;
    return 1;
}

// Legacy callers supply one occupancy byte per row. Larger buffers have
// room for a native-endian pair of 16-bit column bounds per row. The columns
// may be unaligned and belong to this CPU image, never the displayed image.
static uint8_t *column_storage(JNIEnv *env, jobject occupied, uint8_t *rows, int height) {
    return (*env)->GetDirectBufferCapacity(env, occupied) >= height * 5 ? rows + height : NULL;
}

static inline void cover(uint8_t *rows, uint8_t *columns, uint8_t *tiles, int y, int x, int w) {
    // Optional 32-pixel columns after the row bounds. The row flags
    // are cleared before each replacement, but survive appended groups.
    if (tiles) {
        uint8_t *dst = tiles + 8 * y;
        uint64_t bits = 0;
        if (rows[y]) memcpy(&bits, dst, 8);
        bits |= (UINT64_C(1) << ((x + w + 31) / 32)) - (UINT64_C(1) << (x / 32));
        memcpy(dst, &bits, 8);
    }
    if (!columns) {
        rows[y] = 1;
        return;
    }
    uint32_t previous = 0;
    uint8_t *address = columns + y * sizeof previous;
    if (rows[y] == 2) memcpy(&previous, address, sizeof previous);
    int left = x, right = x + w;
    if (previous) {
        int old_left = (int)(previous >> 16), old_right = (int)(previous & 65535);
        if (old_left < left) left = old_left;
        if (old_right > right) right = old_right;
    }
    previous = ((uint32_t)left << 16) | (uint32_t)right;
    memcpy(address, &previous, sizeof previous);
    rows[y] = 2;
}

// The previous row bounds cover every pixel written by composeLayer
// and replayMasks, including appended layers. The first draw and legacy
// row-only buffers may lack bounds, so retain the full-row fallback.
static void clear_rows(uint32_t *pixels, uint8_t *rows, const uint8_t *columns,
                       const uint8_t *tiles, int width, int height) {
    for (int y = 0; y < height; ++y) {
        if (!rows[y]) continue;
        int left = 0, right = width;
        if (columns && rows[y] == 2) {
            uint32_t span;
            memcpy(&span, columns + y * sizeof span, sizeof span);
            const int start = (int)(span >> 16), end = (int)(span & 65535);
            if (start < end && end <= width) {
                left = start;
                right = end;
                if (tiles && right - left > 64) {
                    // Skip gaps between separate drawings. The first and last
                    // tiles intersect the exact span. At most 60 bits are set,
                    // so adding the lowest set bit cannot overflow.
                    uint64_t bits;
                    memcpy(&bits, tiles + y * 8, 8);
                    bits &= (UINT64_C(1) << ((right + 31) / 32)) - (UINT64_C(1) << (left / 32));
                    while (bits) {
                        uint64_t after = bits + (bits & -bits);
                        bits &= after;
                        if (!bits) break;
                        int stop = __builtin_ctzll(after) * 32;
                        memset(pixels + y * width + left, 0, (size_t)(stop - left) * sizeof *pixels);
                        left = __builtin_ctzll(bits) * 32;
                    }
                }
            }
        }
        memset(pixels + y * width + left, 0, (size_t)(right - left) * sizeof *pixels);
        rows[y] = 0;
    }
}

// Skip transparent margins without touching stride padding. libass only
// guarantees the visible bytes of the final row, and clipping can unalign it.
static inline int empty8(const uint8_t *src) {
    uint64_t word;
    memcpy(&word, src, sizeof word);
    return word == 0;
}

static inline int trim(const uint8_t *src, int width, int *left) {
    int l = 0, r = width;
    while (r - l >= 8 && empty8(src + l)) l += 8;
    while (l < r && !src[l]) l++;
    while (r - l >= 8 && empty8(src + r - 8)) r -= 8;
    while (r > l && !src[r - 1]) r--;
    *left = l;
    return r - l;
}

// Return the clipped sum of mask areas, saturated at one frame. A negative
// result is an invalid buffer. The accumulation cannot exceed two frames.
JNIEXPORT jint JNICALL
Java_tv_nomercy_player_video_ass_DirectAssSurface_composeLayer(
    JNIEnv *env, jobject self, jlong address, jobject buffer, jobject occupied,
    jint width, jint height, jboolean append) {
    (void) self;
    if (width < 1 || width > 1920 || height < 1 || height > 1080 ||
        (*env)->GetDirectBufferCapacity(env, buffer) < width * height * 4 ||
        (*env)->GetDirectBufferCapacity(env, occupied) < height) return -1;
    uint32_t *pixels = (*env)->GetDirectBufferAddress(env, buffer);
    uint8_t *rows = (*env)->GetDirectBufferAddress(env, occupied);
    if (!pixels || !rows) return -1;

    uint8_t *columns = column_storage(env, occupied, rows, height);
    uint8_t *tiles = (*env)->GetDirectBufferCapacity(env, occupied) >= height * 13 ? rows + height * 5 : NULL;
    if (!append) clear_rows(pixels, rows, columns, tiles, width, height);
    int area = 0;
    uint32_t table[256], color = 255;
    for (const Image *p = (const Image *)(uintptr_t)address; p; p = p->next) {
        int x, y, w, h;
        if (!clip(p, width, height, &x, &y, &w, &h)) continue;
        area += w * h;
        if (area > width * height) area = width * height;
        if (color != p->color) palette(table, color = p->color);
        for (int row = y; row < y + h; ++row) {
            const uint8_t *src = p->bitmap + (size_t)(row - p->dst_y) * p->stride + (x - p->dst_x);
            int left;
            int length = trim(src, w, &left);
            if (!length) continue;
            blend(pixels + row * width + x + left, src + left, length, table, color);
            cover(rows, columns, tiles, row, x + left, length);
        }
    }
    return area;
}

// The preview producer runs under the libass lock. Retain the nonzero
// extent of each row. Zero widths preserve gaps between visible rows.
// All records may be unaligned. A one-byte prefix also represents a clear.
typedef struct {
    uint32_t color;
    uint16_t y, height;
} LayerHeader;

typedef struct {
    uint16_t x, width;
} RowHeader;

static uint8_t *region(JNIEnv *env, jobject buffer, jint offset, jint size) {
    if (offset < 0 || size <= 0 ||
        (*env)->GetDirectBufferCapacity(env, buffer) < (jlong)offset + size) return NULL;
    uint8_t *bytes = (*env)->GetDirectBufferAddress(env, buffer);
    return bytes ? bytes + offset : NULL;
}

// Rows are at most 1920 pixels. Bit 15 in the width marks a lossless
// sequence of literal packets and repeated coverage bytes. The low seven
// control bits store count - 1. Never expand a row or read stride padding.
enum { RUN_ROW = 0x8000 };

static size_t pack_row(uint8_t *dst, size_t room, const uint8_t *src, int width) {
    if (width < 32) return 0;
    if (room >= (size_t)width) room = (size_t)width - 1;
    size_t pos = 0;
    int start = 0, i = 0;
    while (i < width) {
        int count = 0;
        if (width - i >= 8) {
            uint64_t word;
            memcpy(&word, src + i, sizeof word);
            uint64_t fill = UINT64_C(0x0101010101010101) * src[i];
            if (word == fill) {
                count = 8;
                int limit = width - i < 128 ? width - i : 128;
                while (limit - count >= 8) {
                    memcpy(&word, src + i + count, sizeof word);
                    if (word != fill) break;
                    count += 8;
                }
                while (count < limit && src[i + count] == src[i]) ++count;
            }
        }
        // Check only every fourth literal byte for a run. Skipped bytes
        // are always included in the next literal packet.
        if (!count) {
            i += width - i < 4 ? width - i : 4;
            if (i - start < 128 && i < width) continue;
        }
        if (i > start) {
            size_t length = (size_t)(i - start);
            if (room - pos < length + 1) return 0;
            dst[pos++] = (uint8_t)(length - 1);
            memcpy(dst + pos, src + start, length);
            pos += length;
        }
        if (count) {
            if (room - pos < 2) return 0;
            dst[pos++] = (uint8_t)(0x80 | (count - 1));
            dst[pos++] = src[i];
            i += count;
        }
        start = i;
    }
    return pos;
}

// A repeated coverage byte gives the same premultiplied source for
// the whole packet. Only the destination contribution varies.
static void blend_run(uint32_t *out, int n, uint32_t src) {
    if (!src) return;
    uint32_t inv = 255 - (src >> 24);
    if (!inv) {
        for (int i = 0; i < n; ++i) out[i] = src;
        return;
    }
    int x = 0;
#if defined(__ARM_NEON)
    uint8x8_t factor = vdup_n_u8((uint8_t)inv);
    uint8x8_t source = vreinterpret_u8_u32(vdup_n_u32(src));
    for (; x <= n - 2; x += 2) {
        uint8x8_t dst = vld1_u8((const uint8_t *)(out + x));
        vst1_u8((uint8_t *)(out + x), vadd_u8(source, product(dst, factor)));
    }
#endif
    for (; x < n; ++x) {
        uint32_t dst = out[x];
        out[x] = src + (scale(dst, inv) | (scale(dst >> 8, inv) << 8));
    }
}

// Blend literal packets directly from the packed buffer. Transparent
// runs leave the previous layer untouched. Opaque runs overwrite it.
static size_t blend_row(uint32_t *out, int width, const uint8_t *src, size_t remaining,
                        const uint32_t *table, uint32_t color) {
    size_t pos = 0;
    int x = 0;
    while (x < width) {
        if (pos == remaining) return 0;
        uint8_t tag = src[pos++];
        int n = (tag & 127) + 1;
        if (n > width - x) return 0;
        if (tag & 128) {
            if (pos == remaining) return 0;
            blend_run(out + x, n, table[src[pos++]]);
        } else {
            if (remaining - pos < (size_t)n) return 0;
            blend(out + x, src + pos, n, table, color);
            pos += n;
        }
        x += n;
    }
    return pos;
}

JNIEXPORT jint JNICALL
Java_tv_nomercy_player_video_ass_DirectAssSurface_packMasks(
    JNIEnv *env, jobject self, jlong address, jobject buffer, jint offset, jint size) {
    (void) self;
    uint8_t *out = region(env, buffer, offset, size);
    if (!out) return -1;
    const size_t cap = (size_t)size;
    size_t pos = 0;
    out[pos++] = 1;
    for (const Image *p = (const Image *)(uintptr_t)address; p; p = p->next) {
        int x, y, w, h;
        if (!clip(p, 1920, 1080, &x, &y, &w, &h)) continue;
        LayerHeader layer = { p->color, (uint16_t)y, (uint16_t)h };
        if (cap - pos < sizeof layer) return 0;
        memcpy(out + pos, &layer, sizeof layer);
        pos += sizeof layer;
        for (int j = y; j < y + h; j++) {
            const uint8_t *src = p->bitmap + (size_t)(j - p->dst_y) * p->stride + (x - p->dst_x);
            int l;
            int length = trim(src, w, &l);
            RowHeader row = { (uint16_t)(x + l), (uint16_t)length };
            if (cap - pos < sizeof row) return 0;
            size_t room = cap - pos - sizeof row;
            uint8_t *payload = out + pos + sizeof row;
            size_t bytes = pack_row(payload, room, src + l, row.width);
            if (bytes) {
                row.width |= RUN_ROW;
            } else {
                if (room < row.width) return 0;
                bytes = row.width;
                memcpy(payload, src + l, bytes);
            }
            memcpy(out + pos, &row, sizeof row);
            pos += sizeof row + bytes;
        }
    }
    return (jint)pos;
}

JNIEXPORT jboolean JNICALL
Java_tv_nomercy_player_video_ass_DirectAssSurface_replayMasks(
    JNIEnv *env, jobject self, jobject buffer, jint offset, jint size, jobject rgba, jobject occupied) {
    (void) self;
    const int width = 1920, height = 1080;
    const uint8_t *data = region(env, buffer, offset, size);
    uint32_t *pixels = (uint32_t *)region(env, rgba, 0, width * height * 4);
    uint8_t *rows = region(env, occupied, 0, height);
    if (!data || !pixels || !rows || *data != 1) return JNI_FALSE;
    uint8_t *columns = column_storage(env, occupied, rows, height);
    uint8_t *tiles = (*env)->GetDirectBufferCapacity(env, occupied) >= height * 13 ? rows + height * 5 : NULL;
    clear_rows(pixels, rows, columns, tiles, width, height);
    uint32_t table[256], color = 255;
    const size_t len = (size_t)size;
    size_t pos = 1;
    while (pos < len) {
        LayerHeader layer;
        if (len - pos < sizeof layer) return JNI_FALSE;
        memcpy(&layer, data + pos, sizeof layer);
        pos += sizeof layer;
        if (layer.y + layer.height > height || !layer.height || (layer.color & 255) == 255) return JNI_FALSE;
        if (color != layer.color) palette(table, color = layer.color);
        for (int y = layer.y; y < layer.y + layer.height; y++) {
            RowHeader row;
            if (len - pos < sizeof row) return JNI_FALSE;
            memcpy(&row, data + pos, sizeof row);
            pos += sizeof row;
            if (row.x + (row.width & ~RUN_ROW) > width || row.width == RUN_ROW) return JNI_FALSE;
            // A fully clipped row preserves the layer's vertical position
            // without contributing any pixels to this frame.
            if (!row.width) continue;
            int encoded = row.width & RUN_ROW;
            row.width &= ~RUN_ROW;
            // Account for writes even if a later packet is malformed.
            cover(rows, columns, tiles, y, row.x, row.width);
            const uint8_t *mask = data + pos;
            if (encoded) {
                size_t used = blend_row(pixels + y * width + row.x, row.width, mask, len - pos, table, color);
                if (!used || used >= row.width) return JNI_FALSE;
                pos += used;
            } else {
                if (row.width > len - pos) return JNI_FALSE;
                blend(pixels + y * width + row.x, mask, row.width, table, color);
                pos += row.width;
            }
        }
    }
    return JNI_TRUE;
}

// Source and staging are distinct buffers owned by the same surface. Keep
// the source in place for skipped previews and for clearing the next frame.
JNIEXPORT jboolean JNICALL
Java_tv_nomercy_player_video_ass_DirectAssSurface_copyUpload(
    JNIEnv *env, jobject self, jobject source, jobject target,
    jint offset, jint stride, jint bytes, jint count) {
    (void) self;
    if (stride < 4 || stride > 1920 * 4 || bytes <= 0 || bytes > stride ||
        count < 1 || count > 1080 || offset < 0 || offset % stride > stride - bytes ||
        ((offset | stride | bytes) & 3) != 0) return JNI_FALSE;
    const uint8_t *in = region(env, source, offset, (count - 1) * stride + bytes);
    uint8_t *out = region(env, target, 0, count * bytes);
    if (!in || !out) return JNI_FALSE;
    for (int i = 0; i < count; ++i) {
        memcpy(out + i * bytes, in + i * stride, (size_t)bytes);
    }
    return JNI_TRUE;
}

// Remember only submitted pixels. Keep exact RGBA values, so a change of
// colour or alpha with identical geometry cannot be mistaken for a hit.
// The first two arrays are changed bounds and previous coverage. The rest
// stores consecutive covered rows. Overflow rows take the full union path.
static uint32_t coverage(const uint8_t *rows, int height, int width, int y) {
    if (!rows[y]) return 0;
    if (rows[y] != 2) return (uint32_t)width;
    uint32_t span;
    memcpy(&span, rows + height + 4 * y, sizeof span);
    return span;
}

static int update_rows(const uint32_t *pixels, const uint8_t *rows, int width, int height,
                       uint32_t *bounds, int capacity, int valid) {
    // Keep exact comparisons for the lower rows first. A static subtitle
    // often spans the gap between two independently moving drawings.
    // Unknown rows keep every occupied column eligible for upload.
    uint32_t *previous = bounds + height;
    uint8_t *bits = (uint8_t *)(previous + height);
    uint32_t *saved = previous + 3 * height;
    int offset = 0;
    for (int y = height - 1; y >= 0; --y) {
        uint32_t old = valid ? previous[y] : 0;
        uint32_t now = coverage(rows, height, width, y);
        int a = (int)(old >> 16), b = (int)(old & 65535);
        int c = (int)(now >> 16), d = (int)(now & 65535);
        if (a > b || b > width || c > d || d > width) return 0;
        previous[y] = now;
        bounds[y] = UINT32_MAX;
        memset(bits + y * 8, 255, 8);
        if (!valid || b - a > capacity - offset) {
            offset += b - a;
            continue;
        }
        int left = !old || (now && c < a) ? c : a;
        int right = b > d ? b : d;
        const uint32_t *src = pixels + y * width;
        const uint32_t *prior = saved + offset;
        while (left < right && src[left] == (left >= a && left < b ? prior[left - a] : 0)) ++left;
        while (right > left && src[right - 1] == (right > a && right <= b ? prior[right - 1 - a] : 0)) --right;
        bounds[y] = left == right ? 0 : ((uint32_t)left << 16) | (uint32_t)right;
        uint64_t changed = 0;
        for (int x = left; x < right; ) {
            int end = (x | 31) + 1;
            if (end > right) end = right;
            if (x < a || end > b || memcmp(src + x, prior + (x - a), (size_t)(end - x) * 4)) {
                changed |= UINT64_C(1) << (x / 32);
            }
            x = end;
        }
        memcpy(bits + y * 8, &changed, 8);
        offset += b - a;
    }
    // A row can grow into the following row's storage. Copy only after
    // all comparisons have finished. The caller invalidates on failure.
    offset = 0;
    for (int y = height - 1; y >= 0; --y) {
        if (!previous[y]) continue;
        int x = (int)(previous[y] >> 16);
        int length = (int)(previous[y] & 65535) - x;
        if (length > capacity - offset) break;
        memcpy(saved + offset, pixels + y * width + x, (size_t)length * 4);
        offset += length;
    }
    return 1;
}

JNIEXPORT jboolean JNICALL
Java_tv_nomercy_player_video_ass_DirectAssSurface_updateRows(
    JNIEnv *env, jobject self, jobject source, jobject occupied, jint width, jint height,
    jobject snapshot, jboolean valid) {
    (void) self;
    if (width < 1 || width > 1920 || height < 1 || height > 1080) return JNI_FALSE;
    const uint32_t *pixels = (const uint32_t *)region(env, source, 0, width * height * 4);
    const uint8_t *rows = region(env, occupied, 0, height * 5);
    uint32_t *bounds = (uint32_t *)region(env, snapshot, 0, height * 16);
    if (!pixels || !rows || !bounds || (((uintptr_t)pixels | (uintptr_t)bounds) & 3)) return JNI_FALSE;
    jlong capacity = (*env)->GetDirectBufferCapacity(env, snapshot) / 4 - 4 * height;
    if (capacity < 0 || capacity > 1920 * 1080) return JNI_FALSE;
    return update_rows(pixels, rows, width, height, bounds, (int)capacity, valid) ? JNI_TRUE : JNI_FALSE;
}

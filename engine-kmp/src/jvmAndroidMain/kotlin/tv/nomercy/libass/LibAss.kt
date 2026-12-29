// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.FunctionMapper
import com.sun.jna.IntegerType
import com.sun.jna.Library
import com.sun.jna.Native
import com.sun.jna.Pointer
import com.sun.jna.Structure
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy

// ass_read_memory takes size_t, including on 64-bit Windows where C long is 32 bits.
// JNA also constructs an empty instance to discover the native argument type.
internal class SizeT(
	bytes: Int = 0,
) : IntegerType(Native.SIZE_T_SIZE, bytes.toLong(), true) {
	override fun toByte(): Byte = toInt().toByte()

	override fun toShort(): Short = toInt().toShort()
}

internal class AssBinding(
	name: String,
) {
	val availability = NativeAvailability()
	val library: LibAss? =
		runCatching { LibAss.load(name) }.getOrElse { cause ->
			if (cause !is LinkageError && cause !is RuntimeException) throw cause
			availability.unavailable(cause)
			null
		}
}

// libass's C API, only the calls this renderer makes.
//
// Hand-declared rather than generated because the surface is a dozen functions
// and one struct, and a generator would bring a build step and a toolchain for
// something that has not changed shape in a decade.
//
// Every pointer is opaque. The structs behind ASS_Library, ASS_Renderer and
// ASS_Track are private to libass, and reaching into them is how a binding
// breaks on a point release.
internal interface LibAss :
	LibAssSettings,
	LibAssTracks {
	companion object {
		private val upperCase = Regex("[A-Z]")
		private val symbols =
			FunctionMapper { _, method ->
				method.name.replace(upperCase) { "_" + it.value.lowercase() }
			}

		// JNA resolves symbols lazily. Check the same handle and mapping once,
		// before handing a partially usable renderer to the player.
		fun load(name: String): LibAss {
			val type = LibAss::class.java
			val binding = Native.load(name, type, mapOf(Library.OPTION_FUNCTION_MAPPER to symbols))
			val handler = Proxy.getInvocationHandler(binding)
			check(handler is Library.Handler)
			val library = handler.nativeLibrary
			for (method in type.methods) {
				if (Modifier.isAbstract(method.modifiers)) {
					library.getFunction(symbols.getFunctionName(library, method))
				}
			}
			return binding
		}
	}

	fun assLibraryInit(): Pointer?

	fun assLibraryDone(library: Pointer)

	// name is a label for the embedded blob. libass matches a style's font
	// against the family recorded inside the data, not against this.
	fun assAddFont(
		library: Pointer,
		name: String,
		data: ByteArray,
		dataSize: Int,
	)

	fun assRendererInit(library: Pointer): Pointer?

	fun assRendererDone(renderer: Pointer)

	// Drops every font added to the library. A queue advancing to a title with
	// its own attached fonts otherwise resolves against the previous one's, and
	// that failure is silent: the cue renders in a face that exists rather than
	// the one the disc carried.
	fun assClearFonts(library: Pointer)

	fun assRenderFrame(
		renderer: Pointer,
		track: Pointer,
		now: Long,
		detectChange: IntArray?,
	): Pointer?
}

/** The calls on an ASS_Track. */
internal interface LibAssTracks : Library {
	fun assReadMemory(
		library: Pointer,
		buf: ByteArray,
		bufSize: SizeT,
		codepage: String?,
	): Pointer?

	fun assFreeTrack(track: Pointer)

	// A track in parts: an empty track, its header once, then one chunk per line.
	fun assNewTrack(library: Pointer): Pointer?

	fun assProcessCodecPrivate(
		track: Pointer,
		data: ByteArray,
		size: Int,
	)

	fun assProcessChunk(
		track: Pointer,
		data: ByteArray,
		size: Int = data.size,
		timecode: Long,
		duration: Long,
	)

	fun assPruneEvents(
		track: Pointer,
		deadline: Long,
	)

	fun assFlushEvents(track: Pointer)
}

/** The settings of an ASS_Library. */
internal interface LibAssLibrarySettings : Library {
	fun assSetMessageCb(
		library: Pointer,
		callback: AssMessages,
		data: Pointer?,
	)

	fun assSetExtractFonts(
		library: Pointer,
		enabled: Int,
	)
}

/** The settings of an ASS_Renderer, and of the library it draws from. */
internal interface LibAssSettings : LibAssLibrarySettings {
	fun assSetFrameSize(
		renderer: Pointer,
		w: Int,
		h: Int,
	)

	fun assSetStorageSize(
		renderer: Pointer,
		w: Int,
		h: Int,
	)

	fun assSetMargins(
		renderer: Pointer,
		top: Int,
		bottom: Int = top,
		left: Int,
		right: Int = left,
	)

	fun assSetUseMargins(
		renderer: Pointer,
		use: Int,
	)

	fun assSetFontScale(
		renderer: Pointer,
		fontScale: Double,
	)

	// bits is an ASS_OverrideBits mask. With SELECTIVE_FONT_SCALE set, the font
	// scale applies to dialogue only and a positioned sign keeps its size.
	fun assSetSelectiveStyleOverrideEnabled(
		renderer: Pointer,
		bits: Int,
	)

	// Without this call libass has no font provider and renders nothing. It is
	// not optional and it is easy to miss, because every other call succeeds.
	fun assSetFonts(
		renderer: Pointer,
		defaultFont: String?,
		defaultFamily: String?,
		defaultFontProvider: Int = FONT_PROVIDER_NONE,
		config: String? = null,
		update: Int = 1,
	)

	// The same two limits Android's tiers set. libass defaults to 128MB of
	// bitmap cache, which is a number chosen for a desktop with headroom and
	// ruinous anywhere else — and the desktop drop-in ends up inside consumer
	// applications with budgets of their own.
	//
	// bitmapMaxMegabytes is megabytes, not bytes. Passing bytes asks for a cache
	// a million times the intended size, which libass accepts.
	fun assSetCacheLimits(
		renderer: Pointer,
		glyphMax: Int,
		bitmapMaxMegabytes: Int,
	)
}

// The head of a linked list of rasterized runs, in libass's own field order.
//
// Field order is the contract with C, and getting it wrong reads whatever bytes
// happen to be there — a subtitle drawn at a nonsense position rather than a
// crash, which is far harder to notice.
@Structure.FieldOrder("w", "h", "stride", "bitmap", "color", "dstX", "dstY", "next", "type")
internal open class AssImageStruct(
	pointer: Pointer? = null,
) : Structure(pointer) {
	@JvmField var w: Int = 0

	@JvmField var h: Int = 0

	@JvmField var stride: Int = 0

	// 8-bit coverage, one byte per pixel, `stride` wide. Not RGBA: the colour is
	// a separate field the surface multiplies in.
	@JvmField var bitmap: Pointer? = null

	@JvmField var color: Int = 0

	@JvmField var dstX: Int = 0

	@JvmField var dstY: Int = 0

	@JvmField var next: Pointer? = null

	@JvmField var type: Int = 0

	internal fun offset(field: String): Long = fieldOffset(field).toLong()

	init {
		if (pointer != null) read()
	}
}

// Use only the bundled fallback and attached fonts, independent of system providers.
internal const val FONT_PROVIDER_NONE: Int = 0

// ASS_OVERRIDE_BIT_SELECTIVE_FONT_SCALE: ass_set_font_scale on dialogue only.
internal const val OVERRIDE_SELECTIVE_FONT_SCALE: Int = 1 shl 1

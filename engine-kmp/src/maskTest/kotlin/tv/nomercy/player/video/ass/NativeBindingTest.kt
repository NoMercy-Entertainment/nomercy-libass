// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import com.sun.jna.Native
import com.sun.jna.Platform
import tv.nomercy.libass.Failure
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NativeBindingTest {
	// JNA can map libc to the entire process, including previously loaded libass symbols.
	private val unrelatedLibrary = if (Platform.isWindows()) "kernel32" else "z"

	@Test
	fun missingSymbolsFailBeforeAnyNativeCall() {
		// A loadable library without the ASS API must never reach the renderer.
		val failure = assertFailsWith<UnsatisfiedLinkError> { LibAss.load(unrelatedLibrary) }
		assertTrue(failure.message.orEmpty().contains("ass_"))
	}

	@Test
	fun incompleteBindingReportsNativeUnavailable() {
		val binding = AssBinding(unrelatedLibrary)
		assertNull(binding.library)
		val failure = assertNotNull(binding.availability.error)
		assertEquals(Failure.NATIVE_UNAVAILABLE, failure.failure)
		assertTrue(failure.cause is UnsatisfiedLinkError)
		assertTrue(assertNotNull(binding.availability.reason()).contains("libass:native/unavailable (7110)"))
	}

	@Test
	fun scriptLengthMatchesNativeSizeT() {
		val read = LibAss::class.java.methods.single { it.name == "assReadMemory" }
		val length = read.parameterTypes[2]
		assertEquals(Native.SIZE_T_SIZE, Native.getNativeSize(length), "ass_read_memory bufsize")
	}

	@Test
	fun everyBoundFunctionRunsAgainstThePackagedLibrary() {
		val type = LibAss::class.java
		val remaining = type.methods.filter { Modifier.isAbstract(it.modifiers) }.toMutableSet()
		val lib = LibAss.load(if (Platform.isAndroid()) "ass" else "nomercy_ass")
		val native = Proxy.getInvocationHandler(lib)
		val calls =
			Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, method, args ->
				native.invoke(lib, method, args).also { remaining.remove(method) }
			}
		val binding = assertNotNull(type.cast(calls))
		val face = testFace("TestFaceSans.ttf")
		val handle = assertNotNull(binding.assLibraryInit())
		NativeAssRenderer(binding, handle, GLYPH_LIMIT, BITMAP_MIB).verifyNativeBindings(face)
		assertTrue(remaining.isEmpty(), "Untested libass functions: $remaining")
	}

	private companion object {
		const val GLYPH_LIMIT = 6000
		const val BITMAP_MIB = 8
	}
}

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
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class NativeBindingTest {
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

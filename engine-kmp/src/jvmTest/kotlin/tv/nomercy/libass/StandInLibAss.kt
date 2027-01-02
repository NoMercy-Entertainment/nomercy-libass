// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Pointer
import java.lang.reflect.Proxy

private const val RENDERER = 2L
private const val TRACK = 3L

/** A libass that needs no native library: it gives handles and lets the test watch every call. */
internal fun standInLibAss(onCall: (String, Array<out Any?>) -> Unit): LibAss {
	val handler =
		Proxy.newProxyInstance(LibAss::class.java.classLoader, arrayOf(LibAss::class.java)) { _, method, args ->
			onCall(method.name, args.orEmpty())
			when {
				method.name == "assRendererInit" -> Pointer(RENDERER)
				method.name == "assReadMemory" -> Pointer(TRACK)
				method.returnType == Int::class.javaPrimitiveType -> 0
				method.returnType == Long::class.javaPrimitiveType -> 0L
				method.returnType == Double::class.javaPrimitiveType -> 0.0
				else -> null
			}
		}
	return handler as LibAss
}

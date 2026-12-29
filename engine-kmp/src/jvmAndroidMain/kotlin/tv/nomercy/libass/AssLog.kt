// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import com.sun.jna.Callback
import com.sun.jna.Library
import com.sun.jna.Native
import com.sun.jna.Platform
import com.sun.jna.Pointer

// ass_message_cb. arguments is a va_list, which only vsnprintf may read.
internal fun interface AssMessages : Callback {
	fun invoke(
		level: Int,
		format: Pointer,
		arguments: Pointer?,
		data: Pointer?,
	)
}

internal interface CFormat : Library {
	fun vsnprintf(
		buffer: ByteArray,
		size: SizeT,
		format: Pointer,
		arguments: Pointer?,
	): Int
}

private const val MESSAGE_INFO = 4
private const val MESSAGE_BYTES = 1024

private val cFormat: CFormat by lazy { Native.load(Platform.C_LIBRARY_NAME, CFormat::class.java) }

// Prints what libass would print itself, and reports each letter it could not draw.
internal class AssLog(
	private val missing: (MissingCharacter) -> Unit,
) : AssMessages {
	override fun invoke(
		level: Int,
		format: Pointer,
		arguments: Pointer?,
		data: Pointer?,
	) {
		if (level > MESSAGE_INFO) return
		val buffer = ByteArray(MESSAGE_BYTES)
		cFormat.vsnprintf(buffer, SizeT(buffer.size), format, arguments)
		val message = Native.toString(buffer, "UTF-8")
		System.err.println("[ass] $message")
		missingCharacter(message)?.let(missing)
	}
}

// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.player.video.ass

import java.io.File

internal object FallbackFont {
	val path: String by lazy {
		val file = File.createTempFile("nomercy-ass-", ".ttf")
		file.deleteOnExit()
		requireNotNull(FallbackFont::class.java.getResourceAsStream("/default.ttf")).use { stream ->
			file.outputStream().use { stream.copyTo(it) }
		}
		file.absolutePath
	}
}

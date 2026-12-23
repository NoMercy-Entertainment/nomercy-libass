// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import platform.Foundation.NSProcessInfo

private const val MAX_FONT_WORKERS = 12

internal actual fun fontConcurrency(): Int =
	NSProcessInfo.processInfo.activeProcessorCount
		.toInt()
		.coerceIn(1, MAX_FONT_WORKERS)

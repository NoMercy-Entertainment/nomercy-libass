// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

private const val MAX_FONT_WORKERS = 12
private const val HEAP_PER_WORKER = 64L * 1024 * 1024

internal actual fun fontConcurrency(): Int {
	val runtime = Runtime.getRuntime()
	val memoryLimit = (runtime.maxMemory() / HEAP_PER_WORKER).coerceIn(1, MAX_FONT_WORKERS.toLong()).toInt()
	return runtime.availableProcessors().coerceIn(1, memoryLimit)
}

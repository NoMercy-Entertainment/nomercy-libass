// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job

/** Cancel only the engine's child scopes, never the player's calling coroutine. */
internal class PendingFetches {
	private val requests = mutableSetOf<Job>()

	suspend fun <T> run(fetch: suspend () -> T): T =
		coroutineScope {
			coroutineContext.ensureActive()
			val request = coroutineContext.job
			requests.add(request)
			try {
				fetch()
			} finally {
				requests.remove(request)
			}
		}

	fun cancelAll() {
		// A cancellation handler can resume immediately on the engine dispatcher.
		requests.toList().forEach { it.cancel() }
	}
}

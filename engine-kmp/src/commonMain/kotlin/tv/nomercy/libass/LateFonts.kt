// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlin.coroutines.CoroutineContext

/** Runs the fetch of a font that was not due at load, on the dispatcher of that load. */
internal class LateFonts(
	private val assets: Assets,
	private val loaded: (List<String>) -> Unit,
	private val failed: (RendererError) -> Unit,
) {
	private var scope: CoroutineScope? = null
	private var running: Job? = null

	fun open(context: CoroutineContext) {
		close()
		scope = CoroutineScope(context.minusKey(Job) + SupervisorJob())
	}

	// Starts the fetch of what the position now calls for, one run at a time.
	fun fetchDue() {
		if (running?.isActive == true) return
		val refs = assets.due()
		if (refs.isEmpty()) return
		running =
			scope?.launch {
				runCatching { assets.loadLater(refs) }
					.onSuccess(loaded)
					.onFailure { cause ->
						// A closed track cancels the run: nothing of it is reported.
						ensureActive()
						if (cause is CancellationException) throw cause
						failed(cause.asRendererError(superseded = false))
					}
			}
	}

	fun close() {
		scope?.cancel()
		scope = null
		running = null
	}
}

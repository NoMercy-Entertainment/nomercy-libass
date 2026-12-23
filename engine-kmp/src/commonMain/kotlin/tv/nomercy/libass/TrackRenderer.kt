// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

internal expect fun Error.isMemoryExhausted(): Boolean

public class RendererError(
	public val failure: Failure,
	cause: Throwable? = null,
) : Exception(failure.code, cause)

/** Observable state and errors shared by callers of TrackRenderer. */
public interface RendererStatus {
	public fun stats(): RendererStats

	public fun state(): RendererState

	public fun on(handler: (RendererError) -> Unit): () -> Unit
}

public interface TrackRenderer : RendererStatus {
	public suspend fun loadTrack(track: TrackInput): LoadResult

	public suspend fun clearTrack()

	public fun setSurface(surface: Surface)

	public fun setFontScale(scale: Double)

	public fun setPlan(ranges: List<PlannedRange>)

	public fun setTargetFps(fps: Double? = null)

	public suspend fun render(time: PresentationTime): RenderedFrame

	public suspend fun fontsFor(track: TrackInput): List<AssetRef>

	public suspend fun close()
}

internal fun Throwable.asRendererError(superseded: Boolean): RendererError =
	when {
		this is Error && !isMemoryExhausted() -> throw this
		superseded -> RendererError(Failure.TRACK_SUPERSEDED, this)
		this is Error -> RendererError(Failure.ENGINE_OUT_OF_MEMORY, this)
		this is RendererError -> this
		else -> RendererError(Failure.TRACK_INVALID, this)
	}

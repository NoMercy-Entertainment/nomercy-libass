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
) : Exception(failure.code, cause) {
	/** Why a call about a track in parts was refused. */
	public var reason: String? = null
		private set

	/** The values behind [reason]. */
	public var facts: Map<String, Any> = emptyMap()
		private set

	internal constructor(failure: Failure, reason: String, facts: Map<String, Any> = emptyMap()) : this(failure) {
		this.reason = reason
		this.facts = facts
	}
}

/** Observable state and errors shared by callers of TrackRenderer. */
public interface RendererStatus {
	public fun stats(): RendererStats

	public fun state(): RendererState

	public fun on(handler: (RendererError) -> Unit): () -> Unit
}

/** The lines of a track that takes them in parts. */
public interface TrackFeed {
	/** Adds lines to a track opened with [TrackSource.Header]. */
	public suspend fun addEvents(events: List<TrackEvent>)

	/** Forgets the lines that ended before [positionMs]; they can be added again. */
	public suspend fun dropEventsBefore(positionMs: Long)

	/** Forgets every line and keeps the open track. */
	public suspend fun clearEvents()
}

/** What a host may change while a track is open. */
public interface RendererSettings {
	public fun setSurface(surface: Surface)

	public fun setFontScale(scale: Double)

	public fun setPlan(ranges: List<PlannedRange>)

	public fun setTargetFps(fps: Double? = null)
}

public interface TrackRenderer :
	RendererStatus,
	RendererSettings,
	TrackFeed {
	public suspend fun loadTrack(track: TrackInput): LoadResult

	public suspend fun clearTrack()

	public suspend fun render(time: PresentationTime): RenderedFrame

	public suspend fun fontsFor(track: TrackInput): List<AssetRef>

	public suspend fun clearMemory() {}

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

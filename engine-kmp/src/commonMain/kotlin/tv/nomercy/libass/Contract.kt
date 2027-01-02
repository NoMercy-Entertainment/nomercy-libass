// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

public typealias SubtitleImage = tv.nomercy.libass.AssImage

public data class TrackInput(
	val id: String,
	val source: TrackSource,
	val fonts: FontSources = FontSources(),
	val language: String? = null, // BCP 47 tag of the track; picks the Chinese forms of Han letters
)

public sealed interface TrackSource {
	public data class Url(
		val url: String,
	) : TrackSource

	public data class Text(
		val text: String,
	) : TrackSource

	/** A script without event lines. The lines follow with [TrackRenderer.addEvents]. */
	public data class Header(
		val header: String,
	) : TrackSource
}

public data class FontSources(
	val manifestUrl: String? = null,
	val urls: List<String> = emptyList(),
)

public data class LoadResult(
	val token: Long,
	val events: Int,
	val fontsNow: Int,
)

public data class PresentationTime(
	val mediaTimeMs: Long,
	val rate: Double,
	val discontinuity: Long,
)

public data class Size(
	val width: Int,
	val height: Int,
)

public enum class VideoMatrix { Bt601, Bt709, Bt2020 }

public enum class VideoRange { Tv, Pc }

public data class Surface(
	val videoRect: Size,
	val density: Double,
	val screen: Size,
	val sourceVideo: Size,
	val sourceMatrix: VideoMatrix? = null,
	val sourceRange: VideoRange? = null,
	val picture: Size? = null, // full size of a cropped picture, videoRect shows its middle
)

public data class PlannedRange(
	val startMs: Long,
	val endMs: Long,
)

public data class AssetRef(
	val url: String,
	val kind: AssetKind,
)

public enum class AssetKind { Subtitle, Font }

public enum class RendererState { Idle, Loading, Ready, Failed, Closed }

public data class RendererStats(
	val token: Long,
	val generation: Long,
	val fonts: Int,
	val frames: Long,
	/** File names of the fonts loaded for this track. */
	val fontFiles: List<String> = emptyList(),
	/** The face libass picked for each requested family of this track. */
	val selectedFaces: List<SelectedFace> = emptyList(),
)

public data class SelectedFace(
	val family: String, // as the style or override names it
	val weight: Int,
	val italic: Boolean,
	val face: String, // PostScript name of the face that draws it
)

public fun interface RendererFetch {
	public suspend fun fetch(
		url: String,
		kind: AssetKind,
	): ByteArray
}

public sealed interface RenderedFrame {
	public val token: Long
	public val generation: Long
	public val nextChangeAtMs: Long? // null = no later event boundary

	public data class Unchanged(
		override val token: Long,
		override val generation: Long,
		override val nextChangeAtMs: Long?,
	) : RenderedFrame

	public data class Frame(
		override val token: Long,
		override val generation: Long,
		override val nextChangeAtMs: Long?,
		val images: List<SubtitleImage>,
		val waitingLines: Int,
		val rasterSize: Size? = null,
	) : RenderedFrame

	public data class Empty(
		override val token: Long,
		override val generation: Long,
		override val nextChangeAtMs: Long?,
	) : RenderedFrame

	public data class Held(
		override val token: Long,
		override val generation: Long,
		override val nextChangeAtMs: Long?,
		val reason: HoldReason,
	) : RenderedFrame
}

public enum class HoldReason { SurfaceTooSmall, EngineRestarting }

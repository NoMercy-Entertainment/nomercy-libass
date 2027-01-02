# Moving to 0.21.0

Your code keeps working. What you can see or use now:

- **Fonts wait until they are needed.** A font that only later lines use is fetched when playback comes near them. `prefetchLeadMs` sets how near.
- **Stored files.** List them, delete one, or empty the memory so the next use reads the file again.
- **Signed addresses.** `cacheKey` names the file to store, so a new token does not fetch it twice.
- **Fallback fonts.** `fallbackFonts` adds your own fonts for letters the subtitle fonts lack.
- **Font report.** The stats name the font files that arrived and the face used for each family.

The new web methods of `RendererStorage` and `TrackRenderer` are optional, so your own version of either still compiles.

# Moving to 0.20.0

A track from a whole text or address works as before. Two things are new:

- **Fonts for more scripts.** The package grows by about 20 MB. A font loads only when a subtitle needs it.
- **A track in parts.** See [Tracks in parts](README.md#tracks-in-parts).

You need a change in your code only in these cases:

- You list every `TrackSource` kind in a `when` or `switch`: add `Header` (Kotlin) or `'header'` (web).
- You implement the web `TrackRenderer` interface yourself: add `addEvents`, `dropEventsBefore` and `clearEvents`.

# Moving to 0.19.0

Only Kotlin code changes. The archives, the npm package and the Swift package work as in 0.18.0.

Every Kotlin class of the engine now lives in `tv.nomercy.libass`. Change your imports:

| Before | Now |
|---|---|
| `tv.nomercy.player.video.subtitles.AssRenderer` and the other `Ass…` types | `tv.nomercy.libass.…` |
| `tv.nomercy.player.video.ass.AssRenderers`, `AssPlatformContext` | `tv.nomercy.libass.…` |
| `tv.nomercy.player.video.ass.fonts.…` | `tv.nomercy.libass.fonts.…` |

The Maven coordinates stay `tv.nomercy:engine-api` and `tv.nomercy:engine-kmp`. The Android archive's `libnm_ass_surface.so` belongs to the Kotlin engine of the same version: never mix it with another one.

# Moving to 0.18.0

From 0.17.5-2, the release before it. Both are built from libass 0.17.5. The version number is now NoMercy's own; `native/versions.env` names the libass version inside.

## You use the archives

The names keep their pattern: `libass-0.18.0-<platform>.tar.gz`. The Windows and Linux archives hold the same file names. Three archives changed:

- **Android** also holds `libnm_ass_surface.so`. The Kotlin engine needs it. Your own code can leave it out.
- **Apple** also holds `desktop/` with the macOS libraries. The iOS simulator slice now runs on Intel Macs too, so its folder is called `ios-arm64_x86_64-simulator`.
- **Wasm** keeps its three files, but the worker script speaks a new protocol. Use the npm package below instead of driving the script yourself.

## You want an engine, not just the libraries

These are new in 0.18.0:

- Browsers: `npm install @nomercy-entertainment/nomercy-libass@next`. See its [README](engine-web/README.md).
- Kotlin: `tv.nomercy:engine-kmp:0.18.0` from `https://repo.nomercy.tv/maven`.
- Swift: `NoMercyLibass-0.18.0.zip` on the release page.

## You use a NoMercy player

Keep the version your player asks for. The next player releases move to this one, and their own migration notes tell you what changes for you.

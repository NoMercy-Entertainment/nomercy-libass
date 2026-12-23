# Migration status

The subtitle engine is on `master`. This is a development candidate.
No remote release, package publication, repository archival or production deployment has taken place.

## Browser entry points

Install the ASS engine as an optional peer of the web player. Import
`AssSubtitlesPlugin` from `@nomercy-entertainment/nomercy-video-player/plugins/ass-subtitles`.
The browser presents video. The player supplies the media time for the subtitle overlay.
The web timing measurements below describe the revisions on which they were collected.

## What moved

| Starting point | Local result |
| --- | --- |
| Native scripts, pins and fallback face | [native](native). The merged Roboto fallback includes Arabic, Hebrew and Thai coverage. |
| Old worker glue and its bitmap protocol tests | Replaced by a TypeScript worker that returns masks, request lifecycle tests and browser pixel comparisons. The frame-counter tool records worker timing, dropped requests and actual screen updates. |
| Reference scripts and fixture data | [conformance](conformance). New 320 x 180 synthetic cases run without a media server. |
| Kotlin subtitle types and compositor | [engine-api](engine-api). Existing package names preserve source imports. |
| JNA, cinterop, font processing, rendering, caches and benchmarks | [engine-kmp](engine-kmp). No player repository dependency. |
| Player-owned Android libraries and Apple download | Removed from the KMP player. The engine stages runtime files from a common release. |
| Web font parsers and style scaling | [engine-web](engine-web/src/fonts). The old helper paths have been removed. |
| Web player and apps | The player calls `AssSubtitlesPlugin` with the presented media time. Vite bundles all five engine assets with content hashes. |
| KMP player and Android app | New optional `ass-subtitles` module and plugin. Track changes in both players now follow the core subtitle event. Kotlin caches the published track list to resolve the index. Neither plugin selects a track on item or media readiness. Removed unused third-party bindings. The UI still drives the native renderer with its existing frame clock. |
| Swift renderer | Retained for the interim player. Its former build script now consumes a SwiftPM zip. The simulator builds and remaining device checks are listed below. |
| Player plugin names | Both players use `AssSubtitlesPlugin` with id `ass-subtitles`. The KMP artifact is `tv.nomercy:nomercy-video-player-ass-subtitles`. [Issue 12](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/12#issuecomment-7724785020) removes the old aliases and keeps the library and npm package names. |

## Local evidence

All six non-Apple native targets below use the candidate source pins for `0.17.5-3`.
The [candidate report](conformance/results/candidate.json) records archive SHA-256 values and the
per-case results. The [older report](conformance/results/local.json) records the release 2 bootstrap.

| Check | Result |
| --- | --- |
| Native builds | Windows x64, Linux x64, Wasm, Android arm64-v8a, armeabi-v7a and x86_64. Each archive matched its second build byte for byte on this host. |
| Native checks | All six passed the provider and dependency checks. Android ELF page alignment passed for all three ABIs. ShellCheck passed for the native scripts. |
| TypeScript engine | Type check and build, 69 unit tests, packaged worker files matched the build. Includes crash recovery, hung render, stale worker, leases and font collections. |
| Kotlin engine and API | 20 API tests, 138 JVM tests and 106 Android host tests passed. |
| KMP player | 1,638 core, 557 video and 45 plugin JVM tests passed. Three extra runs of the plugin and selected player regressions passed, including the 72 million character script. The 40 Android host tests and JVM API check for the plugin passed. |
| Android 14 x86-64 emulator | 107 engine tests passed, including mask hashes for all 6,924 frame samples. |
| Android app | Debug APK built. All three native libraries in the APK matched the staged binaries. VideoPluginRegistrationTest verified the plugin set after setup on the emulator. |
| Web core and player | Type checks passed. Core had 3,201 passes and three existing todos on backend events. All 1,538 video player unit tests passed. |
| Browser player | All eight subtitle Playwright tests passed in both Chromium and Firefox. Three overlay and playlist tests passed in Playwright WebKit on Windows. These use the bundled worker and generated local media. Switching between three items verifies one ASS fetch per selected episode and none on the third after turning captions off. The overlay test checks clearing and disposal. A second test reads video and cue colours after pause, resume and a backwards seek. |
| Web app and Cast | 28 selected web app tests and 1,611 Cast tests passed. Both type checks, the Cast build and CSS check passed. |
| Wasm versus Windows JVM | 6,924 sample times, identical mask hashes and positions. |
| Headless Chrome WebGL2 versus JVM CPU pixels | 6,924 sample times, maximum absolute difference 0. Forcing WebGL context loss also exercised the Canvas 2D fallback. |
| Ubuntu 24.04 libmpv versus Windows JVM | 6,924 sample times, maximum difference 1 on black and reconstructed alpha, no failures. |
| Local Maven packaging | 106 files across 12 publications, with version and SHA-1 checks. Release signing has yet to run. |
| Duplicate check | See [debt.json](contract/debt.json) for the nonzero baseline and [debt.py](contract/debt.py) for exact scope. |

The browser check covers a headless browser. Hardware acceleration on a particular GPU is unproven.
The independent reference uses libmpv 0.37.0 built from its pinned source with the staged Linux libass,
verified through the loader map. The corpus contains six static cases sampled every second and six moving
cases sampled at 24, 30 and 60 fps. Every sequence includes the final clear at ten seconds.
The Android hash list is a regression fixture derived from a JVM run.
The browser player media fixtures were made with the installed FFmpeg via `NOMERCY_FFMPEG`.
For the local browser check, generate the media with `node scripts/generate-e2e-fixtures.mjs` in the web video player,
then run `corepack yarn run -T playwright test e2e/subtitles-libass.spec.ts`.

## Web playback timing

The [revised acceptance criteria](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11#issuecomment-7968085822)
use the browser's presented media time. The player uses requestVideoFrameCallback
when available and samples currentTime on animation frames otherwise. Seeking,
stopping and source changes clear the overlay. A paused frame retains its subtitle.

Measure late subtitle updates and their duration per browser on cross-origin HLS and MP4
for H.264, HEVC and AV1 wherever supported. A delay of one display refresh is allowed.
Older counter measurements in conformance/results and the previous browser drivers at
revision de6b05e concern a retired playback design and do not establish this result.

### Delayed font check

After building the web engine with the staged worker, run the following in `engine-web`
with Chrome and Playwright Firefox installed.

```sh
node test/font-playback.ts
BROWSER=firefox node test/font-playback.ts
```

This loads 26,433 synthetic events, blocks the manifest until a paused line has rendered
and checks that its masks change after Gelasio arrives. It counts requests and rejects
browser errors. The timings start at engine creation and exclude app startup and subtitle
selection. They cannot establish where time was spent before a live app selected its track.

## Reproduce the local integration

Use `master` in the engine and web player. For an integration test use the player and engine
commits pinned by the app under test. Record those commits and the app revision with the
[issue 11](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11) results.
Source revisions before the migration were
`78ad5d3` (libass), `8b9c8c5` (web player), `f76c0d4` (KMP player), `59c7862` (web app)
and `1e027e9` (KMP app). Follow the [branch correction in issue 10](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/10#issuecomment-7705639329).
The app changes are based on their respective master branches. The SDUI rewrite is independent.

1. Follow [the build instructions](README.md) to stage native archives and build both engines.
2. In the web player, run `corepack yarn install --immutable --mode=skip-build`. Run `corepack yarn build`
   in `packages/core` and then in `packages/video-player`.
3. Install the web app with `corepack yarn install --immutable --mode=skip-build`. Yarn portals link both built
   player packages and the sibling engine directly. Rebuild the relevant package after changing its source.
   Remove local resolutions when exact published packages become available. Web CI builds the same workspaces
   with the pinned release 2 bootstrap worker. Use candidate native builds for device comparisons.
4. For Android, use the [app candidate build](https://github.com/NoMercy-Entertainment/nomercy-app-kmp/blob/e4a8b82/scripts/build-subtitle-candidate.py)
   from the app checkout with the Android SDK, JDK, NDK, Git and authenticated GitHub CLI.
   Run `python3 scripts/build-subtitle-candidate.py` for the performance APK. Record the engine and
   player revisions pinned in that script. A run covers those revisions, even if a newer engine exists locally.
5. To stage the same dependencies for separate app builds, run
   `python3 scripts/build-subtitle-candidate.py --stage <new-absolute-directory>` instead.
   Pass `-PsubtitleRepository=<same-absolute-directory> -PsubtitleCandidate=true` to the app's Gradle tasks.
6. For an Android emulator with no other devices attached run `./gradlew :engine-kmp:connectedAndroidDeviceTest`.
   On macOS stage the candidate archives, produce the Swift package, then run `bash apple/Scripts/install-libass.sh` in the app before Tuist.

## Open release gates

[Device and DRM test issue 11](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11)
tracks access, the original test title and commercial DRM checks. The local browser tests
used generated media. The candidate has not been published.

- Verify static linking in the consuming app, macOS JNA, Kotlin native API dumps and playback on iOS and tvOS. The [SwiftPM package builds](https://github.com/NoMercy-Entertainment/nomercy-libass/actions/runs/49479677286/job/152319840594) passed for both generic simulator destinations.
- Complete the contract differences listed in [ENGINE.md](contract/ENGINE.md). Test low-memory devices, delayed fonts, colour handling, GPU recovery, timing and long playback.
- Verify identical title playback at identical sizes on web, Cast, Android phone, Android TV, Windows, Linux, macOS, iOS and Apple TV. Include actual hardware and video timing measurements.
- Complete the [acceptance checks](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/10#issuecomment-7666714222), including duplication and the removal audit. Repository retirement remains pending.
- Follow [Stoney's release instructions](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11#issuecomment-7966913439). Record the evidence on issue 11. Wait for approval before tagging or publishing.

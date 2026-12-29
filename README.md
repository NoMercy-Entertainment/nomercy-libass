# NoMercy libass

Draws styled ASS and SSA subtitles the same way on the web, Android, desktop, iOS and tvOS.
Every platform runs libass 0.17.5, built here from one set of pinned sources.

The library draws subtitles and nothing else. The video belongs to the player, which passes in the time of the frame on screen.

## Packages

| Package | For |
| --- | --- |
| [`@nomercy-entertainment/nomercy-libass`](engine-web/README.md) | Browsers |
| `tv.nomercy:engine-kmp` | Kotlin on Android, desktop JVM, iOS and tvOS |
| `tv.nomercy:engine-api` | The Kotlin types and blending code for a player UI |
| `NoMercyLibass-<version>.zip` | Swift Package Manager |
| `libass-<version>-<platform>.tar.gz` | The libraries alone, one archive per platform |

The archives and the Swift package are on the [releases page](https://github.com/NoMercy-Entertainment/nomercy-libass/releases).
The Maven packages are in `https://repo.nomercy.tv/maven`.
Coming from an older version? Read [MIGRATION.md](MIGRATION.md).

## Use it from Kotlin

```kotlin
repositories {
    maven("https://repo.nomercy.tv/maven")
}

dependencies {
    implementation("tv.nomercy:engine-kmp:0.20.0")
}
```

Every class is in `tv.nomercy.libass`. Using the NoMercy video player? Add its
[`ass-subtitles` plugin](https://github.com/NoMercy-Entertainment/nomercy-player-kmp/tree/master/packages/video-player) instead, which brings the engine and drives it for you.

## Tracks in parts

A server can give a long subtitle track in time windows. Open the track with `TrackSource.Header(header)`, then call
`addEvents`, `dropEventsBefore` and `clearEvents`. The player fetches the header and the windows, decides when to feed
and what to drop. The engine only draws; it never asks a server for anything. Events and errors are the same as on the
web; see [the web README](engine-web/README.md#tracks-in-parts).

## Repository layout

| Directory | Responsibility |
| --- | --- |
| [native](native) | Source pins, toolchains, the fallback fonts and runtime archives |
| [contract](contract/ENGINE.md) | Engine interface, errors, limits, fixtures and migration checks |
| [engine-web](engine-web) | TypeScript API, Wasm worker, WebGL2 and Canvas 2D |
| [engine-api](engine-api) | Kotlin types and CPU blending shared with player UI code |
| [engine-kmp](engine-kmp) | Kotlin engine, JNA and Apple cinterop |
| [conformance](conformance) | Synthetic ASS cases, frame tools and independent mpv comparison |

## Local build

Use Python 3.10+, Node 24, GitHub CLI, JDK 21 and Android SDK 36. Run the following in this checkout.
On Windows use `gradlew.bat`. GitHub CLI needs read access to the release assets.

```sh
python3 native/scripts/stage.py
node --experimental-strip-types contract/generate.ts
(cd engine-web && npm ci && npm run build && npm test)
./gradlew :engine-api:jvmTest :engine-kmp:jvmTest :engine-kmp:testAndroidHostTest :engine-kmp:assembleAndroidMain
python3 contract/debt.py
```

Staging downloads release 0.19.2, checks the SHA-256 digests in [bootstrap.json](native/bootstrap.json) and extracts the files into ignored directories.
Pass `--archives PATH` for a local cache.

For all seven newly built archives use `python3 native/scripts/stage.py --version 0.20.0`.
On a host without Xcode, add `--without-apple` to stage six targets for development.
The local metadata lists only the targets staged in that run.
That mode reads locally built archives under `native/build/dist`. Only use artifacts from the same trusted build.

After a change to the native sources or the worker, build the worker from this checkout.
It needs the pinned Emscripten SDK, Meson, Ninja and pkg-config.

```sh
(
  cd native
  bash scripts/check-emsdk-pin.sh
  bash scripts/fetch.sh
  bash scripts/build-target.sh wasm
  bash scripts/build-wasm-worker.sh
  bash scripts/package.sh wasm wasm
)
python3 native/scripts/stage.py --wasm-only --version 0.20.0
(cd engine-web && npm run build && node scripts/check-package.ts)
```

Staging only Wasm also works with a matching archive in `native/build/dist`.
It leaves Android, Apple and desktop runtimes alone. Packaging verifies the
staged JavaScript, WebAssembly, preloaded data and fallback font digests.
The build matrix and the individual commands are in [release.yml](.github/workflows/release.yml).

### Verify the issue #11 episode fonts locally

The optional desktop probe uses the full ASS and the 53 original font files.
It needs the JVM native runtime from the local build. Use absolute paths.

```sh
./gradlew :engine-kmp:assFontOrderProbe -PfontOrder.track=/path/to/unstamped-full.ass -PfontOrder.fonts=/path/to/fonts-used
```

The probe checks 10,000 seeded load orders, then compares both arrival orders
of regular and italic Marker SD against direct registration of all fonts.
It checks all 897 timestamps in the moving sign scene and every explicit
Marker SD override, 998 distinct timestamps in total. A control removes the
regular face to verify that the reference changes. This checks mask geometry,
colour and coverage at the source timestamps. Test playback timing separately.

## Native binding tests

The JVM and Android suites run `NativeBindingTest` against the packaged libass.
It checks the size of the script length argument and records each JNA call during
a real render, font reset and teardown. A newly bound function must also be exercised.
On macOS, stage the Apple XCFramework and use the iOS and tvOS simulator runtimes
to exercise the cinterop path with the same cue.

```sh
./gradlew :engine-kmp:jvmTest --tests 'tv.nomercy.libass.NativeBindingTest'
./gradlew :engine-kmp:connectedAndroidDeviceTest
./gradlew :engine-kmp:iosSimulatorArm64Test :engine-kmp:tvosSimulatorArm64Test
```

## Compare frames

On an Android emulator or device, run `./gradlew :engine-kmp:connectedAndroidDeviceTest` to check the packaged native library and compare the same sequences against `conformance/cases/masks.sha256` and `conformance/cases/surfaces.sha256`.

The 320×180 sequences cover 8,067 frames. The `handover` script checks adjacent lines, a
zero-duration event, a gap, overlapping layers and a 20 ms cue at 24, 30 and 60 fps. The surface matrix adds 11 timestamps per script
(0 through 10 seconds, including the clear) at 640×360, 1280×720 and 1920×1080. It uses all
13 chunk scripts plus `fallback-size.ass`, for 462 additional frames. The same pinned mask digests
apply to the JVM, Android and web. `surfaces.txt` records the limited-range colour matrix
reported by libmpv for each test source. The test verifies the metadata on both backgrounds.
The player supplies the actual source metadata during playback. The browser and libmpv comparisons use the JVM pixel files.

The JVM test writes compressed premultiplied ARGB and SHA-256 hashes of tightly packed masks into
`engine-kmp/build/conformance`. Generate them first. If Gradle has cached the tests but the files
are missing, rerun `./gradlew :engine-kmp:jvmTest --tests '*MaskTest*' --rerun`.

```sh
cd engine-web
npx playwright install chromium
GPU=1 node --experimental-strip-types test/conformance.ts
CANVAS=1 node --experimental-strip-types test/conformance.ts
cd ..
bash native/scripts/fetch.sh
bash native/scripts/build-target.sh linux-x86-64
bash native/scripts/build-upstream.sh
bash native/scripts/build-libmpv.sh
LIBMPV_REFERENCE="$PWD/native/build/reference/out/libmpv.so.2" LD_LIBRARY_PATH="$PWD/native/build/reference/lib" python3 conformance/tools/mpv-reference.py
```

Set `CHROME_CHANNEL=chrome` to use an installed Chrome. With `GPU=1` the browser must provide WebGL2.
`CANVAS=1` forces the Canvas 2D fallback for the same frames and compares all four premultiplied
channels with the JVM reference. Install Playwright Firefox and add `FIREFOX=1` for Firefox.
Add `HEADED=1` to run the test in a browser window.
The [chunk list](conformance/cases/CHUNKS.md) records the timestamps and rates. The reference
requires Linux x86-64, NumPy, NASM, Ninja, Meson and the libplacebo and FFmpeg development
packages listed in the release workflow. The Linux build provides pinned FreeType, FriBidi and
HarfBuzz. Skip the fetch and Linux build commands if those dependencies and the source archive
are already present. The reference build checks the libass archive digest again and compiles
a fresh extraction for libmpv. The JVM uses the packaged engine. The comparison checks the
loaded library path, renders on black and white, reconstructs opacity and compares
premultiplied RGB and alpha.
A channel error above one fails the check. For a different libass build, set `LIBASS_REFERENCE` to its absolute shared library path for both commands. Supply case names as arguments to run a subset.

## Packaging

- `cd engine-web && npm pack` creates the npm archive. Keep every file under `dist/worker` together when serving the worker.
- `./gradlew publishAllPublicationsToStagingRepository` writes Maven artifacts to `build/maven` locally. Run this on macOS to include the Apple engine targets.
- `python3 native/scripts/swift-package.py 0.20.0` validates the merged XCFramework and creates the SwiftPM zip and its checksum.
  With just the Apple build available, put `libass-0.20.0-apple.tar.gz` in `native/build/dist` and add `--from-archive`. This leaves the staged runtime untouched.
  The Apple CI job checks both simulator builds and uploads the verified zip and checksum as the `swift` artifact.
- A pushed version tag runs [release.yml](.github/workflows/release.yml). After every build and comparison passes, it attaches the archives and signed Maven files to a GitHub release and publishes the npm package with the `next` dist-tag. Start the workflow by hand to rehearse; that publishes nothing.

Use `python3 contract/debt.py --workspace` with sibling checkouts of both players and both apps.
The duplicate scan uses jscpd with a 40-token minimum. It includes tests and migrated reference tools.
`--record` accepts a lower count and rejects increases. Review each baseline change.

## License

[Apache License 2.0](LICENSE). The compiled files contain other software and fonts, listed with their licenses in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

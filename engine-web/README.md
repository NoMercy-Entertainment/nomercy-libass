# @nomercy-entertainment/nomercy-libass

Draws styled ASS and SSA subtitles over a video in the browser. It runs [libass](https://github.com/libass/libass) in a Web Worker and paints the result on a canvas, with WebGL2 or Canvas 2D.

It draws subtitles and nothing else. Your player owns the video and passes in the time of the frame on screen.

Using the NoMercy video player? Use its `AssSubtitlesPlugin`, which does everything below for you.

## Install

```sh
npm install @nomercy-entertainment/nomercy-libass@next
```

## Use

```ts
import { createLibassEngine, MaskCompositor, type Surface } from '@nomercy-entertainment/nomercy-libass';

// The parent element lies exactly over the video.
const engine = await createLibassEngine();
const layer = new MaskCompositor(parent);

const box = video.getBoundingClientRect();
const surface: Surface = {
	videoRect: { x: 0, y: 0, width: box.width, height: box.height },
	density: devicePixelRatio,
	screen: { width: screen.width * devicePixelRatio, height: screen.height * devicePixelRatio },
	sourceVideo: { width: video.videoWidth, height: video.videoHeight, pixelAspect: 1 },
};

engine.setSurface(surface);
layer.setSurface(surface);

await engine.loadTrack({
	id: 'english',
	source: { kind: 'url', url: '/subtitles/english.ass' },
	fonts: { manifestUrl: '/subtitles/fonts.json' },
});

async function draw(_now: number, frame: VideoFrameCallbackMetadata) {
	layer.paint(await engine.render({
		mediaTimeMs: frame.mediaTime * 1000,
		rate: video.playbackRate,
		discontinuity: 0,
	}));

	video.requestVideoFrameCallback(draw);
}

video.requestVideoFrameCallback(draw);
```

Three things to do yourself:

- Call `setSurface` on both objects again when the video changes size.
- Raise `discontinuity` by one at every seek.
- Call `engine.close()` and `layer.dispose()` when you are done.

## Fonts

Fonts inside the script are used on their own. Pass others with `fonts`, as a `fonts.json` manifest or as direct `urls`. Text shows at once in the built-in fallback font and changes when its own font arrives. The fallback covers Latin, Greek, Cyrillic, Arabic, Hebrew, Thai and Japanese.

Chinese, Korean, Devanagari, Bengali, Tamil, symbols and emoji have their own fonts in the package. Each one loads only when a subtitle needs a letter that no other font has. You host and set nothing: your bundler publishes the files with a content hash, as it does the worker.

Pass the BCP 47 tag of the track as `language`, for example `zh-TW`. It picks the simplified or traditional forms of Chinese characters. Without it, the built-in font draws the characters it has in their Japanese forms.

A letter that no font has raises the `libass:font/missing-character` warning once.

Fonts or subtitles behind a login? Pass your own `fetch` to `createLibassEngine`.

## Worker files

The worker needs the five files in `dist/worker`. Vite finds and publishes them on its own. Without a bundler, host that folder on your site, keep the files together, and pass `workerUrl` with the address of `renderer.js`.

## More

- [Engine interface, settings and errors](https://github.com/NoMercy-Entertainment/nomercy-libass/blob/master/contract/ENGINE.md)
- [Report a problem](https://github.com/NoMercy-Entertainment/nomercy-libass/issues)

## License

[Apache License 2.0](https://github.com/NoMercy-Entertainment/nomercy-libass/blob/master/LICENSE). The worker contains other software and fonts; `dist/THIRD-PARTY-NOTICES.md` lists them with their licenses.

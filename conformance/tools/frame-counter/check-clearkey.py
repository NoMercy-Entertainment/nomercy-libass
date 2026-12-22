"""Exercise the protected-video overlay with a locally encrypted test pattern."""
import argparse
import base64
import io
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlparse

from PIL import Image
from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[3] / "engine-web/dist"
# Public, synthetic test values. No license service or user material is involved.
KID = "00112233445566778899aabbccddeeff"
KEY = "ffeeddccbbaa99887766554433221100"
ASS = r"""[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,{\an7\pos(140,80)\bord0\shad0\1c&H0000FF&\p1}m 0 0 l 40 0 40 20 0 20
"""
PAGE = """<!doctype html><style>body{margin:0}video{width:320px;height:180px}</style>
<video muted playsinline></video>"""
SETUP = """async ({kid, k, text}) => {
  const {createLibassEngine, MaskCompositor} = await import('/index.js');
  const {FramePresenter, frameBackdrop} = await import('/player-timing.js');
  const video = document.querySelector('video');
  const {mediaFixture} = await import('/media-source-fixture.mjs');
  const fixture = await mediaFixture(video, FramePresenter, '/test.mp4', {kid, k});
  const once = (target, type) => new Promise(resolve => target.addEventListener(type, resolve, {once:true}));
  const engine = await createLibassEngine();
  const overlay = new MaskCompositor(document.body);
  const size = {width:320,height:180};
  const surface = {videoRect: {x:0,y:0,...size}, sourceVideo: {...size,pixelAspect:1}, density:1, screen:size};
  overlay.setSurface(surface);
  engine.setSurface(surface);
  await engine.loadTrack({id:'protected', source:{kind:'text',text}});
  let reads = 0, packets = 0, callbacks = 0, discontinuity = 0;
  if (typeof VideoFrame === 'function') window.VideoFrame = new Proxy(VideoFrame, {
    construct(target, args) {
      if (args[0] === video) reads++;
      return Reflect.construct(target, args);
    }
  });
  const presenter = new FramePresenter(engine, (frame, packet) => {
    if (packet) packets++;
    overlay.paint(frame, frameBackdrop(packet));
  });
  let handle, last;
  function draw(now, md) {
    callbacks++;
    last = presenter.present({mediaTimeMs:md.mediaTime*1000, rate:1, discontinuity},video);
    handle = video.requestVideoFrameCallback(draw);
  }
  window.playThrough = async time => {
    handle = video.requestVideoFrameCallback(draw);
    await video.play();
    while (video.currentTime < time) await once(video,'timeupdate');
    video.pause();
    video.cancelVideoFrameCallback(handle);
    await last;
    return video.currentTime;
  };
  window.seek = async time => {
    presenter.seek();
    const done = once(video, 'seeked');
    video.currentTime = time;
    await done;
    await presenter.present({mediaTimeMs:video.currentTime*1000,rate:0,discontinuity:++discontinuity}, video);
  };
  window.finishTest = async () => {
    const usable = Array.from(fixture.session.keyStatuses.values()).includes('usable');
    presenter.reset();
    overlay.dispose();
    await engine.close();
    await fixture.close();
    return {usable, callbacks, reads, packets};
  };
}"""


def generate(packager, root):
    video = root / "pattern.mp4"
    out = root / "encrypted.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                    "testsrc2=size=320x180:rate=24:duration=4,drawbox=x=120:y=60:w=80:h=60:c=blue:t=fill",
                    "-c:v", "libx264",
                    "-profile:v", "high", "-level:v", "3.1", "-g", "24", video], check=True)
    if Path(packager).is_file():
        packager = str(Path(packager).resolve())
    subprocess.run([packager, f"in={video},stream=video,output={out}", "--enable_raw_key_encryption", "--clear_lead", "0",
                    "--keys", f"label=:key_id={KID}:key={KEY}", "--protection_scheme", "cenc",
                    "--protection_systems", "CommonSystem"], check=True)
    return out


def encrypted_samples(fixture):
    # A usable EME session and an encrypted sample entry are possible even
    # when the entire four-second pattern falls inside a clear lead.
    probe = subprocess.check_output([
        "ffprobe", "-v", "quiet", "-select_streams", "v:0", "-show_packets",
        "-show_entries", "packet=pts:packet_side_data=side_data_type", "-of", "json", fixture,
    ])
    packets = json.loads(probe)["packets"]
    encrypted = sum(any(info.get("side_data_type") == "Encryption info"
                        for info in packet.get("side_data_list", [])) for packet in packets)
    if len(packets) != 96 or encrypted != len(packets):
        raise ValueError(f"Expected 96 encrypted video packets, found {encrypted}/{len(packets)}")
    return encrypted


def encoded(value):
    return base64.urlsafe_b64encode(bytes.fromhex(value)).decode().rstrip("=")


def run(browser, fixture):
    page = browser.new_page(viewport={"width": 320, "height": 180})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda msg: print(msg.text) if msg.type == "error" else None)

    def serve(route):
        path = urlparse(route.request.url).path
        if path == "/":
            route.fulfill(content_type="text/html", body=PAGE)
        elif path == "/media-source-fixture.mjs":
            route.fulfill(content_type="application/javascript", path=Path(__file__).with_name(path[1:]))
        elif path == "/player-timing.js":
            route.fulfill(content_type="application/javascript", path=DIST.parents[1] / "build/player-timing.js")
        elif path == "/test.mp4":
            route.fulfill(content_type="video/mp4", path=fixture)
        else:
            file = (DIST / path.lstrip("/")).resolve()
            if file.is_relative_to(DIST) and file.is_file():
                types = {".js": "application/javascript", ".wasm": "application/wasm"}
                route.fulfill(path=file, content_type=types.get(file.suffix, "application/octet-stream"))
            else:
                route.abort()

    page.context.route("**/*", serve)
    page.goto("http://localhost:8124/", wait_until="networkidle")
    page.evaluate("""async input => {
      const deadline = new Promise((_,reject) => setTimeout(() => reject(Error('EME timed out')),15000));
      return Promise.race([(""" + SETUP + """)(input), deadline]);
    }""", {"kid": encoded(KID), "k": encoded(KEY), "text": ASS})
    results = []
    for action, seconds, red in [("playThrough", 0.65, True), ("playThrough", 1.8, False),
                                 ("seek", 0.2, False), ("seek", 1.1, True), ("seek", 2.2, False)]:
        page.evaluate("([action,time]) => Promise.race([window[action](time), "
                      "new Promise((_, reject) => setTimeout(() => reject(Error(action+' timed out')),10000))])",
                      [action, seconds])
        shot = page.locator("canvas").screenshot()
        colour = Image.open(io.BytesIO(shot)).convert("RGB").getpixel((160, 90))
        expected = (255, 0, 0) if red else (0, 0, 255)
        if any(abs(a - b) > 20 for a, b in zip(colour, expected)):
            raise AssertionError((action, seconds, colour))
        results.append({"action": action, "time": seconds, "rgb": colour})
    stats = page.evaluate("finishTest()")
    if errors or not stats["usable"] or not stats["callbacks"] or stats["reads"] or stats["packets"]:
        raise AssertionError((stats, errors))
    return dict(browser=browser.version, scheme="CENC/Clear Key", checks=results, **stats)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packager", default="packager", help="Shaka Packager executable")
    parser.add_argument("--browser", choices=("chrome", "firefox"), default="chrome")
    parser.add_argument("--executable", type=Path, help="Override the local Playwright browser path")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder, sync_playwright() as pw:
        fixture = generate(args.packager, Path(folder))
        encrypted = encrypted_samples(fixture)
        if args.browser == "chrome":
            browser = pw.chromium.launch(channel="chrome", executable_path=args.executable)
        else:
            browser = pw.firefox.launch(executable_path=args.executable)
        try:
            result = dict(engine=args.browser, encryptedSamples=encrypted, **run(browser, fixture))
        finally:
            browser.close()
        print(result)
        if args.output:
            args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

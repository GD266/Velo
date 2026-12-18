# Velo — Player

A fullscreen video player that takes its looks from the Velo desktop app: a clear glass pill with a timeline, with a round glass play button beside it, floating over the video.

```
player/
  index.html        page and controls
  styles.css        layout, type and top-bar chips
  app.js            playback, keyboard, drag & drop, and the WebGL glass
  serve.py          tiny localhost server (Range support + opens the browser)
  start.bat         double-click launcher for Windows
  assets/demo.mp4   bundled demo clip (36 s, gradient spiral)
  assets/demo-poster.jpg  poster frame shown before the clip loads
```

## Run

Double-click **`start.bat`**, or from this folder:

```
python serve.py
```

Then open the address it prints (usually `http://127.0.0.1:8765/`). Any port is fine: `python serve.py --port 8765`.

Serving over localhost lets the WebGL shader read the video frame and bend it behind the glass. If you open `index.html` straight from disk, the player still works, but the controls fall back to CSS backdrop glass where the browser blocks video textures.

## Inside the desktop app

This folder is also the big form of the [Velo](../README.md) desktop app. `Velo.exe` shows `index.html?host=1` in an embedded WebView2 window (the page is mapped to `https://velo.local/`, with no network involved). In that mode only:

- a **Pill** chip appears in the top bar, and `Ctrl+M` collapses back to the compact pill;
- fullscreen is handled by the native window (the **Fullscreen** chip, `F`, double-click or `Esc`), not by the browser Fullscreen API;
- the page sends `{type:'state', title, playing, pos, dur, muted, hasMedia, ready}` to the host so the pill can draw the video and show its timeline;
- the pill drives the video through `{type:'cmd', name:'toggle'|'play'|'pause'|'seek'|'seekBy', ...}`, and `{type:'collapse'}` folds the window back into the pill.

The bridge only exists when `window.chrome.webview` is present, so the standalone player in a normal browser is unchanged and never shows the **Pill** chip. While folded, the window is minimized and the video keeps playing.

## Use

| Action | How |
|---|---|
| Play / pause | Round glass button, click the video, `Space` or `K` |
| Seek | Drag the line in the pill, or `←` / `→` (±5 s, `Shift` ±10 s) |
| Start / end | `Home` / `End` |
| Open a local video | **Open video** at top right, `O`, or drop a video file anywhere |
| Fullscreen | Top-right button, `F`, or double-click the video |
| Volume / mute | `↑` / `↓`, `M` |
| Hide controls | They fade out by themselves while playing; move the mouse to bring them back |

The demo clip loops nothing and has no sound; open any local video (MP4, WebM, MOV, MKV, …) to play your own media. Everything stays on your machine — no network code, no uploads.

## The glass

`app.js` ships a small GLSL fragment shader that reproduces the desktop pill's glass in the browser:

- the pill is a rounded-box SDF and the play button a circle SDF;
- each frame the video frame is uploaded as a texture and sampled with a lens-shaped offset near the rim (`-n · lens(t)`), split into red/green/blue with slightly different refraction for a prism edge;
- a small disk blur softens the background behind the controls;
- a white hairline rim, inner glow, top sheen and a faint iridescent film follow the pointer's light direction;
- a soft shadow sits under both pieces;
- clicking play sends a ripple through the glass.

The palette stays neutral clear glass like the **Glass** style of the desktop pill, with a light neutral dim so the white timestamps stay readable on bright video.

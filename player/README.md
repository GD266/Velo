# Velo — Player

A video player that takes its looks from the Velo desktop app: a Home page with a local video library, and a fullscreen stage with a clear glass pill for the timeline and a round glass play button floating over the video.

```
player/
  index.html        Home / library page, video stage and controls
  styles.css        video stage, glass chrome, responsive rules
  home.css          Home and Video library layout
  library.js        library storage, folder scanning, thumbnails, Home UI
  app.js            playback, keyboard, drag & drop, host bridge, WebGL glass
  logo.png          Velo logo mark used in the Home sidebar and player
  icon.png          favicon
  serve.py          tiny localhost server (Range support + opens the browser)
  start.bat         double-click launcher for Windows
```

## Run

Double-click **`start.bat`**, or from this folder:

```
python serve.py
```

Then open the address it prints (usually `http://127.0.0.1:8765/`). Any port is fine: `python serve.py --port 8765`.

Serving over localhost lets the WebGL shader read the video frame and bend it behind the glass. If you open `index.html` straight from disk, the player still works, but the controls fall back to CSS backdrop glass where the browser blocks video textures.

## Home and the video library

The player opens on **Home**, which is empty until you add something:

- **Add videos** picks one or more video files; **Add folder** adds every video inside a folder (and its subfolders).
- You can also drag and drop videos or folders anywhere on the Home page.
- Added videos appear as thumbnail cards with duration, resolution and size. Click a card to play it; use the **×** on a card to remove it from the library (the file on disk is never touched).
- **Video library** in the sidebar shows every video with folder filters and sorting. Each added folder is listed in the sidebar; removing a folder only removes it from the library.
- Search on the top bar filters cards by name or folder (`Ctrl+F` or `/` focuses it).

In WebView2 (and Chromium browsers) Velo keeps file and folder handles plus small thumbnails in IndexedDB, so the library survives a restart and re-scans folders for new videos without re-adding them. In browsers without the File System Access API it falls back to normal file inputs for the current session. Nothing is uploaded; the page has no network code.

## Inside the desktop app

This folder is also the big form of the [Velo](../README.md) desktop app. `Velo.exe` shows `index.html?host=1` in an embedded WebView2 window (the page is mapped to `https://velo.local/`, with no network involved). In that mode only:

- a **Pill** chip appears on Home and in the player top bar, and `Ctrl+M` collapses back to the compact pill;
- fullscreen is handled by the native window (the **Fullscreen** chip, `F`, double-click or `Esc`), not by the browser Fullscreen API;
- the page sends `{type:'state', title, playing, pos, dur, muted, hasMedia, ready}` to the host so the pill can draw the video and show its timeline (on Home `hasMedia` is `false`);
- the pill drives the video through `{type:'cmd', name:'toggle'|'play'|'pause'|'seek'|'seekBy', ...}`, and `{type:'collapse'}` folds the window back into the pill.

The bridge only exists when `window.chrome.webview` is present, so the standalone player in a normal browser is unchanged and never shows the **Pill** chip. While folded, the window is minimized and the video keeps playing.

## Use

| Action | How |
|---|---|
| Add videos / a folder | **Add videos** / **Add folder** on Home (or drop files and folders on Home) |
| Play from the library | Click a video card |
| Back to Home | Back arrow chip at the top left of the player, `Esc` (standalone) |
| Play / pause | Round glass button, click the video, `Space` or `K` |
| Seek | Drag the line in the pill, or `←` / `→` (±5 s, `Shift` ±10 s) |
| Start / end | `Home` / `End` |
| Open a local video from the player | **Open video** at top right, `O`, or drop a video file anywhere |
| Fullscreen | **Fullscreen** chip, `F`, or double-click the video |
| Volume / mute | `↑` / `↓`, `M` |
| Hide controls | They fade out by themselves while playing; move the mouse to bring them back |

Opened files stay on your machine — no network code, no uploads.

## The glass

`app.js` ships a small GLSL fragment shader that reproduces the desktop pill's glass in the browser:

- the pill is a rounded-box SDF and the play button a circle SDF;
- each frame the video frame is uploaded as a texture and sampled with a lens-shaped offset near the rim (`-n · lens(t)`), split into red/green/blue with slightly different refraction for a prism edge;
- a small disk blur softens the background behind the controls;
- a white hairline rim, inner glow, top sheen and a faint iridescent film follow the pointer's light direction;
- a soft shadow sits under both pieces;
- clicking play sends a ripple through the glass.

The palette stays neutral clear glass like the **Glass** style of the desktop pill, with a light neutral dim so the white timestamps stay readable on bright video.

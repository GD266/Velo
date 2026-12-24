# Velo — AGENTS.md

Tiny glass music player for Windows. C++20 desktop app (`src/`) + an HTML/JS/CSS web player (`player/`) hosted in WebView2. Windows-only.

## Build

There is no solution/project file, no CI, no tests, no lint, no formatter. The build is `build.bat` and it sets up its own toolchain via `vswhere.exe` + `vcvars64.bat`.

Prerequisites: Visual Studio 2022 or its free Build Tools, with the C++ workload and a Windows 11 SDK (provides `cl`, `fxc`, `rc`, and the C++/WinRT headers).

```
build.bat
```

What it does, in this order:
1. `fxc` compiles `src/glass.hlsl` → `build/obj/glass_vs.h` and `build/obj/glass_ps.h` (entry points `vs`/`ps`, `vs_5_0`/`ps_5_0`). `pill.cpp` `#include`s these generated headers, so the shader step must run before the compile step — `build.bat` handles the order.
2. `rc` compiles `src/pill.rc` → `build/obj/pill.res`.
3. `cl /std:c++20 /O2 /MT /EHsc /utf-8 /DUNICODE /D_UNICODE` compiles `src/pill.cpp src/player.cpp build/obj/pill.res`, with include paths `build\obj` and `sdk\webview2\include`, linking d3d11, dxgi, dcomp, dwmapi, d2d1, dwrite, windowscodecs, and shell libs → `build\Velo.exe`.
4. Copies `sdk\webview2\x64\WebView2Loader.dll` and the whole `player/` folder into `build/`.

Run/copy from `build/`: `Velo.exe`, `WebView2Loader.dll`, and `build/player/` must stay together. `build/`, `*.ini`, `shot.png`, and `trace.txt` are gitignored.

## Source layout / entrypoints

- `src/pill.cpp` — `wWinMain`. Compact pill: borderless window, DX11 desktop capture via output duplication, audio loopback (Spotifast process or speakers mix), Windows Media Control sessions, glass render loop, `Ctrl+M` hotkey.
- `src/player.cpp` — big player window: WebView2 environment/controller, `window.chrome.webview` bridge to the pill, `Velo.ini` placement, `%LOCALAPPDATA%\Velo\WebView2` profile.
- `src/player.h` — shared contract: `PlaybackSnapshot` plus `playerOpen/playerCollapse/playerSendCommand/playerSeekTo/playerSnapshot/...`.
- `src/glass.hlsl` — the pixel/vertex shader source; compiled into headers at build time, not edited as `.h`.
- `src/pill.rc` + `src/pill.ico` — version info and icon (CRLF line endings per `.gitattributes`).

## Running

Keep `Velo.exe`, `WebView2Loader.dll`, and `player/` together. The big player needs the Microsoft Edge WebView2 Runtime (ships with Windows 11; may need installing on Windows 10). Minimum Windows 10 version 2004 (`SetWindowDisplayAffinity` requirement).

CLI flags on `Velo.exe`:
- `--hidden` — start invisible, wait for `Ctrl+M`.
- `--player` — open straight as the big player (or focus an existing one).
- `--shot` — save `shot.png` beside the exe (pill only, excludes itself from capture).
- `--trace N` — write `N` hundredths of a second of audio to `trace.txt` beside the exe.
- `--demo a.png|b.png` — demo mode cycling covers with synthesized audio; films itself to `film\%04d.png`.
- `--quit` — tell a running instance to quit.

The app writes `Velo.ini` beside the exe (pill position/scale/style, player position/maximized). WebView2 keeps its local cache under `%LOCALAPPDATA%\Velo\WebView2`; the library's handles/thumbnails live there too.

## Web player (`player/`)

`player/` also runs standalone in a browser:
```
cd player
python serve.py          # http://127.0.0.1:8765/ by default
python serve.py --port 8765 --no-open
```
Serving over localhost (not `file://`) matters: it lets the WebGL glass shader read video frames and seek via HTTP Range. Disk-opened `index.html` still works but falls back to CSS backdrop glass.

Inside the app the page loads as `https://velo.local/index.html` (virtual host mapped to the `player/` folder, no network) or `file://`. The pill↔player bridge is JSON via `window.chrome.webview` and exists only in WebView2 host mode — a standalone browser never shows the **Pill** chip. Page → host: `{type:'state', title, playing, pos, dur, muted, hasMedia, ready}`, `collapse`, `fullscreen`. Host → page: `{type:'cmd', name:'toggle|play|pause|seek|seekBy'}`.

## Conventions / gotchas

- Do not read `.png` or other image files; stick to code and text files only.
- C++20, `/MT` static CRT, Unicode (`/DUNICODE /D_UNICODE`), `/utf-8`.
- UI language follows the system language (English / Russian); `say(en, ru)` helper everywhere.
- `.bat` and `.rc` files use CRLF (`.gitattributes`); everything else is `text=auto`.
- No network code anywhere. Audio is measured and dropped, not stored.
- `player.cpp` loads `WebView2Loader.dll` from the exe directory first, then the system path — keep the loader beside `Velo.exe`.
- `findPlayerDir()` looks for `player\index.html` next to the exe, one level up, or the cwd — keep `player/` beside the exe when running from `build/`.
- Verification = build then run. There is no test suite to run; `--demo` and `--trace` are the built-in exercise/demo modes.

## Frontend design system (`player/`)

The web player is a single-material glass interface. Do not add gradients, drop shadows, glossy buttons, or generic "modern" UI patterns. Every control is drawn by the WebGL liquid-glass shader (`app.js` `FRAG_SRC`) over the video frame; CSS only handles layout, typography, and the `no-gl` fallback.

**Tokens** (`styles.css :root`):
- Surfaces: `--surface` (#05060a), `--surface-2`, `--surface-3` — dark, slightly warm, never flat black.
- Ink: `--ink` (#fff), `--ink-soft`, `--ink-muted`, `--ink-faint` — text hierarchy.
- Accent: `--accent` (#7aa2ff) — single deliberate blue, used only for active/selected state. Never neon.
- Glass borders: `--glass-border`, `--glass-border-strong`, `--glass-fill` — thin, low-contrast hairlines.
- Shadows: `--shadow-ambient`, `--shadow-deep` — ambient only, never colored.
- Motion: `--ease-out` (cubic-bezier .16,1,.3,1) for UI; `--ease-in-out` for on-screen movement; `--ease-spring` for springy press feedback. All transitions under 300ms except rare entrances.

**Component rules:**
- Buttons: `transform: scale(0.965)` on `:active` for instant press feedback. No `scale(0)` entry animations.
- Easing: `ease-out` for all UI interactions (starts fast, feels responsive). Never `ease-in` on UI.
- Touch targets: `--touch` (44px) minimum on every pressable control.
- Layout shift: thumbnails reserve their 16:9 box with `aspect-ratio` + `contain: content`; explicit dimensions everywhere; no content that jumps on load.
- Reduced motion: `@media (prefers-reduced-motion: reduce)` zeroes all durations.
- Hover states: gated behind `@media (hover: hover) and (pointer: fine)` so touch devices don't get stuck hover.

**Glass shader (`app.js` FRAG_SRC):**
- Thin refraction, subtle chromatic split (R/G/B offsets 0.85 / 1.0 / 1.08), 5-tap disk blur.
- Hairline rim highlight, inner glow, top sheen, faint iridescent film following the pointer light.
- Click ripple (`pulseWave`) from the play button center.
- Fades out when idle; CSS `no-gl` fallback uses `backdrop-filter: blur(20px)` with thin borders.

**Home/library (`home.css`):**
- Windows 11 Media Player-inspired UI: mica-like dark surfaces, 14px card corners, section headers with "See all" links, filter chips + sort dropdown in Videos view
- Sidebar with 4 top-level tabs: Library (jump back in hero, recently added, folder cards), Videos (all videos grid), Folders (folder tree), Playlists (empty state stub)
- Video cards: 16:9 reserved thumb with play hint on hover, duration badge, remove button on hover, card lift on hover
- Featured hero with continue-watching CTA and play button overlay
- Notch mini-player at bottom when library is open and video is playing
- No images except `logo.png` (brand mark) and `icon.png` (favicon); thumbnails are generated from video frames via canvas


## Auto-sync

Added folders are re-scanned every 60 seconds in the background (`refreshFolders` with `refresh: true`), so new videos dropped into an already-added folder appear in the library automatically — no re-add needed. Background scans are silent (no toasts).

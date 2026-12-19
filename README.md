<p align="center"><img src="docs/logo.png" width="180" alt="Velo"></p>
<h1 align="center">Velo</h1>
<p align="center"><b>English</b> · <a href="README.ru.md">Русский</a></p>

<p align="center"><img src="docs/demo.webp" width="628" alt="The pill gliding over a picture, a page of text and code, bending them at its edges and in its drops"></p>

Not a blurred panel and not a picture of glass: one pixel shader takes the live desktop under the window and refracts it, with a rim of colour. The compact pill is about 480 KB of C++ with no browser engine; its large form opens a Home page with a local video library and a web video player in a WebView2 window, which draws the same glass over the video.

## What it does

- **Real refraction.** Windows, video and text behind the pill lean at its edge and turn over inside the drops.
- **Takes the cover's colours.** The two strongest colours of the album art dye the glass, and spread from the cover as a wave when the song changes.
- **Dances.** Big drops follow the bass, middle ones the voice, small ones the treble. A kick sends a ripple from the cover and throws the drops as it passes. They also run from the pointer.
- **Readable anywhere.** Every word and button picks white or dark ink by what is behind it.
- **Plays along.** Previous, pause, next and seek, through Windows' own media controls.
- **Grows into a player.** Click the cover or press `Ctrl+M` and the pill opens to a Home page with a local video library. Add videos and folders, pick a card, and the video plays in a full player with its own glass timeline and play button. Fold it back into the pill and the video keeps playing while the pill drives it.

## Install

Keep `Velo.exe`, `WebView2Loader.dll` and the `player` folder together, then run `Velo.exe`. There is nothing to install. The file is not signed, so SmartScreen may ask first.

The large player uses the Microsoft Edge WebView2 Runtime, which is already part of Windows 11 and current Windows 10. If it is missing, the compact pill still works and the large player tells you what to install.

It needs Windows 10 version 2004 or newer. So far it has only been tried on one Windows 11 PC with an NVIDIA card, so reports from others are welcome.

## Use

| | |
|---|---|
| Drag an empty spot | move it; it remembers the place |
| Click the cover, or `Ctrl+M` | open the big video player; click the **Pill** chip, press `Ctrl+M` again or minimize the window to fold it back |
| Click the line | seek |
| Right click | always on top, style, reset size, open player, Open Spotifast, hide, quit |
| `Space`, `←`, `→`, `Esc` | pause, previous, next, hide, while the pill is active |

The compact pill follows whichever source is active. While the video plays — or was the last thing playing — its buttons drive the big player: pause, seek and step ±10 s all work even after the window is folded back into the pill. Otherwise it controls whatever player Windows lists in its media controls. [Spotifast](https://github.com/crmne/spotifast) gets more: `Ctrl+M` in its window, or **Open Spotifast** in the pill's right-click menu, swaps its big window and the pill. The shortcut is taken only while one of them is in use.

`Velo.exe --hidden` starts it out of sight, to wait for `Ctrl+M`. `Velo.exe --player` starts straight as the big player, or opens it in a copy that is already running. Both windows remember their place and size in `Velo.ini`.

The big player is a normal resizable window with a 680 × 420 minimum. It opens on a Home page with a video library: **Add videos**, **Add folder**, or drag and drop add local videos and folders, which show up as thumbnail cards. Click a card to play it; **Open video** or dropping a file on the player starts it right away. Files never leave your machine.

## Good to know

- **The compact pill is not in screenshots, recordings or streams.** Its window has to be left out of captures, or the glass would see itself. The big player is a normal window, so it appears in captures as expected. `Velo.exe --shot` saves a picture of the pill as `shot.png` beside the exe, together with the piece of desktop round it.
- Games in exclusive full screen do not let it look or show.
- Moving things behind it are one frame late.

## Privacy

It looks at your screen and listens to your player, so this matters:

- the picture of the desktop stays in video memory, and only the piece round the pill is drawn. It reaches the disk only when you ask for `--shot`;
- with Spotifast it hears that program alone while Spotifast plays; when the big player's video plays, the speakers' mix. The sound is measured and dropped;
- there is no network code. The big player page is loaded from the bundled `player` folder into the embedded WebView2, which keeps its local cache under `%LOCALAPPDATA%\Velo\WebView2`; the library's file and folder handles and small thumbnails live in that same local profile, and video files are never copied. The app writes `Velo.ini`, with the pill's and player's places on screen and where Spotifast is.

## Build

With Visual Studio 2022 or its free Build Tools (C++ and a Windows 11 SDK):

```
build.bat
```

The WebView2 SDK headers and loader are vendored in [`sdk/webview2`](sdk/webview2), so nothing extra needs downloading. The build leaves `Velo.exe`, `WebView2Loader.dll` and `player/` in `build/`; copy that folder to run or share it.

The look is all in [`src/glass.hlsl`](src/glass.hlsl); the pill's window, capture, ears and drops' physics are in [`src/pill.cpp`](src/pill.cpp); the big player's WebView2 window and bridge to the pill are in [`src/player.cpp`](src/player.cpp); the page it shows is in [`player/`](player/).

## License

[MIT](LICENSE) for Velo. Not affiliated with Spotify, Spotifast or Microsoft. The covers in the demo were drawn for it. The WebView2 SDK files in [`sdk/webview2`](sdk/webview2) carry their own terms (see `LICENSE.txt` and `NOTICE.txt` there).

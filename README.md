<p align="center"><img src="docs/icon.png" width="96" alt=""></p>
<h1 align="center">Liquid Pill</h1>
<p align="center">A tiny music player for Windows made of glass that really bends what is behind it.</p>
<p align="center"><b>English</b> · <a href="README.ru.md">Русский</a></p>

<p align="center"><img src="docs/demo.webp" width="628" alt="The pill gliding over a picture, a page of text and code, bending them at its edges and in its drops"></p>

Not a blurred panel and not a picture of glass: one pixel shader takes the live desktop under the window and refracts it, with a rim of colour, in about 400 KB of C++ and no browser engine.

## What it does

- **Real refraction.** Windows, video and text behind the pill lean at its edge and turn over inside the drops.
- **Takes the cover's colours.** The two strongest colours of the album art dye the glass, and spread from the cover as a wave when the song changes.
- **Dances.** Big drops follow the bass, middle ones the voice, small ones the treble. A kick sends a ripple from the cover and throws the drops as it passes. They also run from the pointer.
- **Readable anywhere.** Every word and button picks white or dark ink by what is behind it.
- **Plays along.** Previous, pause, next and seek, through Windows' own media controls.

## Install

Download `LiquidPill.exe` from [Releases](../../releases) and run it. There is nothing to install. The file is not signed, so SmartScreen may ask first.

It needs Windows 10 version 2004 or newer. So far it has only been tried on one Windows 11 PC with an NVIDIA card, so reports from others are welcome.

## Use

| | |
|---|---|
| Drag an empty spot | move it; it remembers the place |
| Click the line | seek |
| Right click | always on top, hide, quit |
| `Space`, `←`, `→`, `Esc` | pause, previous, next, hide, while the pill is active |
| `Ctrl+M` | swap with [Spotifast](https://github.com/crmne/spotifast)'s big window |

It controls whatever player Windows lists in its media controls. Spotifast gets more: `Ctrl+M` in its window, or a click on the cover, swaps the big window and the pill. The shortcut is taken only while one of the two is in use.

`LiquidPill.exe --hidden` starts it out of sight, to wait for `Ctrl+M`.

## Good to know

- **It is not in screenshots, recordings or streams.** The window has to be left out of captures, or the glass would see itself. `LiquidPill.exe --shot` saves a picture of it as `shot.png`, together with the piece of desktop round it.
- Games in exclusive full screen do not let it look or show.
- Moving things behind it are one frame late.

## Privacy

It looks at your screen and listens to your player, so this matters:

- the picture of the desktop stays in video memory, and only the piece round the pill is drawn. It reaches the disk only when you ask for `--shot`;
- with Spotifast it hears that program alone; with another player, the speakers' mix. The sound is measured and dropped;
- there is no network code. The only file it writes by itself is `LiquidPill.ini`, with its place on the screen and where Spotifast is.

## Build

With Visual Studio 2022 or its free Build Tools (C++ and a Windows 11 SDK):

```
build.bat
```

The look is all in [`src/glass.hlsl`](src/glass.hlsl); the window, the capture, the ears and the drops' physics are in [`src/pill.cpp`](src/pill.cpp).

## License

[MIT](LICENSE). Not affiliated with Spotify, Spotifast or Microsoft. The covers in the demo were drawn for it.

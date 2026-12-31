<p align="center">
  <img src="build/icon.png" width="128" alt="anycut logo" />
</p>

<h1 align="center">anycut</h1>

<p align="center">
  A free, open-source desktop video editor inspired by CapCut.<br />
  No account, no watermark, no subscription. Everything runs on your computer.
</p>

<p align="center">
  <a href="https://github.com/Kngq/anycut/releases/latest"><b>Download the latest release</b></a>
</p>

> [!NOTE]
> **anycut is in beta.** Many features are still being built, and you may run into rough edges. Feedback, bug reports and contributions are all very welcome: [open an issue](https://github.com/Kngq/anycut/issues) or send a pull request.

![anycut editor](docs/screenshot.jpg)

## Download

| Platform | Installer |
| --- | --- |
| macOS (Apple Silicon: M1 and later) | [anycut-mac-arm64.dmg](https://github.com/Kngq/anycut/releases/latest/download/anycut-mac-arm64.dmg) |
| macOS (Intel) | [anycut-mac-x64.dmg](https://github.com/Kngq/anycut/releases/latest/download/anycut-mac-x64.dmg) |
| Windows 10/11 (64-bit) | [anycut-windows-setup.exe](https://github.com/Kngq/anycut/releases/latest/download/anycut-windows-setup.exe) |
| Linux (x86-64) | [anycut-linux-x86_64.AppImage](https://github.com/Kngq/anycut/releases/latest/download/anycut-linux-x86_64.AppImage) |

### First launch

The builds aren't signed with a paid Apple or Microsoft certificate yet, so your OS will ask once before opening anycut.

- **macOS:** open the `.dmg` and drag **anycut** into **Applications**. The first time, right-click anycut → **Open** → **Open**. On macOS 15 and later, if there's no Open button: try to open it once, then go to **System Settings → Privacy & Security** and click **Open Anyway**. If macOS says the app "is damaged", run this once in Terminal:
  ```sh
  xattr -cr /Applications/anycut.app
  ```
- **Windows:** run the installer. If SmartScreen shows "Windows protected your PC", click **More info → Run anyway**. anycut installs for your user and adds a Start menu entry.
- **Linux:** make the AppImage executable and run it:
  ```sh
  chmod +x anycut-linux-x86_64.AppImage && ./anycut-linux-x86_64.AppImage
  ```
  Some distros need `libfuse2` for AppImages (`sudo apt install libfuse2`).

### Tip: iPhone videos

iPhones record in HEVC, often in HDR (Dolby Vision). Converting those clips to H.264 first gives better colour and quality in anycut. On a Mac you can do it in Finder:

1. Select the video(s) in Finder, right-click → **Encode Selected Video Files**.
2. Pick an **H.264** setting (not HEVC or Apple ProRes) at the clip's resolution, e.g. 1080p or 4K.
3. Click **Continue**. Finder saves the converted copy next to the original; import that copy into anycut.

## Features

- **Timeline editing:** multi-track video, audio and text; split, trim, copy/paste, group, compound clips, undo/redo.
- **Muffled sound:** one click makes a clip's music sound like it's coming through a wall, with a strength slider.
- **Sound:** voiceover recording, noise reduction, even loudness, and beat markers.
- **Speed:** constant speed, speed curves with presets (Montage, Hero, Bullet, Jump cut, Flash in/out), reverse, freeze frame, and an option to change the audio pitch with the speed.
- **Look:** more than 50 colour filters with an intensity slider, Adjust (colour, light, HSL, curves, imported LUTs), effects (blur, shake, zoom, zoom blur, vignette, grain and more) on one clip or as a layer over several, transitions, split screen, green screen, masks, blend modes, crop, rotate, flip, and stretch in width or height.
- **Motion:** In / Out / Combo animations (zoom, slide, pop, shake, pulse…), keyframes you edit on the preview and timeline, motion tracking for text and pictures, stabilizing, and optical-flow motion blur.
- **Text and captions:** styled text, plus automatic captions transcribed on your machine (Whisper), and subtitle files in and out (.srt, .vtt).
- **Click a subject (macOS 15+):** hover to see what would be picked, then click it or draw around it to keep or remove just that person, object, face or hand. It is followed through the whole clip, on your Mac.
- **Background removal (early preview):** on-device person/subject cut-out. No uploads. The automatic masking is at a very early stage: it's slow on long clips and the edges aren't always clean yet.
- **Media handling:** HDR footage is tone-mapped to SDR; preview proxies for heavy codecs (ProRes etc.); missing-media relinking; content-keyed cache you can clean from the app.
- **Export:** H.264 or H.265 video, or the sound alone, rendered by ffmpeg at the resolution, frame rate and quality you choose.

The ML models used by captions and background removal are downloaded the first time you use those features and then work offline.

## Build from source

Requires [Node.js](https://nodejs.org) 22 or later.

```sh
git clone https://github.com/Kngq/anycut.git
cd anycut
npm install
npm run dev        # run the editor with hot reload
npm run dist       # build an installer for your OS into release/
```

Other scripts:

```sh
npm test                 # unit tests (vitest)
npm run test:export      # every export test, through the real ffmpeg
npx tsc -p tsconfig.json --noEmit   # typecheck
```

## Publishing a release

Releases are built by GitHub Actions (`.github/workflows/release.yml`) on macOS, Windows and Linux, and attached to a GitHub Release with the file names above, so the download links always point at the newest version.

```sh
npm version patch      # bumps the version and creates a tag such as v0.1.1
git push --follow-tags # the tag starts the release build
```

You can also start it from the repository's **Actions** tab → **Release** → **Run workflow**.

## Project layout

| Path | What's there |
| --- | --- |
| `electron/main/` | Electron main process: media probing, proxies, thumbnails, export, captions, background removal, cache |
| `electron/preload/` | The `window.api` bridge between the editor and the main process |
| `src/renderer/` | The editor UI (React): timeline, preview, inspector, panels |
| `src/shared/` | Logic shared by preview and export: the project model, ffmpeg filter graph, effects, filters, animations, speed curves |
| `scripts/` | Export smoke tests and the dev driver used for automated UI testing |

## Notes

anycut is an independent project. It is not affiliated with, endorsed by, or connected to CapCut or ByteDance, and it ships no CapCut images, fonts, sounds or models. Most of its filters, effects and animations were written for anycut, many with CapCut's look as the reference. Some parts follow CapCut's own code or values closely: the Adjust panel's colour maths (`src/shared/adjust.ts`), the camera shake (`src/shared/types.ts`), the caption timing and caption templates (`src/shared/captions.ts`, `src/shared/captionTemplates.ts`, `src/renderer/textRender.ts`), the Font Cycle and Font Switch text animations (`src/shared/textAnimations.ts`), some animation curves (`src/shared/animations.ts`) and motion tracking's lost-target rule (`src/shared/tracking.ts`).

## Contributing

Bug reports, feature ideas and pull requests are appreciated. For anything bigger than a small fix, opening an issue first to talk it through is the easiest way to get it merged.

## License

anycut is released under the [MIT License](LICENSE). It bundles third-party software (FFmpeg, Electron, ONNX Runtime, ML models and fonts) under their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

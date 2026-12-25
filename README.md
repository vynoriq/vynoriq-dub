# <img src="media/icon.png" width="56" height="56" align="top" alt="Vynoriq Dub icon"> Vynoriq Dub

> 🌐 **More free tools and Windows software at [vynoriq.com](https://vynoriq.com)**: [Free tools](https://vynoriq.com/tools/) · [Toolbox](https://vynoriq.com/tools/all/) · [Software](https://vynoriq.com/software/)

## In short

- **What it does:** A Windows app that dubs a video or audio file into another language, line by line, with AI voices.
- **Why use it:** Reach viewers in other languages without hiring voice actors or paying per-minute dubbing fees. Free, on your own PC.
- **Price:** Free. More free tools and software at [vynoriq.com](https://vynoriq.com).


**A free Windows app that dubs a video or audio file into another language, line by line. It listens, translates each line, speaks it in a new voice and puts it at the original speaker's time.**

[![MIT licence](https://img.shields.io/badge/licence-MIT-2f7d32)](LICENSE)
[![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078d4)](https://github.com/vynoriq/vynoriq-dub/releases)
[![Latest release](https://img.shields.io/github/v/release/vynoriq/vynoriq-dub?label=release)](https://github.com/vynoriq/vynoriq-dub/releases)
[![No account](https://img.shields.io/badge/account-not%20needed-555)](#faq)

**[⬇ Download for Windows](https://github.com/vynoriq/vynoriq-dub/releases/latest)** · [Website](https://vynoriq.com/dub/) · [Build from source](#build-from-source) · [Licences](#licences)

![Vynoriq Dub with a sample video ready to translate](media/new-dub.webp)

## What it does

| | |
| --- | --- |
| Input | A video or an audio file |
| Languages | Dubs into 27 languages. The app itself is in English, Hindi and Urdu |
| Speakers | Tells speakers apart and gives each one a voice: 6 ready voices, or automatic |
| Output | Dubbed video (MP4, H.264, plays on phones and WhatsApp) or M4A for audio files, the voice track (WAV), subtitles (SRT) and a line-by-line timing report |
| Original sound | Stays underneath, quieter. Option to keep it as a second audio track |
| Stop and Resume | Finished steps are kept |
| Price | Free. No paid version, no account, no watermark |

| | |
| :---: | :---: |
| ![Dubbing in progress](media/progress.webp) | ![Finished dub with timing report](media/result.webp) |
| **Each step on screen** while it works. | **The result** with subtitles and a timing report. |

*Screens show a NASA video (public domain).*

## Start

1. Download `Vynoriq-Dub-Setup-1.0.0.exe` from [Releases](https://github.com/vynoriq/vynoriq-dub/releases/latest) and run it.
2. Paste your own Google Gemini API key in Settings (free from Google AI Studio; Google sets its own daily limits).
3. Choose a file and a language, then press **Start dubbing**.

**Needs:** Windows 10 or 11 (64-bit), about 600 MB of free space, internet, and your own Gemini key. No graphics card is needed for the standard mode. Tested on Windows 11.

The installer is not code signed yet, so Windows may say "Unknown publisher". The SHA-256 is on the release page.

## Privacy

- In the standard mode the **sound** of your file (not the picture), the text and the translated lines go to Google, with your own key. With a free key, Google may use what is sent to improve its products, so do not dub private recordings with it.
- Your files, text and key are never sent to Vynoriq. The key is stored encrypted on your PC.
- The app asks vynoriq.com only for the latest version number. You can switch this off in Settings. Updates install only when you click.

## Limits

- Time depends on how busy Gemini is. In our tests a 40-second video took about 6 to 10 minutes and a 3-minute video about 17 to 21 minutes.
- Timing is good on clear speech and less exact when music plays under the voice. Some lines can run a little early or late.
- Long sentences are shortened to fit, so a few lines can lose a little meaning.
- AI can mistranslate, or mix up who is speaking. Watch the result before you publish it.
- No lip-sync.

## FAQ

**Is it really free?** Yes. No trial, no watermark, no account. You use your own Google Gemini key.

**Does my video leave my PC?** The picture stays on your PC. In the standard mode the sound goes to Google so it can listen.

**Why did it stop before the end?** Usually the daily limit of a free Gemini key. Press Resume later; finished steps are kept.

## Build from source

```
cd app
npm install
npm run build
npx electron .
```

`npm run dist` makes the NSIS installer in `app/release`. Before that, put the FFmpeg shared build (LGPL) in `app/vendor/ffmpeg`: the release we use is [BtbN FFmpeg-Builds autobuild-2026-12-07-13-42](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-12-07-13-42), with `ffmpeg.exe`, `ffprobe.exe` and the DLLs from its `bin` folder. The optional Python engine is in `engine/`.

## Licences

The app code is MIT. It ships these open-source parts, each under its own licence (texts in [app/licences](app/licences)):

- **FFmpeg** n9.1-12-g79619c55e3, LGPL 3.0, shared build by BtbN, not modified. Source: [FFmpeg 79619c55e3](https://github.com/FFmpeg/FFmpeg/tree/79619c55e3), build scripts: [BtbN autobuild-2026-12-07-13-42](https://github.com/BtbN/FFmpeg-Builds/tree/autobuild-2026-12-07-13-42). Copies are also on [vynoriq.com/dub](https://vynoriq.com/dub/#licences).
- **Electron and Chromium**, their own licences, installed next to the app.
- **Inter** font, SIL Open Font License 1.1.
- Only with the optional downloads in Settings: Python, PyTorch, faster-whisper, Demucs, SpeechBrain, VoxCPM and a GPL FFmpeg build, each from its own maker under its own licence.

Google Gemini is an online service by Google, used with your own key under Google's terms. Vynoriq Dub is not made or approved by Google.

## Other free Vynoriq apps

| App | What it does |
| --- | --- |
| [Vynoriq Enhance](https://github.com/vynoriq/vynoriq-enhance) | Offline AI video upscaler to 4K |
| [ShowMe](https://github.com/vynoriq/showme) | Learn a Windows program step by step |
| [Vynoriq Wave](https://github.com/vynoriq/vynoriq-wave) | Voice cleaner |

## More from Vynoriq

🌐 **Visit [vynoriq.com](https://vynoriq.com)** for more free tools and software, all free to start and with no sign-up:

- **[Free browser tools](https://vynoriq.com/tools/)**: PDF, images, video, Urdu, construction calculators. Everything runs in your browser and nothing is uploaded.
- **[Toolbox](https://vynoriq.com/tools/all/)**: hundreds of small tools in one place.
- **[Windows software](https://vynoriq.com/software/)**: Planner Pro, Commercial, DocControl, ShowMe, Dub, Enhance and more.

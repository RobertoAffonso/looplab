# LoopLab — guitar practice looper (PWA)

Load an MP3 (or any audio file) or a YouTube link, loop a section, slow it down, and find its tempo.

## Run locally

```bash
python -m http.server 5173
```

Open http://localhost:5173. A service worker needs `localhost` or HTTPS, so opening `index.html` directly won't make it installable.
To install it on a phone, host the folder on any static HTTPS host (GitHub Pages, Netlify, Cloudflare Pages…).

## Features

- **Audio files**: waveform timeline, drag to create a loop, drag A/B handles, scroll to zoom.
- **YouTube**: paste a link (supports `youtu.be`, `watch?v=`, `shorts/`, `&t=`), loop by A/B.
- **Speed**: 0–100% in 0.25% steps; pitch is preserved for files.
  - Files: browsers can't play slower than 6.25%.
  - YouTube: rounds to its own supported speeds (5% steps, 25% minimum).
- **Tempo**: automatic BPM detection on files (whole track or just the loop), tap tempo, ½/×2,
  shows the BPM you're hearing at the current speed, and "practice at N BPM" sets the speed for you.
- **Speed trainer**: starts slow and increases the speed every N loops up to a target.
- **Lead-in pause** before each repeat, **saved loops** per track, and a remembered last loop.
- Works offline for local files once installed.

## Files

- `index.html`, `styles.css`: UI
- `app.js`: playback engines (file and YouTube), timeline, loop, speed, tempo, trainer, shortcuts
- `bpm.js`: tempo detection (onset envelope, then autocorrelation, then harmonic comb)
- `sw.js`, `manifest.webmanifest`, `icons/`: PWA. Bump `CACHE` in `sw.js` when you ship changes.

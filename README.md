# ClearFrame AI

ClearFrame AI is a static, browser-only image and fixed-logo removal application. Media is processed locally with OpenCV.js and FFmpeg.wasm; no file uploads or backend are required.

The quality engine combines Navier-Stokes/Telea inpainting with local texture
patch selection and short-range temporal stabilization for videos. The engine
is traditional, local computer vision rather than a cloud model or a
trained neural restoration model.

## Requirements

- Node.js 22.12 or newer
- A modern browser with Web Workers, WebAssembly, Canvas and OffscreenCanvas support

## Install and run

```powershell
npm install
npm run dev
```

Open `http://127.0.0.1:5173`.

To create and preview a production build:

```powershell
npm run build
npm run preview
```

## Configuration

Copy `.env.example` to `.env.local` and adjust the public site URL or limits.

- `VITE_SITE_URL`: canonical site URL and sitemap host
- `VITE_IMAGE_MAX_MB`: image file-size limit
- `VITE_VIDEO_MAX_MB`: video file-size limit
- `VITE_VIDEO_MAX_SECONDS`: maximum clip duration
- `VITE_ADS_ENABLED`: reserved ad UI, disabled by default

Ad scripts are not included.

## Tests

```powershell
npm test
npm run test:browser
npm run test:image-engine
npm run test:video-engine
npm run build
```

The unit suite uses Node's test runner. Browser and engine tests use Playwright and require a local build/browser installation.

## Supported media

- Images: JPG, JPEG, PNG and WebP (Fast and Quality processing modes)
- Videos: browser-compatible MP4, MOV and WebM inputs
- Image export: JPG, PNG and WebP
- Video export: H.264 MP4 for even dimensions (broadest browser compatibility), or VP8 WebM when width or height is odd

Video processing is re-encoding, not lossless editing. MP4 exports use `faststart` for immediate progressive playback. Audio, codec support and provenance behavior vary by browser and source file.

## Privacy

ClearFrame AI does not upload, persist or transmit user media. Processing is performed in workers, temporary object URLs are revoked, and worker heaps are discarded after each operation. Versioned engine assets (`opencv.js` and `ffmpeg-core.wasm`) are cached locally via the Cache API for faster repeat visits and automatically replaced when dependencies update.

Users must own media or have permission to edit visible marks. Editing may change metadata and provenance credentials.

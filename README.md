# spotfake-inspect

> Zero-dependency Node.js CLI & ESM library for inspecting AI generation prompts, ComfyUI workflows, EXIF/XMP camera metadata, and C2PA Content Credentials markers — 100% offline.

Built for OSINT analysts, trust & safety teams, journalists, and developers who need fast, scriptable, privacy-safe binary image inspection without native bindings or heavy dependency trees.

## Features

- **Zero runtime dependencies** — pure JavaScript using only Node.js built-ins (`node:fs/promises`, `node:zlib`, `node:path`). Requires Node.js `>= 18`.
- **Format & Dimensions** — detects **PNG**, **JPEG**, and **WebP** (`VP8`, `VP8L`, `VP8X`) directly from binary headers.
- **PNG AI Prompt & Workflow Extraction** — parses `tEXt`, `iTXt`, and zlib-compressed `zTXt` chunks for:
  - **AUTOMATIC1111 / Forge / SD.Next** (`parameters`: prompt, negative prompt, steps, sampler, CFG, seed, model, LoRA tags)
  - **ComfyUI** (`prompt` & `workflow` JSON graphs: positive/negative prompts, node count, checkpoint/UNET models, LoRAs, sampler settings)
  - **NovelAI** (`Software`, `Comment` JSON, `Description`)
  - **InvokeAI** (`invokeai_metadata`, `sd-metadata`, `Dream`)
  - **Midjourney** (`Description` / `Author` job metadata)
- **JPEG / WebP / PNG EXIF & XMP Inspection** — pure-JS TIFF/IFD parser (little-endian `II` and big-endian `MM`) + XMP/COM reader:
  - Camera `Make`, `Model`, `Software`, `DateTimeOriginal`, `LensModel`, exposure, aperture, ISO, focal length
  - **Privacy-safe GPS detection** — flags GPS presence (`redacted: true`) by default without leaking raw coordinates unless `--include-gps` / `{ includeRawGps: true }` is explicitly enabled
  - XMP `xmp:CreatorTool`, `photoshop:Credit`, and IPTC `DigitalSourceType` (`trainedAlgorithmicMedia`, etc.)
- **C2PA / Content Credentials Marker Detection** — detects JUMBF (`jumb`, `jumd`, `c2pa`, `c2ma`, `c2cl`, `c2cs`, `c2as`, and UUID `urn:uuid:d8fec3d6-1b0e-483c-9297-582887ec4b22`) inside PNG `caBX`, JPEG `APP11`, and WebP chunks, extracting JUMBF labels and generator hints.

---

## Installation

Run directly from GitHub with `npx` (no install needed):

```bash
npx github:chenguangwei/spotfake-inspect image.png
```

Or clone and run locally (Node.js `>= 18`, zero dependencies to install):

```bash
git clone https://github.com/chenguangwei/spotfake-inspect.git
cd spotfake-inspect
node bin/cli.mjs path/to/image.png
```

---

## CLI Usage

```bash
# Inspect a single file (human-readable summary)
spotfake-inspect photo.png

# Inspect multiple files and export structured JSON
spotfake-inspect --json render.png signed.jpg

# Batch-triage a folder to CSV for spreadsheets or OSINT pipelines
spotfake-inspect --csv ./evidence/*.jpg ./evidence/*.png > audit.csv

# Compact one-line-per-file mode (great for shell scripts & grep)
spotfake-inspect --quiet ./samples/*

# Opt in to printing raw decimal GPS coordinates (redacted by default)
spotfake-inspect --include-gps street-photo.jpg
```

### Options

| Flag | Description |
| --- | --- |
| `--json` | Output structured JSON (single object for 1 file, array for multiple files) |
| `--csv` | Output RFC 4180 CSV summary table |
| `-q, --quiet` | Compact tab-separated one-line summary (or minified JSON when combined with `--json`) |
| `--include-gps` | Include raw decimal GPS coordinates (redacted by default for privacy) |
| `-v, --version` | Print version number |
| `-h, --help` | Print CLI help |

---

## Sample Output

### Human-Readable Output

```text
=== prompt-a1111-sample.png ===
  Format:      PNG (320 × 180, 91.1 KB)
  AI Metadata: DETECTED (AUTOMATIC1111 / Stable Diffusion)
  Prompt:      editorial street portrait at golden hour, shallow depth of field, natural skin texture, warm rim light, 85mm lens f/1.8 <lora:cinematic_lighting:0.75>…
  Negative:    blurry, plastic skin, extra fingers, lowres, watermark, oversaturated
  Settings:    Model=juggernautXL_v9Rdphoto2, Steps=28, Sampler=DPM++ 2M, CFG=6.5, Seed=482910431
  Browser UI:  Inspect full prompts & node graphs locally -> https://spotfakeai.com/prompt-viewer
  C2PA:        Not found
  EXIF:        Present (minimal header — no camera make, model, or timestamp)

=== signed-bowls.jpg ===
  Format:      JPEG (768 × 1376, 689.5 KB)
  AI Metadata: None detected
  C2PA:        PRESENT (jpeg:APP11, 5.9 KB, 1 segment)
  C2PA Tags:   jumb, jumd, c2pa, c2ma, c2cl, c2cs, c2as
  JUMBF Labels: c2pa, urn:c2pa:37398050-96dc-f0ab-637a-4266204825f5, c2pa.signature, c2pa.claim.v2, c2pa.assertions, c2pa.hash.data
  Verify C2PA: Full cryptographic signature check in browser -> https://spotfakeai.com/c2pa-viewer
  EXIF:        Not found
```

### JSON Output (`--json`)

```json
{
  "file": {
    "name": "prompt-comfyui-sample.png",
    "path": "prompt-comfyui-sample.png",
    "sizeBytes": 115577
  },
  "format": "png",
  "dimensions": { "width": 320, "height": 180 },
  "aiMetadata": {
    "detected": true,
    "generators": ["ComfyUI"],
    "prompt": "luminous editorial illustration, warm architectural shadows",
    "negativePrompt": "blurry, flat lighting, muddy colors, text artifacts",
    "parameters": {
      "seed": "918273645",
      "steps": 24,
      "cfgScale": 1,
      "sampler": "euler",
      "scheduleType": "simple",
      "model": "flux1-dev-fp8.safetensors",
      "loras": ["painterly_editorial_flux.safetensors"]
    },
    "workflow": {
      "nodeCount": 8,
      "models": ["flux1-dev-fp8.safetensors"],
      "loras": ["painterly_editorial_flux.safetensors"]
    },
    "sources": ["png:tEXt:prompt", "png:tEXt:workflow"]
  },
  "c2pa": {
    "present": false,
    "verified": false,
    "verifyUrl": "https://spotfakeai.com/c2pa-viewer"
  }
}
```

---

## Programmatic ESM API

```js
import { inspectFile, inspectBuffer } from 'spotfake-inspect';

// Inspect a file on disk
const report = await inspectFile('./sample.png');
console.log(report.aiMetadata.generators);
console.log(report.aiMetadata.prompt);
console.log(report.c2pa.present);

// Or inspect an in-memory Buffer / Uint8Array (e.g. from fetch or an upload handler)
const bufReport = inspectBuffer(buffer, {
  fileName: 'upload.jpg',
  includeRawGps: false, // default: redacts GPS coordinates
});
```

Helper parsers `parseA1111Parameters(text)` and `parseComfyUIWorkflow(promptJson, workflowJson)` are also exported for standalone use.

---

## Browser-Based Deep Inspection Tools (Free & Privacy-First)

`spotfake-inspect` is designed for fast, zero-dependency structural triage in terminals and CI pipelines. When you need visual graph inspection, full cryptographic signature verification, or pixel-level forensic benchmarks in the browser (files stay local on your device):

- **AI Prompt & ComfyUI Graph Viewer**: Inspect full AUTOMATIC1111 parameters, LoRAs, and interactive ComfyUI node workflows at [spotfakeai.com/prompt-viewer](https://spotfakeai.com/prompt-viewer)
- **C2PA Content Credentials Verifier**: Run full local X.509 / COSE cryptographic signature validation and ingredient lineage checks at [spotfakeai.com/c2pa-viewer](https://spotfakeai.com/c2pa-viewer)
- **EXIF & Metadata Inspector**: Explore complete camera tags, XMP namespaces, and metadata stripping checks at [spotfakeai.com/exif-viewer](https://spotfakeai.com/exif-viewer)
- **AI Image Detector Benchmark**: Compare detection accuracy across real-world AI generators and social media re-compression at [spotfakeai.com/ai-image-detector-benchmark](https://spotfakeai.com/ai-image-detector-benchmark)

---

## Privacy & Security

- **100% offline**: Makes zero network requests and sends zero telemetry.
- **GPS privacy by default**: Detects whether EXIF GPS tags exist (`gps.present: true, gps.redacted: true`) without printing raw coordinates unless you explicitly pass `--include-gps` / `{ includeRawGps: true }`.
- **Safe binary bounds checking**: Gracefully handles truncated, malformed, or corrupted files and invalid zlib chunks without crashing.

## Development & Tests

```bash
npm test
# or
node --test test/inspector.test.mjs
```

## License

[MIT](./LICENSE) © 2026 [SpotFakeAI](https://spotfakeai.com)

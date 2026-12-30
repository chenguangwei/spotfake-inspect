#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { inspectFile, SPOTFAKE_TOOLS } from '../src/inspector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

function printHelp() {
  console.log(`spotfake-inspect v${pkg.version} — Zero-dependency AI & C2PA image metadata inspector

Usage:
  spotfake-inspect [options] <image> [image2 ...]

Options:
  --json           Output structured JSON (object for 1 file, array for multiple)
  --csv            Output RFC 4180 CSV summary table (great for batch OSINT/forensics)
  -q, --quiet      Compact output (one-line summary per file, or minified JSON)
  --include-gps    Include raw decimal GPS coordinates (redacted by default for privacy)
  -v, --version    Show version number
  -h, --help       Show this help message

Examples:
  spotfake-inspect photo.png
  spotfake-inspect --json render.png signed.jpg
  spotfake-inspect --csv ./samples/*.jpg ./samples/*.png > report.csv
  spotfake-inspect --quiet signed.jpg

Free local browser tools by SpotFakeAI:
  Prompt Viewer: ${SPOTFAKE_TOOLS.promptViewer}
  C2PA Verifier: ${SPOTFAKE_TOOLS.c2paViewer}
  EXIF Viewer:   ${SPOTFAKE_TOOLS.exifViewer}
  AI Benchmark:  ${SPOTFAKE_TOOLS.benchmark}`);
}

function parseArgs(argv) {
  const opts = {
    json: false,
    csv: false,
    quiet: false,
    includeRawGps: false,
    help: false,
    version: false,
    files: [],
  };

  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--csv') opts.csv = true;
    else if (arg === '--quiet' || arg === '-q') opts.quiet = true;
    else if (arg === '--include-gps') opts.includeRawGps = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--version' || arg === '-v') opts.version = true;
    else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.files.push(arg);
    }
  }
  return opts;
}

function csvEscape(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsv(results) {
  const headers = [
    'file',
    'format',
    'width',
    'height',
    'size_bytes',
    'ai_detected',
    'generators',
    'has_prompt',
    'c2pa_present',
    'c2pa_markers',
    'exif_present',
    'camera',
    'software',
    'date_time_original',
    'gps_present',
    'digital_source_type',
  ];

  const rows = [headers.join(',')];
  for (const r of results) {
    const camera = [r.exif.make, r.exif.model].filter(Boolean).join(' ').trim();
    const software = r.exif.software || r.xmp.creatorTool || r.xmp.software || '';
    const row = [
      r.file.path || r.file.name || '',
      r.format,
      r.dimensions.width ?? '',
      r.dimensions.height ?? '',
      r.file.sizeBytes,
      r.aiMetadata.detected,
      r.aiMetadata.generators.join('; '),
      Boolean(r.aiMetadata.prompt),
      r.c2pa.present,
      r.c2pa.markers.join('; '),
      r.exif.present,
      camera,
      software,
      r.exif.dateTimeOriginal || r.exif.dateTime || '',
      r.exif.gps.present,
      r.xmp.digitalSourceType || '',
    ];
    rows.push(row.map(csvEscape).join(','));
  }
  return rows.join('\n');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function truncate(str, maxLen = 140) {
  if (!str) return '';
  const singleLine = str.replace(/\s+/g, ' ').trim();
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen - 1)}…` : singleLine;
}

function formatQuietLine(r) {
  const dims = r.dimensions.width && r.dimensions.height
    ? `${r.dimensions.width}x${r.dimensions.height}`
    : 'unknown';
  const tags = [];
  if (r.aiMetadata.detected) {
    tags.push(`AI[${r.aiMetadata.generators.join(',')}]`);
  }
  if (r.c2pa.present) {
    tags.push(`C2PA[${r.c2pa.container}]`);
  }
  if (r.exif.present) {
    const cam = [r.exif.make, r.exif.model].filter(Boolean).join(' ');
    tags.push(cam ? `EXIF[${cam}]` : 'EXIF');
  }
  if (r.exif.gps.present) {
    tags.push(r.exif.gps.redacted ? 'GPS[redacted]' : `GPS[${r.exif.gps.latitude},${r.exif.gps.longitude}]`);
  }
  if (tags.length === 0) tags.push('NO_METADATA');
  return `${r.file.path || r.file.name}\t${r.format.toUpperCase()}\t${dims}\t${tags.join(' ')}`;
}

function formatPrettyReport(r) {
  const lines = [];
  const dims = r.dimensions.width && r.dimensions.height
    ? `${r.dimensions.width} × ${r.dimensions.height}`
    : 'unknown';

  lines.push(`=== ${r.file.name || r.file.path} ===`);
  lines.push(`  Format:      ${r.format.toUpperCase()} (${dims}, ${formatBytes(r.file.sizeBytes)})`);

  // AI Metadata section
  if (r.aiMetadata.detected) {
    lines.push(`  AI Metadata: DETECTED (${r.aiMetadata.generators.join(', ')})`);
    if (r.aiMetadata.prompt) {
      lines.push(`  Prompt:      ${truncate(r.aiMetadata.prompt, 160)}`);
    }
    if (r.aiMetadata.negativePrompt) {
      lines.push(`  Negative:    ${truncate(r.aiMetadata.negativePrompt, 120)}`);
    }
    const p = r.aiMetadata.parameters;
    const summaryParams = [
      p.model ? `Model=${p.model}` : null,
      p.steps !== undefined ? `Steps=${p.steps}` : null,
      p.sampler ? `Sampler=${p.sampler}` : null,
      p.cfgScale !== undefined ? `CFG=${p.cfgScale}` : null,
      p.seed !== undefined ? `Seed=${p.seed}` : null,
    ].filter(Boolean);
    if (summaryParams.length > 0) {
      lines.push(`  Settings:    ${summaryParams.join(', ')}`);
    }
    if (r.aiMetadata.workflow) {
      const wf = r.aiMetadata.workflow;
      lines.push(`  Workflow:    ${wf.nodeCount} nodes${wf.models.length ? `, models: ${wf.models.join(', ')}` : ''}`);
    }
    lines.push(`  Browser UI:  Inspect full prompts & node graphs locally -> ${SPOTFAKE_TOOLS.promptViewer}`);
  } else {
    lines.push('  AI Metadata: None detected');
  }

  // C2PA section
  if (r.c2pa.present) {
    lines.push(`  C2PA:        PRESENT (${r.c2pa.container}, ${formatBytes(r.c2pa.totalBytes)}, ${r.c2pa.segmentCount} segment${r.c2pa.segmentCount === 1 ? '' : 's'})`);
    lines.push(`  C2PA Tags:   ${r.c2pa.markers.join(', ')}`);
    if (r.c2pa.labels.length > 0) {
      lines.push(`  JUMBF Labels:${' '}${r.c2pa.labels.slice(0, 6).join(', ')}`);
    }
    if (r.c2pa.claimGeneratorHints.length > 0) {
      lines.push(`  C2PA Hints:  ${r.c2pa.claimGeneratorHints.join(', ')}`);
    }
    lines.push(`  Verify C2PA: Full cryptographic signature check in browser -> ${SPOTFAKE_TOOLS.c2paViewer}`);
  } else {
    lines.push('  C2PA:        Not found');
  }

  // EXIF & XMP section
  if (r.exif.present) {
    const cam = [r.exif.make, r.exif.model].filter(Boolean).join(' ');
    const meta = [
      cam || null,
      r.exif.software ? `Software=${r.exif.software}` : null,
      r.exif.dateTimeOriginal ? `Taken=${r.exif.dateTimeOriginal}` : r.exif.dateTime ? `Date=${r.exif.dateTime}` : null,
    ].filter(Boolean);
    lines.push(
      meta.length > 0
        ? `  EXIF:        ${meta.join(' | ')}`
        : '  EXIF:        Present (minimal header — no camera make, model, or timestamp)'
    );
    const optics = [
      r.exif.focalLength ? `${r.exif.focalLength}mm` : null,
      r.exif.fNumber ? `f/${r.exif.fNumber}` : null,
      r.exif.exposureTime || null,
      r.exif.iso ? `ISO ${r.exif.iso}` : null,
    ].filter(Boolean);
    if (optics.length > 0) {
      lines.push(`  Optics:      ${optics.join(' · ')}`);
    }
    if (r.exif.gps.present) {
      lines.push(
        r.exif.gps.redacted
          ? '  GPS:         Present (redacted — pass --include-gps to print coordinates)'
          : `  GPS:         ${r.exif.gps.latitude}, ${r.exif.gps.longitude}`
      );
    }
  } else {
    lines.push('  EXIF:        Not found');
  }

  if (r.xmp.present) {
    const xmpBits = [
      r.xmp.creatorTool ? `CreatorTool=${r.xmp.creatorTool}` : null,
      r.xmp.digitalSourceType ? `DigitalSourceType=${r.xmp.digitalSourceType}` : null,
      r.xmp.credit ? `Credit=${r.xmp.credit}` : null,
    ].filter(Boolean);
    if (xmpBits.length > 0) {
      lines.push(`  XMP:         ${xmpBits.join(' | ')}`);
    }
  }

  if (r.comments.length > 0) {
    lines.push(`  Comments:    ${truncate(r.comments.join(' | '), 120)}`);
  }

  return lines.join('\n');
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\nRun "spotfake-inspect --help" for usage.`);
    process.exit(1);
  }

  if (opts.version) {
    console.log(pkg.version);
    return;
  }

  if (opts.help || opts.files.length === 0) {
    printHelp();
    if (!opts.help && opts.files.length === 0) {
      process.exit(1);
    }
    return;
  }

  const results = [];
  let hadErrors = false;

  for (const filePath of opts.files) {
    try {
      const report = await inspectFile(filePath, { includeRawGps: opts.includeRawGps });
      results.push(report);
    } catch (err) {
      hadErrors = true;
      console.error(`Error inspecting "${filePath}": ${err.message}`);
    }
  }

  if (results.length === 0) {
    process.exit(1);
  }

  if (opts.json) {
    const payload = results.length === 1 ? results[0] : results;
    console.log(opts.quiet ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
  } else if (opts.csv) {
    console.log(formatCsv(results));
  } else if (opts.quiet) {
    for (const r of results) {
      console.log(formatQuietLine(r));
    }
  } else {
    console.log(results.map(formatPrettyReport).join('\n\n'));
  }

  if (hadErrors) {
    process.exit(1);
  }
}

main();

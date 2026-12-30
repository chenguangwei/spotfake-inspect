import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import {
  inspectBuffer,
  inspectFile,
  parseA1111Parameters,
  parseComfyUIWorkflow,
} from '../src/inspector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, '..', 'bin', 'cli.mjs');
const SAMPLES_DIR = resolve(__dirname, '..', '..', '..', 'public', 'assets', 'samples');

// ---------------------------------------------------------------------------
// Synthetic Binary Fixture Builders
// ---------------------------------------------------------------------------

function makePngChunk(type, dataBuf) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4); // CRC not validated by metadata reader
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function makePngIhdr(width, height) {
  const buf = Buffer.alloc(13);
  buf.writeUInt32BE(width, 0);
  buf.writeUInt32BE(height, 4);
  buf[8] = 8; // bit depth
  buf[9] = 2; // RGB
  return makePngChunk('IHDR', buf);
}

function makePngText(keyword, text) {
  return makePngChunk(
    'tEXt',
    Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0x00]), Buffer.from(text, 'utf8')])
  );
}

function makePngZtxt(keyword, text) {
  const compressed = deflateSync(Buffer.from(text, 'utf8'));
  return makePngChunk(
    'zTXt',
    Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0x00, 0x00]), compressed])
  );
}

function makePngItxt(keyword, text, compressed = false) {
  const payload = compressed ? deflateSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8');
  return makePngChunk(
    'iTXt',
    Buffer.concat([
      Buffer.from(keyword, 'latin1'),
      Buffer.from([0x00, compressed ? 1 : 0, 0x00, 0x00, 0x00]),
      payload,
    ])
  );
}

function makeJumbfBox(label, innerPayload = Buffer.alloc(0)) {
  const uuid = Buffer.from('d8fec3d61b0e483c9297582887ec4b22', 'hex');
  const labelBuf = Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0x00])]);
  const jumdBody = Buffer.concat([uuid, Buffer.from([0x03]), labelBuf]);
  const jumdHeader = Buffer.alloc(8);
  jumdHeader.writeUInt32BE(8 + jumdBody.length, 0);
  jumdHeader.write('jumd', 4, 'ascii');
  const jumd = Buffer.concat([jumdHeader, jumdBody]);

  const jumbContent = Buffer.concat([jumd, innerPayload]);
  const jumbHeader = Buffer.alloc(8);
  jumbHeader.writeUInt32BE(8 + jumbContent.length, 0);
  jumbHeader.write('jumb', 4, 'ascii');
  return Buffer.concat([jumbHeader, jumbContent]);
}

function buildSyntheticPng(width, height, extraChunks = []) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const iend = makePngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, makePngIhdr(width, height), ...extraChunks, iend]);
}

/**
 * Build a valid TIFF EXIF block (little-endian II or big-endian MM) with IFD0, ExifIFD, and GPSIFD.
 */
function buildSyntheticTiffExif({ littleEndian = true, includeGps = true } = {}) {
  const writeU16 = (b, v, o) => (littleEndian ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const writeU32 = (b, v, o) => (littleEndian ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));

  // Build IFD sections dynamically with exact offsets
  const chunks = [];
  let cursor = 8; // TIFF header is 8 bytes

  const header = Buffer.alloc(8);
  header.write(littleEndian ? 'II' : 'MM', 0, 'ascii');
  writeU16(header, 42, 2);
  writeU32(header, 8, 4); // IFD0 offset = 8
  chunks.push(header);

  function buildIfdBuffer(entries, baseOffset) {
    const dirSize = 2 + entries.length * 12 + 4;
    let dataCursor = baseOffset + dirSize;
    const dirBuf = Buffer.alloc(dirSize);
    writeU16(dirBuf, entries.length, 0);
    const extraData = [];

    entries.forEach((entry, idx) => {
      const off = 2 + idx * 12;
      writeU16(dirBuf, entry.tag, off);
      writeU16(dirBuf, entry.type, off + 2);
      writeU32(dirBuf, entry.count, off + 4);
      if (entry.data.length <= 4) {
        entry.data.copy(dirBuf, off + 8);
      } else {
        writeU32(dirBuf, dataCursor, off + 8);
        extraData.push(entry.data);
        dataCursor += entry.data.length;
      }
    });
    writeU32(dirBuf, 0, 2 + entries.length * 12); // next IFD = 0
    return Buffer.concat([dirBuf, ...extraData]);
  }

  const asciiEntry = (tag, str) => {
    const data = Buffer.from(`${str}\0`, 'utf8');
    return { tag, type: 2, count: data.length, data };
  };
  const shortEntry = (tag, val) => {
    const data = Buffer.alloc(2);
    writeU16(data, val, 0);
    return { tag, type: 3, count: 1, data };
  };
  const longEntry = (tag, val) => {
    const data = Buffer.alloc(4);
    writeU32(data, val, 0);
    return { tag, type: 4, count: 1, data };
  };
  const rationalEntry = (tag, pairs) => {
    const data = Buffer.alloc(pairs.length * 8);
    pairs.forEach(([num, den], i) => {
      writeU32(data, num, i * 8);
      writeU32(data, den, i * 8 + 4);
    });
    return { tag, type: 5, count: pairs.length, data };
  };

  // Pre-calculate IFD0 size with placeholder pointers for ExifIFD & GPSIFD
  const ifd0EntriesBase = [
    asciiEntry(0x010f, 'Fujifilm'),
    asciiEntry(0x0110, 'X100VI'),
    asciiEntry(0x0131, 'Adobe Photoshop 25.0'),
    asciiEntry(0x0132, '2026:03:15 14:22:10'),
    longEntry(0x8769, 0), // ExifIFD pointer placeholder
    ...(includeGps ? [longEntry(0x8825, 0)] : []),
  ];

  const tempIfd0 = buildIfdBuffer(ifd0EntriesBase, cursor);
  const exifIfdOffset = cursor + tempIfd0.length;

  const exifEntries = [
    asciiEntry(0x9003, '2026:03:15 14:22:10'),
    rationalEntry(0x829a, [[1, 250]]),
    rationalEntry(0x829d, [[20, 10]]),
    shortEntry(0x8827, 400),
    rationalEntry(0x920a, [[23, 1]]),
    asciiEntry(0xa434, 'Fujinon 23mm f/2'),
  ];
  const exifIfdBuf = buildIfdBuffer(exifEntries, exifIfdOffset);
  const gpsIfdOffset = exifIfdOffset + exifIfdBuf.length;

  let gpsIfdBuf = Buffer.alloc(0);
  if (includeGps) {
    const gpsEntries = [
      asciiEntry(0x0001, 'N'),
      rationalEntry(0x0002, [[37, 1], [46, 1], [30, 1]]), // 37.775
      asciiEntry(0x0003, 'W'),
      rationalEntry(0x0004, [[122, 1], [25, 1], [10, 1]]), // -122.419444
    ];
    gpsIfdBuf = buildIfdBuffer(gpsEntries, gpsIfdOffset);
  }

  // Rebuild IFD0 with exact ExifIFD and GPSIFD offsets
  const ifd0Entries = [
    asciiEntry(0x010f, 'Fujifilm'),
    asciiEntry(0x0110, 'X100VI'),
    asciiEntry(0x0131, 'Adobe Photoshop 25.0'),
    asciiEntry(0x0132, '2026:03:15 14:22:10'),
    longEntry(0x8769, exifIfdOffset),
    ...(includeGps ? [longEntry(0x8825, gpsIfdOffset)] : []),
  ];
  const ifd0Buf = buildIfdBuffer(ifd0Entries, cursor);

  return Buffer.concat([...chunks, ifd0Buf, exifIfdBuf, gpsIfdBuf]);
}

function makeJpegSegment(markerByte, payload) {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = markerByte;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

function buildSyntheticJpeg({ width = 1600, height = 1066, segments = [] } = {}) {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof0Payload = Buffer.alloc(15);
  sof0Payload[0] = 8; // precision
  sof0Payload.writeUInt16BE(height, 1);
  sof0Payload.writeUInt16BE(width, 3);
  sof0Payload[5] = 3; // components
  const sof0 = makeJpegSegment(0xc0, sof0Payload);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, ...segments, sof0, eoi]);
}

function makeRiffChunk(fourCC, payload) {
  const header = Buffer.alloc(8);
  header.write(fourCC, 0, 'ascii');
  header.writeUInt32LE(payload.length, 4);
  const pad = payload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  return Buffer.concat([header, payload, pad]);
}

function buildSyntheticWebp(chunks) {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

// ---------------------------------------------------------------------------
// 1. Synthetic PNG Tests (A1111 tEXt + ComfyUI zTXt + iTXt XMP + caBX C2PA)
// ---------------------------------------------------------------------------

test('PNG: parses IHDR, A1111 tEXt, ComfyUI zTXt, XMP iTXt, and C2PA caBX chunk', () => {
  const a1111Text =
    'cyberpunk alley in rain, neon reflections <lora:neon_v2:0.8>\n' +
    'Negative prompt: blurry, watermark, lowres\n' +
    'Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 6.5, Seed: 424242, Size: 1024x1536, Model: juggernautXL_v9, Model hash: abc123def4';

  const comfyPrompt = JSON.stringify({
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'flux1-dev-fp8.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'cinematic portrait in golden hour' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'deformed, blurry' } },
    '4': {
      class_type: 'KSampler',
      inputs: {
        seed: 987654321,
        steps: 20,
        cfg: 4.5,
        sampler_name: 'euler',
        scheduler: 'normal',
        positive: ['2', 0],
        negative: ['3', 0],
      },
    },
  });

  const xmpXml = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
    <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description xmp:CreatorTool="ComfyUI" iptcExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/>
    </rdf:RDF>
  </x:xmpmeta>`;

  const cabxPayload = makeJumbfBox(
    'c2pa',
    Buffer.from('c2ma c2cl c2pa.actions c2pa.created Adobe Firefly', 'utf8')
  );

  const png = buildSyntheticPng(1024, 1536, [
    makePngText('parameters', a1111Text),
    makePngZtxt('prompt', comfyPrompt),
    makePngItxt('XML:com.adobe.xmp', xmpXml, true),
    makePngChunk('caBX', cabxPayload),
  ]);

  const report = inspectBuffer(png, { fileName: 'synthetic-ai-c2pa.png', includeRawChunks: true });

  assert.equal(report.format, 'png');
  assert.deepEqual(report.dimensions, { width: 1024, height: 1536 });
  assert.equal(report.aiMetadata.detected, true);
  assert.ok(report.aiMetadata.generators.includes('AUTOMATIC1111 / Stable Diffusion'));
  assert.ok(report.aiMetadata.generators.includes('ComfyUI'));
  assert.equal(report.aiMetadata.prompt, 'cyberpunk alley in rain, neon reflections <lora:neon_v2:0.8>');
  assert.equal(report.aiMetadata.negativePrompt, 'blurry, watermark, lowres');
  assert.equal(report.aiMetadata.parameters.steps, 28);
  assert.equal(report.aiMetadata.parameters.cfgScale, 6.5);
  assert.equal(report.aiMetadata.parameters.model, 'juggernautXL_v9');
  assert.deepEqual(report.aiMetadata.parameters.loras, ['neon_v2:0.8']);
  assert.equal(report.aiMetadata.workflow.nodeCount, 4);
  assert.deepEqual(report.aiMetadata.workflow.models, ['flux1-dev-fp8.safetensors']);
  assert.equal(report.xmp.present, true);
  assert.equal(report.xmp.creatorTool, 'ComfyUI');
  assert.ok(report.xmp.aiHints.includes('IPTC Trained Algorithmic Media'));
  assert.equal(report.c2pa.present, true);
  assert.equal(report.c2pa.container, 'png:caBX');
  assert.ok(report.c2pa.markers.includes('jumb'));
  assert.ok(report.c2pa.markers.includes('c2pa'));
  assert.ok(report.c2pa.markers.includes('c2ma'));
  assert.ok(report.c2pa.markers.includes('urn:uuid:d8fec3d6-1b0e-483c-9297-582887ec4b22'));
  assert.equal(report.c2pa.verified, false);
  assert.equal(report.c2pa.verifyUrl, 'https://spotfakeai.com/c2pa-viewer');
  assert.equal(report.rawTextChunks.length, 3);
});

test('PNG: parses NovelAI and InvokeAI metadata chunks', () => {
  const novelAiPng = buildSyntheticPng(832, 1216, [
    makePngText('Software', 'NovelAI'),
    makePngText('Description', 'anime girl standing under sakura tree'),
    makePngText(
      'Comment',
      JSON.stringify({
        prompt: 'anime girl standing under sakura tree, masterpiece',
        uc: 'lowres, bad anatomy',
        steps: 28,
        sampler: 'k_euler_ancestral',
        scale: 5,
        seed: 12345678,
      })
    ),
  ]);

  const novelReport = inspectBuffer(novelAiPng);
  assert.equal(novelReport.aiMetadata.detected, true);
  assert.deepEqual(novelReport.aiMetadata.generators, ['NovelAI']);
  assert.equal(novelReport.aiMetadata.prompt, 'anime girl standing under sakura tree, masterpiece');
  assert.equal(novelReport.aiMetadata.negativePrompt, 'lowres, bad anatomy');
  assert.equal(novelReport.aiMetadata.parameters.steps, 28);

  const invokePng = buildSyntheticPng(1024, 1024, [
    makePngText(
      'invokeai_metadata',
      JSON.stringify({
        positive_prompt: 'minimalist Scandinavian living room',
        negative_prompt: 'clutter, dark',
        steps: 30,
        cfg_scale: 7,
        seed: 777,
        scheduler: 'dpmpp_2m_k',
        model: { name: 'sdxl-base-1.0' },
      })
    ),
  ]);

  const invokeReport = inspectBuffer(invokePng);
  assert.equal(invokeReport.aiMetadata.detected, true);
  assert.deepEqual(invokeReport.aiMetadata.generators, ['InvokeAI']);
  assert.equal(invokeReport.aiMetadata.prompt, 'minimalist Scandinavian living room');
  assert.equal(invokeReport.aiMetadata.parameters.model, 'sdxl-base-1.0');
});

// ---------------------------------------------------------------------------
// 2. Synthetic JPEG Tests (EXIF II & MM, GPS redaction, XMP, COM, APP11 C2PA)
// ---------------------------------------------------------------------------

test('JPEG: parses SOF0, EXIF (little-endian + GPS redaction), XMP, COM, and APP11 C2PA', () => {
  const tiffLe = buildSyntheticTiffExif({ littleEndian: true, includeGps: true });
  const app1Exif = makeJpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiffLe]));

  const xmpPayload =
    'http://ns.adobe.com/xap/1.0/\0' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmp:CreatorTool="Google AI" photoshop:Credit="Made with Google AI" ' +
    'iptcExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/>' +
    '</rdf:RDF></x:xmpmeta>';
  const app1Xmp = makeJpegSegment(0xe1, Buffer.from(xmpPayload, 'utf8'));

  const comSeg = makeJpegSegment(0xfe, Buffer.from('Exported by test suite', 'utf8'));

  const jpHeader = Buffer.from([0x4a, 0x50, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]);
  const jumbf = makeJumbfBox('c2pa', Buffer.from('c2ma c2pa.actions OpenAI', 'utf8'));
  const app11C2pa = makeJpegSegment(0xeb, Buffer.concat([jpHeader, jumbf]));

  const jpeg = buildSyntheticJpeg({
    width: 1920,
    height: 1080,
    segments: [app1Exif, app1Xmp, comSeg, app11C2pa],
  });

  // Default: GPS coordinates MUST be redacted
  const report = inspectBuffer(jpeg, { fileName: 'synthetic.jpg' });
  assert.equal(report.format, 'jpeg');
  assert.deepEqual(report.dimensions, { width: 1920, height: 1080 });
  assert.equal(report.exif.present, true);
  assert.equal(report.exif.make, 'Fujifilm');
  assert.equal(report.exif.model, 'X100VI');
  assert.equal(report.exif.software, 'Adobe Photoshop 25.0');
  assert.equal(report.exif.dateTimeOriginal, '2026:03:15 14:22:10');
  assert.equal(report.exif.exposureTime, '1/250s');
  assert.equal(report.exif.fNumber, 2);
  assert.equal(report.exif.iso, 400);
  assert.equal(report.exif.focalLength, 23);
  assert.equal(report.exif.lensModel, 'Fujinon 23mm f/2');
  assert.deepEqual(report.exif.gps, { present: true, redacted: true });
  assert.equal('latitude' in report.exif.gps, false);

  assert.equal(report.xmp.present, true);
  assert.equal(report.xmp.credit, 'Made with Google AI');
  assert.ok(report.aiMetadata.detected);
  assert.ok(report.aiMetadata.generators.includes('Google Imagen / Gemini'));
  assert.deepEqual(report.comments, ['Exported by test suite']);

  assert.equal(report.c2pa.present, true);
  assert.equal(report.c2pa.container, 'jpeg:APP11');
  assert.ok(report.c2pa.markers.includes('c2pa'));
  assert.ok(report.c2pa.claimGeneratorHints.includes('OpenAI / ChatGPT / DALL-E'));

  // Opt-in GPS decoding
  const withGps = inspectBuffer(jpeg, { includeRawGps: true });
  assert.equal(withGps.exif.gps.present, true);
  assert.equal(withGps.exif.gps.redacted, false);
  assert.equal(withGps.exif.gps.latitude, 37.775);
  assert.ok(Math.abs(withGps.exif.gps.longitude - -122.419444) < 0.0001);
});

test('JPEG: parses big-endian (MM) TIFF EXIF headers accurately', () => {
  const tiffBe = buildSyntheticTiffExif({ littleEndian: false, includeGps: false });
  const app1Exif = makeJpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiffBe]));
  const jpeg = buildSyntheticJpeg({ width: 800, height: 600, segments: [app1Exif] });

  const report = inspectBuffer(jpeg);
  assert.equal(report.exif.present, true);
  assert.equal(report.exif.make, 'Fujifilm');
  assert.equal(report.exif.model, 'X100VI');
  assert.equal(report.exif.iso, 400);
  assert.deepEqual(report.exif.gps, { present: false });
});

// ---------------------------------------------------------------------------
// 3. Synthetic WebP Tests (VP8, VP8L, VP8X + EXIF + XMP + C2PA)
// ---------------------------------------------------------------------------

test('WebP: parses VP8, VP8L, and VP8X dimensions + EXIF/XMP/C2PA chunks', () => {
  // VP8 (lossy)
  const vp8Payload = Buffer.alloc(10);
  vp8Payload[3] = 0x9d;
  vp8Payload[4] = 0x01;
  vp8Payload[5] = 0x2a;
  vp8Payload.writeUInt16LE(640, 6);
  vp8Payload.writeUInt16LE(480, 8);
  const vp8Webp = buildSyntheticWebp([makeRiffChunk('VP8 ', vp8Payload)]);
  const vp8Res = inspectBuffer(vp8Webp);
  assert.equal(vp8Res.format, 'webp');
  assert.deepEqual(vp8Res.dimensions, { width: 640, height: 480 });

  // VP8L (lossless)
  const vp8lPayload = Buffer.alloc(5);
  vp8lPayload[0] = 0x2f;
  const bits = ((512 - 1) & 0x3fff) | (((768 - 1) & 0x3fff) << 14);
  vp8lPayload.writeUInt32LE(bits >>> 0, 1);
  const vp8lWebp = buildSyntheticWebp([makeRiffChunk('VP8L', vp8lPayload)]);
  const vp8lRes = inspectBuffer(vp8lWebp);
  assert.equal(vp8lRes.format, 'webp');
  assert.deepEqual(vp8lRes.dimensions, { width: 512, height: 768 });

  // VP8X (extended) with EXIF + XMP + C2PA
  const vp8xPayload = Buffer.alloc(10);
  const wMinus1 = 1280 - 1;
  const hMinus1 = 720 - 1;
  vp8xPayload[4] = wMinus1 & 0xff;
  vp8xPayload[5] = (wMinus1 >> 8) & 0xff;
  vp8xPayload[6] = (wMinus1 >> 16) & 0xff;
  vp8xPayload[7] = hMinus1 & 0xff;
  vp8xPayload[8] = (hMinus1 >> 8) & 0xff;
  vp8xPayload[9] = (hMinus1 >> 16) & 0xff;

  const exifChunk = makeRiffChunk('EXIF', buildSyntheticTiffExif({ littleEndian: true, includeGps: false }));
  const xmpChunk = makeRiffChunk(
    'XMP ',
    Buffer.from(
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description xmp:CreatorTool="Midjourney"/></rdf:RDF></x:xmpmeta>',
      'utf8'
    )
  );
  const c2paChunk = makeRiffChunk('C2PA', makeJumbfBox('c2pa', Buffer.from('c2ma c2pa.created', 'utf8')));

  const vp8xWebp = buildSyntheticWebp([makeRiffChunk('VP8X', vp8xPayload), exifChunk, xmpChunk, c2paChunk]);
  const vp8xRes = inspectBuffer(vp8xWebp);
  assert.equal(vp8xRes.format, 'webp');
  assert.deepEqual(vp8xRes.dimensions, { width: 1280, height: 720 });
  assert.equal(vp8xRes.exif.make, 'Fujifilm');
  assert.equal(vp8xRes.xmp.creatorTool, 'Midjourney');
  assert.ok(vp8xRes.aiMetadata.generators.includes('Midjourney'));
  assert.equal(vp8xRes.c2pa.present, true);
  assert.equal(vp8xRes.c2pa.container, 'webp:C2PA');
});

// ---------------------------------------------------------------------------
// 4. Defensive / Edge-case Tests
// ---------------------------------------------------------------------------

test('Handles unknown/corrupt buffers and malformed helpers gracefully', () => {
  const unknown = inspectBuffer(Buffer.from('hello world not an image'));
  assert.equal(unknown.format, 'unknown');
  assert.equal(unknown.aiMetadata.detected, false);
  assert.equal(unknown.c2pa.present, false);

  assert.equal(parseA1111Parameters('just a random sentence'), null);
  assert.equal(parseComfyUIWorkflow('{not valid json'), null);

  // Corrupt zTXt payload shouldn't throw
  const badZtxtPng = buildSyntheticPng(100, 100, [
    makePngChunk('zTXt', Buffer.concat([Buffer.from('prompt\0\x00', 'latin1'), Buffer.from([0xde, 0xad, 0xbe])])),
  ]);
  const badRes = inspectBuffer(badZtxtPng);
  assert.equal(badRes.format, 'png');
  assert.deepEqual(badRes.dimensions, { width: 100, height: 100 });
});

// ---------------------------------------------------------------------------
// 5. Real Sample Images & CLI End-to-End Integration Tests (Read-Only)
// ---------------------------------------------------------------------------

test(
  'End-to-end: inspects real SpotFakeAI sample images accurately',
  { skip: !existsSync(SAMPLES_DIR) },
  async () => {
  assert.ok(existsSync(SAMPLES_DIR), `Expected samples dir at ${SAMPLES_DIR}`);

  // 1) AUTOMATIC1111 PNG sample
  const a1111 = await inspectFile(join(SAMPLES_DIR, 'prompt-a1111-sample.png'));
  assert.equal(a1111.format, 'png');
  assert.ok(a1111.dimensions.width > 0 && a1111.dimensions.height > 0);
  assert.equal(a1111.aiMetadata.detected, true);
  assert.ok(a1111.aiMetadata.generators.includes('AUTOMATIC1111 / Stable Diffusion'));
  assert.match(a1111.aiMetadata.prompt, /editorial street portrait/i);
  assert.ok(a1111.aiMetadata.negativePrompt);
  assert.ok(a1111.aiMetadata.parameters.steps > 0);

  // 2) ComfyUI PNG sample
  const comfy = await inspectFile(join(SAMPLES_DIR, 'prompt-comfyui-sample.png'));
  assert.equal(comfy.format, 'png');
  assert.equal(comfy.aiMetadata.detected, true);
  assert.ok(comfy.aiMetadata.generators.includes('ComfyUI'));
  assert.ok(comfy.aiMetadata.workflow.nodeCount > 0);
  assert.ok(comfy.aiMetadata.workflow.models.some((m) => m.includes('flux1-dev')));

  // 3) C2PA-signed JPEG sample
  const signed = await inspectFile(join(SAMPLES_DIR, 'signed-bowls.jpg'));
  assert.equal(signed.format, 'jpeg');
  assert.equal(signed.c2pa.present, true);
  assert.equal(signed.c2pa.container, 'jpeg:APP11');
  assert.ok(signed.c2pa.markers.includes('jumb'));
  assert.ok(signed.c2pa.markers.includes('c2pa'));
  assert.equal(signed.c2pa.verified, false);
  assert.equal(signed.c2pa.verifyUrl, 'https://spotfakeai.com/c2pa-viewer');

  // 4) Stripped / re-encoded JPEG sample (no C2PA, has FFmpeg COM comment)
  const copy = await inspectFile(join(SAMPLES_DIR, 'bowls-copy.jpg'));
  assert.equal(copy.format, 'jpeg');
  assert.equal(copy.c2pa.present, false);
  assert.ok(copy.comments.some((c) => /Lavc/i.test(c)));

  // 5) Real street control JPEG (has EXIF)
  const realPhoto = await inspectFile(join(SAMPLES_DIR, 'real-street-control.jpg'));
  assert.equal(realPhoto.format, 'jpeg');
  assert.equal(realPhoto.exif.present, true);
});

test('CLI: supports single file, multi-file --json, --csv, and --quiet modes', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'spotfake-inspect-cli-'));
  try {
    const sampleA1111 = join(workDir, 'sample-a1111.png');
    const sampleSigned = join(workDir, 'sample-signed.jpg');

    const a1111Text =
      'editorial street portrait at golden hour\n' +
      'Negative prompt: blurry, lowres\n' +
      'Steps: 28, Sampler: DPM++ 2M, CFG scale: 6.5, Seed: 424242, Model: juggernautXL_v9';
    writeFileSync(
      sampleA1111,
      buildSyntheticPng(320, 180, [makePngText('parameters', a1111Text)])
    );

    const app11Payload = Buffer.concat([
      Buffer.from('JP\x00\x01\x00\x00\x00\x01', 'latin1'),
      makeJumbfBox('c2pa', Buffer.from('c2ma c2cl c2pa.signature', 'utf8')),
    ]);
    writeFileSync(
      sampleSigned,
      buildSyntheticJpeg({
        width: 768,
        height: 1024,
        segments: [makeJpegSegment(0xeb, app11Payload)],
      })
    );

    // Single file --json
    const jsonSingleRaw = execFileSync(process.execPath, [CLI_PATH, '--json', sampleA1111], {
      encoding: 'utf8',
    });
    const jsonSingle = JSON.parse(jsonSingleRaw);
    assert.equal(jsonSingle.format, 'png');
    assert.equal(jsonSingle.aiMetadata.detected, true);

    // Multi-file --json returns array
    const jsonMultiRaw = execFileSync(process.execPath, [CLI_PATH, '--json', sampleA1111, sampleSigned], {
      encoding: 'utf8',
    });
    const jsonMulti = JSON.parse(jsonMultiRaw);
    assert.equal(Array.isArray(jsonMulti), true);
    assert.equal(jsonMulti.length, 2);
    assert.equal(jsonMulti[1].c2pa.present, true);

    // --csv output
    const csvOut = execFileSync(process.execPath, [CLI_PATH, '--csv', sampleA1111, sampleSigned], {
      encoding: 'utf8',
    });
    const csvLines = csvOut.trim().split('\n');
    assert.equal(csvLines.length, 3);
    assert.match(csvLines[0], /^file,format,width,height,/);
    assert.match(csvLines[1], /AUTOMATIC1111/);
    assert.match(csvLines[2], /,true,.*jumb/);

    // --quiet output
    const quietOut = execFileSync(process.execPath, [CLI_PATH, '--quiet', sampleSigned], {
      encoding: 'utf8',
    });
    assert.match(quietOut, /JPEG\t\d+x\d+\tC2PA\[jpeg:APP11\]/);

    // Default human-readable output links to SpotFakeAI browser tools
    const prettyOut = execFileSync(process.execPath, [CLI_PATH, sampleSigned], {
      encoding: 'utf8',
    });
    assert.match(prettyOut, /https:\/\/spotfakeai\.com\/c2pa-viewer/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

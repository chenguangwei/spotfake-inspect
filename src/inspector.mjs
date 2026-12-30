import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const C2PA_UUID_HEX = 'd8fec3d61b0e483c9297582887ec4b22';
const C2PA_UUID_BYTES = Buffer.from(C2PA_UUID_HEX, 'hex');
const C2PA_UUID_URN = 'urn:uuid:d8fec3d6-1b0e-483c-9297-582887ec4b22';

export const SPOTFAKE_TOOLS = Object.freeze({
  promptViewer: 'https://spotfakeai.com/prompt-viewer',
  c2paViewer: 'https://spotfakeai.com/c2pa-viewer',
  exifViewer: 'https://spotfakeai.com/exif-viewer',
  benchmark: 'https://spotfakeai.com/ai-image-detector-benchmark',
});

const AI_KEYWORD_PATTERNS = [
  { label: 'Midjourney', pattern: /\bmidjourney\b/i },
  { label: 'OpenAI / DALL-E', pattern: /\b(?:dall[- ]?e|openai|gpt-image|chatgpt)\b/i },
  { label: 'Adobe Firefly', pattern: /\b(?:adobe\s+firefly|firefly)\b/i },
  { label: 'Google Imagen / Gemini', pattern: /\b(?:made\s+with\s+google\s+ai|google\s+ai|imagen|gemini)\b/i },
  { label: 'Stable Diffusion', pattern: /\b(?:stable\s+diffusion|sdxl|sd\s*1\.5|sd\s*3)\b/i },
  { label: 'AUTOMATIC1111 / Forge', pattern: /\b(?:automatic1111|sd[- ]?webui|webui\s+forge)\b/i },
  { label: 'ComfyUI', pattern: /\bcomfyui\b/i },
  { label: 'NovelAI', pattern: /\bnovelai\b/i },
  { label: 'InvokeAI', pattern: /\binvokeai\b/i },
  { label: 'Black Forest Labs / FLUX', pattern: /\b(?:flux[\s._-]?1|black\s+forest\s+labs)\b/i },
  { label: 'Ideogram', pattern: /\bideogram\b/i },
  { label: 'Leonardo.Ai', pattern: /\bleonardo(?:\.ai)?\b/i },
  { label: 'Recraft', pattern: /\brecraft\b/i },
  { label: 'Runway', pattern: /\brunway(?:ml)?\b/i },
  { label: 'xAI / Grok', pattern: /\b(?:grok|xai\s+aurora)\b/i },
  { label: 'Bing Image Creator', pattern: /\bbing\s+image\s+creator\b/i },
  { label: 'IPTC Trained Algorithmic Media', pattern: /trainedAlgorithmicMedia/i },
  { label: 'IPTC Composite Algorithmic Media', pattern: /compositeWithTrainedAlgorithmicMedia/i },
];

const C2PA_GENERATOR_PATTERNS = [
  { label: 'Adobe Photoshop / Firefly', pattern: /Adobe\s+(?:Photoshop|Firefly|Content\s+Credentials)/i },
  { label: 'OpenAI / ChatGPT / DALL-E', pattern: /\b(?:OpenAI|ChatGPT|DALL-E|GPT-4o)\b/i },
  { label: 'Google / Imagen / Pixel', pattern: /\b(?:Google\s+LLC|Google\s+AI|Imagen|Made\s+with\s+Google)\b/i },
  { label: 'Truepic', pattern: /\bTruepic\b/i },
  { label: 'Leica Camera', pattern: /\bLeica\b/i },
  { label: 'Sony Camera', pattern: /\bSony\b/i },
  { label: 'Nikon Camera', pattern: /\bNikon\b/i },
  { label: 'Canon Camera', pattern: /\bCanon\b/i },
  { label: 'Microsoft / Bing', pattern: /\b(?:Microsoft|Bing\s+Image)\b/i },
  { label: 'c2pa-rs / c2patool', pattern: /\bc2pa(?:-rs|tool)\b/i },
];

const TIFF_TYPE_SIZES = {
  1: 1,  // BYTE
  2: 1,  // ASCII
  3: 2,  // SHORT
  4: 4,  // LONG
  5: 8,  // RATIONAL
  6: 1,  // SBYTE
  7: 1,  // UNDEFINED
  8: 2,  // SSHORT
  9: 4,  // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return Buffer.from(input);
  }
  throw new TypeError('Expected a Buffer, Uint8Array, or ArrayBuffer');
}

function addUnique(list, value) {
  if (!value) return;
  if (!list.includes(value)) list.push(value);
}

function cleanString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\0+$/g, '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

function detectAiHintsInText(text) {
  if (!text || typeof text !== 'string') return [];
  const hits = [];
  for (const { label, pattern } of AI_KEYWORD_PATTERNS) {
    if (pattern.test(text)) addUnique(hits, label);
  }
  return hits;
}

/**
 * Parse AUTOMATIC1111 / SD.Next / Forge `parameters` text into structured fields.
 * @param {string} raw
 */
export function parseA1111Parameters(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const lines = normalized.split('\n');
  let settingsLineIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*Steps:\s*\d+/i.test(lines[i])) {
      settingsLineIndex = i;
      break;
    }
  }

  let settingsLine = '';
  let promptBlock = normalized;
  if (settingsLineIndex !== -1) {
    settingsLine = lines.slice(settingsLineIndex).join('\n').trim();
    promptBlock = lines.slice(0, settingsLineIndex).join('\n').trim();
  } else if (!/Negative prompt:/i.test(normalized)) {
    return null;
  }

  let prompt = promptBlock;
  let negativePrompt = null;
  const negMatch = promptBlock.match(/\n?Negative prompt:\s*([\s\S]*)$/i);
  if (negMatch) {
    prompt = promptBlock.slice(0, negMatch.index).trim();
    negativePrompt = negMatch[1].trim() || null;
  }

  const parameters = {};
  if (settingsLine) {
    // Split key: value pairs while respecting double-quoted values (e.g. Lora hashes: "...")
    const pairRegex = /([^:,]+?):\s*("(?:[^"\\]|\\.)*"|[^,]+)(?:,\s*|$)/g;
    let match;
    while ((match = pairRegex.exec(settingsLine)) !== null) {
      const rawKey = match[1].trim();
      let rawVal = match[2].trim();
      if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
        rawVal = rawVal.slice(1, -1);
      }
      const keyMap = {
        steps: 'steps',
        sampler: 'sampler',
        'schedule type': 'scheduleType',
        'cfg scale': 'cfgScale',
        seed: 'seed',
        size: 'size',
        model: 'model',
        'model hash': 'modelHash',
        'denoising strength': 'denoisingStrength',
        'clip skip': 'clipSkip',
        'hires upscale': 'hiresUpscale',
        'hires upscaler': 'hiresUpscaler',
        'lora hashes': 'loraHashes',
        version: 'version',
      };
      const mappedKey = keyMap[rawKey.toLowerCase()] || rawKey;
      if (/^(?:steps|clipSkip)$/.test(mappedKey) && /^\d+$/.test(rawVal)) {
        parameters[mappedKey] = Number.parseInt(rawVal, 10);
      } else if (/^(?:cfgScale|denoisingStrength|hiresUpscale)$/.test(mappedKey) && /^\d+(?:\.\d+)?$/.test(rawVal)) {
        parameters[mappedKey] = Number.parseFloat(rawVal);
      } else {
        parameters[mappedKey] = rawVal;
      }
    }
  }

  const loras = [];
  if (prompt) {
    const loraRegex = /<lora:([^:>]+)(?::([^>]+))?>/gi;
    let m;
    while ((m = loraRegex.exec(prompt)) !== null) {
      loras.push(m[2] ? `${m[1]}:${m[2]}` : m[1]);
    }
  }
  if (loras.length > 0) {
    parameters.loras = loras;
  }

  return {
    prompt: prompt || null,
    negativePrompt,
    parameters,
  };
}

/**
 * Parse ComfyUI `prompt` (API graph) and/or `workflow` (UI graph) JSON.
 * @param {string|object|null} promptInput
 * @param {string|object|null} workflowInput
 */
export function parseComfyUIWorkflow(promptInput, workflowInput = null) {
  let promptObj = null;
  let workflowObj = null;

  if (typeof promptInput === 'string') {
    try {
      promptObj = JSON.parse(promptInput);
    } catch {
      promptObj = null;
    }
  } else if (promptInput && typeof promptInput === 'object') {
    promptObj = promptInput;
  }

  if (typeof workflowInput === 'string') {
    try {
      workflowObj = JSON.parse(workflowInput);
    } catch {
      workflowObj = null;
    }
  } else if (workflowInput && typeof workflowInput === 'object') {
    workflowObj = workflowInput;
  }

  if (!promptObj && !workflowObj) return null;

  const models = [];
  const loras = [];
  const samplers = [];
  const nodeTypes = [];
  const positivePrompts = [];
  const negativePrompts = [];
  const parameters = {};

  const positiveNodeIds = new Set();
  const negativeNodeIds = new Set();

  if (promptObj && typeof promptObj === 'object' && !Array.isArray(promptObj)) {
    const entries = Object.entries(promptObj);
    // First pass: find KSampler / Sampler nodes to map positive/negative link IDs
    for (const [, node] of entries) {
      if (!node || typeof node !== 'object') continue;
      const classType = String(node.class_type || '');
      const inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};
      if (classType) addUnique(nodeTypes, classType);

      if (/sampler/i.test(classType)) {
        if (Array.isArray(inputs.positive) && inputs.positive.length > 0) {
          positiveNodeIds.add(String(inputs.positive[0]));
        }
        if (Array.isArray(inputs.negative) && inputs.negative.length > 0) {
          negativeNodeIds.add(String(inputs.negative[0]));
        }
        if (Array.isArray(inputs.conditioning) && inputs.conditioning.length > 0) {
          positiveNodeIds.add(String(inputs.conditioning[0]));
        }
        const samplerInfo = { nodeType: classType };
        if (inputs.seed !== undefined && !Array.isArray(inputs.seed)) {
          samplerInfo.seed = inputs.seed;
          parameters.seed ??= String(inputs.seed);
        }
        if (inputs.noise_seed !== undefined && !Array.isArray(inputs.noise_seed)) {
          samplerInfo.seed = inputs.noise_seed;
          parameters.seed ??= String(inputs.noise_seed);
        }
        if (inputs.steps !== undefined && !Array.isArray(inputs.steps)) {
          samplerInfo.steps = inputs.steps;
          parameters.steps ??= inputs.steps;
        }
        if (inputs.cfg !== undefined && !Array.isArray(inputs.cfg)) {
          samplerInfo.cfg = inputs.cfg;
          parameters.cfgScale ??= inputs.cfg;
        }
        if (typeof inputs.sampler_name === 'string') {
          samplerInfo.sampler = inputs.sampler_name;
          parameters.sampler ??= inputs.sampler_name;
        }
        if (typeof inputs.scheduler === 'string') {
          samplerInfo.scheduler = inputs.scheduler;
          parameters.scheduleType ??= inputs.scheduler;
        }
        samplers.push(samplerInfo);
      }

      if (classType === 'FluxGuidance' && Array.isArray(inputs.conditioning) && inputs.conditioning.length > 0) {
        positiveNodeIds.add(String(inputs.conditioning[0]));
        if (typeof inputs.guidance === 'number') {
          parameters.guidance = inputs.guidance;
        }
      }
      if (classType === 'BasicGuider' && Array.isArray(inputs.conditioning) && inputs.conditioning.length > 0) {
        positiveNodeIds.add(String(inputs.conditioning[0]));
      }
    }

    // Second pass: collect models, loras, and text prompts
    const fallbackPrompts = [];
    for (const [nodeId, node] of entries) {
      if (!node || typeof node !== 'object') continue;
      const classType = String(node.class_type || '');
      const inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};

      for (const key of ['ckpt_name', 'unet_name', 'model_name', 'diffusion_model']) {
        if (typeof inputs[key] === 'string' && inputs[key].trim()) {
          addUnique(models, inputs[key].trim());
        }
      }
      if (typeof inputs.lora_name === 'string' && inputs.lora_name.trim()) {
        addUnique(loras, inputs.lora_name.trim());
      }

      if (/CLIPTextEncode|Prompt|TextEncode/i.test(classType)) {
        const textVal = typeof inputs.text === 'string'
          ? inputs.text.trim()
          : typeof inputs.prompt === 'string'
            ? inputs.prompt.trim()
            : typeof inputs.clip_l === 'string'
              ? inputs.clip_l.trim()
              : '';
        if (textVal) {
          const title = String(node._meta?.title || '').toLowerCase();
          if (negativeNodeIds.has(nodeId) || title.includes('negative')) {
            addUnique(negativePrompts, textVal);
          } else if (positiveNodeIds.has(nodeId) || title.includes('positive')) {
            addUnique(positivePrompts, textVal);
          } else {
            addUnique(fallbackPrompts, textVal);
          }
        }
      }
    }

    if (positivePrompts.length === 0 && fallbackPrompts.length > 0) {
      positivePrompts.push(fallbackPrompts[0]);
      if (negativePrompts.length === 0 && fallbackPrompts.length > 1) {
        negativePrompts.push(fallbackPrompts[1]);
      }
    }
  }

  let nodeCount = promptObj && typeof promptObj === 'object' ? Object.keys(promptObj).length : 0;
  if (workflowObj && Array.isArray(workflowObj.nodes)) {
    nodeCount = Math.max(nodeCount, workflowObj.nodes.length);
    for (const node of workflowObj.nodes) {
      if (node && typeof node.type === 'string') {
        addUnique(nodeTypes, node.type);
      }
    }
  }

  if (models.length > 0) parameters.model ??= models[0];
  if (loras.length > 0) parameters.loras = loras;

  return {
    prompt: positivePrompts.length > 0 ? positivePrompts.join('\n') : null,
    negativePrompt: negativePrompts.length > 0 ? negativePrompts.join('\n') : null,
    parameters,
    workflow: {
      nodeCount,
      models,
      loras,
      samplers,
      nodeTypes,
    },
  };
}

/**
 * Pure-JS TIFF / EXIF binary parser (supports both II little-endian and MM big-endian).
 */
function parseTiffExif(tiffBuf, options = {}) {
  const result = {
    present: false,
    make: null,
    model: null,
    software: null,
    dateTimeOriginal: null,
    dateTime: null,
    lensModel: null,
    artist: null,
    copyright: null,
    imageDescription: null,
    userComment: null,
    exposureTime: null,
    fNumber: null,
    iso: null,
    focalLength: null,
    gps: { present: false },
  };

  if (!tiffBuf || tiffBuf.length < 8) return result;

  // Handle optional Exif\0\0 header if passed from WebP EXIF chunk
  let buf = tiffBuf;
  if (buf.length >= 14 && buf.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
    buf = buf.subarray(6);
  }

  const byteOrder = buf.subarray(0, 2).toString('ascii');
  let littleEndian;
  if (byteOrder === 'II') {
    littleEndian = true;
  } else if (byteOrder === 'MM') {
    littleEndian = false;
  } else {
    return result;
  }

  const readU16 = (off) => (littleEndian ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
  const readU32 = (off) => (littleEndian ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
  const readI32 = (off) => (littleEndian ? buf.readInt32LE(off) : buf.readInt32BE(off));

  if (readU16(2) !== 42) return result;

  const ifd0Offset = readU32(4);
  if (ifd0Offset < 8 || ifd0Offset + 2 > buf.length) return result;

  function readIfd(offset) {
    const entries = new Map();
    if (offset < 8 || offset + 2 > buf.length) return entries;
    const count = readU16(offset);
    let cursor = offset + 2;
    for (let i = 0; i < count; i++) {
      if (cursor + 12 > buf.length) break;
      const tag = readU16(cursor);
      const type = readU16(cursor + 2);
      const valueCount = readU32(cursor + 4);
      const typeSize = TIFF_TYPE_SIZES[type] || 1;
      const totalBytes = valueCount * typeSize;

      let dataOffset;
      if (totalBytes <= 4) {
        dataOffset = cursor + 8;
      } else {
        dataOffset = readU32(cursor + 8);
      }

      if (dataOffset >= 0 && dataOffset + totalBytes <= buf.length) {
        entries.set(tag, { tag, type, count: valueCount, offset: dataOffset, byteLength: totalBytes });
      }
      cursor += 12;
    }
    return entries;
  }

  function getAscii(entry) {
    if (!entry) return null;
    return cleanString(buf.subarray(entry.offset, entry.offset + entry.byteLength).toString('utf8'));
  }

  function getNumber(entry) {
    if (!entry || entry.count < 1) return null;
    if (entry.type === 3) return readU16(entry.offset);
    if (entry.type === 4) return readU32(entry.offset);
    if (entry.type === 9) return readI32(entry.offset);
    if (entry.type === 5) {
      const num = readU32(entry.offset);
      const den = readU32(entry.offset + 4);
      return den ? num / den : null;
    }
    if (entry.type === 10) {
      const num = readI32(entry.offset);
      const den = readI32(entry.offset + 4);
      return den ? num / den : null;
    }
    return null;
  }

  function getRationalPair(entry) {
    if (!entry || (entry.type !== 5 && entry.type !== 10) || entry.byteLength < 8) return null;
    const num = entry.type === 5 ? readU32(entry.offset) : readI32(entry.offset);
    const den = entry.type === 5 ? readU32(entry.offset + 4) : readI32(entry.offset + 4);
    if (!den) return null;
    return [num, den];
  }

  function getRationalArray(entry) {
    if (!entry || (entry.type !== 5 && entry.type !== 10)) return null;
    const values = [];
    for (let i = 0; i < entry.count; i++) {
      const off = entry.offset + i * 8;
      if (off + 8 > buf.length) break;
      const num = entry.type === 5 ? readU32(off) : readI32(off);
      const den = entry.type === 5 ? readU32(off + 4) : readI32(off + 4);
      values.push(den ? num / den : 0);
    }
    return values;
  }

  function getUserComment(entry) {
    if (!entry || entry.byteLength < 8) return null;
    const raw = buf.subarray(entry.offset, entry.offset + entry.byteLength);
    const prefix = raw.subarray(0, 8).toString('ascii');
    const body = raw.subarray(8);
    if (prefix.startsWith('ASCII')) {
      return cleanString(body.toString('utf8'));
    }
    if (prefix.startsWith('UNICODE')) {
      // Detect UTF-16BE vs UTF-16LE heuristic
      let zeroEven = 0;
      let zeroOdd = 0;
      const sampleLen = Math.min(body.length, 64);
      for (let i = 0; i + 1 < sampleLen; i += 2) {
        if (body[i] === 0) zeroEven++;
        if (body[i + 1] === 0) zeroOdd++;
      }
      if (zeroEven > zeroOdd) {
        const swapped = Buffer.alloc(body.length - (body.length % 2));
        for (let i = 0; i + 1 < swapped.length; i += 2) {
          swapped[i] = body[i + 1];
          swapped[i + 1] = body[i];
        }
        return cleanString(swapped.toString('utf16le'));
      }
      return cleanString(body.toString('utf16le'));
    }
    return cleanString(raw.toString('utf8'));
  }

  const ifd0 = readIfd(ifd0Offset);
  if (ifd0.size === 0) return result;
  result.present = true;

  result.imageDescription = getAscii(ifd0.get(0x010e));
  result.make = getAscii(ifd0.get(0x010f));
  result.model = getAscii(ifd0.get(0x0110));
  result.software = getAscii(ifd0.get(0x0131));
  result.dateTime = getAscii(ifd0.get(0x0132));
  result.artist = getAscii(ifd0.get(0x013b));
  result.copyright = getAscii(ifd0.get(0x8298));

  const exifIfdEntry = ifd0.get(0x8769);
  if (exifIfdEntry) {
    const exifOffset = getNumber(exifIfdEntry);
    if (exifOffset) {
      const exifIfd = readIfd(exifOffset);
      result.dateTimeOriginal = getAscii(exifIfd.get(0x9003)) || getAscii(exifIfd.get(0x9004));
      result.lensModel = getAscii(exifIfd.get(0xa434));
      result.userComment = getUserComment(exifIfd.get(0x9286));

      const expPair = getRationalPair(exifIfd.get(0x829a));
      if (expPair) {
        const [num, den] = expPair;
        result.exposureTime = num < den && num > 0
          ? `1/${Math.round(den / num)}s`
          : `${Number((num / den).toFixed(4))}s`;
      }

      const fNum = getNumber(exifIfd.get(0x829d));
      if (fNum !== null) result.fNumber = Number(fNum.toFixed(2));

      const iso = getNumber(exifIfd.get(0x8827));
      if (iso !== null) result.iso = iso;

      const focal = getNumber(exifIfd.get(0x920a));
      if (focal !== null) result.focalLength = Number(focal.toFixed(2));
    }
  }

  const gpsIfdEntry = ifd0.get(0x8825);
  if (gpsIfdEntry) {
    const gpsOffset = getNumber(gpsIfdEntry);
    if (gpsOffset) {
      const gpsIfd = readIfd(gpsOffset);
      const hasCoords = gpsIfd.has(0x0002) || gpsIfd.has(0x0004);
      if (hasCoords) {
        if (options.includeRawGps) {
          const latRef = getAscii(gpsIfd.get(0x0001)) || 'N';
          const latVals = getRationalArray(gpsIfd.get(0x0002));
          const lonRef = getAscii(gpsIfd.get(0x0003)) || 'E';
          const lonVals = getRationalArray(gpsIfd.get(0x0004));
          const toDecimal = (dms, ref) => {
            if (!dms || dms.length < 3) return null;
            const dec = dms[0] + dms[1] / 60 + dms[2] / 3600;
            const signed = ref === 'S' || ref === 'W' ? -dec : dec;
            return Number(signed.toFixed(6));
          };
          result.gps = {
            present: true,
            redacted: false,
            latitude: toDecimal(latVals, latRef),
            longitude: toDecimal(lonVals, lonRef),
          };
        } else {
          result.gps = {
            present: true,
            redacted: true,
          };
        }
      }
    }
  }

  return result;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractXmpField(xml, attrNames, tagNames = []) {
  for (const attr of attrNames) {
    const escaped = attr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const attrRegex = new RegExp(`\\b${escaped}\\s*=\\s*"([^"]+)"`, 'i');
    const m = xml.match(attrRegex);
    if (m && m[1].trim()) return decodeXmlEntities(m[1].trim());
  }
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagRegex = new RegExp(`<${escaped}[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const m = xml.match(tagRegex);
    if (m) {
      // Handle rdf:Alt / rdf:Seq / rdf:li inside the tag
      const liMatch = m[1].match(/<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/i);
      const val = (liMatch ? liMatch[1] : m[1]).replace(/<[^>]+>/g, '').trim();
      if (val) return decodeXmlEntities(val);
    }
  }
  return null;
}

function parseXmp(xmpString) {
  const empty = {
    present: false,
    creatorTool: null,
    software: null,
    digitalSourceType: null,
    credit: null,
    description: null,
    aiHints: [],
  };
  if (!xmpString || typeof xmpString !== 'string') return empty;
  if (!/<(?:x:xmpmeta|rdf:RDF|rdf:Description)/i.test(xmpString)) return empty;

  const creatorTool = extractXmpField(xmpString, ['xmp:CreatorTool'], ['xmp:CreatorTool']);
  const software = extractXmpField(xmpString, ['tiff:Software'], ['tiff:Software']);
  const digitalSourceType = extractXmpField(
    xmpString,
    ['iptcExt:DigitalSourceType', 'Iptc4xmpExt:DigitalSourceType'],
    ['iptcExt:DigitalSourceType', 'Iptc4xmpExt:DigitalSourceType']
  );
  const credit = extractXmpField(xmpString, ['photoshop:Credit'], ['photoshop:Credit']);
  const description = extractXmpField(xmpString, ['dc:description'], ['dc:description']);

  const aiHints = [];
  for (const field of [creatorTool, software, digitalSourceType, credit, description]) {
    for (const hit of detectAiHintsInText(field)) {
      addUnique(aiHints, hit);
    }
  }
  // Check raw XMP for digitalSourceType URIs or explicit generator namespaces
  if (/trainedAlgorithmicMedia/i.test(xmpString)) {
    addUnique(aiHints, 'IPTC Trained Algorithmic Media');
  }
  if (/compositeWithTrainedAlgorithmicMedia/i.test(xmpString)) {
    addUnique(aiHints, 'IPTC Composite Algorithmic Media');
  }

  return {
    present: true,
    creatorTool,
    software,
    digitalSourceType,
    credit,
    description,
    aiHints,
  };
}

/**
 * Inspect JUMBF / C2PA marker boxes collected from PNG caBX, JPEG APP11, or WebP chunks.
 */
function inspectC2pa(segments, containerLabel) {
  const empty = {
    present: false,
    container: null,
    markers: [],
    segmentCount: 0,
    totalBytes: 0,
    labels: [],
    claimGeneratorHints: [],
    verified: false,
    verificationNote: 'No C2PA / Content Credentials markers detected.',
    verifyUrl: SPOTFAKE_TOOLS.c2paViewer,
  };

  if (!segments || segments.length === 0) return empty;

  const combined = Buffer.concat(segments);
  const markers = [];
  const labels = [];
  const claimGeneratorHints = [];

  if (combined.includes(C2PA_UUID_BYTES)) {
    addUnique(markers, C2PA_UUID_URN);
  }
  const latin = combined.toString('latin1');
  if (latin.toLowerCase().includes(C2PA_UUID_URN)) {
    addUnique(markers, C2PA_UUID_URN);
  }

  for (const token of ['jumb', 'jumd', 'c2pa', 'c2ma', 'c2cl', 'c2cs', 'c2as', 'c2sh']) {
    if (combined.includes(Buffer.from(token, 'ascii'))) {
      addUnique(markers, token);
    }
  }

  // Walk JUMBF ISO BMFF boxes cleanly to extract jumd labels (type + 16-byte UUID + toggles + null-terminated label)
  function walkBoxes(buf, start, end, depth = 0) {
    if (depth > 8) return;
    let pos = start;
    while (pos + 8 <= end) {
      let size = buf.readUInt32BE(pos);
      const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
      let headerSize = 8;
      if (size === 1 && pos + 16 <= end) {
        size = Number(buf.readBigUInt64BE(pos + 8));
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;

      if (type === 'jumd' && size >= headerSize + 17) {
        const uuidBytes = buf.subarray(pos + headerSize, pos + headerSize + 16);
        if (uuidBytes.equals(C2PA_UUID_BYTES)) {
          addUnique(markers, C2PA_UUID_URN);
        }
        const toggles = buf[pos + headerSize + 16];
        // Bit 1 (0x02) indicates a null-terminated UTF-8 label follows
        if (toggles & 0x02) {
          const labelStart = pos + headerSize + 17;
          const labelEnd = buf.indexOf(0x00, labelStart);
          if (labelEnd !== -1 && labelEnd <= pos + size) {
            const label = buf.subarray(labelStart, labelEnd).toString('utf8').trim();
            if (label && /^[\x20-\x7e]{2,128}$/.test(label)) {
              addUnique(labels, label);
            }
          }
        }
      } else if (type === 'jumb') {
        walkBoxes(buf, pos + headerSize, pos + size, depth + 1);
      }

      pos += size;
    }
  }

  // Locate first 'jumb' box offset (handles optional leading header bytes)
  const firstJumb = combined.indexOf(Buffer.from('jumb', 'ascii'));
  if (firstJumb >= 4) {
    walkBoxes(combined, firstJumb - 4, combined.length, 0);
  }

  // Extract readable C2PA assertion & generator hints
  const c2paActionMatches = latin.match(/c2pa\.(?:actions(?:\.v2)?|created|edited|published|hash\.data|thumbnail\.claim|ai_generative_training|assertions)/g);
  if (c2paActionMatches) {
    for (const m of c2paActionMatches) addUnique(labels, m);
  }
  for (const { label, pattern } of C2PA_GENERATOR_PATTERNS) {
    if (pattern.test(latin)) addUnique(claimGeneratorHints, label);
  }

  const isC2pa =
    markers.includes('c2pa') ||
    markers.includes('c2ma') ||
    markers.includes(C2PA_UUID_URN) ||
    labels.some((l) => l.startsWith('c2pa')) ||
    (containerLabel === 'png:caBX' && markers.includes('jumb'));

  if (!isC2pa) return empty;

  return {
    present: true,
    container: containerLabel,
    markers,
    segmentCount: segments.length,
    totalBytes: combined.length,
    labels,
    claimGeneratorHints,
    verified: false,
    verificationNote:
      'C2PA / JUMBF Content Credentials markers detected. This zero-dependency CLI inspects structural markers only and does not validate X.509/COSE cryptographic signatures. Run full local browser-side cryptographic verification at https://spotfakeai.com/c2pa-viewer',
    verifyUrl: SPOTFAKE_TOOLS.c2paViewer,
  };
}

function parsePng(buf, options) {
  const result = {
    format: 'png',
    dimensions: { width: null, height: null },
    textChunks: [],
    exif: parseTiffExif(null, options),
    xmp: parseXmp(null),
    c2paSegments: [],
    c2paContainer: null,
  };

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);

    if (type === 'IHDR' && length >= 8) {
      result.dimensions.width = data.readUInt32BE(0);
      result.dimensions.height = data.readUInt32BE(4);
    } else if (type === 'tEXt') {
      const nul = data.indexOf(0x00);
      if (nul !== -1) {
        const keyword = data.subarray(0, nul).toString('latin1');
        const text = data.subarray(nul + 1).toString('utf8');
        result.textChunks.push({ chunkType: 'tEXt', keyword, text });
      }
    } else if (type === 'zTXt') {
      const nul = data.indexOf(0x00);
      if (nul !== -1 && nul + 2 <= data.length) {
        const keyword = data.subarray(0, nul).toString('latin1');
        const compressionMethod = data[nul + 1];
        if (compressionMethod === 0) {
          try {
            const text = inflateSync(data.subarray(nul + 2)).toString('utf8');
            result.textChunks.push({ chunkType: 'zTXt', keyword, text });
          } catch {
            result.textChunks.push({ chunkType: 'zTXt', keyword, text: '', error: 'zlib inflate failed' });
          }
        }
      }
    } else if (type === 'iTXt') {
      const nul1 = data.indexOf(0x00);
      if (nul1 !== -1 && nul1 + 3 <= data.length) {
        const keyword = data.subarray(0, nul1).toString('latin1');
        const compressionFlag = data[nul1 + 1];
        const compressionMethod = data[nul1 + 2];
        const nul2 = data.indexOf(0x00, nul1 + 3);
        const nul3 = nul2 !== -1 ? data.indexOf(0x00, nul2 + 1) : -1;
        if (nul3 !== -1) {
          const textSlice = data.subarray(nul3 + 1);
          try {
            const decoded =
              compressionFlag === 1 && compressionMethod === 0
                ? inflateSync(textSlice).toString('utf8')
                : textSlice.toString('utf8');
            result.textChunks.push({ chunkType: 'iTXt', keyword, text: decoded });
          } catch {
            result.textChunks.push({ chunkType: 'iTXt', keyword, text: '', error: 'zlib inflate failed' });
          }
        }
      }
    } else if (type === 'eXIf') {
      const parsedExif = parseTiffExif(data, options);
      if (parsedExif.present) result.exif = parsedExif;
    } else if (type === 'caBX' || type === 'jumb') {
      result.c2paSegments.push(data);
      result.c2paContainer ??= `png:${type}`;
    }

    offset = dataEnd + 4; // skip 4-byte CRC
    if (type === 'IEND') break;
  }

  // Check if any iTXt/tEXt chunk carries an XMP packet
  for (const chunk of result.textChunks) {
    if (chunk.keyword === 'XML:com.adobe.xmp' && chunk.text) {
      const parsedXmp = parseXmp(chunk.text);
      if (parsedXmp.present) result.xmp = parsedXmp;
    }
  }

  return result;
}

function parseJpeg(buf, options) {
  const result = {
    format: 'jpeg',
    dimensions: { width: null, height: null },
    textChunks: [],
    exif: parseTiffExif(null, options),
    xmp: parseXmp(null),
    comments: [],
    c2paSegments: [],
    c2paContainer: null,
  };

  let offset = 2;
  const xmpParts = [];

  while (offset + 2 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;

    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (offset + 2 > buf.length) break;
    const segLength = buf.readUInt16BE(offset);
    if (segLength < 2 || offset + segLength > buf.length) break;

    const payload = buf.subarray(offset + 2, offset + segLength);

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && payload.length >= 5 && result.dimensions.width === null) {
      result.dimensions.height = payload.readUInt16BE(1);
      result.dimensions.width = payload.readUInt16BE(3);
    } else if (marker === 0xe1) {
      // APP1: EXIF or XMP
      if (payload.length > 6 && payload.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
        const parsed = parseTiffExif(payload.subarray(6), options);
        if (parsed.present) result.exif = parsed;
      } else if (
        payload.length > 29 &&
        payload.subarray(0, 29).toString('ascii') === 'http://ns.adobe.com/xap/1.0/\0'
      ) {
        xmpParts.push(payload.subarray(29).toString('utf8'));
      } else if (
        payload.length > 75 &&
        payload.subarray(0, 35).toString('ascii') === 'http://ns.adobe.com/xmp/extension/\0'
      ) {
        xmpParts.push(payload.subarray(75).toString('utf8'));
      }
    } else if (marker === 0xeb) {
      // APP11: JPEG XT JUMBF box (used by C2PA)
      // Header format: CI (2 bytes "JP") + En (2 bytes) + Z (4 bytes) + JUMBF payload
      if (payload.length > 8 && payload[0] === 0x4a && payload[1] === 0x50) {
        result.c2paSegments.push(payload.subarray(8));
      } else {
        result.c2paSegments.push(payload);
      }
      result.c2paContainer ??= 'jpeg:APP11';
    } else if (marker === 0xfe) {
      // COM comment segment
      const comment = cleanString(payload.toString('utf8'));
      if (comment) result.comments.push(comment);
    }

    offset += segLength;
  }

  if (xmpParts.length > 0) {
    result.xmp = parseXmp(xmpParts.join('\n'));
  }

  return result;
}

function parseWebp(buf, options) {
  const result = {
    format: 'webp',
    dimensions: { width: null, height: null },
    textChunks: [],
    exif: parseTiffExif(null, options),
    xmp: parseXmp(null),
    comments: [],
    c2paSegments: [],
    c2paContainer: null,
  };

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourCC = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + chunkSize, buf.length);
    const payload = buf.subarray(dataStart, dataEnd);

    if (fourCC === 'VP8 ' && payload.length >= 10) {
      if (payload[3] === 0x9d && payload[4] === 0x01 && payload[5] === 0x2a) {
        result.dimensions.width = payload.readUInt16LE(6) & 0x3fff;
        result.dimensions.height = payload.readUInt16LE(8) & 0x3fff;
      }
    } else if (fourCC === 'VP8L' && payload.length >= 5) {
      if (payload[0] === 0x2f) {
        const bits = payload.readUInt32LE(1);
        result.dimensions.width = (bits & 0x3fff) + 1;
        result.dimensions.height = ((bits >> 14) & 0x3fff) + 1;
      }
    } else if (fourCC === 'VP8X' && payload.length >= 10) {
      result.dimensions.width = (payload[4] | (payload[5] << 8) | (payload[6] << 16)) + 1;
      result.dimensions.height = (payload[7] | (payload[8] << 8) | (payload[9] << 16)) + 1;
    } else if (fourCC === 'EXIF') {
      const parsed = parseTiffExif(payload, options);
      if (parsed.present) result.exif = parsed;
    } else if (fourCC === 'XMP ') {
      const parsed = parseXmp(payload.toString('utf8'));
      if (parsed.present) result.xmp = parsed;
    } else if (fourCC === 'C2PA' || fourCC === 'JUMB' || fourCC === 'caBX' || fourCC === 'jumb') {
      result.c2paSegments.push(payload);
      result.c2paContainer ??= `webp:${fourCC.trim()}`;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (offset + 8 + paddedSize <= offset) break;
    offset += 8 + paddedSize;
  }

  return result;
}

function extractAiMetadata(parsed) {
  const ai = {
    detected: false,
    generators: [],
    prompt: null,
    negativePrompt: null,
    parameters: {},
    workflow: null,
    sources: [],
  };

  const chunksByKeyword = new Map();
  for (const chunk of parsed.textChunks || []) {
    const key = chunk.keyword.toLowerCase();
    if (!chunksByKeyword.has(key)) {
      chunksByKeyword.set(key, chunk);
    }
  }

  // 1. AUTOMATIC1111 / Forge / SD.Next `parameters`
  const paramChunk = chunksByKeyword.get('parameters');
  if (paramChunk && paramChunk.text) {
    const a1111 = parseA1111Parameters(paramChunk.text);
    if (a1111) {
      ai.detected = true;
      addUnique(ai.generators, 'AUTOMATIC1111 / Stable Diffusion');
      addUnique(ai.sources, `png:${paramChunk.chunkType}:${paramChunk.keyword}`);
      ai.prompt = a1111.prompt;
      ai.negativePrompt = a1111.negativePrompt;
      Object.assign(ai.parameters, a1111.parameters);
    }
  }

  // 2. ComfyUI `prompt` and/or `workflow`
  const comfyPromptChunk = chunksByKeyword.get('prompt');
  const comfyWorkflowChunk = chunksByKeyword.get('workflow');
  if (comfyPromptChunk || comfyWorkflowChunk) {
    const comfy = parseComfyUIWorkflow(comfyPromptChunk?.text || null, comfyWorkflowChunk?.text || null);
    if (comfy) {
      ai.detected = true;
      addUnique(ai.generators, 'ComfyUI');
      if (comfyPromptChunk) addUnique(ai.sources, `png:${comfyPromptChunk.chunkType}:${comfyPromptChunk.keyword}`);
      if (comfyWorkflowChunk) addUnique(ai.sources, `png:${comfyWorkflowChunk.chunkType}:${comfyWorkflowChunk.keyword}`);
      ai.prompt ??= comfy.prompt;
      ai.negativePrompt ??= comfy.negativePrompt;
      ai.workflow = comfy.workflow;
      for (const [k, v] of Object.entries(comfy.parameters)) {
        if (ai.parameters[k] === undefined) ai.parameters[k] = v;
      }
    }
  }

  // 3. NovelAI (`Software: NovelAI`, `Comment` JSON, `Description`, `Source`)
  const softwareChunk = chunksByKeyword.get('software');
  const commentChunk = chunksByKeyword.get('comment');
  const descriptionChunk = chunksByKeyword.get('description');
  const sourceChunk = chunksByKeyword.get('source');
  const isNovelAi =
    (softwareChunk && /novelai/i.test(softwareChunk.text)) ||
    (sourceChunk && /novelai|stable diffusion/i.test(sourceChunk.text));
  if (isNovelAi) {
    ai.detected = true;
    addUnique(ai.generators, 'NovelAI');
    if (softwareChunk) addUnique(ai.sources, `png:${softwareChunk.chunkType}:Software`);
    if (commentChunk && commentChunk.text) {
      addUnique(ai.sources, `png:${commentChunk.chunkType}:Comment`);
      try {
        const parsedComment = JSON.parse(commentChunk.text);
        if (parsedComment.prompt) ai.prompt ??= String(parsedComment.prompt).trim();
        if (parsedComment.uc) ai.negativePrompt ??= String(parsedComment.uc).trim();
        if (parsedComment.steps !== undefined) ai.parameters.steps ??= parsedComment.steps;
        if (parsedComment.sampler) ai.parameters.sampler ??= parsedComment.sampler;
        if (parsedComment.scale !== undefined) ai.parameters.cfgScale ??= parsedComment.scale;
        if (parsedComment.seed !== undefined) ai.parameters.seed ??= String(parsedComment.seed);
      } catch {
        // Non-JSON Comment chunk
      }
    }
    if (descriptionChunk && descriptionChunk.text && !ai.prompt) {
      ai.prompt = descriptionChunk.text.trim();
      addUnique(ai.sources, `png:${descriptionChunk.chunkType}:Description`);
    }
  }

  // 4. InvokeAI (`invokeai_metadata` or `sd-metadata` or `Dream`)
  const invokeChunk =
    chunksByKeyword.get('invokeai_metadata') ||
    chunksByKeyword.get('sd-metadata') ||
    chunksByKeyword.get('dream');
  if (invokeChunk && invokeChunk.text) {
    ai.detected = true;
    addUnique(ai.generators, 'InvokeAI');
    addUnique(ai.sources, `png:${invokeChunk.chunkType}:${invokeChunk.keyword}`);
    try {
      const parsedInvoke = JSON.parse(invokeChunk.text);
      if (parsedInvoke.positive_prompt) ai.prompt ??= String(parsedInvoke.positive_prompt);
      if (parsedInvoke.negative_prompt) ai.negativePrompt ??= String(parsedInvoke.negative_prompt);
      if (parsedInvoke.steps !== undefined) ai.parameters.steps ??= parsedInvoke.steps;
      if (parsedInvoke.cfg_scale !== undefined) ai.parameters.cfgScale ??= parsedInvoke.cfg_scale;
      if (parsedInvoke.seed !== undefined) ai.parameters.seed ??= String(parsedInvoke.seed);
      if (parsedInvoke.scheduler) ai.parameters.sampler ??= String(parsedInvoke.scheduler);
      if (parsedInvoke.model?.name) ai.parameters.model ??= String(parsedInvoke.model.name);
      else if (typeof parsedInvoke.model === 'string') ai.parameters.model ??= parsedInvoke.model;
    } catch {
      if (invokeChunk.keyword.toLowerCase() === 'dream') {
        ai.prompt ??= invokeChunk.text.trim();
      }
    }
  }

  // 5. Midjourney PNG `Description` / `Author`
  const authorChunk = chunksByKeyword.get('author');
  if (
    (descriptionChunk && /Job ID:\s*[0-9a-f-]{36}/i.test(descriptionChunk.text)) ||
    (authorChunk && /midjourney/i.test(authorChunk.text))
  ) {
    ai.detected = true;
    addUnique(ai.generators, 'Midjourney');
    if (descriptionChunk) {
      addUnique(ai.sources, `png:${descriptionChunk.chunkType}:Description`);
      ai.prompt ??= descriptionChunk.text.replace(/\s*Job ID:\s*[0-9a-f-]{36}\s*/i, '').trim();
    }
  }

  // 6. EXIF UserComment (A1111 JPEG/WebP often embeds parameters here)
  if (parsed.exif?.userComment) {
    const a1111FromExif = parseA1111Parameters(parsed.exif.userComment);
    if (a1111FromExif) {
      ai.detected = true;
      addUnique(ai.generators, 'AUTOMATIC1111 / Stable Diffusion');
      addUnique(ai.sources, 'exif:UserComment');
      ai.prompt ??= a1111FromExif.prompt;
      ai.negativePrompt ??= a1111FromExif.negativePrompt;
      for (const [k, v] of Object.entries(a1111FromExif.parameters)) {
        if (ai.parameters[k] === undefined) ai.parameters[k] = v;
      }
    }
  }

  // 7. JPEG COM segments (sometimes store A1111/ComfyUI or generator tags)
  for (const comment of parsed.comments || []) {
    const a1111FromCom = parseA1111Parameters(comment);
    if (a1111FromCom) {
      ai.detected = true;
      addUnique(ai.generators, 'AUTOMATIC1111 / Stable Diffusion');
      addUnique(ai.sources, 'jpeg:COM');
      ai.prompt ??= a1111FromCom.prompt;
      ai.negativePrompt ??= a1111FromCom.negativePrompt;
      Object.assign(ai.parameters, a1111FromCom.parameters);
    } else {
      const hints = detectAiHintsInText(comment);
      if (hints.length > 0) {
        ai.detected = true;
        for (const h of hints) addUnique(ai.generators, h);
        addUnique(ai.sources, 'jpeg:COM');
      }
    }
  }

  // 8. EXIF Software / ImageDescription & XMP AI Hints
  for (const [sourceKey, textVal] of [
    ['exif:Software', parsed.exif?.software],
    ['exif:ImageDescription', parsed.exif?.imageDescription],
  ]) {
    const hints = detectAiHintsInText(textVal);
    if (hints.length > 0) {
      ai.detected = true;
      for (const h of hints) addUnique(ai.generators, h);
      addUnique(ai.sources, sourceKey);
    }
  }

  if (parsed.xmp?.aiHints?.length > 0) {
    ai.detected = true;
    for (const h of parsed.xmp.aiHints) addUnique(ai.generators, h);
    addUnique(ai.sources, 'xmp');
  }

  return ai;
}

/**
 * Inspect an image Buffer / Uint8Array in memory (zero dependencies, 100% offline).
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input
 * @param {object} [options]
 * @param {string} [options.fileName]
 * @param {string} [options.filePath]
 * @param {boolean} [options.includeRawGps=false]
 * @param {boolean} [options.includeRawChunks=false]
 */
export function inspectBuffer(input, options = {}) {
  const buf = toBuffer(input);
  let parsed;

  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    parsed = parsePng(buf, options);
  } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    parsed = parseJpeg(buf, options);
  } else if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    parsed = parseWebp(buf, options);
  } else {
    parsed = {
      format: 'unknown',
      dimensions: { width: null, height: null },
      textChunks: [],
      exif: parseTiffExif(null, options),
      xmp: parseXmp(null),
      comments: [],
      c2paSegments: [],
      c2paContainer: null,
    };
  }

  const c2pa = inspectC2pa(parsed.c2paSegments, parsed.c2paContainer);
  const aiMetadata = extractAiMetadata(parsed);

  const report = {
    file: {
      name: options.fileName || (options.filePath ? basename(options.filePath) : null),
      path: options.filePath || null,
      sizeBytes: buf.length,
    },
    format: parsed.format,
    dimensions: parsed.dimensions,
    aiMetadata,
    exif: {
      present: parsed.exif.present,
      make: parsed.exif.make,
      model: parsed.exif.model,
      software: parsed.exif.software,
      dateTimeOriginal: parsed.exif.dateTimeOriginal,
      dateTime: parsed.exif.dateTime,
      lensModel: parsed.exif.lensModel,
      artist: parsed.exif.artist,
      copyright: parsed.exif.copyright,
      exposureTime: parsed.exif.exposureTime,
      fNumber: parsed.exif.fNumber,
      iso: parsed.exif.iso,
      focalLength: parsed.exif.focalLength,
      gps: parsed.exif.gps,
    },
    xmp: {
      present: parsed.xmp.present,
      creatorTool: parsed.xmp.creatorTool,
      software: parsed.xmp.software,
      digitalSourceType: parsed.xmp.digitalSourceType,
      credit: parsed.xmp.credit,
      description: parsed.xmp.description,
      aiHints: parsed.xmp.aiHints,
    },
    comments: parsed.comments || [],
    c2pa,
    tools: { ...SPOTFAKE_TOOLS },
  };

  if (options.includeRawChunks && parsed.textChunks?.length > 0) {
    report.rawTextChunks = parsed.textChunks.map(({ chunkType, keyword, text }) => ({
      chunkType,
      keyword,
      textLength: text.length,
      preview: text.slice(0, 200),
    }));
  }

  return report;
}

/**
 * Inspect an image file from disk.
 *
 * @param {string} filePath
 * @param {object} [options]
 */
export async function inspectFile(filePath, options = {}) {
  const buf = await readFile(filePath);
  return inspectBuffer(buf, {
    ...options,
    filePath,
    fileName: options.fileName || basename(filePath),
  });
}

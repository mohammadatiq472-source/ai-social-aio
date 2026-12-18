#!/usr/bin/env node
/**
 * Decode `EXT_meshopt_compression` bufferViews in a GLB into a plain glTF 2.0 GLB
 * readable by Blender (`bpy.ops.import_scene.gltf`) and uncompressed Python tools.
 *
 * Usage:
 *   node world/tools/kit/unpack_meshopt_glb.mjs <input.glb> <output.glb>
 */

import fs from 'node:fs';
import path from 'node:path';
import { MeshoptDecoder } from '../../node_modules/three/examples/jsm/libs/meshopt_decoder.module.js';

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error('Usage: node world/tools/kit/unpack_meshopt_glb.mjs <input.glb> <output.glb>');
  process.exit(2);
}

await MeshoptDecoder.ready;

const raw = fs.readFileSync(inputPath);
const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
if (view.getUint32(0, true) !== 0x46546c67) {
  throw new Error(`Not a GLB file: ${inputPath}`);
}

let offset = 12;
let jsonChunk = null;
let binChunk = Buffer.alloc(0);

while (offset + 8 <= raw.length) {
  const chunkLength = view.getUint32(offset, true);
  const chunkType = view.getUint32(offset + 4, true);
  const chunkData = raw.subarray(offset + 8, offset + 8 + chunkLength);
  if (chunkType === 0x4e4f534a) {
    jsonChunk = JSON.parse(chunkData.toString('utf8'));
  } else if (chunkType === 0x004e4942) {
    binChunk = chunkData;
  }
  offset += 8 + chunkLength;
}

if (!jsonChunk) {
  throw new Error(`Missing JSON chunk in ${inputPath}`);
}

const gltf = structuredClone(jsonChunk);
const views = gltf.bufferViews ?? [];
const newChunks = [];
let binCursor = 0;

for (let i = 0; i < views.length; i += 1) {
  const bv = views[i];
  const ext = bv.extensions?.EXT_meshopt_compression;
  let bytes;
  if (ext) {
    if ((ext.buffer ?? 0) !== 0) {
      throw new Error(`Unsupported EXT_meshopt_compression buffer index ${ext.buffer} on view ${i}`);
    }
    const srcOff = ext.byteOffset ?? 0;
    const srcLen = ext.byteLength ?? 0;
    const src = new Uint8Array(binChunk.buffer, binChunk.byteOffset + srcOff, srcLen);
    const out = new Uint8Array(ext.count * ext.byteStride);
    MeshoptDecoder.decodeGltfBuffer(
      out,
      ext.count,
      ext.byteStride,
      src,
      ext.mode,
      ext.filter ?? 'NONE',
    );
    bytes = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    delete bv.extensions.EXT_meshopt_compression;
    if (Object.keys(bv.extensions).length === 0) {
      delete bv.extensions;
    }
    if (!bv.byteStride && ext.byteStride && (bv.target === 34962 || !bv.target)) {
      // Only preserve stride on vertex/interleaved views when needed; element views stay scalar.
      if (ext.mode === 'ATTRIBUTES' && ext.byteStride > 0) {
        bv.byteStride = ext.byteStride;
      }
    }
  } else {
    if ((bv.buffer ?? 0) !== 0) {
      throw new Error(`Unsupported non-zero buffer index ${bv.buffer} without EXT_meshopt_compression on view ${i}`);
    }
    const srcOff = bv.byteOffset ?? 0;
    const srcLen = bv.byteLength ?? 0;
    bytes = binChunk.subarray(srcOff, srcOff + srcLen);
  }

  const pad = (4 - (binCursor % 4)) % 4;
  if (pad > 0) {
    newChunks.push(Buffer.alloc(pad, 0));
    binCursor += pad;
  }
  bv.buffer = 0;
  bv.byteOffset = binCursor;
  bv.byteLength = bytes.length;
  newChunks.push(bytes);
  binCursor += bytes.length;
}

const binPad = (4 - (binCursor % 4)) % 4;
if (binPad > 0) {
  newChunks.push(Buffer.alloc(binPad, 0));
  binCursor += binPad;
}

gltf.buffers = [{ byteLength: binCursor }];
for (const key of ['extensionsUsed', 'extensionsRequired']) {
  if (Array.isArray(gltf[key])) {
    gltf[key] = gltf[key].filter((name) => name !== 'EXT_meshopt_compression');
    if (gltf[key].length === 0) delete gltf[key];
  }
}

const rawJson = Buffer.from(JSON.stringify(gltf), 'utf8');
const jsonPad = (4 - (rawJson.length % 4)) % 4;
const jsonBuf = jsonPad > 0 ? Buffer.concat([rawJson, Buffer.alloc(jsonPad, 0x20)]) : rawJson;
const binBuf = Buffer.concat(newChunks);
const totalLength = 12 + 8 + jsonBuf.length + 8 + binBuf.length;

const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(totalLength, 8);

const jsonHdr = Buffer.alloc(8);
jsonHdr.writeUInt32LE(jsonBuf.length, 0);
jsonHdr.writeUInt32LE(0x4e4f534a, 4);

const binHdr = Buffer.alloc(8);
binHdr.writeUInt32LE(binBuf.length, 0);
binHdr.writeUInt32LE(0x004e4942, 4);

fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
fs.writeFileSync(outputPath, Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binBuf]));
console.log(`[unpack_meshopt] ${path.basename(inputPath)}: ${raw.length} -> ${totalLength} bytes (${views.length} bufferViews)`);

#!/usr/bin/env node
/**
 * Shift all vertex Y coordinates in an unpacked plain glTF 2.0 GLB so global `min.y === 0`
 * (and center X/Z midpoint to 0 only in Y? No: ONLY Y -> min.y === 0, preserving X/Z!).
 *
 * Usage:
 *   node world/tools/kit/ground_glb.mjs <in_unpacked.glb> <out_grounded.glb>
 */

import fs from 'node:fs';
import path from 'node:path';

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error('Usage: node world/tools/kit/ground_glb.mjs <in_unpacked.glb> <out_grounded.glb>');
  process.exit(2);
}

const raw = fs.readFileSync(inputPath);
const hdr = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
if (hdr.getUint32(0, true) !== 0x46546c67) {
  throw new Error(`Not a GLB: ${inputPath}`);
}

let offset = 12;
let gltf = null;
let binChunk = Buffer.alloc(0);
while (offset + 8 <= raw.length) {
  const len = hdr.getUint32(offset, true);
  const type = hdr.getUint32(offset + 4, true);
  const slice = raw.subarray(offset + 8, offset + 8 + len);
  if (type === 0x4e4f534a) gltf = JSON.parse(slice.toString('utf8'));
  else if (type === 0x004e4942) binChunk = Buffer.from(slice);
  offset += 8 + len;
}
if (!gltf) throw new Error(`Missing JSON chunk: ${inputPath}`);

const posAccessors = new Set();
for (const mesh of gltf.meshes ?? []) {
  for (const prim of mesh.primitives ?? []) {
    if (typeof prim.attributes?.POSITION === 'number') {
      posAccessors.add(prim.attributes.POSITION);
    }
  }
}

let globalMinY = Number.POSITIVE_INFINITY;
for (const idx of posAccessors) {
  const acc = gltf.accessors[idx];
  if (!acc || acc.componentType !== 5126 || acc.type !== 'VEC3') {
    throw new Error(`Unsupported POSITION accessor format on ${idx}: ${acc?.componentType}/${acc?.type}`);
  }
  const bv = gltf.bufferViews[acc.bufferView];
  const stride = bv.byteStride || 12;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  for (let i = 0; i < acc.count; i += 1) {
    const y = dv.getFloat32(base + i * stride + 4, true);
    if (y < globalMinY) globalMinY = y;
  }
}

if (!Number.isFinite(globalMinY)) {
  throw new Error(`No POSITION vertices found in ${inputPath}`);
}

const shiftY = -globalMinY;
if (Math.abs(shiftY) > 1e-6) {
  const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  for (const idx of posAccessors) {
    const acc = gltf.accessors[idx];
    const bv = gltf.bufferViews[acc.bufferView];
    const stride = bv.byteStride || 12;
    const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < acc.count; i += 1) {
      const p = base + i * stride;
      const x = dv.getFloat32(p, true);
      const y = dv.getFloat32(p + 4, true) + shiftY;
      const z = dv.getFloat32(p + 8, true);
      dv.setFloat32(p + 4, y, true);
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    acc.min = [minX, minY, minZ];
    acc.max = [maxX, maxY, maxZ];
  }
}

const rawJson = Buffer.from(JSON.stringify(gltf), 'utf8');
const jsonPad = (4 - (rawJson.length % 4)) % 4;
const jsonBuf = jsonPad > 0 ? Buffer.concat([rawJson, Buffer.alloc(jsonPad, 0x20)]) : rawJson;
const binPad = (4 - (binChunk.length % 4)) % 4;
const binBuf = binPad > 0 ? Buffer.concat([binChunk, Buffer.alloc(binPad, 0x00)]) : binChunk;

const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
const out = Buffer.alloc(totalLen);
out.writeUInt32LE(0x46546c67, 0);
out.writeUInt32LE(2, 4);
out.writeUInt32LE(totalLen, 8);
out.writeUInt32LE(jsonBuf.length, 12);
out.writeUInt32LE(0x4e4f534a, 16);
jsonBuf.copy(out, 20);
const binHdrOff = 20 + jsonBuf.length;
out.writeUInt32LE(binBuf.length, binHdrOff);
out.writeUInt32LE(0x004e4942, binHdrOff + 4);
binBuf.copy(out, binHdrOff + 8);

fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
fs.writeFileSync(outputPath, out);
console.log(`[ground_glb] ${path.basename(inputPath)}: shiftY=${shiftY.toFixed(4)} -> min.y=0.0`);

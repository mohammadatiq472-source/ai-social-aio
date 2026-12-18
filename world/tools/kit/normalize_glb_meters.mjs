#!/usr/bin/env node
/**
 * Normalize an unpacked plain glTF 2.0 GLB to real-world meters:
 *   - Optional Y rotation (`--rotate-y-deg <deg>` or `--auto-front-z` which rotates -90 deg when dz > dx * 1.15)
 *   - Uniform scale to `--height <m>` or `--max-xz <m>`
 *   - Center X/Z at 0 and ground `min.y === 0`
 *
 * Usage:
 *   node world/tools/kit/normalize_glb_meters.mjs <in.glb> <out.glb> [--height 1.12 | --max-xz 2.55] [--rotate-y-deg -90 | --auto-front-z]
 */

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: node normalize_glb_meters.mjs <in.glb> <out.glb> [--height H | --max-xz M] [--rotate-y-deg DEG | --auto-front-z]');
  process.exit(2);
}

const inputPath = args[0];
const outputPath = args[1];
let targetHeight = null;
let targetMaxXz = null;
let rotateYDeg = 0;
let autoFrontZ = false;

for (let i = 2; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--height') targetHeight = Number(args[++i]);
  else if (a === '--max-xz') targetMaxXz = Number(args[++i]);
  else if (a === '--rotate-y-deg') rotateYDeg = Number(args[++i]);
  else if (a === '--auto-front-z') autoFrontZ = true;
}

const raw = fs.readFileSync(inputPath);
const hdr = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
if (hdr.getUint32(0, true) !== 0x46546c67) throw new Error(`Not a GLB: ${inputPath}`);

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
const normAccessors = new Set();
for (const mesh of gltf.meshes ?? []) {
  for (const prim of mesh.primitives ?? []) {
    if (typeof prim.attributes?.POSITION === 'number') posAccessors.add(prim.attributes.POSITION);
    if (typeof prim.attributes?.NORMAL === 'number') normAccessors.add(prim.attributes.NORMAL);
  }
}

const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);

function readBounds() {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const idx of posAccessors) {
    const acc = gltf.accessors[idx];
    if (!acc || acc.componentType !== 5126 || acc.type !== 'VEC3') {
      throw new Error(`Unsupported POSITION accessor ${idx}`);
    }
    const bv = gltf.bufferViews[acc.bufferView];
    const stride = bv.byteStride || 12;
    const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    for (let i = 0; i < acc.count; i += 1) {
      const p = base + i * stride;
      const x = dv.getFloat32(p, true);
      const y = dv.getFloat32(p + 4, true);
      const z = dv.getFloat32(p + 8, true);
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
  }
  return { minX, minY, minZ, maxX, maxY, maxZ, dx: maxX - minX, dy: maxY - minY, dz: maxZ - minZ };
}

let b = readBounds();
if (autoFrontZ && b.dz > b.dx * 1.15) {
  rotateYDeg = -90;
}

if (Math.abs(rotateYDeg) > 1e-4) {
  const rad = (rotateYDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  for (const idx of new Set([...posAccessors, ...normAccessors])) {
    const acc = gltf.accessors[idx];
    if (!acc || acc.componentType !== 5126 || acc.type !== 'VEC3') continue;
    const bv = gltf.bufferViews[acc.bufferView];
    const stride = bv.byteStride || 12;
    const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    for (let i = 0; i < acc.count; i += 1) {
      const p = base + i * stride;
      const x = dv.getFloat32(p, true);
      const z = dv.getFloat32(p + 8, true);
      dv.setFloat32(p, x * c + z * s, true);
      dv.setFloat32(p + 8, -x * s + z * c, true);
    }
  }
  b = readBounds();
}

let scale = 1.0;
if (targetHeight !== null && Number.isFinite(targetHeight) && b.dy > 1e-5) {
  scale = targetHeight / b.dy;
} else if (targetMaxXz !== null && Number.isFinite(targetMaxXz) && Math.max(b.dx, b.dz) > 1e-5) {
  scale = targetMaxXz / Math.max(b.dx, b.dz);
}

const midX = (b.minX + b.maxX) * 0.5;
const midZ = (b.minZ + b.maxZ) * 0.5;

for (const idx of posAccessors) {
  const acc = gltf.accessors[idx];
  const bv = gltf.bufferViews[acc.bufferView];
  const stride = bv.byteStride || 12;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < acc.count; i += 1) {
    const p = base + i * stride;
    const x = (dv.getFloat32(p, true) - midX) * scale;
    const y = (dv.getFloat32(p + 4, true) - b.minY) * scale;
    const z = (dv.getFloat32(p + 8, true) - midZ) * scale;
    dv.setFloat32(p, x, true);
    dv.setFloat32(p + 4, y, true);
    dv.setFloat32(p + 8, z, true);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  acc.min = [minX, minY, minZ];
  acc.max = [maxX, maxY, maxZ];
}

const finalB = readBounds();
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
console.log(`[normalize_glb_meters] ${path.basename(inputPath)}: rotY=${rotateYDeg} scale=${scale.toFixed(4)} -> size=[${finalB.dx.toFixed(3)}, ${finalB.dy.toFixed(3)}, ${finalB.dz.toFixed(3)}] minY=${finalB.minY.toFixed(4)}`);

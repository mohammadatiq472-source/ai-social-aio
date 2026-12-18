// 世界全景图：把合并世界的瓦片范围 + 水面 + 地标画成一张俯视图。
//
// 为什么需要：`?scene=world` 只能看到出生点周围 600m。要证明"真的扩到了整个珠三角"，
// 需要一张能把 942 片/128×78km 一次看全的图。这张图直接从 index.json 画，
// 不依赖浏览器，也不需要 dev server。
//
// 输出：tmp/world-map/world-overview.png（PNG，无外部依赖，手写 PNG 编码）
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const root = resolve('.');
const index = JSON.parse(readFileSync(resolve(root, 'world/assets/city/world/index.json'), 'utf8'));
const outDir = resolve(root, 'tmp/world-map');
mkdirSync(outDir, { recursive: true });

const [xmin, zmin, xmax, zmax] = index.bounds;
const W = 1600;
const H = Math.round(W * (zmax - zmin) / (xmax - xmin));
const scale = W / (xmax - xmin);

// 每个场景一个颜色（RGB），按片数从多到少分配色相。
const sceneNames = [...new Set(index.tiles.map(tile => tile.scene))];
const palette = [
  [79, 148, 205], [232, 146, 74], [116, 192, 118], [206, 95, 130],
  [151, 126, 209], [222, 199, 92], [95, 197, 190], [198, 124, 96],
  [124, 155, 210], [170, 170, 170], [86, 170, 132], [204, 108, 178],
  [140, 140, 96],
];
const colorOf = new Map(sceneNames.map((name, index) => [name, palette[index % palette.length]]));

// 画布：深色底 + 世界坐标 → 像素
const pixels = new Uint8Array(W * H * 3);
const put = (x, y, rgb, alpha = 1) => {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const offset = (y * W + x) * 3;
  for (let channel = 0; channel < 3; channel++) {
    pixels[offset + channel] = Math.round(pixels[offset + channel] * (1 - alpha) + rgb[channel] * alpha);
  }
};
for (let i = 0; i < pixels.length; i += 3) {
  pixels[i] = 18; pixels[i + 1] = 22; pixels[i + 2] = 28;
}
const toPx = (x, z) => [Math.round((x - xmin) * scale), Math.round((z - zmin) * scale)];

// 1) 水面（先画，垫底）
for (const ring of (index.water?.rings ?? [])) {
  const xs = ring.map(p => p[0]);
  const zs = ring.map(p => p[1]);
  const [x0, z0] = toPx(Math.min(...xs), Math.min(...zs));
  const [x1, z1] = toPx(Math.max(...xs), Math.max(...zs));
  for (let y = z0; y <= z1; y++) {
    for (let x = x0; x <= x1; x++) put(x, y, [30, 62, 96], 0.85);
  }
}

// 2) 瓦片（每个片一个色块，按场景着色）
for (const tile of index.tiles) {
  const [ox, oz] = tile.offset;
  const [bx0, bz0, bx1, bz1] = tile.bounds;
  const [x0, z0] = toPx(bx0 + ox, bz0 + oz);
  const [x1, z1] = toPx(bx1 + ox, bz1 + oz);
  const rgb = colorOf.get(tile.scene) ?? [160, 160, 160];
  // 有楼的片画实一点，空片（只有海）只描边
  const count = tile.counts?.buildings ?? 0;
  const alpha = count > 0 ? 0.75 : 0.2;
  for (let y = z0; y <= z1; y++) {
    for (let x = x0; x <= x1; x++) put(x, y, rgb, alpha);
  }
}

// 3) 出生点（福田）画一个白点
const [sx, sy] = toPx(index.spawn[0], index.spawn[2]);
for (let dy = -4; dy <= 4; dy++) {
  for (let dx = -4; dx <= 4; dx++) {
    if (dx * dx + dy * dy <= 16) put(sx + dx, sy + dy, [255, 255, 255], 1);
  }
}

// ── 最小 PNG 编码（RGB8，无外部依赖）──
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;   // bit depth
ihdr[9] = 2;   // color type: truecolor
const raw = Buffer.alloc((W * 3 + 1) * H);
for (let y = 0; y < H; y++) {
  raw[y * (W * 3 + 1)] = 0; // filter: none
  Buffer.from(pixels.buffer, y * W * 3, W * 3).copy(raw, y * (W * 3 + 1) + 1);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 6 })),
  chunk('IEND', Buffer.alloc(0)),
]);
const path = resolve(outDir, 'world-overview.png');
writeFileSync(path, png);

// 图例（文本输出，方便贴进报告）
const counts = {};
for (const tile of index.tiles) counts[tile.scene] = (counts[tile.scene] ?? 0) + 1;
console.log('世界全景图:', path);
console.log(`${W}x${H}px, 覆盖 ${(xmax - xmin) / 1000}x${(zmax - zmin) / 1000} km`);
console.log('场景配色:');
for (const name of sceneNames) {
  const [r, g, b] = colorOf.get(name);
  console.log(`  ${name.padEnd(18)} ${String(counts[name]).padStart(4)} 片  rgb(${r},${g},${b})`);
}
console.log(`出生点（福田）像素: ${sx},${sy}`);

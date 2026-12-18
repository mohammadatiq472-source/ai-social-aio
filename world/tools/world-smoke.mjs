// 世界索引冒烟：真实 index.json → parseCityIndex → 出生 3×3 → 每片 JSON 可解析。
// 这是"合并世界能进游戏"的最低门槛，不启动浏览器。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseCityIndex, parseCityTile, spawnTileIds, tileDistanceTo, tileWorldBounds } from '../src/city/tiles.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const indexPath = resolve(root, 'assets/city/world/index.json');

const raw = JSON.parse(readFileSync(indexPath, 'utf8'));
const index = parseCityIndex(raw);
console.log('index ok:', index.scene, 'tiles', index.tiles.length, 'bounds', index.bounds);

const withOffset = index.tiles.filter(tile => tile.offset);
console.log('带 offset 的片:', withOffset.length, '/', index.tiles.length);

const spawnIds = spawnTileIds(index);
console.log('出生 3×3:', spawnIds);

let buildings = 0;
let roads = 0;
for (const id of spawnIds) {
  const def = index.tiles.find(tile => tile.id === id);
  // `def.file` 是**相对 `world/index.json` 所在目录**解析的（`new URL(file, baseUrl)`），
// 世界索引在 `assets/city/world/`，所以基准必须是 `assets/city/world`，
// 不是 `assets/city`——后者会把 `../futian/...` 里的 `..` 吃掉，解析成
// `assets/futian/tiles/0_1.json`（ENOENT）。浏览器路径与这里必须是同一个口径。
const payload = JSON.parse(readFileSync(resolve(root, 'assets/city/world', def.file), 'utf8'));
  const parsed = parseCityTile(payload, index, def);
  buildings += parsed.buildings.length;
  roads += parsed.roads.length;
  const dist = tileDistanceTo(index.spawn[0], index.spawn[2], def.bounds, def.offset);
  console.log(`  ${id} scene=${def.scene} 楼=${parsed.buildings.length} 路=${parsed.roads.length} `
    + `dist=${dist.toFixed(1)}m worldBounds=${tileWorldBounds(def).map(v => Math.round(v)).join(',')}`);
}
console.log('出生环合计:', buildings, '栋', roads, '路');

// 全部片的 JSON 都必须能读到（合并后 file 带场景目录前缀，最容易在这里断）
let missing = 0;
for (const def of index.tiles) {
  try {
    const payload = JSON.parse(readFileSync(resolve(root, 'assets/city/world', def.file), 'utf8'));
    if (def.counts) {
      const bad = payload.buildings.length !== def.counts.buildings || payload.roads.length !== def.counts.roads;
      if (bad) { console.log('counts 不符', def.id, def.file); missing += 1; }
    }
  } catch (error) {
    console.log('读不到', def.id, def.file, String(error).slice(0, 80));
    missing += 1;
    if (missing > 5) break;
  }
}
console.log(missing === 0 ? '全部片 JSON 可读且计数一致' : `有 ${missing} 片有问题`);
process.exit(missing === 0 ? 0 : 1);

import { readFileSync } from 'node:fs';
import { parseCityIndex, parseCityTile } from '../src/city/tiles';

const index = parseCityIndex(JSON.parse(readFileSync('assets/city/wutongshan/index.json', 'utf8')));
console.log('索引 OK:', index.tiles.length, '片');
console.log('bounds:', index.bounds);
const first = index.tiles[0]!;
const payload = parseCityTile(
  JSON.parse(readFileSync(`assets/city/wutongshan/${first.file}`, 'utf8')), index, first);
console.log('首片 OK:', first.id);
const terrain = payload.terrain;
if (!terrain) {
  console.log('没有 terrain 字段！');
  process.exit(1);
}
console.log('terrain steps:', terrain.steps, 'gridM:', terrain.gridM);
console.log('高度范围:', Math.min(...terrain.heights), '-', Math.max(...terrain.heights));
console.log('origin:', terrain.originX, terrain.originZ);

// 全片扫描
let maxHeight = 0;
for (const tile of index.tiles) {
  const raw = JSON.parse(readFileSync(`assets/city/wutongshan/${tile.file}`, 'utf8'));
  const parsed = parseCityTile(raw, index, tile);
  if (parsed.terrain) maxHeight = Math.max(maxHeight, ...parsed.terrain.heights);
}
console.log('全片最高:', maxHeight);

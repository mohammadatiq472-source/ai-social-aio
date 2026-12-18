/** 主峰 (16703, -4641) 落在哪片瓦片？该片的最高点是多少？ */
import { readFileSync } from 'node:fs';

const index = JSON.parse(readFileSync('world/assets/city/wutongshan/index.json', 'utf8'));
const PEAK_X = 16703.09;
const PEAK_Z = -4641.81;

console.log('主峰坐标:', PEAK_X, PEAK_Z);
console.log('\n包含该点的瓦片:');
for (const tile of index.tiles) {
  const [minX, minZ, maxX, maxZ] = tile.bounds;
  const inside = PEAK_X >= minX && PEAK_X <= maxX && PEAK_Z >= minZ && PEAK_Z <= maxZ;
  if (!inside) continue;
  const payload = JSON.parse(readFileSync(`world/assets/city/wutongshan/${tile.file}`, 'utf8'));
  const terrain = payload.terrain;
  const max = Math.max(...terrain.heights);
  console.log(`  ${tile.id}: bounds=[${minX}, ${minZ}, ${maxX}, ${maxZ}]`);
  console.log(`    steps=${terrain.steps} origin=(${terrain.originX}, ${terrain.originZ}) 最高=${max}m`);
  // 主峰在该片的局部索引
  const col = Math.round((PEAK_X - terrain.originX) / terrain.gridM);
  const row = Math.round((PEAK_Z - terrain.originZ) / terrain.gridM);
  console.log(`    局部索引 col=${col} row=${row}（steps=${terrain.steps}）`);
  if (col >= 0 && col < terrain.steps && row >= 0 && row < terrain.steps) {
    console.log(`    该点高度=${terrain.heights[row * terrain.steps + col]}m`);
  } else {
    console.log('    超出该片网格范围！');
  }
}

// 全片最高点在哪
let globalMax = -1, globalAt = null;
for (const tile of index.tiles) {
  const payload = JSON.parse(readFileSync(`world/assets/city/wutongshan/${tile.file}`, 'utf8'));
  const terrain = payload.terrain;
  for (let i = 0; i < terrain.heights.length; i++) {
    if (terrain.heights[i] > globalMax) {
      globalMax = terrain.heights[i];
      const row = Math.floor(i / terrain.steps);
      const col = i % terrain.steps;
      globalAt = {
        tile: tile.id,
        x: terrain.originX + col * terrain.gridM,
        z: terrain.originZ + row * terrain.gridM,
      };
    }
  }
}
console.log('\n全片最高:', globalMax, 'm at', JSON.stringify(globalAt));

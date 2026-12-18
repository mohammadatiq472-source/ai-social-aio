import { readFileSync } from 'node:fs';
import { parseCityIndex, tileCityData, indexCoordLimit } from '../src/city/tiles.ts';
import { parseCityData } from '../src/city/data.ts';

const index = parseCityIndex(JSON.parse(readFileSync('assets/city/world/index.json', 'utf8')));
const def = index.tiles.find(t => t.id === '0_0');
const payload = JSON.parse(readFileSync(`assets/city/${def.file}`, 'utf8'));
const data = tileCityData(index, def, payload);

const limit = indexCoordLimit(index);
console.log('coordLimit =', limit);
const rings = data.water?.rings ?? [];
console.log('rings =', rings.length, 'level =', data.water?.level);
let worst = 0;
let worstRing = -1;
rings.forEach((ring, i) => {
  if (ring.length < 3) console.log('  ring', i, 'TOO FEW POINTS', ring.length);
  for (const p of ring) {
    const m = Math.max(Math.abs(p[0]), Math.abs(p[1]));
    if (m > worst) { worst = m; worstRing = i; }
  }
});
console.log('max |coord| =', worst.toFixed(1), 'at ring', worstRing, '(limit', limit, ')');

try {
  parseCityData(data, limit);
  console.log('parseCityData OK');
} catch (error) {
  console.log('FAIL:', error.message);
}

/** 验证 heightfield 参数是否合法：逐片检查 steps^2 == heights.length。 */
import { readFileSync, readdirSync } from 'node:fs';

const dir = 'world/assets/city/wutongshan/tiles';
const files = readdirSync(dir).filter(name => name.endsWith('.json'));
let bad = 0;
for (const file of files) {
  const payload = JSON.parse(readFileSync(`${dir}/${file}`, 'utf8'));
  const terrain = payload.terrain;
  if (!terrain) { console.log(file, '没有 terrain'); bad++; continue; }
  const expected = terrain.steps * terrain.steps;
  const actual = terrain.heights.length;
  const span = (terrain.steps - 1) * terrain.gridM;
  if (expected !== actual) {
    console.log(`${file}: steps=${terrain.steps} 期望 ${expected} 个高度，实际 ${actual}`);
    bad++;
  }
  const maxHeight = Math.max(...terrain.heights);
  const minHeight = Math.min(...terrain.heights);
  if (!Number.isFinite(maxHeight) || maxHeight > 9000) {
    console.log(`${file}: 高度异常 ${minHeight}..${maxHeight}`);
    bad++;
  }
  if (span <= 0) { console.log(`${file}: span=${span}`); bad++; }
}
console.log(`检查 ${files.length} 片，问题 ${bad} 个`);

// 打印第一片的细节
const first = JSON.parse(readFileSync(`${dir}/${files[0]}`, 'utf8')).terrain;
console.log('首片:', {
  steps: first.steps, gridM: first.gridM,
  span: (first.steps - 1) * first.gridM,
  heightsLength: first.heights.length,
  origin: [first.originX, first.originZ],
});

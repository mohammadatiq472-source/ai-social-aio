/**
 * 验证地形几何的三角面朝向与顶点范围。
 *
 * 如果三角形绕序（winding）反了，trimesh 碰撞仍然存在，但 Rapier 的
 * 单面碰撞会从背面穿透——玩家从上方落下时直接穿过。
 */
import { readFileSync } from 'node:fs';

const index = JSON.parse(readFileSync('world/assets/city/wutongshan/index.json', 'utf8'));
const tile = index.tiles.find(entry => entry.id === '3_2') || index.tiles[0];
const payload = JSON.parse(
  readFileSync(`world/assets/city/wutongshan/${tile.file}`, 'utf8'));
const terrain = payload.terrain;

const { steps, gridM, originX, originZ, heights } = terrain;
console.log('瓦片:', tile.id, 'steps:', steps, 'gridM:', gridM);
console.log('origin:', originX, originZ);

// 复刻 buildTerrainGeometry 的索引生成
const a = 0;
const b = a + 1;
const c = a + steps;
const d = c + 1;

function vertex(index) {
  const row = Math.floor(index / steps);
  const col = index % steps;
  return [originX + col * gridM, heights[index], originZ + row * gridM];
}

const va = vertex(a), vb = vertex(b), vc = vertex(c), vd = vertex(d);
console.log('a:', va.map(v => v.toFixed(1)));
console.log('b:', vb.map(v => v.toFixed(1)));
console.log('c:', vc.map(v => v.toFixed(1)));

// 三角形 (a, c, b) 的法线 y 分量
function normalY(p0, p1, p2) {
  const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const v = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
  const cross = [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
  return cross[1];
}

console.log('\n三角 (a,c,b) 法线 y:', normalY(va, vc, vb).toFixed(3), '（应为正 = 朝上）');
console.log('三角 (b,c,d) 法线 y:', normalY(vb, vc, vd).toFixed(3), '（应为正 = 朝上）');
console.log('三角 (a,b,c) 法线 y:', normalY(va, vb, vc).toFixed(3), '（反序对照）');

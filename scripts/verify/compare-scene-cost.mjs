/** 对比：单个小城 vs 合并世界，到底谁慢、慢在哪。 */
import { readFileSync, statSync } from 'node:fs';

const scenes = [
  ['futian', 6, 1132],
  ['luohu', 20, 13296],
  ['hongkong', 221, 43779],
  ['world', 2363, 927009],
];

console.log('场景          片数     建筑      index大小   解析耗时');
console.log('-'.repeat(60));
for (const [scene, tiles, buildings] of scenes) {
  const path = `world/assets/city/${scene}/index.json`;
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    console.log(`${scene}: 读不到 index.json`);
    continue;
  }
  const text = readFileSync(path, 'utf8');
  // 只测 JSON.parse 本身（不含网络、不含几何构建）
  const started = performance.now();
  for (let round = 0; round < 5; round++) JSON.parse(text);
  const parseMs = (performance.now() - started) / 5;
  console.log(
    scene.padEnd(13) +
    String(tiles).padStart(6) +
    String(buildings).padStart(9) +
    `${(size / 1024).toFixed(0)}KB`.padStart(12) +
    `${parseMs.toFixed(1)}ms`.padStart(11));
}

console.log();
console.log('注：这只是 JSON.parse。真实 boot 还包括瓦片下载 + 几何构建 + 物理烘焙。');

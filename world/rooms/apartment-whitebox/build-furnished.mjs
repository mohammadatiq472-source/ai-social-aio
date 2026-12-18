import { spawn as launch } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, quantize, textureCompress } from '@gltf-transform/functions';
import { build } from 'esbuild';
import sharp from 'sharp';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { additionalFurniture, furnishedCollisions, furnishedRooms } from './furnished-plan.mjs';
import { createApartment } from './model.mjs';
import { buildWallParts, ceiling, collisionBoxes, depth, furniture, hallDepth, markers, rooms, spawn, width } from './plan.mjs';
import { rollingDisplay, walnutCollisions, walnutFurniture } from './walnut-plan.mjs';
import { walnutLights } from './walnut-lighting.mjs';
import { actions, activityPlans, initialState, stationRadius, stations } from './apartment-actions.mjs';
import { diningPlates, plateGrip, plateRack, plateReach } from './dining-plate-plan.mjs';

const dir = fileURLToPath(new URL('.', import.meta.url));
const worldTmp = resolve(dir, '../../tmp');
const walnut = process.argv.includes('--walnut');
const [blender = 'blender', outputPath, inputPath] = process.argv.slice(2).filter((arg) => arg !== '--walnut');
const artifactName = walnut ? 'apartment-walnut' : 'apartment-furnished';
const output = resolve(outputPath ?? join(worldTmp, artifactName));
const input = resolve(inputPath ?? join(worldTmp, 'apartment-furnished-inputs'));
const work = join(worldTmp, `${artifactName}-build`);
await Promise.all([mkdir(output, { recursive: true }), mkdir(work, { recursive: true })]);

globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend();
    });
  }
};
const gameplayMarkers = walnut ? markers.filter(([id]) => id === 'spawn-elevator' || id === 'entry-inside') : markers;
const shell = await new GLTFExporter().parseAsync(createApartment({ includeFurniture: false, gameplayMarkers }), { binary: true });
const { openings, parts } = buildWallParts();
const layout = {
  units: 'm',
  axes: { x: 'east', y: 'up', z: 'south' },
  envelope: { width, depth, ceiling, hallDepth },
  spawn,
  rooms,
  doors: openings.filter(({ kind }) => kind === 'door'),
  markers: gameplayMarkers,
  collision: {
    floor: [[0, 0, width, depth], [6.9, depth, 9.7, depth + hallDepth]],
    format: '[centerX, centerZ, width, depth]',
    footprints: walnut ? walnutCollisions : [...collisionBoxes(), ...furnishedCollisions],
  },
  furniture: walnut ? walnutFurniture : [...furniture, ...additionalFurniture],
  ...(walnut ? {
    theme: 'walnut', artifactName, walls: parts, rollingDisplay,
    windows: openings.filter(({ kind }) => kind === 'window'), lighting: walnutLights,
    interaction: {
      version: 3, stationRadius, stations, activities: activityPlans, defaults: initialState(),
      plateHandling: { rack: plateRack, reach: plateReach, plates: diningPlates, grip: plateGrip, forward: '-Z at yaw 0' },
      diningSeats: walnutFurniture.filter(([id]) => id.startsWith('dining-chair-')).map(([id, x, z]) => ({
        id, center: [x, z], faces: 'dining-table', setting: `dining-setting-${Number(id.split('-').at(-1)) - 1}`,
        plate: diningPlates.find(({ chair }) => chair === id).id,
      })),
      actions: [
        ...Object.entries(actions).map(([id, action]) => ({
          id, handler: 'household', label: action.label(initialState()), requires: action.reason ?? null,
          ...(action.field ? { stateField: action.field, takesDesiredState: true } : {}),
          ...(action.move ? { takesPlateId: true, transfer: action.move } : {}),
        })),
        { id: 'display.move', handler: 'display', label: '移动显示屏', requires: '靠近显示屏且路线通畅' },
        { id: 'display.media', handler: 'display', label: '投放本地媒体', requires: '靠近显示屏并选择本地文件' },
      ],
    },
  } : { roomNotes: furnishedRooms }),
};
const spec = join(work, 'apartment-layout.json');
await Promise.all([
  writeFile(join(work, 'shell.glb'), Buffer.from(shell)),
  writeFile(spec, JSON.stringify(layout, null, 2) + '\n', 'utf8'),
]);

await new Promise((accept, reject) => {
  const child = launch(blender, [
    '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
    '--python', join(dir, 'build-furniture.py'), '--', spec, input, output,
  ], { stdio: 'inherit', windowsHide: true });
  child.on('error', reject);
  child.on('exit', (code) => code === 0 ? accept() : reject(new Error(`Blender exited with ${code}`)));
});

const glbPath = join(output, `${artifactName}.glb`);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const document = await io.read(glbPath);
await document.transform(
  dedup(),
  ...(walnut ? [quantize({ pattern: /^(POSITION|NORMAL)$/, quantizePosition: 14, quantizeNormal: 12 })] : []),
  textureCompress({ encoder: sharp, resize: walnut ? [576, 576] : [768, 768], quality: walnut ? 80 : 82, chromaSubsampling: '4:4:4' }),
);
const model = Buffer.from(await io.writeBinary(document));
if (model.byteLength > 8 * 1024 * 1024) console.warn(`Apartment GLB exceeds the 8 MiB room budget: ${model.byteLength}`);
const { outputFiles } = await build({
  absWorkingDir: dir,
  entryPoints: ['preview.mjs'],
  bundle: true,
  write: false,
  minify: true,
  format: 'iife',
  legalComments: 'inline',
});
const html = (await readFile(join(dir, walnut ? 'walnut.html' : 'index.html'), 'utf8'))
  .replaceAll('高层公寓白模', '高层公寓 · 软装预览')
  .replace('三室两卫 · 健身房 · 双工位书房', '暖木与石材 · 三室两卫 · 双工位书房')
  .replace(
    '<script type="module" src="./preview.mjs"></script>',
    () => `<script id="apartment-furnishings" type="application/octet-stream">${model.toString('base64')}</script>\n<script>${outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`,
  );
const provenance = walnut ? await Promise.all([
  readFile(join(input, 'provenance.json'), 'utf8').then(JSON.parse),
  readFile(join(input, 'materials-provenance.json'), 'utf8').then(JSON.parse),
]).then(([models, materials]) => [...models.filter(({ id }) => id !== 'modern_coffee_table_01'), ...materials]) : null;
await Promise.all([
  writeFile(join(output, 'index.html'), html, 'utf8'),
  writeFile(glbPath, model),
  copyFile(spec, join(output, 'apartment-layout.json')),
  provenance ? writeFile(join(output, 'asset-provenance.json'), JSON.stringify(provenance, null, 2) + '\n', 'utf8')
    : copyFile(join(input, 'provenance.json'), join(output, 'asset-provenance.json')),
]);
const dev = join(worldTmp, artifactName);
if (output !== dev) {
  await mkdir(dev, { recursive: true });
  await copyFile(join(output, 'index.html'), join(dev, 'index.html'));
}
console.log(`Furnished apartment: ${output}\nGLB: ${model.length} bytes`);

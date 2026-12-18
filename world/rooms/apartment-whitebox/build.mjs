import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { createApartment } from './model.mjs';
import { buildWallParts, ceiling, collisionBoxes, depth, hallDepth, markers, rooms, spawn, width } from './plan.mjs';

const projectDir = fileURLToPath(new URL('.', import.meta.url));
const outputDir = resolve(process.argv[2] ?? join(projectDir, '../../tmp/apartment-whitebox'));
await mkdir(outputDir, { recursive: true });

// GLTFExporter uses FileReader to serialize its final Blob. Node supplies Blob
// but not FileReader. No images are embedded in this whitebox.
globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend();
    });
  }
};
const model = await new GLTFExporter().parseAsync(createApartment(), { binary: true });

const { outputFiles } = await build({
  absWorkingDir: projectDir,
  entryPoints: ['preview.mjs'],
  bundle: true,
  write: false,
  minify: true,
  format: 'iife',
  legalComments: 'inline',
});
const html = await readFile(join(projectDir, 'index.html'), 'utf8');
const offline = html.replace(
  '<script type="module" src="./preview.mjs"></script>',
  () => `<script>${outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`,
);

const { openings } = buildWallParts();
const layout = {
  units: 'm',
  axes: { x: 'east', y: 'up', z: 'south' },
  envelope: { width, depth, ceiling, hallDepth },
  spawn,
  rooms,
  doors: openings.filter(({ kind }) => kind === 'door'),
  markers,
  collision: {
    floor: [[0, 0, width, depth], [6.9, depth, 9.7, depth + hallDepth]],
    format: '[centerX, centerZ, width, depth]',
    footprints: collisionBoxes(),
  },
};

await Promise.all([
  writeFile(join(outputDir, 'index.html'), offline, 'utf8'),
  writeFile(join(outputDir, 'apartment-whitebox.glb'), Buffer.from(model)),
  writeFile(join(outputDir, 'apartment-layout.json'), JSON.stringify(layout, null, 2) + '\n', 'utf8'),
]);
console.log(`Apartment whitebox: ${outputDir}`);

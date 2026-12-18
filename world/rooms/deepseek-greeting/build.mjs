import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const [kit, vrm, idle, greeting, output = 'world/tmp/deepseek-greeting', ...manual] = process.argv.slice(2);
if (!kit || !vrm || !idle || !greeting || (manual.length && manual.length !== 3)) {
  throw new Error('Usage: node build.mjs <charakuru-directory> <avatar.vrm> <idle.vrma> <greeting.vrma> [output-directory [nod.vrma shake.vrma thinking.vrma]]');
}
const dir = dirname(fileURLToPath(import.meta.url));
const preview = resolve(kit, 'public');
const { outputFiles } = await build({
  absWorkingDir: dir,
  entryPoints: ['scene.mjs'],
  bundle: true,
  minify: true,
  format: 'iife',
  write: false,
  legalComments: 'inline',
  alias: {
    three: join(preview, 'vendor', 'three.module.js'),
    'charakuru-preview': join(preview, 'preview-avatar.mjs'),
  },
});
const template = await readFile(join(dir, 'index.html'), 'utf8');
const paths = [vrm, idle, greeting, ...manual];
const ids = ['avatar', 'idle', 'greeting', 'nod', 'shake', 'thinking'];
const scripts = await Promise.all(paths.map(async (path, index) => {
  const bytes = await readFile(path);
  return `<script id="${ids[index]}" type="application/octet-stream">${bytes.toString('base64')}</script>`;
}));
scripts.push(`<script>${outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`);
const html = template.replace('<script type="module" src="./scene.mjs"></script>', () => scripts.join('\n'));
await mkdir(output, { recursive: true });
await writeFile(join(output, 'index.html'), html, 'utf8');
console.log(resolve(output, 'index.html'));

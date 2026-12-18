import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import sharp from 'sharp';
import { packResidentVrm } from './pack-vrm.mjs';

const showroomRoot = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const buildable = args.includes('--buildable');
const comparison = args.includes('--resident-comparison');
const layoutReview = args.includes('--layout-review');
const residentFromHome = args.includes('--resident-from-home');
const residentFromGreeting = args.includes('--resident-from-greeting');
const diningRehearsal = args.includes('--dining-rehearsal');
const embodiedDining = args.includes('--embodied-dining');
if (embodiedDining && !diningRehearsal) throw new Error('Embodied dining requires --dining-rehearsal');
if (residentFromHome && residentFromGreeting) throw new Error('Choose one resident source page');
const residentFromPage = residentFromHome || residentFromGreeting;
const root = buildable ? resolve(showroomRoot, '../buildable-home') : showroomRoot;
const [furniture = 'D:/AIO-Home-Furniture-20261129',
  target = buildable ? 'D:/AIO-Buildable-Home-20261129' : 'D:/AIO-Home-Showroom-20261129',
  kit, vrm, motionFile, extra] = args.filter((arg) => !['--buildable', '--resident-comparison', '--layout-review', '--resident-from-home', '--resident-from-greeting', '--dining-rehearsal', '--embodied-dining'].includes(arg));
const residentReview = buildable && Boolean(kit && vrm && (residentFromPage && !diningRehearsal ? !motionFile : motionFile));
if (diningRehearsal && (!residentReview || !residentFromGreeting || extra || comparison || layoutReview)) {
  throw new Error('Dining rehearsal requires --buildable --resident-from-greeting, a greeting page and a walking VRMA');
}
if ((kit || vrm || motionFile || residentFromPage) && !residentReview) {
  throw new Error('Character review requires --buildable, the Charakuru directory and VRM + idle VRMA, or an HTML source with --resident-from-home or --resident-from-greeting');
}
const output = resolve(target);
const catalogue = JSON.parse(await readFile(join(furniture, 'catalog.json'), 'utf8'));
const ids = ['rumpled-single-bed', 'double-bed', 'striped-lumbar-cushion', 'folded-wool-throw', 'floor-lamp'];
if (buildable) ids.push('dining_table');
const entries = ids.map((id) => {
  const entry = catalogue.find((item) => item.id === id);
  if (!entry) throw new Error(`Missing furniture ${id}`);
  return entry;
});
const models = Object.fromEntries(await Promise.all(entries.map(async ({ id, glb, glb_bytes }) => {
  const bytes = await readFile(join(furniture, glb));
  if (bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.length !== glb_bytes) throw new Error(`Invalid GLB: ${id}`);
  return [id, bytes.toString('base64')];
})));
if (buildable) {
  const displayKit = await readFile(join(root, 'assets', 'display-kit.glb'));
  models['display-kit'] = displayKit.toString('base64');
}
const previews = buildable ? Object.fromEntries(await Promise.all(entries.map(async ({ id, preview }) => {
  const file = await readFile(join(furniture, preview));
  return [id, `data:image/jpeg;base64,${file.toString('base64')}`];
}))) : null;
const surfaceRoot = resolve(showroomRoot, '../../tmp/apartment-furnished-inputs');
const surfaces = Object.fromEntries(await Promise.all(['oak_wood_planks', 'white_stucco_02'].map(async (id) => {
  const file = await readFile(join(surfaceRoot, id, `${id}_diff_1k.jpg`));
  return [id, `data:image/jpeg;base64,${file.toString('base64')}`];
})));
const finishes = {};
if (buildable) {
  const profiles = {
    oak_wood_planks: ['nor_gl', 'rough'],
    white_stucco_02: ['nor_gl', 'rough'],
    black_walnut_veneer_01: ['diff', 'nor_gl', 'rough'],
    rough_linen: ['diff', 'nor_gl', 'rough'],
  };
  await Promise.all(Object.entries(profiles).map(async ([id, channels]) => {
    finishes[id] = Object.fromEntries(await Promise.all(channels.map(async (channel) => {
      const image = sharp(join(surfaceRoot, id, `${id}_${channel}_1k.jpg`)).resize(640, 640, { fit: 'inside' });
      // Keep the linen's scanned weave as a neutral tint base for both palettes.
      if (id === 'rough_linen' && channel === 'diff') image.greyscale().linear(.48, 139).toColourspace('srgb');
      const file = await image.jpeg({ quality: 83 }).toBuffer();
      return [channel, `data:image/jpeg;base64,${file.toString('base64')}`];
    })));
  }));
}
const { outputFiles: [bundle] } = await build({
  absWorkingDir: root, entryPoints: [diningRehearsal ? 'dining-rehearsal.mjs' : buildable ? 'home.mjs' : 'showroom.mjs'], bundle: true, write: false, minify: true,
  format: 'iife', legalComments: 'inline',
  define: { RESIDENT_COMPARISON: JSON.stringify(comparison), LAYOUT_REVIEW: JSON.stringify(layoutReview) },
  nodePaths: residentReview ? [resolve(showroomRoot, '../../node_modules')] : [],
  alias: residentReview ? { 'charakuru-preview': resolve(kit, 'public/preview-avatar.mjs') } : {},
  plugins: residentReview || !buildable ? [] : [{
    name: 'omit-character-review',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/resident-review\.mjs$/ }, () => ({ path: 'resident-review', namespace: 'empty-review' }));
      builder.onLoad({ filter: /.*/, namespace: 'empty-review' }, () => ({ contents: 'export const loadResident = () => null;' }));
    },
  }],
});
let residentAssets = '';
if (residentReview) {
  const bundled = residentFromPage ? await readFile(vrm, 'utf8') : '';
  residentAssets = (await Promise.all([['resident-model', 'avatar', vrm], ['resident-idle', 'idle', motionFile]].map(async ([id, greetingId, file]) => {
    let source;
    if (residentFromPage) {
      const sourceId = residentFromGreeting ? greetingId : id;
      const tag = bundled.match(new RegExp(`<script id="${sourceId}" type="application/octet-stream">([A-Za-z0-9+/=]+)</script>`));
      if (!tag) throw new Error(`Missing ${sourceId} in resident source page`);
      source = Buffer.from(tag[1], 'base64');
      if (source.length < 12 || source.toString('ascii', 0, 4) !== 'glTF' || source.readUInt32LE(8) !== source.length) {
        throw new Error(`Invalid ${sourceId} in resident source page`);
      }
    } else {
      source = await readFile(file);
    }
    const bytes = id === 'resident-model' && !residentFromHome ? await packResidentVrm(source) : source;
    return `<script id="${id}" type="application/octet-stream">${bytes.toString('base64')}</script>`;
  }))).join('\n');
}
if (diningRehearsal) {
  const clip = await readFile(motionFile);
  if (clip.length < 12 || clip.toString('ascii', 0, 4) !== 'glTF' || clip.readUInt32LE(8) !== clip.length) {
    throw new Error('Invalid walking VRMA');
  }
  residentAssets += `\n<script id="resident-walk" type="application/octet-stream">${clip.toString('base64')}</script>`;
}
if (embodiedDining) {
  const model = await readFile(resolve(showroomRoot, '../../assets/characters/whalegirl.glb'));
  if (model.length < 12 || model.toString('ascii', 0, 4) !== 'glTF' || model.readUInt32LE(8) !== model.length) {
    throw new Error('Invalid whale-girl GLB');
  }
  residentAssets += `\n<script id="whale-girl-model" type="application/octet-stream">${model.toString('base64')}</script>`;
}
const template = await readFile(join(root, diningRehearsal ? 'dining-rehearsal.html' : 'index.html'), 'utf8');
const html = template
  .replace('<!-- LOCAL_ASSETS -->', () => `<script id="local-assets" type="application/json">${JSON.stringify({ models, surfaces, finishes })}</script>`)
  .replace('<!-- FURNITURE_PREVIEWS -->', () => `<script id="furniture-previews" type="application/json">${JSON.stringify(previews)}</script>`)
  .replace('<!-- RESIDENT_ASSETS -->', () => residentAssets)
  .replace('<!-- SHOWROOM_SCRIPT -->', () => `<script>${bundle.text.replace(/<\/script/gi, '<\\/script')}</script>`);
await mkdir(output, { recursive: true });
await writeFile(join(output, 'index.html'), html, 'utf8');
console.log(`Bedroom: ${join(output, 'index.html')} (${Buffer.byteLength(html)} bytes)`);

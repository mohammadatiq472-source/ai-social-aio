/**
 * 城市材质。
 *
 * 注：2026-11-21 一次工具编码事故把部分内联注释写成了乱码；这里已清掉损坏的注释行，
 * 代码与测试保持完整。需要看原注释请翻 git 历史（P2 之前）。
 */
import * as THREE from 'three';
import { LIGHTING_PRESETS, type LightingPreset } from '../render/lighting';
import type { CityBuilding } from './data';
import { PING_AN_ID } from './landmark';
import type { PbrRegistry, PbrSet } from './pbr';

export type FacadeStyle = 'glass' | 'office' | 'stone';
export const FACADE_MODULE = { width: 3.2, height: 3.8, textureSize: 512, columns: 4, rows: 6 } as const;

/**
 *
 */
export type FacadeTint = 'cool' | 'teal' | 'silver';
export const FACADE_TINT_KEYS = ['cool', 'teal', 'silver'] as const;

export interface FacadeTintSpec {
  base: string;
  window: readonly [number, number, number];
  frame: string;
  level: number;
}

export const FACADE_TINTS: Readonly<Record<FacadeTint, FacadeTintSpec>> = {
  cool: { base: '#4f6a7a', window: [0, 8, 16], frame: '#9fb2bb', level: 1 },
  teal: { base: '#4f7168', window: [0, 12, 8], frame: '#9ab8ae', level: 0.97 },
  silver: { base: '#6f6f69', window: [4, 4, 6], frame: '#a8a8a0', level: 1.04 },
};

export function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function facadeTint(id: string): FacadeTint {
  return FACADE_TINT_KEYS[stableHash(id) % FACADE_TINT_KEYS.length]!;
}

// ───────────────────────────── 逐窗亮（窗口 mask + 每窗 hash） ─────────────────────────────

/**
 * 立面窗格在 512² atlas 里的像素矩形。
 *
 * **颜色/粗糙度/metalness/法线/夜间亮窗 mask 全部从这一份矩形来**：以前 mask 想复刻
 * 一遍 inset 公式，改一处忘一处就会"亮的格子比窗偏 2px"；现在只有一个来源。
 *
 * `tone` 是窗面明度扰动（0..1，确定性），不是随机数：同一格每次生成都一样。
 */
export interface FacadeWindowCell {
  column: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tone: number;
}

export function facadeWindowCells(style: FacadeStyle): FacadeWindowCell[] {
  const glass = style === 'glass', size = FACADE_MODULE.textureSize;
  const cellW = size / FACADE_MODULE.columns, cellH = size / FACADE_MODULE.rows;
  const inset = glass ? 1.1 : style === 'office' ? 5 : 3;
  const cells: FacadeWindowCell[] = [];
  for (let row = 0; row < FACADE_MODULE.rows; row++) {
    for (let column = 0; column < FACADE_MODULE.columns * 2; column++) {
      const tone = ((row * 37 + column * 17 + (glass ? 3 : 13)) % 23) / 23;
      cells.push({
        column, row, tone,
        x: column * cellW / 2 + inset,
        y: row * cellH + (glass ? 1 : 10),
        width: cellW / 2 - inset * 2,
        height: cellH - (glass ? 3 : 14),
      });
    }
  }
  return cells;
}

/** 窗格的世界米制间距（与 atlas 的 4 模块 × 每模块 2 窗 / 6 行对齐）。 */
export const WINDOW_PITCH = { x: FACADE_MODULE.width / 2, y: FACADE_MODULE.height } as const;

/** 夜间亮窗 mask 的尺寸/阈值/增益：512² 与立面 atlas 同尺寸、同 repeat。 */
export const WINDOW_MASK = {
  size: FACADE_MODULE.textureSize,
  /** 每扇窗的亮/暗阈值（hash 0..1）：约 55% 的窗亮。 */
  litThreshold: 0.45,
  /** 同样点亮的窗也有明暗差（0.55–1.0），否则整面墙像一块亮板。 */
  minGain: 0.55,
} as const;

/** 立面几何上的顶点属性名：每栋楼一个 0..1 的 hash（屋顶写 -1，永不亮）。 */
export const WINDOW_SEED_ATTRIBUTE = 'windowSeed';
export const WINDOW_SEED_ROOF = -1;

/** 楼栋 id → 窗组 hash（稳定；不同楼/窗组亮暗不同，同一楼每次加载相同）。 */
export function windowSeed(id: string): number {
  return (stableHash(`window:${id}`) % 1000) / 1000;
}

/**
 * 夜间亮窗 mask：只覆盖窗洞的 512² 单通道数据贴图（RGBA 存储，GPU 直读）。
 *
 * 为什么不用 canvas：DataTexture 可离线确定性生成、node 测试能直接断言像素，
 * 也少了 9 次 512² canvas 绘制。mask 与颜色 atlas 用**同一个 repeat/offset 和 flipY**，
 * 所以窗洞逐像素对齐；真实亮暗由顶点属性 `windowSeed` + 窗格 hash 在着色器里决定。
 */
export function windowMaskTexture(style: FacadeStyle): THREE.DataTexture {
  const size = WINDOW_MASK.size;
  const data = new Uint8Array(size * size * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (const cell of facadeWindowCells(style)) {
    const x0 = Math.max(0, Math.ceil(cell.x)), x1 = Math.min(size, Math.floor(cell.x + cell.width));
    const y0 = Math.max(0, Math.ceil(cell.y)), y1 = Math.min(size, Math.floor(cell.y + cell.height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const index = (y * size + x) * 4;
        data[index] = 255; data[index + 1] = 255; data[index + 2] = 255;
      }
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  // CanvasTexture 的 atlas 默认 flipY=true；mask 必须同样翻转，否则窗洞上下错位一格。
  texture.flipY = true;
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / (FACADE_MODULE.width * FACADE_MODULE.columns), 1 / (FACADE_MODULE.height * FACADE_MODULE.rows));
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
  texture.name = `city-window-mask-${style}`;
  return texture;
}

/**
 * 给立面材质装"按窗格 hash 点亮"的着色器补丁。
 *
 * 为什么不用多套 mask 贴图：batch 按 `样式 × 色调` 共享材质，一栋楼一个 mask 变体
 * 会把 draw call 从 9 涨到 9×N；这里保持一张 mask/样式，靠顶点属性 `windowSeed`
 * 把"哪几扇窗亮"变成逐片元 hash。屋顶顶点 seed=-1，永远不会亮。
 *
 * 补丁只改自发光，不动 PBR；`emissiveIntensity` 仍由 `windowEmissiveIntensity()` 白天 0 / 夜间 0.6。
 */
export function installWindowEmissiveShader(material: THREE.Material): void {
  material.onBeforeCompile = shader => {
    shader.vertexShader = `attribute float ${WINDOW_SEED_ATTRIBUTE};\nvarying float vWindowSeed;\nvarying vec2 vWindowUv;\nvarying float vWorldY;\n` + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\nvWindowSeed = ${WINDOW_SEED_ATTRIBUTE};\nvWindowUv = uv;\nvec4 facadeWorldPos = vec4(transformed, 1.0);\n#ifdef USE_INSTANCING\nfacadeWorldPos = instanceMatrix * facadeWorldPos;\n#endif\nvWorldY = (modelMatrix * facadeWorldPos).y;`,
    );
    shader.fragmentShader = 'varying float vWindowSeed;\nvarying vec2 vWindowUv;\nvarying float vWorldY;\n' + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <color_fragment>',
      `#include <color_fragment>
      diffuseColor.rgb *= mix(0.82, 1.0, smoothstep(0.0, 1.8, vWorldY));`,
    );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
      vec2 windowCell = floor(vWindowUv / vec2(${WINDOW_PITCH.x.toFixed(5)}, ${WINDOW_PITCH.y.toFixed(5)}));
      float windowNoise = fract(sin(dot(windowCell + vec2(vWindowSeed * 91.7, vWindowSeed * 47.3), vec2(12.9898, 78.233))) * 43758.5453);
      float windowLit = step(${WINDOW_MASK.litThreshold.toFixed(5)}, windowNoise)
        * mix(${WINDOW_MASK.minGain.toFixed(5)}, 1.0, fract(windowNoise * 17.0));
      totalEmissiveRadiance *= windowLit * step(0.0, vWindowSeed);`,
    );
  };
  material.customProgramCacheKey = () => 'city-window-emissive-v2';
}

// ───────────────────────────── 水面法线（程序生成，不请求资产） ─────────────────────────────

/** 水面法线贴图边长与重复周期（米）。256² 是"看得见细碎反光"与显存的下限折中。 */
export const WATER_NORMAL = { size: 256, meters: 512, scale: 0.0 } as const;

/**
 * 程序法线贴图：几组整数频率的正弦叠加，**可无缝平铺**、确定性、无外部请求。
 *
 * 为什么不是每帧重算：256² 每帧重算会把主线程吃满；这里只生成一次，
 * 运行时改 `offset` 做流动（见 `waterNormalOffset`）。
 */
export function waterNormalTexture(): THREE.DataTexture {
  const size = WATER_NORMAL.size;
  const data = new Uint8Array(size * size * 4);
  const waves = [
    { nx: 2, nz: 3, amp: 1, phase: 0.4 },
    { nx: 5, nz: -2, amp: 0.55, phase: 1.7 },
    { nx: -3, nz: 7, amp: 0.3, phase: 3.1 },
  ];
  const tau = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let du = 0, dv = 0;
      for (const wave of waves) {
        const angle = tau * (wave.nx * u + wave.nz * v) + wave.phase;
        const slope = wave.amp * tau;
        du += slope * wave.nx * Math.cos(angle);
        dv += slope * wave.nz * Math.cos(angle);
      }
      // 高度场 h(u,v) 的切线法线 = normalize(-∂h/∂u, -∂h/∂v, 1)，压到 0..255。
      const nx = -du * 0.02, nz = -dv * 0.02, length = Math.hypot(nx, nz, 1);
      const index = (y * size + x) * 4;
      data[index] = Math.round((nx / length * 0.5 + 0.5) * 255);
      data[index + 1] = Math.round((nz / length * 0.5 + 0.5) * 255);
      data[index + 2] = Math.round((1 / length * 0.5 + 0.5) * 255);
      data[index + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / WATER_NORMAL.meters, 1 / WATER_NORMAL.meters);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  texture.name = 'city-water-normal';
  return texture;
}

/** 水面法线 offset（纹理单位）：纯函数、按秒推进，测试可断言而不用真的等帧。 */
export function waterNormalOffset(seconds: number): [number, number] {
  const t = Number.isFinite(seconds) ? seconds : 0;
  return [t * 0.015, t * 0.011];
}

export const STREET_PALETTE = {
  paving: 0xb7b9b7, asphalt: 0x475259, metal: 0x364e57,
  timber: 0x9d7850, trunk: 0x72634c, leaves: [0x547a48, 0x6b914e, 0x3b6447],
  steel: 0xcad5d5, lamp: 0xffe6b2,
} as const;

/**
 */
export const WATER_COLOR = 0x2e5f73;
export const SHORE_COLOR = 0xe2ece6;
export const RIDGE_COLOR = 0x35485a;

export interface SurfaceMaps { color: THREE.Texture; normal: THREE.Texture; arm: THREE.Texture }
export interface SurfaceAssets { granite: SurfaceMaps; asphalt: SurfaceMaps }

const SURFACE_URLS = {
  granite: {
    color: new URL('../../assets/city/materials/granite-color.webp', import.meta.url).href,
    normal: new URL('../../assets/city/materials/granite-normal.webp', import.meta.url).href,
    arm: new URL('../../assets/city/materials/granite-arm.webp', import.meta.url).href,
  },
  asphalt: {
    color: new URL('../../assets/city/materials/asphalt-color.webp', import.meta.url).href,
    normal: new URL('../../assets/city/materials/asphalt-normal.webp', import.meta.url).href,
    arm: new URL('../../assets/city/materials/asphalt-arm.webp', import.meta.url).href,
  },
};

export async function loadSurfaceAssets(): Promise<SurfaceAssets> {
  const loader = new THREE.TextureLoader();
  const loaded: THREE.Texture[] = [];
  const sets = await Promise.allSettled(Object.entries(SURFACE_URLS).map(async ([name, urls]) => {
    const maps = await Promise.allSettled(Object.entries(urls).map(async ([kind, url]) => {
      const map = await loader.loadAsync(url);
      loaded.push(map);
      map.colorSpace = kind === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
      map.anisotropy = 8;
      const meters = name === 'granite' ? 2 : 3;
      map.repeat.set(1 / meters, 1 / meters);
      return [kind, map] as const;
    }));
    const failed = maps.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw new Error(`街区PBR贴图加载失败：${name}`);
    return [name, Object.fromEntries(maps.map(result => (result as PromiseFulfilledResult<readonly [string, THREE.Texture]>).value))] as const;
  }));
  const failed = sets.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') {
    loaded.forEach(map => map.dispose());
    throw failed.reason;
  }
  return Object.fromEntries(sets.map(result => (result as PromiseFulfilledResult<readonly [string, object]>).value)) as unknown as SurfaceAssets;
}

/**
 * 立面样式。`landmarkIds` 来自数据（`data.landmark` + `data.landmarks[]`）：
 */
export function facadeStyle(building: CityBuilding, landmarkIds?: ReadonlySet<string>): FacadeStyle {
  if (landmarkIds?.has(building.id) || building.id === PING_AN_ID || building.height >= 65) return 'glass';
  return building.height >= 24 ? 'office' : 'stone';
}

export const CITY_LIGHTING: Readonly<Record<string, LightingPreset>> = {
  day: { ...LIGHTING_PRESETS.day!, background: 0xc4d0d8,
    fog: { ...LIGHTING_PRESETS.day!.fog, color: 0xd8d3c9, near: 36, far: 84 },
    sun: { ...LIGHTING_PRESETS.day!.sun, color: 0xfff3e8, intensity: 1.9 },
    hemi: { sky: 0xdbe6ec, ground: 0x77736c, intensity: 0.72 },
    rim: { color: 0xfff1db, intensity: 0 }, envIntensity: 0.6, exposure: 0.92 },
  dusk: { ...LIGHTING_PRESETS.dusk!, background: 0xc4a496,
    fog: { ...LIGHTING_PRESETS.dusk!.fog, color: 0xd3b6a7 },
    hemi: { sky: 0xc8b3bb, ground: 0x665d52, intensity: 0.55 }, rim: { color: 0xffd0ad, intensity: 0 } },
  night: { ...LIGHTING_PRESETS.night!, background: 0x101d32,
    fog: { ...LIGHTING_PRESETS.night!.fog, color: 0x192a40 }, rim: { color: 0x8cbaff, intensity: 0 } },
  storm: { ...LIGHTING_PRESETS.storm!, background: 0x788b96,
    fog: { ...LIGHTING_PRESETS.storm!.fog, color: 0x8a989e },
    hemi: { sky: 0x9facb2, ground: 0x5a605b, intensity: 0.65 }, rim: { color: 0x8a9ca4, intensity: 0 } },
};

function canvas(): HTMLCanvasElement {
  const result = document.createElement('canvas');
  result.width = result.height = FACADE_MODULE.textureSize;
  return result;
}

function atlas(source: HTMLCanvasElement, srgb = false): THREE.CanvasTexture {
  const map = new THREE.CanvasTexture(source);
  map.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = 8;
  map.repeat.set(1 / (FACADE_MODULE.width * FACADE_MODULE.columns), 1 / (FACADE_MODULE.height * FACADE_MODULE.rows));
  return map;
}

function clamp255(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function shade(hex: string, level: number): string {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return `rgb(${clamp255(r * level)},${clamp255(g * level)},${clamp255(b * level)})`;
}

/**
 * LOD1 远景盒子的侧墙顶点色（线性空间，MeshStandardMaterial 的 vertexColors 直接乘光照）。
 *
 * 数值是**实测**得来的，不是凭感觉调的：在 `?scene=baoan-pilot` 默认白天光照下，
 * 把 LOD0 的 glass/office 立面贴图（FACADE_TINTS + 窗洞 mask）和 LOD1 盒子分别渲染在 500m 处，
 * 取屏幕平均色，逐通道迭代到两者差 < 2/255。
 * 近景立面平均色（sRGB 0–255）：cool ≈ (89,102,110)、teal ≈ (88,104,103)、silver ≈ (94,101,104)；
 * 旧值 (0.5,0.64,0.82) 等在同样光照下渲出 (172,187,199)，比近景亮约一倍，天际线上 LOD 切换时"闪白"。
 */
export const TILE_TINT_RGB: Readonly<Record<FacadeTint, readonly [number, number, number]>> = {
  cool: [0.148, 0.181, 0.209],
  teal: [0.146, 0.185, 0.183],
  silver: [0.163, 0.181, 0.192],
};

/**
 *
 */
export const NIGHT_WINDOW_EMISSIVE = 0xffc98a;
export const NIGHT_EMISSIVE_INTENSITY = 0.6;
/**
 * 远景 LOD1 体块没有窗洞贴图，夜里只靠墙色会变成近乎全黑的剪影。
 * 给整面墙一层均匀的暖色自发光，强度 = 窗灯强度 × 这个系数：0.6 × 0.07 ≈ 0.042（线性），
 * 输出约 sRGB (58,42,24)。故意比近景立面夜间平均色 (95,81,65) 暗：近景是黑底上的亮窗点，
 * 远景一整面均匀发光时，按平均色配会读成一堵实心的土黄墙（截图验证过 0.18 就是这样）。
 */
export const LOD1_NIGHT_GLOW = 0.07;

/**
 *
 */
export function windowEmissiveIntensity(state: { current?: string | null; target?: string | null }): number {
  return state.current === 'night' || state.target === 'night' ? NIGHT_EMISSIVE_INTENSITY : 0;
}

export function facadeMaterial(style: FacadeStyle, stoneImage: CanvasImageSource, tint: FacadeTint = 'cool', windowMask?: THREE.Texture, pbr?: PbrRegistry): THREE.MeshPhysicalMaterial {
  // **外部贴图优先**：如果 Tripo 贴图已就位，直接用它，跳过 canvas atlas 绘制。
  // 优先级：地标专属（春笋/腾讯滨海）> 通用（glass-a/brick/concrete）。
  // 为什么地标要单独 key：它们的幕墙模数不同（春笋竖明框 1.5m、腾讯水平遮阳翼 3.9m），
  // 用同一张通用贴图会两栋楼看起来一样，白做。
  const external = pbr?.[style === 'glass' ? 'facade-glass-a' : style === 'stone' ? 'facade-brick' : 'facade-concrete'];
  if (external) {
    const material = new THREE.MeshPhysicalMaterial({
      map: external.color,
      ...(external.normal ? { normalMap: external.normal, normalScale: new THREE.Vector2(.5, .5) } : {}),
      ...(external.arm ? { roughnessMap: external.arm, metalnessMap: external.arm, aoMap: external.arm, aoMapIntensity: .5 } : {}),
      color: 0xffffff,
      roughness: external.arm ? 1 : (style === 'glass' ? .2 : .9),
      metalness: external.arm ? 1 : (style === 'glass' ? .8 : .05),
      clearcoat: style === 'glass' ? .6 : style === 'office' ? .08 : 0, clearcoatRoughness: .18,
      envMapIntensity: style === 'glass' ? 2.2 : style === 'office' ? .95 : .65,
      vertexColors: true,
      ...(windowMask ? { emissiveMap: windowMask, emissive: NIGHT_WINDOW_EMISSIVE, emissiveIntensity: 0 } : {}),
    });
    material.name = `city-facade-${style}-${tint}-pbr`;
    installWindowEmissiveShader(material);
    return material;
  }
  const color = canvas(), roughness = canvas(), metalness = canvas(), normals = canvas();
  const c = color.getContext('2d')!, r = roughness.getContext('2d')!, m = metalness.getContext('2d')!, n = normals.getContext('2d')!;
  const glass = style === 'glass', size = FACADE_MODULE.textureSize;
  const spec = FACADE_TINTS[tint];
  const cellW = size / FACADE_MODULE.columns, cellH = size / FACADE_MODULE.rows;
  const base = glass ? spec.base : style === 'office' ? shade('#6f7a80', spec.level) : shade('#9b8e7c', spec.level);
  c.fillStyle = base; c.fillRect(0, 0, size, size);
  r.fillStyle = glass ? '#777777' : '#dddddd'; r.fillRect(0, 0, size, size);
  m.fillStyle = glass ? '#dddddd' : '#080808'; m.fillRect(0, 0, size, size);
  n.fillStyle = '#8080ff'; n.fillRect(0, 0, size, size);
  if (!glass) {
    c.globalAlpha = style === 'stone' ? 0.30 : 0.10;
    for (let y = 0; y < size; y += cellH) for (let x = 0; x < size; x += cellW) c.drawImage(stoneImage, x, y, cellW, cellH);
    c.globalAlpha = 1;
  }
  for (const cell of facadeWindowCells(style)) {
      const random = cell.tone;
      const { x, y, width, height } = cell;
      const value = Math.round(38 + random * 20);
      // 三种色调的区别主要在窗面：冷蓝偏 B、青绿偏 G、银灰三通道接近。
      const [dr, dg, db] = spec.window;
      c.fillStyle = `rgb(${clamp255((value + dr) * spec.level)},${clamp255((value + dg) * spec.level)},${clamp255((value + db) * spec.level)})`;
      c.fillRect(x, y, width, height);
      if (!glass && random > .72) {
        c.fillStyle = shade('#8b887d', spec.level); c.fillRect(x + 2, y + 2, width - 4, height * .55);
        c.strokeStyle = '#666b6b'; c.lineWidth = .6;
        for (let line = y + 5; line < y + height * .55; line += 3) { c.beginPath(); c.moveTo(x + 2, line); c.lineTo(x + width - 2, line); c.stroke(); }
      }
      c.fillStyle = '#1f2a30'; c.fillRect(x, y + height - 3, width, 3);
      c.fillStyle = glass ? spec.frame : '#8e9694'; c.fillRect(x - 2, y, 2, height);
      const rough = Math.round(32 + random * 19);
      r.fillStyle = `rgb(${rough},${rough},${rough})`; r.fillRect(x, y, width, height);
      m.fillStyle = '#050505'; m.fillRect(x, y, width, height);
      n.fillStyle = `rgb(${Math.round(127 + random * 3)},${Math.round(129 - random * 3)},255)`; n.fillRect(x, y, width, height);
      n.fillStyle = '#a080f0'; n.fillRect(x - 1, y, 1, height);
      n.fillStyle = '#6080f0'; n.fillRect(x + width, y, 1, height);
  }
  // 夜间亮窗：emissiveMap 换成**窗洞 mask**（与颜色 atlas 同尺寸/repeat，逐窗对齐），
  // 不再复用颜色 atlas（那会把窗框/层间带点亮成暖色描边，不是"窗亮"）。
  const colorMap = atlas(color, true);
  const material = new THREE.MeshPhysicalMaterial({
    map: colorMap, emissiveMap: windowMask ?? windowMaskTexture(style), emissive: NIGHT_WINDOW_EMISSIVE, emissiveIntensity: 0,
    roughnessMap: atlas(roughness), metalnessMap: atlas(metalness), normalMap: atlas(normals),
    normalScale: new THREE.Vector2(.22, .22), color: 0xffffff, roughness: 1, metalness: 1,
    clearcoat: glass ? .6 : style === 'office' ? .08 : 0, clearcoatRoughness: .18, envMapIntensity: glass ? 2.2 : style === 'office' ? .95 : .65, vertexColors: true,
  });
  // 逐窗亮暗由顶点 windowSeed + 窗格 hash 在片元着色器里决定（mask 只负责"哪些像素是窗"）。
  installWindowEmissiveShader(material);
  return material;
}

export function pavingMaterial(maps: SurfaceMaps): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ map: maps.color, normalMap: maps.normal, normalScale: new THREE.Vector2(.3, .3),
    roughnessMap: maps.arm, aoMap: maps.arm, aoMapIntensity: .55, roughness: .95, color: 0xffffff, envMapIntensity: 0.28 });
}

export function asphaltMaterial(maps: SurfaceMaps): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ map: maps.color, normalMap: maps.normal, normalScale: new THREE.Vector2(.22, .22),
    roughnessMap: maps.arm, aoMap: maps.arm, aoMapIntensity: .45, roughness: 1, color: 0xc3c7c9, envMapIntensity: 0.35 });
}

export function streetKitMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 1 });
  material.onBeforeCompile = shader => {
    shader.vertexShader = 'attribute vec2 surface; varying vec2 vSurface;\n' + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurface = surface;');
    shader.fragmentShader = 'varying vec2 vSurface;\n' + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor *= vSurface.x;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor *= vSurface.y;');
  };
  return material;
}

/**
 *
 *
 */
export function waterMaterial(): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    color: WATER_COLOR, roughness: 0.05, metalness: 0.3,
    // 256² 程序法线：水面不再是一块死板镜面；运行时只改 offset（见 waterNormalOffset），
    // 不换纹理、不发请求、也不每帧重算。
    normalMap: waterNormalTexture(), normalScale: new THREE.Vector2(WATER_NORMAL.scale, WATER_NORMAL.scale),
    clearcoat: 0.45, clearcoatRoughness: 0.06, envMapIntensity: 2,
    // 水面与远景地坪/岸线在 2–5km 外会 z-fighting：给水面负 offset，让它压过地坪。
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  material.name = 'city-water';
  return material;
}

/**
 *
 */
export function shoreMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ color: SHORE_COLOR, roughness: 0.92, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  material.name = 'city-shore';
  return material;
}

/**
 *
 */
export function roofMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0.04 });
  material.name = 'city-roofs';
  return material;
}

/**
 *
 */
/**
 * 首层带（底商/大堂）的材质：比上部立面更通透的深色玻璃 + 细金属框。
 *
 * 为什么单独一个材质而不是复用 `facadeMaterial(style, tint)`：
 * 首层要的是"低粗糙度 + 高反射 + 深色"的店面玻璃，立面 atlas 是窗格贴图，
 * 首层若也用同一张 atlas，"楼底和 100m 高处长得一样"这个问题就没解决。
 * 单独一份材质 = 多 1 个 draw call（全城合并成一个 `city-groundband`），可控。
 */
export function groundBandMaterial(): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    // 第一版 0x4a5f6b + roughness 0.1 + 高反射，在平光顶点色立面上读成"一整条蓝灰围挡"
    // （用户实拍反馈：像施工围挡、有点透明）。首层带要的是"楼底有一段深色玻璃"，
    // 不是镜面。压暗 + 粗糙度抬到 0.3，反射降到 0.9 倍后仍能读出玻璃，但不再抢立面。
    // 顶点色负责"玻璃/竖梃"的分色（见 geometry.ts `BAND_COLORS`），基色必须留白。
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.45,
    metalness: 0.08,
    clearcoat: 0.2,
    clearcoatRoughness: 0.4,
    // 必须显式绑定反射图（three r170 在 envMap 为空时会用 scene.environmentIntensity 覆盖）。
    envMapIntensity: 0.5,
  });
  material.name = 'city-groundband';
  return material;
}

/**
 * 室内房间材质（v3.2 口袋房间）：顶点色 + 粗一点的石头感，不吃贴图。
 *
 * 为什么不用 PBR 贴图：房间是"进入后 20 秒"的空间，贴图只会增加首屏体积；
 * 顶点色 + 一盏环境光就够读（房间自带天花，城市灯光照不进来）。
 */
export function interiorRoomMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({
    vertexColors: true,
    // **DoubleSide 是必须的**：房间是"从里面看"的壳，墙体/天花的绕序一旦反了，
    // 单面材质会把整间房剔成"白底 + 一块地板"（第一版用户看到的就是天空盒）。
    side: THREE.DoubleSide,
    // 房间在 y=-600，城市的平行光/半球光进不来（没有 GI）。用 Basic + 顶点色里预烘的
    // 明暗（地板最暗、天花最亮、柱子最亮）来读空间，比加 3 盏点光**快一个数量级**
    // （实测 SwiftShader 下点光会把整个场景的材质重编译并掉到 0.2fps）。
    fog: false,
  });
  material.name = 'city-interior-room';
  return material;
}

/**
 * 室内自发光件（天花灯带 / 出口地垫 / 门洞箭头）：Basic + 顶点色。
 * 不吃光、不吃雾（房间在 -600，雾按距离算，这里本来也不会被雾吃掉）。
 */
export function interiorGlowMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, side: THREE.DoubleSide });
  material.name = 'city-interior-glow';
  return material;
}

/**
 * 门口标识材质：发光青色门框 + 地面箭头。
 *
 * `fog: false` 是刻意的：门框是"交互提示"，必须比雾里的远景更亮更实，
 * 否则玩家在 30m 外根本看不出这里能进。
 */
export function interiorPortalMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({
    vertexColors: true,
    fog: false,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
  });
  material.name = 'city-interior-portal';
  return material;
}

export function ridgeMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: true, fog: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  material.name = 'city-ridges';
  return material;
}

/**
 * 出界天际线（赛格/深业上城/大疆/前海世茂）：远景楼体的材质。
 *
 * 为什么是 `MeshBasicMaterial`：这 4 栋在 1.2–1.7km 外、永远在雾里，
 * 打光只会让它们比近景楼还亮（远山已经用 Basic，同一套读法）。
 * 顶点色由 `skyline.ts` 写（±0.05 的逐栋明暗抖动），`fog: false` 让它们保持剪影可读性；
 * **不投影**由 `runtime.mountSkyline()` 负责（材质这边没有阴影开关）。
 *
 * 为什么关雾（2026-11-23 实测）：远景层离相机 1.2–3.5km，场景雾会把 0.36 的灰压成近白，
 * `futian-skyline-east` 截图里两栋楼看起来像"未着色占位"。它本来就该是雾里的深色剪影，
 * 所以关雾、由顶点色自己定调（SKYLINE.base 已按 sRGB→线性写入）。
 */
export function skylineMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: true, fog: false, side: THREE.FrontSide });
  material.name = 'city-skyline';
  return material;
}

export function sidewalkMaterial(maps: SurfaceMaps): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ map: maps.color, normalMap: maps.normal, normalScale: new THREE.Vector2(.4, .4),
    roughnessMap: maps.arm, aoMap: maps.arm, aoMapIntensity: .4, roughness: 1, color: 0xc5c0b6, envMapIntensity: 0.28 });
}

export function carMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .42, metalness: .35, envMapIntensity: 1.2 });
}

// ───────────────────────────── 跨海大桥（深圳湾公路大桥） ─────────────────────────────

/**
 * 跨海大桥材质：顶点色 + 轻微金属（钢箱梁 + 银灰斜拉索）。
 *
 * 与连廊同一个取舍：桥在 1–3km 外看，反射细节看不出来，用 Standard 而不是 Physical。
 * **不透明**：半透明桥面会与下方水面互相排序，俯视时桥面会闪。
 *
 * `envMapIntensity` 必须压到 0.55：海上环境贴图是**整片天空 + 水面**，1.2 会把桥面
 * 直接打爆成白带（截图实测：顶点色 0.46 仍然渲染成 0.95+ 的亮白）。
 * 跨海桥的桥面本来就是深灰钢箱梁，不需要反射去"提亮"它。
 *
 * **外部贴图优先**：如果 `pbr['seabridge-deck']` 已就位（Tripo 贴图），
 * 用真实反照率替代顶点色；否则回退到现在的 7 种灰。
 * 顶点色仍然保留 —— 桥墩/塔/索共用同一个 mesh，只有桥面用贴图时，
 * 其余部件靠顶点色区分，不会一起变成贴图色。
 */
export function seaBridgeMaterial(pbr?: PbrRegistry): THREE.MeshStandardMaterial {
  const set: PbrSet | undefined = pbr?.['seabridge-deck'];
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: set?.arm ? 1 : 0.72,
    metalness: set?.arm ? 1 : 0.15,
    side: THREE.DoubleSide,
    envMapIntensity: 0.55,
    ...(set ? { map: set.color } : {}),
    ...(set?.normal ? { normalMap: set.normal, normalScale: new THREE.Vector2(0.8, 0.8) } : {}),
    ...(set?.arm ? { roughnessMap: set.arm, metalnessMap: set.arm, aoMap: set.arm, aoMapIntensity: 0.6 } : {}),
  });
  material.name = 'city-sea-bridge';
  return material;
}

// ───────────────────────────── 市民中心大屋顶 ─────────────────────────────

/**
 * 大屋顶材质：顶点色 + 中等金属感（蓝色钢屋面板）。
 *
 * 为什么 `metalness: 0.35`：市民中心屋盖是**涂装钢板**，不是镜面玻璃；
 * 金属度太高会把天空反射成一片白，屋顶的蓝色就没了。
 * `roughness: 0.55` 保留一点高光，让 486m 的曲面能读出起伏。
 */
export function roofWaveMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.55,
    metalness: 0.35,
    side: THREE.DoubleSide,
    envMapIntensity: 0.5,
  });
  material.name = 'city-roof-wave';
  return material;
}

/** 壳体面板色：灰蓝半透明膜。太蓝会像塑料棚，太灰在雾里会消失。 */
export const SHELL_PANEL_COLOR = 0x8299a6;/**
 * 面板不透明度。0.55 是"看得见里面两瓣的轮廓、又不会把壳读成一个空洞"的折中：
 * 0.3 在浅灰地面/海面前几乎看不见（只剩肋条，像一张网）；0.7 又把壳内糊死。
 */
export const SHELL_PANEL_OPACITY = 0.55;
/** 肋条色：白/浅灰。春茧的识别色就是白色编织壳。 */
export const SHELL_RIB_COLOR = 0xecf0ef;

/**
 * 壳体面板材质：**半透明、DoubleSide、不写深度**。
 *
 * 为什么 `depthWrite=false`：膜是单层曲面，写深度会把背面那层面板挡掉一半，
 * 从街上抬头看会出现"半边壳消失"；不写深度让两面叠出均匀的膜感。
 * 它**不接收也不投阴影**（半透明壳投满阴影会把壳内压成黑箱）。
 *
 * **外部贴图优先**：`pbr['cocoon-membrane']` 就位时用真实 PTFE 膜贴图，
 * 但**保留半透明**——真实春茧是透光的，贴图不该把这一点吃掉。
 */
export function shellPanelMaterial(pbr?: PbrRegistry): THREE.MeshStandardMaterial {
  const set = pbr?.['cocoon-membrane'];
  const material = new THREE.MeshStandardMaterial({
    color: set ? 0xffffff : SHELL_PANEL_COLOR,
    roughness: set?.arm ? 1 : 0.28,
    metalness: set?.arm ? 1 : 0.14,
    transparent: true,
    opacity: SHELL_PANEL_OPACITY,
    depthWrite: false,
    side: THREE.DoubleSide,
    envMapIntensity: 1.6,
    ...(set ? { map: set.color } : {}),
    ...(set?.normal ? { normalMap: set.normal, normalScale: new THREE.Vector2(0.6, 0.6) } : {}),
    ...(set?.arm ? { roughnessMap: set.arm, metalnessMap: set.arm } : {}),
  });
  material.name = 'city-shell-panels';
  return material;
}

/** 壳体肋条材质：白色细条，轻微金属感（室外钢结构），DoubleSide 兜住绕序。 */
export function shellRibMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: SHELL_RIB_COLOR, roughness: 0.38, metalness: 0.18,
    side: THREE.DoubleSide, envMapIntensity: 1.2,
  });
  material.name = 'city-shell-ribs';
  return material;
}

// ───────────────────────────── 双塔连廊（腾讯滨海） ─────────────────────────────

/**
 * 连廊材质：顶点色 + 轻微金属（玻璃幕墙连廊的金属框）。
 *
 * 为什么用 `MeshStandardMaterial` 而不是物理材质：连廊在 100m 高空、面积极小，
 * 反射细节看不出来；换成 Physical 只会多一次 envMap 采样，白白吃帧。
 * **不透明**（`transparent: false`）：半透明桥面会与背后楼体的窗格互相排序，
 * 从下往上仰视时出现"桥面消失"的闪烁。
 */
export function bridgeMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.42, metalness: 0.22,
    side: THREE.DoubleSide, envMapIntensity: 1.1,
  });
  material.name = 'city-bridges';
  return material;
}



// ───────────────────────────── 绿地（程序草皮纹理，不请求资产） ─────────────────────────────

/** 草皮纹理边长（像素）与重复周期（米）。 */
export const GRASS_TEXTURE = { size: 128, meters: 8 } as const;

function latticeNoise(size: number, cells: number, seed: number): Float32Array {
  const lattice = new Float32Array(cells * cells);
  let state = seed >>> 0;
  for (let i = 0; i < lattice.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    lattice[i] = state / 0x100000000;
  }
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = x / size * cells, fy = y / size * cells;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const tx = fx - x0, ty = fy - y0;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      const at = (ix: number, iy: number): number => lattice[(iy % cells) * cells + (ix % cells)]!;
      const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
      const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
      out[y * size + x] = top + (bottom - top) * sy;
    }
  }
  return out;
}

/**
 * 程序草皮：两层可平铺的值噪声（大块明暗 + 细碎草丛）+ 稀疏暗点，确定性、无外部请求。
 * RGB 是接近中性的明暗（颜色由顶点色按类型给）；A 通道是花坛的"花点"掩码
 * （0.45 = 粉、1 = 黄橙，由着色器换成暖色，只在 `flower` 顶点属性为 1 的地块生效）。
 */
export function grassTexture(): THREE.DataTexture {
  const size = GRASS_TEXTURE.size;
  const broad = latticeNoise(size, 4, 0x51a7), fine = latticeNoise(size, 16, 0x9e3d), speck = latticeNoise(size, 32, 0x7c15);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const shade = 0.8 + 0.22 * broad[i]! + 0.14 * (fine[i]! - 0.5) - (speck[i]! > 0.86 ? 0.1 : 0);
    const value = Math.max(0, Math.min(255, Math.round(shade * 235)));
    data[i * 4] = value;
    data[i * 4 + 1] = Math.min(255, value + 4);
    data[i * 4 + 2] = Math.max(0, value - 6);
    const flower = speck[i]! > 0.93 ? (fine[i]! > 0.5 ? 1 : 0.45) : 0;
    data[i * 4 + 3] = Math.round(flower * 255);
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / GRASS_TEXTURE.meters, 1 / GRASS_TEXTURE.meters);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  texture.name = 'city-grass';
  return texture;
}

/**
 * 绿地材质：程序草皮 × 顶点色（草/林/花坛三种底色），花坛再叠暖色花点。
 * 不要 polygonOffset：地块高度 0.008 已经夹在地面与车行道之间，offset 在远处反而会盖住步道。
 */
export function greenMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ map: grassTexture(), vertexColors: true, roughness: 1, metalness: 0 });
  material.name = 'city-greens';
  material.onBeforeCompile = shader => {
    shader.vertexShader = 'attribute float flower; varying float vFlower;\n' + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvFlower = flower;');
    shader.fragmentShader = 'varying float vFlower;\n' + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>',
      `vec4 sampledDiffuseColor = texture2D( map, vMapUv );
      float speckle = sampledDiffuseColor.a * vFlower;
      diffuseColor.rgb *= sampledDiffuseColor.rgb;`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>',
      `#include <color_fragment>
      vec3 bloom = mix(vec3(0.62, 0.30, 0.30), vec3(0.70, 0.56, 0.20), step(0.75, sampledDiffuseColor.a));
      diffuseColor.rgb = mix(diffuseColor.rgb, bloom, clamp(speckle * 1.4, 0.0, 0.85));`);
  };
  material.customProgramCacheKey = () => 'city-greens-v1';
  return material;
}

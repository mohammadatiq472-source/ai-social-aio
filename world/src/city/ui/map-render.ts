/**
 * 雷达 / 全屏地图 / 手机地图 App 共用的底图烘焙（2026-11-25）。
 *
 * 以前有两份：雷达的深色图（nav.renderMapImage）与手机的浅色图（phone.renderLightMap），
 * 颜色各写各的，同一条路在两张图上不是一个颜色。现在只有一份画法，配色来自 HUD 主题；
 * 每个主题烘一次并缓存（同一份 NavMapData 两张 ~2048 图，切主题不再重烘）。
 */
import { hudColors, type HudTheme } from '../../render/hud-theme';
import type { NavMapData } from './nav';

export const MAP_RESOLUTION = 2048;

export interface MapOrigin { minX: number; minZ: number; mPerPx: number }

export function mapOriginOf(map: NavMapData): MapOrigin {
  const [minX, minZ, maxX, maxZ] = map.bounds;
  const mPerPx = Math.max(Math.max(1, maxX - minX), Math.max(1, maxZ - minZ)) / MAP_RESOLUTION;
  return { minX, minZ, mPerPx };
}

const cache = new WeakMap<NavMapData, Partial<Record<HudTheme, HTMLCanvasElement>>>();

/** 取（或烘）某主题的底图。 */
export function mapImage(map: NavMapData, theme: HudTheme): HTMLCanvasElement {
  const entry = cache.get(map) ?? {};
  const hit = entry[theme];
  if (hit) return hit;
  const image = bakeMapImage(map, theme);
  entry[theme] = image;
  cache.set(map, entry);
  return image;
}

export function bakeMapImage(map: NavMapData, theme: HudTheme): HTMLCanvasElement {
  const c = hudColors(theme);
  const { minX, minZ, mPerPx } = mapOriginOf(map);
  const [, , maxX, maxZ] = map.bounds;
  const width = Math.max(1, Math.round(Math.max(1, maxX - minX) / mPerPx));
  const height = Math.max(1, Math.round(Math.max(1, maxZ - minZ) / mPerPx));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const px = (x: number): number => (x - minX) / mPerPx;
  const pz = (z: number): number => (z - minZ) / mPerPx;
  ctx.fillStyle = c.paper;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = c.water;
  for (const ring of map.water) {
    ctx.beginPath();
    for (let index = 0; index + 1 < ring.length; index += 2) {
      if (index === 0) ctx.moveTo(px(ring[index]!), pz(ring[index + 1]!));
      else ctx.lineTo(px(ring[index]!), pz(ring[index + 1]!));
    }
    ctx.closePath();
    ctx.fill();
  }
  for (const block of map.buildings) {
    ctx.fillStyle = block.h >= 120 ? c.buildingTall : c.building;
    ctx.fillRect(px(block.x - block.w / 2), pz(block.z - block.d / 2),
      Math.max(1, block.w / mPerPx), Math.max(1, block.d / mPerPx));
  }
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const road of map.roads) {
    const widthMeters = Math.max(4, road[0] ?? 8);
    for (const [color, extra] of [[c.roadCasing, 3], [c.road, 0]] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1, widthMeters / mPerPx + extra);
      ctx.beginPath();
      for (let index = 1; index + 1 < road.length; index += 2) {
        if (index === 1) ctx.moveTo(px(road[index]!), pz(road[index + 1]!));
        else ctx.lineTo(px(road[index]!), pz(road[index + 1]!));
      }
      ctx.stroke();
    }
  }
  ctx.fillStyle = c.landmark;
  for (const landmark of map.landmarks) {
    ctx.beginPath();
    ctx.arc(px(landmark.x), pz(landmark.z), 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
  return canvas;
}

/**
 * 统一的航点图钉（三张地图同一个形状和颜色）。(x,y) 是针尖；r 是圆头半径（设备像素）。
 */
export function drawPin(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string, stroke: string): void {
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = Math.max(1.5, r * 0.25);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x - r, y - r * 2.2);
  ctx.arc(x, y - r * 2.8, r, Math.PI * 0.85, Math.PI * 2.15);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

/** 统一的玩家箭头（已 translate+rotate 到玩家位置后调用）。 */
export function drawPlayerArrow(ctx: CanvasRenderingContext2D, s: number, fill: string, stroke: string): void {
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2.5 * s;
  ctx.beginPath();
  ctx.moveTo(0, -11 * s);
  ctx.lineTo(7.5 * s, 9 * s);
  ctx.lineTo(0, 4.5 * s);
  ctx.lineTo(-7.5 * s, 9 * s);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

/** 统一的路线：描边 + 主色实线（Apple 地图口径）。 */
export function strokeRoute(ctx: CanvasRenderingContext2D, scale: number, color: string, halo: string): void {
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash([]);
  ctx.strokeStyle = halo;
  ctx.lineWidth = 8 * scale;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 4.5 * scale;
  ctx.stroke();
}

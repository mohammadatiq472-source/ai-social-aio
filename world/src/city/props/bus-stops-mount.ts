/**
 * 公交站候车亭运行时挂载（T-122 步骤 3）：把 `props/bus-stops.ts` 的摆放表实例化成
 * `st2_bus_stop#v1..v6` 的 InstancedMesh，挂到场景里。
 *
 * 为什么按变体分组：一个变体一份 GLB 几何 → 一个 InstancedMesh 1 个 drawCall；
 * 53 个站落在 1–6 个变体上，drawCall 最多 6。摆放数据/吸附规则全在 `bus-stops.ts`，
 * 这里只做「读 GLB + 摆」。
 *
 * 失败只 warn 不抛（城市照常加载）；候选站的碰撞暂不做（视觉层）。
 */
import * as THREE from 'three';
import { parseCityData, type CityData } from '../data';
import { loadKitRegistry } from '../kit-registry';
import { loadKitAssets, kitAssetKey } from '../kit-gltf';
import { busStopPlacements } from './bus-stops';

export interface MountBusStopsOptions {
  /** 挂到哪个 Group（通常是 renderer.scene）。 */
  group: THREE.Object3D;
  /** 资产根路径（默认从页面相对取 `assets/...`）。 */
  baseUrl?: string;
  /** 场景名（默认 futian）。 */
  scene?: string;
  /** 已解析的城市数据；不给就自己 fetch `assets/city/<scene>.json`。 */
  data?: CityData;
  /** 站亭区域只取这些变体（默认全部）。 */
  variants?: readonly string[];
}

export interface BusStopsMounted {
  stations: number;
  skipped: number;
  meshes: number;
  triangles: number;
  names: string[];
}

export async function mountBusStops(options: MountBusStopsOptions): Promise<BusStopsMounted> {
  const scene = options.scene ?? 'futian';
  const root = (options.baseUrl ?? '').replace(/\/$/, '');
  const prefix = root ? `${root}/` : '';

  const [stopsPayload, city] = await Promise.all([
    fetch(`${prefix}assets/city/metro/bus-stops-${scene}.json`).then(response => {
      if (!response.ok) throw new Error(`bus-stops sidecar HTTP ${response.status}`);
      return response.json();
    }),
    options.data
      ? Promise.resolve(options.data)
      : fetch(`${prefix}assets/city/${scene}.json`).then(response => {
          if (!response.ok) throw new Error(`city data HTTP ${response.status}`);
          return response.json();
        }).then(parseCityData),
  ]);

  const stops = (stopsPayload as { stops?: unknown }).stops;
  if (!Array.isArray(stops) || stops.length === 0) {
    return { stations: 0, skipped: 0, meshes: 0, triangles: 0, names: [] };
  }

  const placements = busStopPlacements(stops, city);
  const placeable = placements.filter(item => !item.skip);

  const registry = await loadKitRegistry(`${prefix}assets/city/kit/registry.json`);
  const assets = await loadKitAssets(registry, `${prefix}assets/city/kit/`, {
    filter: id => id === 'st2_bus_stop',
  });

  const groups = new Map<string, typeof placeable>();
  for (const placement of placeable) {
    const list = groups.get(placement.variant) ?? [];
    list.push(placement);
    groups.set(placement.variant, list);
  }

  const meshes: THREE.InstancedMesh[] = [];
  const names: string[] = [];
  let triangles = 0;
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scaling = new THREE.Vector3(1, 1, 1);
  const axis = new THREE.Vector3(0, 1, 0);

  for (const [variant, list] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (options.variants && !options.variants.includes(variant)) continue;
    const moduleId = list[0]!.moduleId;
    // `bus-stops.ts` 的 variant 已经是完整资产 key（`st2_bus_stop#vN`），不要再拼一次。
    const asset = assets.get(variant) ?? assets.get(kitAssetKey(moduleId, variant.split('#')[1] ?? variant));
    if (!asset) {
      console.warn('[bus-stops] 缺 GLB 资产', variant, [...assets.keys()].slice(0, 8));
      continue;
    }
    const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, list.length);
    mesh.name = `bus-stop-${variant}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    list.forEach((item, index) => {
      position.set(item.x, item.y, item.z);
      quaternion.setFromAxisAngle(axis, item.yaw);
      matrix.compose(position, quaternion, scaling);
      mesh.setMatrixAt(index, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    options.group.add(mesh);
    meshes.push(mesh);
    names.push(mesh.name);
    const geometry = asset.geometry;
    const perTriangle = geometry.index
      ? geometry.index.count / 3
      : (geometry.getAttribute('position')?.count ?? 0) / 3;
    triangles += perTriangle * list.length;
  }

  return {
    stations: placeable.length,
    skipped: placements.length - placeable.length,
    meshes: meshes.length,
    triangles: Math.round(triangles),
    names,
  };
}
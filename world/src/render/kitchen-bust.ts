/**
 * 半身像（真人纪念像）的**显式 opt-in** 加载。
 *
 * ═══════════════ 为什么单独一个文件，而不复用 `PropLayer` ═══════════════
 *
 * `render/props.ts` 的 `PropLayer.placeOne()` 只从 `KITCHEN_PROPS` 里查条目：
 *
 *   const entry = KITCHEN_PROPS.find((p) => p.key === placement.key);
 *   if (!entry) throw new Error(`道具 key 未在 kitchen-props 登记：${placement.key}`);
 *
 * 而 `LIANG_BUST` **刻意不在** `KITCHEN_PROPS` 里——它在 `kitchen-props.ts` 是单独
 * 导出的，`ALL_KITCHEN_ASSETS` 才把它并进来。这是那条线刻意的设计：
 * 真人模型不该和"锅碗瓢盆"混在同一张表里，混进去就容易被顺手塞进某个 LOD 档位。
 *
 * 所以 `propLayer.load([{ key: 'liang-bust', ... }])` 必然失败（实测：
 * "道具 key 未在 kitchen-props 登记"）。要摆它只有两条路：
 *
 *   (a) 改 `props.ts` 的查找逻辑，让它也认 `ALL_KITCHEN_ASSETS`；
 *   (b) 自己加载。
 *
 * 选 (b)。理由：`props.ts` 是 render-glb 那条线的写域，而且那个查找逻辑
 * 本身是对的（"只加载登记在道具表里的东西"是个好约束）。为一个默认关闭的
 * 纪念像去放宽它，等于让**所有**东西都能绕过道具表。
 *
 * ═══════════════ 为什么默认关 ═══════════════
 *
 * 默认状态代表我们推荐的观看方式。我们推荐的是看那件搭在箱子上的围裙——
 * 那是"他在这里干活"的痕迹。半身像是"他死了"的标记。
 * 但要不要看见他的脸，是**家属的权利**，不是我们的判断，所以留了 `?bust=1`。
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { LIANG_BUST, type KitchenProp } from '../assets/kitchen-props';

/** 摆放位置与朝向。 */
export interface BustPlacement {
  /** 底面所在的 y（米）。 */
  pos: readonly [number, number, number];
  /** 绕 y 轴的朝向（弧度）。0 = 模型原始朝向。 */
  yaw?: number;
}

/** 加载结果。 */
export interface BustResult {
  object: THREE.Object3D;
  /** 实际应用的缩放（归一化后最长边 = `realSize`）。 */
  scaleApplied: number;
  triangles: number;
}

/**
 * 加载并摆放半身像。
 *
 * 缩放与贴地逻辑与 `PropLayer` 保持一致（按包围盒**最长边**缩放到 `realSize`，
 * 底面落在 `restY`）—— 不一致的话，同一个人在两套代码里会是两个尺寸。
 *
 * 失败抛异常（调用方决定怎么处理）：这是一件**默认不加载**的东西，
 * 它加载不出来时不该静默，但也不该影响房间——调用方只 warn。
 */
export async function loadBust(
  scene: THREE.Scene,
  placement: BustPlacement,
  baseUrl = './',
): Promise<BustResult> {
  const entry: KitchenProp = LIANG_BUST;
  const url = baseUrl.endsWith('/') ? `${baseUrl}${entry.url}` : `${baseUrl}/${entry.url}`;

  const loader = new GLTFLoader();
  // 这 10 件全部标了 EXT_meshopt_compression required，不注册解码器会抛
  // "no decoder available"。与 `props.ts` 同一条硬前提。
  loader.setMeshoptDecoder(MeshoptDecoder);

  const gltf = await loader.loadAsync(url);
  const model = gltf.scene;

  // 包围盒必须在**原始尺度**下量（先量后缩放，否则 realSize 的公式自我循环）
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const rawLongest = Math.max(size.x, size.y, size.z);
  if (!Number.isFinite(rawLongest) || rawLongest <= 1e-6) {
    throw new Error(`半身像包围盒退化（最长边 ${rawLongest}），资产可能损坏`);
  }

  const scale = entry.realSize / rawLongest;

  const root = new THREE.Group();
  root.name = `prop:${entry.key}`;
  root.add(model);
  root.scale.setScalar(scale);
  root.position.set(placement.pos[0], 0, placement.pos[2]);
  // 贴地：底面落到 restY（`restY` 是底面高度，不是中心）
  root.position.y = entry.restY - box.min.y * scale;
  if (placement.yaw !== undefined) root.rotation.y = placement.yaw;

  let triangles = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const geo = mesh.geometry;
    triangles += geo.index ? geo.index.count / 3 : (geo.attributes['position']?.count ?? 0) / 3;
  });

  scene.add(root);
  return { object: root, scaleApplied: scale, triangles };
}

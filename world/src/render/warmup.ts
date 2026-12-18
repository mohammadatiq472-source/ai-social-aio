/**
 * 首屏着色器预编译（T-025 步骤 2）。
 *
 * 背景（实测，见 `docs/agents/reports/boot-profile.md`）：冷启动时 `city.warmup()` 里的
 * captureEnvironment 会把 26 个 program 一次性同步编译——单条 8.2–9.0s 的长任务，占 ready 的 63%，
 * 期间加载画面的流光完全冻住。
 *
 * 这一层只做一件事：在 `shaders` 阶段、`city.warmup()` 之前把 `renderer.compileAsync()` 打出去，
 * 让驱动用 KHR_parallel_shader_compile 在后台编译、主线程按 10ms 轮询（three 的实现），
 * 流光照常跑；总时长能降多少取决于驱动，**实测才知道**（任务书要求先量再改）。
 *
 * 不改材质、不建 render target、不动渲染状态。预编译失败不抛：它只是加速手段，
 * 坏了也必须让世界照常启动（返回 `ok:false`，调用方照常继续）。
 */
import { WebGLCubeRenderTarget } from 'three';
import type * as THREE from 'three';

export interface WarmupResult {
  /** 结束时 `renderer.info.programs.length`。 */
  programs: number;
  /** 本次新增的 program 数（已经编译过时是 0）。 */
  compiled: number;
  /** 耗时（毫秒）。 */
  ms: number;
  /** `async` = compileAsync（并行编译/轮询），`sync` = 退回 `renderer.compile`。 */
  mode: 'async' | 'sync';
  ok: boolean;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

type RendererWithCompile = {
  info?: { programs?: unknown[] };
  compile?: (scene: THREE.Object3D, camera: THREE.Camera) => unknown;
  compileAsync?: (scene: THREE.Object3D, camera: THREE.Camera) => Promise<unknown>;
};

export async function warmupShaders(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): Promise<WarmupResult> {
  const target = renderer as unknown as RendererWithCompile;
  const programsOf = (): number => target.info?.programs?.length ?? 0;
  const before = programsOf();
  const started = nowMs();
  const mode: WarmupResult['mode'] = typeof target.compileAsync === 'function' ? 'async' : 'sync';
  const compile = async (): Promise<void> => {
    if (mode === 'async') await target.compileAsync!(scene, camera);
    else if (typeof target.compile === 'function') target.compile(scene, camera);
  };
  try {
    await compile();
    // 第二次：临时绑一个渲染目标再编一遍。绑 RT 时 three 用 workingColorSpace（srgb-linear）建 program，
    // 正好是 city.warmup() 里 captureEnvironment 需要的那批变体——否则它们会在那条同步长任务里补编。
    const withTarget = target as unknown as {
      getRenderTarget?: () => unknown;
      setRenderTarget?: (target: unknown) => void;
    };
    if (typeof withTarget.getRenderTarget === 'function' && typeof withTarget.setRenderTarget === 'function') {
      const previous = withTarget.getRenderTarget();
      const cube = new WebGLCubeRenderTarget(16);
      try {
        withTarget.setRenderTarget(cube);
        await compile();
      } finally {
        withTarget.setRenderTarget(previous);
        cube.dispose();
      }
    }
    const after = programsOf();
    return { programs: after, compiled: Math.max(0, after - before), ms: Math.round(nowMs() - started), mode, ok: true };
  } catch (error) {
    // 预编译失败不该挡住启动：保留已编译的部分，让首帧自己去补。
    console.warn('[warmup] 着色器预编译失败，继续启动：', error);
    const after = programsOf();
    return { programs: after, compiled: Math.max(0, after - before), ms: Math.round(nowMs() - started), mode, ok: false };
  }
}
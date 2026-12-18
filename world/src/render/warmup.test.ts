import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { warmupShaders } from './warmup';

/**
 * 预编译契约：优先 compileAsync（并行），不支持就退回 compile；失败不抛；
 * 计时/计数只为日志与验收（真实效果看 verify-boot-loading.py 的 ready 中位数）。
 */
const fakeRenderer = (options: {
  programs?: unknown[];
  compileAsync?: (scene: THREE.Object3D, camera: THREE.Camera) => Promise<unknown>;
  compile?: (scene: THREE.Object3D, camera: THREE.Camera) => unknown;
}) => {
  const programs = options.programs ?? [];
  return {
    programs,
    renderer: {
      info: { programs },
      ...(options.compileAsync ? { compileAsync: options.compileAsync } : {}),
      ...(options.compile ? { compile: options.compile } : {}),
    } as unknown as THREE.WebGLRenderer,
  };
};

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera();

describe('首屏着色器预编译（warmupShaders）', () => {
  it('优先 compileAsync：传入同一个 scene / camera，统计新增 program', async () => {
    const calls: unknown[][] = [];
    const { renderer, programs } = fakeRenderer({
      compileAsync: async (s, c) => {
        calls.push([s, c]);
        programs.push({ name: 'a' }, { name: 'b' }, { name: 'c' });
      },
    });
    const result = await warmupShaders(renderer, scene, camera);
    expect(calls).toEqual([[scene, camera]]);
    expect(result).toMatchObject({ mode: 'async', ok: true, programs: 3, compiled: 3 });
    expect(result.ms).toBeGreaterThanOrEqual(0);
  });

  it('没有 compileAsync 时退回 renderer.compile（mode=sync）', async () => {
    const calls: unknown[][] = [];
    const { renderer, programs } = fakeRenderer({
      compile: (s, c) => {
        calls.push([s, c]);
        programs.push({ name: 'x' }, { name: 'y' });
      },
    });
    const result = await warmupShaders(renderer, scene, camera);
    expect(calls).toEqual([[scene, camera]]);
    expect(result).toMatchObject({ mode: 'sync', ok: true, programs: 2, compiled: 2 });
  });

  it('已经编译过（没有新增 program）时 compiled = 0', async () => {
    const { renderer } = fakeRenderer({ programs: [{ name: 'warm' }], compileAsync: async () => {} });
    const result = await warmupShaders(renderer, scene, camera);
    expect(result).toMatchObject({ programs: 1, compiled: 0, ok: true });
  });

  it('预编译抛错不冒泡：ok=false，世界照常启动', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { renderer } = fakeRenderer({ compileAsync: async () => { throw new Error('boom'); } });
    const result = await warmupShaders(renderer, scene, camera);
    expect(result.ok).toBe(false);
    expect(result.mode).toBe('async');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('两个入口都没有时也不崩（编译 0 个）', async () => {
    const { renderer } = fakeRenderer({});
    const result = await warmupShaders(renderer, scene, camera);
    expect(result).toMatchObject({ mode: 'sync', ok: true, compiled: 0 });
  });
});
describe('warmupShaders：捕获 pass 的第二遍（渲染目标）', () => {
  it('有 get/setRenderTarget 时编两遍、结束后还原目标', async () => {
    const calls: unknown[][] = [];
    const targets: unknown[] = [];
    const programs: unknown[] = [];
    const renderer = {
      info: { programs },
      compileAsync: async (s: THREE.Object3D, c: THREE.Camera) => { calls.push([s, c]); programs.push({}); },
      getRenderTarget: () => 'screen',
      setRenderTarget: (target: unknown) => { targets.push(target); },
    } as unknown as THREE.WebGLRenderer;
    const result = await warmupShaders(renderer, scene, camera);
    expect(calls).toHaveLength(2);
    expect(targets).toHaveLength(2);
    expect(typeof targets[0]).toBe('object');   // 先绑临时立方体目标
    expect(targets[1]).toBe('screen');          // 再还原
    expect(result).toMatchObject({ mode: 'async', ok: true, compiled: 2 });
  });

  it('没有 get/setRenderTarget 时只编一遍（老渲染器/假对象）', async () => {
    let count = 0;
    const renderer = { info: { programs: [] }, compile: () => { count += 1; } } as unknown as THREE.WebGLRenderer;
    const result = await warmupShaders(renderer, scene, camera);
    expect(count).toBe(1);
    expect(result).toMatchObject({ mode: 'sync', compiled: 0 });
  });
});

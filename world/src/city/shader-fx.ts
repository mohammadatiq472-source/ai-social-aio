/**
 * 材质特效（2026-11-25）：湿地面（积水 + 边缘波纹）+ 玻璃幕墙菲涅尔/窗格闪点
 * + B 风格楼体淡窗格（`facadeGrid`，只压暗不发光）。
 *
 * 为什么用 `onBeforeCompile` 注入而不是换整套 ShaderMaterial：
 * - 地面材质已经有 map/normal/roughnessMap（程序化贴图），换 ShaderMaterial 等于把
 *   PBR 光照、阴影、雾全部重写一遍；
 * - 立面是 9 批共享 atlas 的 MeshPhysicalMaterial，换材质会多出 N 个 draw call。
 * 注入只改两处：`roughnessmap_fragment`（湿/玻璃的粗糙度）、`normal_fragment_maps`
 * （积水边缘波纹）、`dithering_fragment`（玻璃掠射加亮/闪点），光照贴图完全不动。
 *
 * **必须组合而不是覆盖**：立面材质已经有一个"逐窗亮灯"补丁
 * （`installWindowEmissiveShader` 的 onBeforeCompile + cacheKey）。早期版本直接赋值，
 * 把夜间亮窗整段覆盖掉了；现在先调用前一个 onBeforeCompile，再把 cacheKey 串起来。
 *
 * 两个开关 uniform 是所有材质共享的对象：A/B 只改 .value，不触发重新编译。
 * `uFxNight`（0/1）与 `uFxRain`（0/1）由 runtime 跟随光照预设写入。
 */
import * as THREE from 'three';

export interface FxFlags {
  wet: boolean;
  glass: boolean;
  /** 夜间招牌/店面自发光。 */
  signs: boolean;
  /** B 风格楼体淡窗格（只压暗 12%，不发光；A 风格不挂这个补丁）。 */
  grid: boolean;
  /** B 风格的夜间亮窗（T-028）：默认开；白天由 nightGain=0 关掉，这个开关只给验收做 A/B。 */
  windows: boolean;
}

/**
 * 淡窗格：等间距世界坐标线，按屏幕导数抗锯齿。
 * `mask *= clamp(spacing / (aa * 4), 0, 1)` 是防摩尔纹的关键：线距落到约 2px 以内时整条线淡出，
 * 否则一个像素里跨好几条线，smoothstep 会退化成"整面墙均匀压暗"。
 * 亮度哈希 `fxHash` 也带在这里：facadeGrid 的亮窗要用，而 NOISE_GLSL 只给 wet/glass/signs 的材质。
 */
const GRID_GLSL = `
float fxHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
float fxGridLine(float coord, float spacing, float width) {
  float d = abs(fract(coord / spacing + 0.5) - 0.5) * spacing;
  float aa = max(fwidth(coord) * 1.2, 1e-4);
  float mask = 1.0 - smoothstep(width * 0.5, width * 0.5 + aa, d);
  return mask * clamp(spacing / (aa * 4.0), 0.0, 1.0);
}
`;

const NOISE_GLSL = `
float fxHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
float fxNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = fxHash(i), b = fxHash(i + vec2(1.0, 0.0));
  float c = fxHash(i + vec2(0.0, 1.0)), d = fxHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
`;

type CompileShader = THREE.Material['onBeforeCompile'];

/**
 * 把我们的补丁接在已有 onBeforeCompile 之后，并把 cacheKey 串起来。
 * 同一材质重复调用时只接一次（`userData.fx` 标记），避免叠加两份注入。
 */
function chain(material: THREE.Material, kind: 'wet' | 'glass' | 'signs' | 'grid', patch: (shader: THREE.WebGLProgramParametersWithUniforms) => void): void {
  if ((material.userData as { fx?: string }).fx) return;
  (material.userData as { fx?: string }).fx = kind;
  const previous: CompileShader = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    patch(shader);
  };
  const previousKey = material.customProgramCacheKey;
  material.customProgramCacheKey = () => `${previousKey.call(material)}|aio-fx-${kind}-v3`;
}

export class MaterialFx {
  readonly uniforms = {
    uFxWet: { value: 1 },
    uFxGlass: { value: 1 },
    uFxNight: { value: 0 },
    uFxRain: { value: 0 },
    uFxTime: { value: 0 },
    uFxSigns: { value: 0 },
    uFxGrid: { value: 0 },
    uFxWindows: { value: 1 },
    uFxNightGain: { value: 0 },
    // T-083：春笋夜间竖向波浪（只写 uniform，不触发重编译）。
    uFxSpringCenter: { value: new THREE.Vector2(0, 0) },
    uFxSpringRadius: { value: 0 },
    uFxSpringHeight: { value: 392.5 },
    uFxSpringFront: { value: 0 },
    uFxSpringGain: { value: 0 },
  };

  private flags: FxFlags = { wet: true, glass: true, signs: true, grid: false, windows: true };
  private isNight = false;
  private wetMaterials: THREE.Material[] = [];
  private glassMaterials: THREE.Material[] = [];
  private signMaterials: THREE.Material[] = [];
  private gridMaterials: THREE.Material[] = [];

  /** 湿地面：低频噪声出积水 mask（雨里覆盖更广）；积水边缘再叠加一层波纹法线。 */
  wet<T extends THREE.Material>(material: T): T {
    chain(material, 'wet', shader => {
      shader.uniforms.uFxWet = this.uniforms.uFxWet;
      shader.uniforms.uFxRain = this.uniforms.uFxRain;
      shader.uniforms.uFxTime = this.uniforms.uFxTime;
      shader.vertexShader = 'varying vec3 vFxWorld;\n' + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvFxWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
      shader.fragmentShader = `uniform float uFxWet;\nuniform float uFxRain;\nuniform float uFxTime;\nvarying vec3 vFxWorld;\n${NOISE_GLSL}\n` + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float fxWetNoise = fxNoise(vFxWorld.xz * 0.35) * 0.62 + fxNoise(vFxWorld.xz * 0.09 + 17.0) * 0.38;
        float fxPuddle = smoothstep(0.50, 0.72, fxWetNoise) * uFxWet;
        // 雨天积水更满（覆盖变广），但不至于整条街变成镜面。
        fxPuddle = min(1.0, fxPuddle * mix(1.0, 1.35, uFxRain));
        roughnessFactor = mix(roughnessFactor, mix(0.42, 0.06, uFxRain), fxPuddle);
        diffuseColor.rgb *= mix(1.0, 0.52, fxPuddle);
        diffuseColor.rgb += fxPuddle * vec3(0.02, 0.028, 0.032);`,
      );
      // 积水边缘的波纹：只改法线（不改几何/贴图），让反射在边缘轻微扭曲。
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        float fxEdge = clamp(fxPuddle * (1.0 - fxPuddle) * 4.0, 0.0, 1.0);
        float fxEps = 0.4;
        vec2 fxWave = vFxWorld.xz * 2.7 + vec2(uFxTime * 0.25, uFxTime * 0.19) * uFxRain;
        float fxN0 = fxNoise(fxWave);
        float fxDx = fxNoise(fxWave + vec2(fxEps, 0.0)) - fxN0;
        float fxDz = fxNoise(fxWave + vec2(0.0, fxEps)) - fxN0;
        float fxRipple = fxEdge * uFxWet * mix(0.35, 0.75, uFxRain);
        // 雨滴落点：每个 ~1.2m 格子一个相位随机的扩散环，只在下雨时出现。
        vec2 fxCellPos = vFxWorld.xz * 0.85;
        vec2 fxCellId = floor(fxCellPos);
        vec2 fxCellLocal = fract(fxCellPos);
        float fxSeed = fxHash(fxCellId);
        float fxPhase = fract(uFxTime * (0.55 + fxSeed * 0.7) + fxSeed);
        float fxRingDist = length(fxCellLocal - 0.5);
        float fxRing = smoothstep(0.045, 0.0, abs(fxRingDist - fxPhase * 0.55)) * (1.0 - fxPhase);
        vec2 fxRingDir = normalize(fxCellLocal - 0.5 + vec2(0.001));
        vec3 fxDrop = vec3(fxRingDir.x, 0.0, fxRingDir.y) * fxRing * fxPuddle * uFxRain * 2.4;
        normal = normalize(normal + (viewMatrix * vec4(fxDx, 0.0, fxDz, 0.0)).xyz * fxRipple * 1.8
          + (viewMatrix * vec4(fxDrop, 0.0)).xyz);`,
      );
    });
    this.wetMaterials.push(material);
    return material;
  }

  /**
   * 玻璃幕墙：世界空间菲涅尔（掠射角反射更强、粗糙度更低），并在掠射处轻微加亮 + 窗格闪点。
   * 不碰 map/emissiveMap；夜间（uFxNight=1）闪点与加成降到 ~35%，让亮窗成为主角。
   */
  glass<T extends THREE.Material>(material: T): T {
    chain(material, 'glass', shader => {
      shader.uniforms.uFxGlass = this.uniforms.uFxGlass;
      shader.uniforms.uFxNight = this.uniforms.uFxNight;
      shader.vertexShader = 'varying vec3 vFxWorld;\nvarying vec3 vFxNormal;\n' + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <beginnormal_vertex>',
        '#include <beginnormal_vertex>\nvFxNormal = normalize(mat3(modelMatrix) * objectNormal);',
      );
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvFxWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
      shader.fragmentShader = `uniform float uFxGlass;\nuniform float uFxNight;\nvarying vec3 vFxWorld;\nvarying vec3 vFxNormal;\n${NOISE_GLSL}\n` + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        vec3 fxView = normalize(cameraPosition - vFxWorld);
        float fxFresnel = pow(1.0 - clamp(dot(normalize(vFxNormal), fxView), 0.0, 1.0), 2.0);
        roughnessFactor = mix(roughnessFactor, 0.035, fxFresnel * uFxGlass);`,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
        float fxNight = mix(1.0, 0.35, uFxNight);
        // 窗格闪点：按 ~0.9m 世界网格 hash（不乘 fresnel，正面也能读出玻璃）。
        float fxCell = fxHash(floor(vFxWorld.xz * 1.1) + floor(vFxWorld.y * 0.9));
        float fxGlint = step(0.90, fxCell) * uFxGlass * fxNight;
        gl_FragColor.rgb += fxFresnel * uFxGlass * vec3(0.09, 0.11, 0.13) * fxNight;
        gl_FragColor.rgb += fxGlint * vec3(0.10, 0.13, 0.16);
        // 室内视差（假）：用 atlas 窗格 UV + 视线偏移采样噪声，窗内亮度随视角变化；
        // 只对 vWindowSeed>=0 的立面段生效（屋顶/无窗段 seed=-1）。
        float fxWindow = step(0.0, vWindowSeed);
        vec2 fxParallax = vWindowUv * 71.0 + fxView.xy * 0.9;
        float fxInterior = fxNoise(fxParallax);
        gl_FragColor.rgb *= mix(1.0, mix(0.90, 1.10, fxInterior), fxWindow * uFxGlass);
        gl_FragColor.rgb += fxWindow * uFxGlass * vec3(0.022, 0.030, 0.038) * max(fxView.y, 0.0);`,
      );
    });
    this.glassMaterials.push(material);
    return material;
  }

  set(patch: Partial<FxFlags> & { nightGain?: number }): FxFlags {
    if (patch.wet !== undefined) {
      this.flags.wet = patch.wet;
      this.uniforms.uFxWet.value = patch.wet ? 1 : 0;
    }
    if (patch.glass !== undefined) {
      this.flags.glass = patch.glass;
      this.uniforms.uFxGlass.value = patch.glass ? 1 : 0;
    }
    if (patch.signs !== undefined) {
      this.flags.signs = patch.signs;
      this.applySignUniform();
    }
    if (patch.grid !== undefined) {
      this.flags.grid = patch.grid;
      this.uniforms.uFxGrid.value = patch.grid ? 1 : 0;
    }
    if (patch.windows !== undefined) {
      this.flags.windows = patch.windows;
      this.uniforms.uFxWindows.value = patch.windows ? 1 : 0;
    }
    if (patch.nightGain !== undefined) this.setNightGain(patch.nightGain);
    return { ...this.flags };
  }

  /**
   * 夜间：0 = 白天/黄昏/暴雨，1 = 夜晚（闪点与菲涅尔加成落回 35%）。
   * `gain` 只驱动 B 风格亮窗的亮度（T-028）：默认随 night 0/1；黄昏传 0.5 即可。
   */
  setNight(on: boolean, gain = on ? 1 : 0): void {
    this.isNight = on;
    this.uniforms.uFxNight.value = on ? 1 : 0;
    this.setNightGain(gain);
    this.applySignUniform();
  }

  /** B 风格亮窗亮度（0 = 全灭，1 = 最亮）。独立于 `night`：黄昏只亮一半、玻璃闪点仍按白天算。 */
  setNightGain(level: number): void {
    this.uniforms.uFxNightGain.value = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  }

  /** T-083 春笋竖向波浪：只写 uniform，不触发重新编译。 */
  setSpringWave(
    center: readonly [number, number], radius: number, height: number, front: number, gain: number,
  ): void {
    (this.uniforms.uFxSpringCenter.value as THREE.Vector2).set(center[0], center[1]);
    this.uniforms.uFxSpringRadius.value = Math.max(0, radius);
    this.uniforms.uFxSpringHeight.value = Math.max(1, height);
    this.uniforms.uFxSpringFront.value = Math.min(1, Math.max(0, front));
    this.uniforms.uFxSpringGain.value = Math.min(1, Math.max(0, gain));
  }

  /** 招牌只在"夜里 + 开关打开"时亮；单独一个 uniform 便于验收 A/B。 */
  private applySignUniform(): void {
    this.uniforms.uFxSigns.value = this.isNight && this.flags.signs ? 1 : 0;
  }

  /** 雨天：0/1（积水覆盖 + 边缘波纹幅度由它放大）。 */
  setRain(on: boolean): void {
    this.uniforms.uFxRain.value = on ? 1 : 0;
  }

  /**
   * 夜间招牌/店面自发光：只给"街面/店招"的顶点色材质注入。
   * 用顶点色选出暖金色（店招）与亮色招牌，夜里加一层自发光；石头/框/玻璃颜色不会被选中。
   * 必须乘 uFxNight，白天完全不亮。
   */
  signs<T extends THREE.Material>(material: T): T {
    chain(material, 'signs', shader => {
      shader.uniforms.uFxSigns = this.uniforms.uFxSigns;
      shader.vertexShader = 'varying vec3 vFxWorld;\n' + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvFxWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
      shader.fragmentShader = `uniform float uFxSigns;
varying vec3 vFxWorld;
${NOISE_GLSL}
` + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
        // 店招金：高红 + 中绿；横幅/暖光招牌。避免选中深色框/灰墙。
        float fxSignMask = smoothstep(0.55, 0.75, vColor.r) * smoothstep(0.32, 0.5, vColor.g)
          * (1.0 - smoothstep(0.55, 0.8, vColor.b));
        // 逐块差异：18% 的招牌今晚没开；其余亮度 0.55–1.0（确定性 hash，刷新不闪）。
        float fxSignSeed = fxHash(floor(vFxWorld.xz * 0.42) + floor(vFxWorld.y * 0.6));
        float fxSignOn = step(0.18, fract(fxSignSeed * 13.7));
        float fxSignGain = 0.55 + 0.45 * fract(fxSignSeed * 7.3);
        // 字迹/图案：招牌没有 UV，用世界坐标做"竖笔画 + 横断行"的灯箱字：
        // 沿墙面的水平轴切成 ~0.4m 的竖条，再按行打断；读作文字/条纹，而不是迷彩或整块光。
        float fxAlong = mix(vFxWorld.z, vFxWorld.x, step(abs(vFxWorld.z), abs(vFxWorld.x)));
        float fxStroke = step(0.42, fract(fxAlong * 2.4 + floor(vFxWorld.y * 6.0) * 0.37));
        float fxRow = smoothstep(0.16, 0.34, abs(fract(vFxWorld.y * 7.5) - 0.5));
        float fxSignBody = mix(0.28, 1.0, fxStroke * fxRow);
        gl_FragColor.rgb += vColor.rgb * fxSignMask * uFxSigns * fxSignOn * fxSignGain * fxSignBody * 0.5;`,
      );
    });
    this.signMaterials.push(material);
    return material;
  }

  /**
   * B 风格楼体淡窗格 + 夜间亮窗（T-024 / T-028）。
   *
   * 窗格线：世界坐标横向层线（3.2m）+ 纵向柱线（3.6m），**只压暗 12%**（不引入新颜色），
   * 只在竖直面、首层以上、400m 内出现。
   * 夜间亮窗：同一套格子里按 (列, 层, 朝向) 整数格哈希点亮约 35%，暖金↔偏白的自发光；
   * 白天 `uFxNightGain=0` 时这一支完全不生效（与 T-024 白天逐像素一致）；
   * 600m 外改成整片均匀暖色（否则远处格点会闪）。
   *
   * 用 world normal 判断竖直面（|y| < 0.3）：屋顶/地面都不画/不亮。
   * 实例化网格（B 风格的 lod1 批）要把 instanceMatrix 乘进 normal 与位置，否则同一批楼会错位。
   */
  facadeGrid<T extends THREE.Material>(material: T): T {
    chain(material, 'grid', shader => {
      shader.uniforms.uFxGrid = this.uniforms.uFxGrid;
      shader.uniforms.uFxWindows = this.uniforms.uFxWindows;
      shader.uniforms.uFxNightGain = this.uniforms.uFxNightGain;
      shader.uniforms.uFxSpringCenter = this.uniforms.uFxSpringCenter;
      shader.uniforms.uFxSpringRadius = this.uniforms.uFxSpringRadius;
      shader.uniforms.uFxSpringHeight = this.uniforms.uFxSpringHeight;
      shader.uniforms.uFxSpringFront = this.uniforms.uFxSpringFront;
      shader.uniforms.uFxSpringGain = this.uniforms.uFxSpringGain;
      shader.vertexShader = 'varying vec3 vFxGridWorld;\nvarying vec3 vFxGridNormal;\n' + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
        vec3 fxGridNormal = objectNormal;
        #ifdef USE_INSTANCING
        fxGridNormal = mat3(instanceMatrix) * fxGridNormal;
        #endif
        vFxGridNormal = normalize(mat3(modelMatrix) * fxGridNormal);`,
      );
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec4 fxGridWorld = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
        fxGridWorld = instanceMatrix * fxGridWorld;
        #endif
        vFxGridWorld = (modelMatrix * fxGridWorld).xyz;`,
      );
      shader.fragmentShader = `uniform float uFxGrid;
uniform float uFxWindows;
uniform float uFxNightGain;
uniform vec2 uFxSpringCenter;
uniform float uFxSpringRadius;
uniform float uFxSpringHeight;
uniform float uFxSpringFront;
uniform float uFxSpringGain;
varying vec3 vFxGridWorld;
varying vec3 vFxGridNormal;
${GRID_GLSL}
` + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // 立面朝 X 时柱线/窗列沿 Z 排；朝 Z 时沿 X 排。
        vec3 fxGridN = normalize(vFxGridNormal);
        float fxGridAlong = mix(vFxGridWorld.x, vFxGridWorld.z, step(abs(fxGridN.z), abs(fxGridN.x)));
        float fxGridVertical = step(abs(fxGridN.y), 0.3);
        if (uFxGrid > 0.0) {
          float fxGridMask = max(
            fxGridLine(vFxGridWorld.y, 3.2, 0.06),
            fxGridLine(fxGridAlong, 3.6, 0.05));
          fxGridMask *= fxGridVertical;                 // 只画竖直面
          fxGridMask *= step(4.5, vFxGridWorld.y);      // 首层留给 Lead 的深色带
          fxGridMask *= 1.0 - smoothstep(250.0, 400.0, distance(cameraPosition, vFxGridWorld));
          // 乘在 diffuse 上（光照之前、线性空间），只变暗、不引入颜色。
          diffuseColor.rgb *= 1.0 - 0.12 * fxGridMask;
        }`,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (uFxWindows > 0.0 && uFxNightGain > 0.0) {
          // 窗格：沿墙 3.6m 一列、3.2m 一层。整数格坐标 + 朝向偏移做哈希，刷新不闪、同格同色。
          vec2 fxWinCell = vec2(floor(fxGridAlong / 3.6) + 17.0 * step(abs(fxGridN.z), abs(fxGridN.x)),
                                floor(vFxGridWorld.y / 3.2));
          vec2 fxWinLocal = vec2(fract(fxGridAlong / 3.6), fract(vFxGridWorld.y / 3.2));
          // 格内留窗框：左右各 ~4%，上下 6%/10%（窗格占 0.84×0.80，35% 亮 ≈ 楼面 23% 的暖色）。
          float fxWinPane = smoothstep(0.04, 0.08, fxWinLocal.x) * (1.0 - smoothstep(0.92, 0.96, fxWinLocal.x))
            * smoothstep(0.06, 0.10, fxWinLocal.y) * (1.0 - smoothstep(0.90, 0.94, fxWinLocal.y));
          float fxWinHash = fxHash(fxWinCell);
          float fxWinOn = step(0.65, fxWinHash);                    // 约 35% 的格子亮
          float fxWinGain = 0.55 + 0.45 * fract(fxWinHash * 13.7);  // 亮的格子再分 0.55–1.0
          // 色值必须是**线性空间**：0xffc46b / 0xffe2b0 的线性等值（直接填 sRGB 分量会被 ACES 冲成白色）。
          vec3 fxWinWarm = mix(vec3(1.0, 0.553, 0.148), vec3(1.0, 0.765, 0.443), fract(fxWinHash * 7.3));
          float fxWinFar = smoothstep(600.0, 900.0, distance(cameraPosition, vFxGridWorld));
          // 远处整片淡成平均亮度（约 35% × 0.775），避免格点在亚像素上闪烁。
          float fxWinMask = mix(fxWinPane * fxWinOn * fxWinGain, 0.27, fxWinFar);
          fxWinMask *= fxGridVertical * step(4.5, vFxGridWorld.y);
          totalEmissiveRadiance += fxWinWarm * fxWinMask * uFxNightGain;
          // T-083：春笋竖向波浪——只加亮圆柱范围内、竖直面上的一条带子，随 front 从底升到顶。
          if (uFxSpringGain > 0.0) {
            float fxSpring = 1.0 - smoothstep(uFxSpringRadius, uFxSpringRadius + 3.0,
              distance(vFxGridWorld.xz, uFxSpringCenter));
            float fxSpringY = clamp(vFxGridWorld.y / uFxSpringHeight, 0.0, 1.0);
            float fxSpringBand = 1.0 - smoothstep(0.0, 0.09, abs(fxSpringY - uFxSpringFront));
            totalEmissiveRadiance += fxWinWarm * fxWinPane * fxSpring * fxSpringBand * uFxSpringGain * uFxNightGain;
          }
        }`,
      );
    });
    this.gridMaterials.push(material);
    return material;
  }

  /** 时间（秒）：驱动雨滴落点涟漪与积水细波；暂停时 worldTime 不涨，涟漪也会停。 */
  setTime(seconds: number): void {
    this.uniforms.uFxTime.value = seconds;
  }

  get state(): FxFlags & { wetMaterials: number; glassMaterials: number; signMaterials: number; gridMaterials: number; night: boolean; nightGain: number; rain: boolean; time: number } {
    return {
      ...this.flags,
      wetMaterials: this.wetMaterials.length,
      glassMaterials: this.glassMaterials.length,
      signMaterials: this.signMaterials.length,
      gridMaterials: this.gridMaterials.length,
      night: this.uniforms.uFxNight.value > 0,
      nightGain: this.uniforms.uFxNightGain.value,
      rain: this.uniforms.uFxRain.value > 0,
      time: this.uniforms.uFxTime.value,
    };
  }
}
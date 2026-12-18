import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import { createVRMAnimationClip, VRMAnimationLoaderPlugin, VRMLookAtQuaternionProxy, type VRMAnimation } from '@pixiv/three-vrm-animation';

export interface LoadedVrmAvatar {
  root: THREE.Group;
  head: THREE.Object3D;
  vrm: VRM;
  clips: THREE.AnimationClip[];
  height: number;
  loadMs: number;
  springChains: number;
  dispose(): void;
}

/** Native VRM meters are preserved. Keep model-local +Z facing and the floor at y=0. */
export async function loadVrmAvatar(
  modelUrl: string,
  animationUrls: Readonly<Record<string, string>>,
): Promise<LoadedVrmAvatar> {
  const start = performance.now();
  const modelLoader = new GLTFLoader().register((parser) => new VRMLoaderPlugin(parser));
  const motionLoader = new GLTFLoader().register((parser) => new VRMAnimationLoaderPlugin(parser));
  const motions = Promise.all(Object.entries(animationUrls).map(async ([name, url]) => {
    const gltf = await motionLoader.loadAsync(url);
    const animation = (gltf.userData.vrmAnimations as VRMAnimation[] | undefined)?.[0];
    if (!animation) throw new Error(`No VRM animation in ${url}`);
    return { name, animation };
  }));

  const [model, animations] = await Promise.allSettled([modelLoader.loadAsync(modelUrl), motions]);
  if (model.status === 'rejected') throw model.reason;
  const { scene, userData, parser } = model.value;
  const vrm = userData.vrm as VRM | undefined;
  try {
    if (animations.status === 'rejected') throw animations.reason;
    const head = vrm?.humanoid.getRawBoneNode('head');
    if (!vrm || !head) throw new Error(`No VRM humanoid with a head bone in ${modelUrl}`);

    VRMUtils.rotateVRM0(vrm);
    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = false;
      const proxy = new VRMLookAtQuaternionProxy(vrm.lookAt);
      proxy.name = 'VRMLookAtQuaternionProxy';
      scene.add(proxy);
    }
    const root = new THREE.Group();
    root.add(scene);
    const bounds = new THREE.Box3().setFromObject(scene);
    const height = bounds.max.y - bounds.min.y;
    if (!Number.isFinite(height) || height <= 0) throw new Error(`Invalid VRM bounds in ${modelUrl}`);
    scene.position.y -= bounds.min.y;
    scene.traverse((node) => {
      if ((node as THREE.SkinnedMesh).isSkinnedMesh) node.frustumCulled = false;
    });
    root.updateMatrixWorld(true);
    vrm.springBoneManager?.reset();

    const clips = animations.value.map(({ name, animation }) => {
      const clip = createVRMAnimationClip(animation, vrm);
      clip.name = name;
      if (!clip.validate()) throw new Error(`Invalid VRM animation ${name}`);
      return clip;
    });
    const springChains = parser.json.extensions?.VRMC_springBone?.springs?.length
      ?? parser.json.extensions?.VRM?.secondaryAnimation?.boneGroups?.length
      ?? 0;
    return {
      root, head, vrm, clips, height, springChains, loadMs: performance.now() - start,
      dispose: () => VRMUtils.deepDispose(scene),
    };
  } catch (err) {
    VRMUtils.deepDispose(scene);
    throw err;
  }
}

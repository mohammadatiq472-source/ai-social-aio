import * as THREE from 'three';
import type { EntityId } from '../core/types';
import type { ActorSource } from '../net/agent-bridge';
import type { AgentEyeCapture, AgentEyeFacing } from '../net/agent-bridge';
import { FACE_CAM } from './camera';
import { CAPSULE_CENTER_HEIGHT } from '../interact/player';

export const AGENT_EYE_WIDTH = 256;
export const AGENT_EYE_HEIGHT = 192;
const COMPASS: readonly AgentEyeFacing[] = ['南', '东南', '东', '东北', '北', '西北', '西', '西南'];

export interface AgentEyeScene {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: { camera: THREE.PerspectiveCamera };
  actors: ActorSource;
  roots: (entityId: EntityId) => THREE.Object3D | undefined;
}

export interface AgentEyePose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly facing: AgentEyeFacing;
  readonly forward: readonly [number, number, number];
}

/**
 * 当前眼高是固定身体估算：胶囊中心换算到脚底后，沿用现有正面特写视线高度。
 * 它不是每副 VRM 的实测眼球高度；换身体后需要重新标定。
 */
export function agentEyePose(
  actor: {
    transform: {
      p: readonly [number, number, number];
      r?: readonly [number, number, number, number];
    };
  },
  renderedYaw?: number,
): AgentEyePose {
  const [centerX, centerY, centerZ] = actor.transform.p;
  const yaw = renderedYaw ?? quatYaw(actor.transform.r);
  const sector = Math.round(yaw / (Math.PI / 4));
  return {
    x: centerX,
    y: centerY - CAPSULE_CENTER_HEIGHT + FACE_CAM.lookHeight,
    z: centerZ,
    yaw,
    facing: COMPASS[((sector % 8) + 8) % 8]!,
    forward: [Math.sin(yaw), 0, Math.cos(yaw)],
  };
}

export async function renderAgentEye(
  entityId: EntityId,
  { renderer, scene, camera, actors, roots }: AgentEyeScene,
): Promise<AgentEyeCapture> {
  const actor = actors.getActor(entityId);
  if (!actor) throw new Error('actor is not in the world');
  if (renderer.getContext().isContextLost()) throw new Error('WebGL context is lost');

  const actorRoot = roots(entityId);
  const pose = agentEyePose(actor, actorRoot?.rotation.y);
  const forward = new THREE.Vector3(...pose.forward);
  const eyeCamera = new THREE.PerspectiveCamera(
    camera.camera.fov,
    AGENT_EYE_WIDTH / AGENT_EYE_HEIGHT,
    camera.camera.near,
    camera.camera.far,
  );
  eyeCamera.position.set(pose.x, pose.y, pose.z);
  eyeCamera.lookAt(eyeCamera.position.clone().add(forward));
  eyeCamera.updateMatrixWorld(true);

  const target = new THREE.WebGLRenderTarget(AGENT_EYE_WIDTH, AGENT_EYE_HEIGHT, {
    depthBuffer: true,
  });
  target.texture.colorSpace = THREE.SRGBColorSpace;
  const pixels = new Uint8Array(AGENT_EYE_WIDTH * AGENT_EYE_HEIGHT * 4);
  const previousTarget = renderer.getRenderTarget();
  const previousRootVisible = actorRoot?.visible;
  try {
    if (actorRoot) actorRoot.visible = false;
    renderer.setRenderTarget(target);
    renderer.render(scene, eyeCamera);
    renderer.readRenderTargetPixels(
      target,
      0,
      0,
      AGENT_EYE_WIDTH,
      AGENT_EYE_HEIGHT,
      pixels,
    );
  } finally {
    renderer.setRenderTarget(previousTarget);
    if (actorRoot && previousRootVisible !== undefined) actorRoot.visible = previousRootVisible;
    target.dispose();
  }

  const canvas = document.createElement('canvas');
  canvas.width = AGENT_EYE_WIDTH;
  canvas.height = AGENT_EYE_HEIGHT;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('2D capture canvas is unavailable');
  context.putImageData(flipPixels(pixels), 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('PNG encoding failed');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return {
    image: encodeBase64(bytes),
    facing: pose.facing,
    mime: 'image/png',
    width: AGENT_EYE_WIDTH,
    height: AGENT_EYE_HEIGHT,
  };
}

function quatYaw(quaternion?: readonly [number, number, number, number]): number {
  if (!quaternion || quaternion.length !== 4) return 0;
  const [x, y, z, w] = quaternion;
  return Math.atan2(2 * (w * y + x * z), 1 - 2 * (y * y + z * z));
}

function flipPixels(pixels: Uint8Array): ImageData {
  const image = new ImageData(AGENT_EYE_WIDTH, AGENT_EYE_HEIGHT);
  const output = image.data;
  for (let destinationY = 0; destinationY < AGENT_EYE_HEIGHT; destinationY += 1) {
    const sourceY = AGENT_EYE_HEIGHT - 1 - destinationY;
    output.set(
      pixels.subarray(sourceY * AGENT_EYE_WIDTH * 4, (sourceY + 1) * AGENT_EYE_WIDTH * 4),
      destinationY * AGENT_EYE_WIDTH * 4,
    );
  }
  return image;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

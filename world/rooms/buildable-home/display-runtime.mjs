import * as THREE from 'three';
import { cartPose, dockPose } from './display-layout.mjs';

const position = (model, pose) => {
  model.position.set(pose.x, 0, pose.z);
  model.rotation.y = pose.turn * Math.PI / 2;
};

export function createHomeDisplay(kit, parent, stage, redraw, report) {
  const cart = kit.getObjectByName('rolling-display');
  const dock = kit.getObjectByName('display-dock');
  const screen = cart.getObjectByName('rolling_display_surface');
  const connector = dock.getObjectByName('display_dock_connector');
  const indicator = dock.getObjectByName('display_dock_indicator');
  const preview = new THREE.Group();
  const previewDock = dock.clone(true);
  position(previewDock, dockPose({ x: 0, z: 0, turn: 0 }));
  preview.add(cart.clone(true), previewDock);
  for (const object of [cart, dock]) {
    object.traverse((node) => {
      if (!node.isMesh) return;
      node.castShadow = true;
      node.receiveShadow = true;
    });
    object.removeFromParent();
  }
  const pictureMaterial = new THREE.MeshBasicMaterial({ toneMapped: false });
  const picture = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), pictureMaterial);
  picture.position.set(0, 1.428, .058);
  picture.visible = false;
  cart.add(picture);
  const face = screen.material.clone();
  screen.material = face;
  indicator.material = indicator.material.clone();
  let state = null;
  let motion = null;
  let media = null;

  function syncAppearance() {
    const connected = Boolean(state && !motion && state.park === 'docked');
    connector.position.x = connected ? .325 : .221;
    indicator.material.emissive.setHex(connected ? 0x55d395 : 0x140f0d);
    indicator.material.emissiveIntensity = connected ? 2 : .25;
    face.emissive.setHex(state?.power ? 0x233047 : 0x000000);
    face.emissiveIntensity = state?.power ? .5 : 0;
    stage.dataset.displayDocked = String(connected);
    stage.dataset.displayMoving = String(Boolean(motion));
  }

  function syncMedia() {
    picture.visible = Boolean(state?.power && media?.texture);
    const video = media?.video;
    if (video && picture.visible && video.paused) video.play().catch(() => {
      if (media?.video === video && picture.visible) report('此视频无法播放，请换一个文件。');
    });
    else if (video && !picture.visible) video.pause();
    stage.dataset.displayMedia = media?.texture ? media.kind : '';
    stage.dataset.displayMediaVisible = String(picture.visible);
    redraw();
  }

  function clearMedia() {
    if (!media) return;
    const { video, source, texture } = media;
    media = null;
    pictureMaterial.map = null;
    pictureMaterial.needsUpdate = true;
    texture?.dispose();
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    URL.revokeObjectURL(source);
  }

  function useFile(file) {
    if (!file || !state?.power) return;
    const kind = file.type.split('/')[0];
    if (kind !== 'image' && kind !== 'video') {
      report('请选择图片或视频文件。');
      return;
    }
    clearMedia();
    const current = { kind, source: URL.createObjectURL(file) };
    media = current;
    syncMedia();
    const show = (texture, width, height) => {
      if (media !== current) {
        texture.dispose();
        return;
      }
      texture.colorSpace = THREE.SRGBColorSpace;
      media.texture = texture;
      pictureMaterial.map = texture;
      pictureMaterial.needsUpdate = true;
      const scale = Math.min(1.119 / width, .612 / height);
      picture.scale.set(width * scale, height * scale, 1);
      syncMedia();
    };
    const failed = () => {
      if (media !== current) return;
      clearMedia();
      syncMedia();
      report('此文件无法在移动屏打开。');
    };
    if (kind === 'image') {
      new THREE.TextureLoader().load(current.source, (texture) => {
        show(texture, texture.image.width, texture.image.height);
      }, undefined, failed);
    } else {
      const video = document.createElement('video');
      current.video = video;
      video.muted = video.playsInline = video.loop = true;
      video.preload = 'auto';
      video.addEventListener('loadeddata', () => show(new THREE.VideoTexture(video), video.videoWidth, video.videoHeight), { once: true });
      video.addEventListener('error', failed, { once: true });
      video.src = current.source;
      video.load();
    }
  }

  function sync(display) {
    const previouslyPlaced = state;
    const wasPowered = state?.power;
    state = display;
    if (state) {
      if (!motion) position(cart, cartPose(state));
      position(dock, dockPose(state));
      if (cart.parent !== parent) parent.add(cart, dock);
    } else {
      cart.removeFromParent();
      dock.removeFromParent();
      clearMedia();
    }
    if (state !== previouslyPlaced || !state || wasPowered !== state.power) {
      syncAppearance();
      syncMedia();
    }
    stage.dataset.displayPose = JSON.stringify(state);
    stage.dataset.displayPower = String(Boolean(state?.power));
    stage.dataset.displayGround = state ? new THREE.Box3().setFromObject(cart, true).min.y.toFixed(5) : '';
    stage.dataset.displayDockGround = state ? new THREE.Box3().setFromObject(dock, true).min.y.toFixed(5) : '';
  }

  function move(arrive) {
    const start = Number(state.park === 'viewing');
    motion = { start, elapsed: 0, arrive };
    syncAppearance();
    redraw(true);
  }

  function advance(dt, reduced) {
    if (media?.video && picture.visible && !media.video.paused) redraw();
    if (!motion) return;
    motion.elapsed += dt;
    const time = Math.min(motion.elapsed / (reduced ? .25 : .95), 1);
    const eased = time * time * (3 - 2 * time);
    position(cart, cartPose(state, THREE.MathUtils.lerp(motion.start, 1 - motion.start, eased)));
    if (time === 1) {
      const { start, arrive } = motion;
      motion = null;
      const error = arrive(start ? 'docked' : 'viewing');
      if (error) {
        position(cart, cartPose(state));
        syncAppearance();
        report(error);
      }
    }
    redraw(true);
  }

  return { preview, sync, move, advance, useFile, get moving() { return Boolean(motion); } };
}

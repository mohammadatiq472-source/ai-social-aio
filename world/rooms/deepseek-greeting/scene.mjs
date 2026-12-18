import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { PreviewAvatar } from 'charakuru-preview';
import { Clock } from '../../src/core/clock';
import { roomSolids } from '../../src/core/room';
import { KeyboardInput } from '../../src/input/keyboard';
import { CharacterController, DEFAULT_CHARACTER } from '../../src/physics/character';
import { PhysicsWorld } from '../../src/physics/engine';
import { createProximityGreeting, ENTER_DISTANCE, RESET_DISTANCE } from './greeting.mjs';

const room = {
  name: 'deepseek-greeting-test',
  spawn: [[0, 0, 5.3]],
  lights: [],
  seats: [],
  props: [],
  static: [
    { type: 'box', pos: [0, -.1, 2.1], size: [11, .2, 12], mat: 'floor' },
    { type: 'box', pos: [0, 1.65, -3.9], size: [11, 3.3, .2], mat: 'back' },
    { type: 'box', pos: [0, 1.65, 8.1], size: [11, 3.3, .2], mat: 'wall' },
    { type: 'box', pos: [-5.5, 1.65, 2.1], size: [.2, 3.3, 12], mat: 'wall' },
    { type: 'box', pos: [5.5, 1.65, 2.1], size: [.2, 3.3, 12], mat: 'wall' },
    { type: 'box', pos: [0, .63, 0], size: [.56, 1.26, .54], mat: 'avatar-collision' },
  ],
};

const view = document.querySelector('#view');
const status = document.querySelector('#status');
const distanceText = document.querySelector('#distance');
const countText = document.querySelector('#count');
const motionPanel = document.querySelector('.motions');
const motionButtons = [...motionPanel.querySelectorAll('button')];
const manualMotions = {
  nod: '点头',
  shake: '轻摇头',
  thinking: '嘴角旁思考',
};
const loadAsset = (id, filename) => {
  const node = document.getElementById(id);
  const bytes = Uint8Array.fromBase64(node.textContent.trim());
  node.remove();
  return new File([bytes], filename);
};

function buildRoom(scene) {
  const materials = {
    floor: new THREE.MeshStandardMaterial({ color: 0x8b9792, roughness: .91 }),
    back: new THREE.MeshStandardMaterial({ color: 0x6f8689, roughness: .94 }),
    wall: new THREE.MeshStandardMaterial({ color: 0x4f656b, roughness: .94 }),
  };
  for (const box of roomSolids(room)) {
    if (box.mat === 'avatar-collision') continue;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(...box.halfExtents.map(n => 2 * n)),
      materials[box.mat],
    );
    mesh.position.fromArray(box.pos);
    mesh.quaternion.fromArray(box.rot);
    scene.add(mesh);
  }
  const panelMaterial = new THREE.MeshStandardMaterial({color: 0x9eada8, roughness: .92});
  for (const x of [-3.7, 0, 3.7]) {
    const panel = new THREE.Mesh(new THREE.BoxGeometry(3.12, 2.73, .06), panelMaterial);
    panel.position.set(x, 1.62, -3.76);
    scene.add(panel);
  }
  for (const [radius, color] of [[ENTER_DISTANCE, 0xdec68f], [RESET_DISTANCE, 0xb9c9c8]]) {
    const band = new THREE.Mesh(new THREE.RingGeometry(radius - .014, radius + .014, 120),
      new THREE.MeshBasicMaterial({color, transparent: true, opacity: .78}));
    band.rotation.x = -Math.PI / 2;
    band.position.y = .006;
    scene.add(band);
  }
  const ink = document.createElement('canvas');
  ink.width = ink.height = 128;
  const context = ink.getContext('2d');
  const gradient = context.createRadialGradient(64, 64, 4, 64, 64, 64);
  gradient.addColorStop(0, '#14211988');
  gradient.addColorStop(1, '#14211900');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(.86, .72),
    new THREE.MeshBasicMaterial({map: new THREE.CanvasTexture(ink), transparent: true, depthWrite: false}));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, .004, .035);
  scene.add(shadow);
}

async function start() {
  const renderer = new THREE.WebGLRenderer({antialias: true, powerPreference: 'high-performance'});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x6f8689);
  view.append(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(47, 1, .06, 35);
  function resize() {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  }
  addEventListener('resize', resize);
  resize();
  buildRoom(scene);
  scene.add(new THREE.HemisphereLight(0xf3f6ff, 0xa5a792, 1.45));
  const key = new THREE.DirectionalLight(0xffefdf, 2.0);
  key.position.set(2.5, 4, 4.5);
  scene.add(key);

  const fluid = new Clock();
  const avatar = new PreviewAvatar({scene});
  avatar.setActive(true);
  const [physics] = await Promise.all([
    PhysicsWorld.create(RAPIER, room, {propPoolSize: 0}),
    avatar.loadVRM(loadAsset('avatar', 'DeepSeek-knee-up-40mm.vrm')),
  ]);
  const [, , spawnZ] = room.spawn[0];
  const player = new CharacterController(RAPIER, physics, 0,
    DEFAULT_CHARACTER.radius + DEFAULT_CHARACTER.halfHeight + .02, spawnZ);

  await avatar.loadVRMA(loadAsset('idle', 'DeepSeek-Relaxed-Idle-Loop.vrma'));
  const idleClip = avatar.action.getClip();
  const manualClips = {};
  for (const name of Object.keys(manualMotions)) {
    if (!document.getElementById(name)) continue;
    await avatar.loadVRMA(loadAsset(name, name + '.vrma'));
    manualClips[name] = avatar.action.getClip();
  }
  await avatar.loadVRMA(loadAsset('greeting', 'DeepSeek-Standing-Greeting.vrma'));
  const mixer = avatar.mixer;
  const idle = mixer.clipAction(idleClip).setLoop(THREE.LoopRepeat, Infinity);
  const wave = avatar.action.setLoop(THREE.LoopOnce, 1);
  wave.clampWhenFinished = true;
  const manual = Object.fromEntries(Object.entries(manualClips).map(([name, clip]) => {
    const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    return [name, action];
  }));
  const greeting = createProximityGreeting(mixer, idle, wave, manual);
  const canSwitch = Object.keys(manual).length > 0;
  if (canSwitch) {
    for (const button of motionButtons) {
      button.addEventListener('click', () => greeting.play(button.dataset.motion));
    }
    // Space activates the focused button without also jumping in the room.
    const keepButtonSpace = event => {
      if (event.code === 'Space') event.stopPropagation();
    };
    motionPanel.addEventListener('keydown', keepButtonSpace);
    motionPanel.addEventListener('keyup', keepButtonSpace);
    motionPanel.hidden = false;
  }
  avatar.playing = true;
  mixer.update(0);
  avatar.vrm.update(0);
  avatar.springManager?.reset();

  const keyboard = new KeyboardInput();
  keyboard.attach();
  let yaw = 0;
  let pitch = -.23;
  let dragging = false;
  renderer.domElement.addEventListener('pointerdown', event => {
    renderer.domElement.setPointerCapture(event.pointerId);
    dragging = true;
  });
  renderer.domElement.addEventListener('lostpointercapture', () => { dragging = false; });
  renderer.domElement.addEventListener('pointermove', event => {
    if (!dragging) return;
    yaw -= event.movementX * .004;
    pitch = THREE.MathUtils.clamp(pitch - event.movementY * .004, -.85, .40);
  });
  const forward = {x: 0, z: -1};
  const right = {x: 1, z: 0};
  const look = new THREE.Vector3();
  let previous = player.snapshot();
  let current = previous;
  const handVector = new THREE.Vector3();
  const body = avatar.vrm.humanoid;
  const headRotation = new THREE.Quaternion();
  const positionOf = name => body.getRawBoneNode(name).getWorldPosition(handVector).toArray();
  const effective = action => action.isScheduled() ? action.getEffectiveWeight() : 0;
  const labels = {
    ...manualMotions,
    greeting: canSwitch ? '抬眼招呼' : '挥手招呼',
    returning: '回到待机',
    near: '待机 · 已打过招呼',
    far: '待机 · 等待靠近',
  };
  window.__greetingTest = {
    snapshot() {
      return {
        ...greeting.snapshot(),
        seconds: fluid.worldTime,
        position: current.pos,
        distance: Math.hypot(current.pos[0], current.pos[2]),
        grounded: current.grounded,
        waveTime: wave.time,
        idleTime: idle.time,
        idleWeight: effective(idle),
        waveWeight: effective(wave),
        handHeight: positionOf('leftHand')[1],
        trackCount: wave.getClip().tracks.length,
        wrists: [positionOf('leftHand'), positionOf('rightHand')],
        elbows: [positionOf('leftLowerArm'), positionOf('rightLowerArm')],
        head: body.getRawBoneNode('head').getWorldQuaternion(headRotation).toArray(),
        manual: Object.fromEntries(Object.entries(manual).map(([name, action]) => [name, {
          time: action.time,
          weight: effective(action),
        }])),
      };
    },
  };

  let previousFrame = performance.now();
  function frame(now) {
    forward.x = -Math.sin(yaw);
    forward.z = -Math.cos(yaw);
    right.x = -forward.z;
    right.z = forward.x;
    fluid.runSteps((now - previousFrame) / 1000, dt => {
      previous = current;
      player.update(keyboard.sample(forward, right), dt);
      physics.step(dt);
      current = player.snapshot();
      greeting.update(Math.hypot(current.pos[0], current.pos[2]));
      avatar.tick(dt);
    });
    previousFrame = now;
    const alpha = fluid.alpha;
    const lerp = THREE.MathUtils.lerp;
    camera.position.set(
      lerp(previous.pos[0], current.pos[0], alpha),
      lerp(previous.pos[1], current.pos[1], alpha) + .64,
      lerp(previous.pos[2], current.pos[2], alpha),
    );
    look.set(forward.x * Math.cos(pitch), Math.sin(pitch), forward.z * Math.cos(pitch));
    camera.lookAt(look.add(camera.position));
    const state = greeting.snapshot();
    const label = labels[state.phase === 'idle' ? (state.armed ? 'far' : 'near') : state.phase];
    if (status.textContent !== label) status.textContent = label;
    if (canSwitch) {
      const selected = state.phase === 'returning' ? 'idle' : state.phase;
      for (const button of motionButtons) {
        const pressed = String(button.dataset.motion === selected);
        if (pressed !== button.getAttribute('aria-pressed')) button.setAttribute('aria-pressed', pressed);
      }
    }
    distanceText.textContent = `${Math.hypot(current.pos[0], current.pos[2]).toFixed(2)} m`;
    countText.textContent = String(state.count);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

start().catch(error => {
  status.textContent = '测试场加载失败';
  console.error(error);
});

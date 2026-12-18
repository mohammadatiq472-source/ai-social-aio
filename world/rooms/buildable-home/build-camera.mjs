import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { room } from '../home-showroom/layout.mjs';

const viewFov = 46;
const minimumDistance = 3.85;
const defaultMaximumDistance = 19;
const cutHeight = 0.21;
const sides = { north: [0, -1], west: [-1, 0], east: [1, 0], south: [0, 1] };

export function createBuildCamera(canvas, walls, doorTop, redraw) {
  const camera = new THREE.PerspectiveCamera(viewFov, 1, 0.04, 120);
  const orbit = new OrbitControls(camera, canvas);
  orbit.target.set(0, 0.90, 0);
  orbit.enablePan = false;
  orbit.minDistance = minimumDistance;
  orbit.maxDistance = defaultMaximumDistance;
  orbit.minPolarAngle = THREE.MathUtils.degToRad(21);
  orbit.maxPolarAngle = THREE.MathUtils.degToRad(63);
  orbit.rotateSpeed = 0.65;
  orbit.enabled = false;

  const defaultDirection = new THREE.Vector3().setFromSphericalCoords(
    1, THREE.MathUtils.degToRad(49), THREE.MathUtils.degToRad(37),
  );
  const destination = new THREE.PerspectiveCamera();
  const offset = new THREE.Vector3();
  const wallList = Object.entries(walls);
  let extraWidth = 0;
  let extraDepth = 0;
  let westWidth = 0;
  let southDepth = 0;
  let intro = null;
  const centerView = () => orbit.target.set((extraWidth - westWidth) / 2, .90, (southDepth - extraDepth) / 2);

  function fitDistance() {
    const verticalSlope = Math.tan(THREE.MathUtils.degToRad(viewFov / 2));
    const width = extraWidth + westWidth;
    const depth = extraDepth + southDepth;
    return Math.max(8.8 + .9 * width + .52 * depth,
      (3.35 + .44 * width + .25 * depth) / (verticalSlope * camera.aspect));
  }

  function updateWalls() {
    const x = camera.position.x - orbit.target.x;
    const z = camera.position.z - orbit.target.z;
    const radius = Math.max(0.001, Math.hypot(x, z));
    let changed = false;
    for (const [name, wall] of wallList) {
      const [dx, dz] = sides[name];
      const facing = (x * dx + z * dz) / radius;
      // Blend through the edge-on angle so a tiny orbit never flips a whole wall at once.
      const lowering = THREE.MathUtils.smoothstep(facing, 0.08, 0.37);
      const scale = THREE.MathUtils.lerp(1, cutHeight / room.height, lowering);
      if (Math.abs(wall.scale.y - scale) < 0.0001) continue;
      wall.scale.y = scale;
      changed = true;
    }
    doorTop.visible = walls.south.scale.y > 0.67;
    if (changed) redraw(true);
  }

  function changed() {
    updateWalls();
    redraw();
  }

  orbit.addEventListener('change', changed);

  function resetView() {
    centerView();
    camera.position.copy(orbit.target).addScaledVector(defaultDirection, fitDistance());
    camera.lookAt(orbit.target);
    orbit.update();
    changed();
  }

  function resize(aspect) {
    const previousFit = fitDistance();
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    orbit.maxDistance = Math.max(defaultMaximumDistance, fitDistance() * 1.2);
    if (!orbit.enabled || fitDistance() === previousFit) return;
    offset.copy(camera.position).sub(orbit.target).multiplyScalar(fitDistance() / previousFit);
    camera.position.copy(orbit.target).add(offset);
    orbit.update();
    changed();
  }

  function enter(eye, now, reduceMotion) {
    centerView();
    if (reduceMotion) {
      orbit.enabled = true;
      resetView();
      return;
    }
    intro = { start: now, position: eye.position.clone(), look: eye.quaternion.clone(), fov: eye.fov };
    advance(now);
  }

  function advance(now) {
    if (!intro) return;
    const fraction = THREE.MathUtils.clamp((now - intro.start) / 670, 0, 1);
    const t = THREE.MathUtils.smootherstep(fraction, 0, 1);
    destination.position.copy(orbit.target).addScaledVector(defaultDirection, fitDistance());
    destination.lookAt(orbit.target);
    camera.position.lerpVectors(intro.position, destination.position, t);
    camera.quaternion.slerpQuaternions(intro.look, destination.quaternion, t);
    camera.fov = THREE.MathUtils.lerp(intro.fov, viewFov, t);
    camera.updateProjectionMatrix();
    changed();
    if (fraction === 1) {
      intro = null;
      orbit.enabled = true;
      orbit.update();
    }
  }

  function leave() {
    intro = null;
    orbit.enabled = false;
    camera.fov = viewFov;
    camera.updateProjectionMatrix();
    for (const [, wall] of wallList) wall.scale.y = 1;
    doorTop.visible = true;
  }

  function zoom(factor) {
    offset.copy(camera.position).sub(orbit.target).multiplyScalar(factor);
    camera.position.copy(orbit.target).add(offset);
    orbit.update();
  }

  function setExtraWidth(width, depth = 0, west = 0, south = 0) {
    if (width === extraWidth && depth === extraDepth && west === westWidth && south === southDepth) return;
    extraWidth = width;
    extraDepth = depth;
    westWidth = west;
    southDepth = south;
    orbit.enablePan = width > 0;
    orbit.maxDistance = Math.max(defaultMaximumDistance, fitDistance() * 1.2);
    centerView();
    if (orbit.enabled) resetView();
  }

  return { camera, enter, advance, leave, resize, resetView, zoom, setExtraWidth, get ready() { return orbit.enabled; } };
}

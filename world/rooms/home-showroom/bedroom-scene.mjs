import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { footprint, lampPose, room } from './layout.mjs';

export async function createBedroom(stage, { alternateSlots = false } = {}) {
  const { models, surfaces, finishes = {} } = JSON.parse(document.getElementById('local-assets').textContent);
  const loader = new GLTFLoader();
  const load = async (id) => (await loader.parseAsync(Uint8Array.from(atob(models[id]), (c) => c.charCodeAt(0)).buffer, '')).scene;
  const textureLoader = new THREE.TextureLoader();
  const finishTextures = Promise.all(Object.entries(finishes).map(async ([id, channels]) =>
    [id, Object.fromEntries(await Promise.all(Object.entries(channels).map(async ([channel, source]) =>
      [channel, await textureLoader.loadAsync(source)])))]));
  const [single, double, pillow, blanket, lamp, oak, plaster, diningTable, displayKit, surfaceDetails] = await Promise.all([
    ...['rumpled-single-bed', 'double-bed', 'striped-lumbar-cushion', 'folded-wool-throw', 'floor-lamp'].map(load),
    textureLoader.loadAsync(surfaces.oak_wood_planks), textureLoader.loadAsync(surfaces.white_stucco_02),
    models.dining_table ? load('dining_table') : null,
    models['display-kit'] ? load('display-kit') : null,
    finishTextures,
  ]);
  document.getElementById('local-assets').remove();
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  stage.prepend(renderer.domElement);
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-label', '样间三维画面');
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x2c251f);
  const interior = new RoomEnvironment();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(interior, 0.08).texture;
  scene.environmentIntensity = 0.32;
  interior.dispose();
  pmrem.dispose();
  const hemisphere = new THREE.HemisphereLight(0xf3eadc, 0x8e7460, 0.80);
  scene.add(hemisphere);
  const fill = new THREE.DirectionalLight(0xffead6, 1.14);
  fill.position.set(-2.7, 4.7, 2.1);
  fill.target.position.set(-0.2, 0, -0.55);
  fill.castShadow = true;
  fill.shadow.mapSize.set(1024, 1024);
  Object.assign(fill.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4, near: 0.25, far: 12 });
  fill.shadow.normalBias = 0.019;
  scene.add(fill, fill.target);

  function tile(image, u, v, colorSpace = THREE.SRGBColorSpace) {
    const tex = image.clone();
    tex.colorSpace = colorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    tex.repeat.set(u, v);
    tex.needsUpdate = true;
    return tex;
  }
  const scanned = Object.fromEntries(surfaceDetails);
  function scannedMaps(id, u, v, strength) {
    const scan = scanned[id];
    if (!scan) return {};
    return {
      ...(scan.diff ? { map: tile(scan.diff, u, v) } : {}),
      normalMap: tile(scan.nor_gl, u, v, THREE.NoColorSpace),
      normalScale: new THREE.Vector2(strength, strength),
      roughnessMap: tile(scan.rough, u, v, THREE.NoColorSpace),
    };
  }
  const w = room.east - room.west;
  const d = room.south - room.north;
  function box(parent, x, y, z, dx, dy, dz, mat) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(dx, dy, dz), mat);
    mesh.position.set(x, y, z);
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({
    map: tile(oak, w / 2.1, d / 2.1), color: 0xeee1d0, roughness: 0.86,
    ...scannedMaps('oak_wood_planks', w / 2.1, d / 2.1, .16),
  }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const baseboard = new THREE.MeshStandardMaterial({ color: 0x6a4633, roughness: 0.65 });
  const ceiling = new THREE.MeshStandardMaterial({ color: 0xf1eadc, roughness: 0.95 });
  const plasterWall = (span) => new THREE.MeshStandardMaterial({
    color: 0xf2e9dc, map: tile(plaster, span / 1.65, 1.6), roughness: 1,
    ...scannedMaps('white_stucco_02', span / 1.65, 1.6, .15),
  });
  const doorTop = new THREE.Group();
  function wall(x, z, span, rotate, door = false) {
    const group = new THREE.Group();
    group.position.set(x, 0, z);
    group.rotation.y = rotate;
    scene.add(group);
    const masonry = plasterWall(span);
    const strip = (cx, length) => {
      box(group, cx, room.height / 2, -0.05, length, room.height, 0.1, masonry);
      box(group, cx, 0.043, 0.010, length, 0.086, 0.025, baseboard);
    };
    if (!door) strip(0, span);
    else {
      const opening = 0.93;
      const side = (span - opening) / 2;
      strip(-(span + opening) / 4, side);
      strip((span + opening) / 4, side);
      group.add(doorTop);
      box(doorTop, 0, 2.36, -0.05, opening, 0.52, 0.1, masonry);
      for (const sign of [-1, 1]) box(group, sign * (opening / 2 + 0.013), 1.04, 0.008, 0.040, 2.08, 0.06, baseboard);
      box(doorTop, 0, 2.09, 0.008, opening, 0.044, 0.06, baseboard);
    }
    return group;
  }
  const northWall = wall(0, room.north, w, 0);
  const westWall = wall(room.west, 0, d, Math.PI / 2);
  const eastWall = wall(room.east, 0, d, -Math.PI / 2);
  const southWall = wall(0, room.south, w, Math.PI, true);
  const walls = { north: northWall, west: westWall, east: eastWall, south: southWall };
  const roof = box(scene, 0, room.height + 0.05, 0, w, 0.10, d, ceiling);
  const furniture = new THREE.Group();
  scene.add(furniture);
  function prepare(model) {
    const raw = new THREE.Box3().setFromObject(model, true);
    model.position.y -= raw.min.y;
    model.traverse((o) => { if (o.isMesh) o.castShadow = o.receiveShadow = true; });
    model.updateMatrixWorld(true);
    return new THREE.Box3().setFromObject(model, true);
  }
  const modelsByBed = { single, double };
  const boundsByBed = { single: prepare(single), double: prepare(double) };
  prepare(pillow);
  prepare(blanket);
  const lampBounds = prepare(lamp);
  lamp.position.set(lampPose.x, lamp.position.y, lampPose.z);
  lamp.rotation.y = Math.PI;
  furniture.add(lamp);
  lamp.updateWorldMatrix(true, true);
  const bulb = lamp.getObjectByName('bulb');
  if (!bulb?.isMesh) throw new Error('Lamp bulb node missing');
  bulb.material = bulb.material.clone();
  const bulbCenter = new THREE.Box3().setFromObject(bulb, true).getCenter(new THREE.Vector3());
  const light = new THREE.PointLight(0xffba76, 20, 4.5, 2);
  light.position.copy(bulbCenter).add(new THREE.Vector3(0, -0.11, 0));
  light.castShadow = true;
  light.shadow.mapSize.set(512, 512);
  light.shadow.normalBias = 0.025;
  scene.add(light);
  // Include the shade and power lead in the clearance envelope.
  const lampBox = footprint(new THREE.Box3(
    new THREE.Vector3(-lampBounds.max.x, 0, -lampBounds.max.z),
    new THREE.Vector3(-lampBounds.min.x, 0, -lampBounds.min.z),
  ), lampPose);

  const attachPoints = {
    single: [[0, -0.26], [0.016, 0.63]],
    double: [[-0.16, -0.23], [0.12, 0.63]],
  };
  const accessories = [pillow, blanket].map((prop) => {
    const foot = new THREE.Box3().setFromObject(prop, true);
    const size = foot.getSize(new THREE.Vector3());
    return { prop, size, bottom: foot.min.y, initialY: prop.position.y };
  });
  const fitted = Object.fromEntries(Object.entries(modelsByBed).map(([style, model]) => {
    const throwMesh = model.getObjectByName('throw_lod1');
    const meshes = [];
    model.traverse((obj) => { if (obj.isMesh && obj !== throwMesh) meshes.push(obj); });
    function findSocket(x, z, i) {
      const { prop, size, bottom } = accessories[i];
      const source = new THREE.Raycaster();
      const fabric = new THREE.Raycaster();
      const offsets = [];
      for (let row = -3; row <= 3; row++) {
        for (let column = -3; column <= 3; column++) {
          const dx = column * size.x * 0.145;
          const dz = row * size.z * 0.145;
          source.set(new THREE.Vector3(x + dx, 2.0, z + dz), new THREE.Vector3(0, -1, 0));
          fabric.set(new THREE.Vector3(dx, -1, dz), new THREE.Vector3(0, 1, 0));
          const support = source.intersectObjects(meshes, false)[0];
          const underside = fabric.intersectObject(prop, true)[0];
          if (support && underside) offsets.push(support.point.y - (underside.point.y - bottom));
        }
      }
      if (offsets.length < 15) throw new Error(`Insufficient surface contacts for ${style}/${i}`);
      const height = Math.max(...offsets) + 0.002;
      return { x, y: height - model.position.y, z, samples: offsets.length, gap: height - Math.max(...offsets) };
    }
    const sockets = attachPoints[style].map(([x, z], i) => findSocket(x, z, i));
    const shift = style === 'single' ? 0.11 : 0.24;
    const slots = alternateSlots ? attachPoints[style].map(([x, z], i) => ({
      left: findSocket(x - shift, z, i),
      center: sockets[i],
      right: findSocket(x + shift, z, i),
    })) : null;
    return [style, { sockets, slots, throwMesh }];
  }));

  const bulbAnchor = lamp.worldToLocal(bulbCenter.clone());
  const roomMaterials = { floor: floor.material, wall: plasterWall, trim: baseboard, ceiling, scannedMaps };
  const setNight = (night) => {
    hemisphere.intensity = night ? .18 : .80;
    fill.intensity = night ? .13 : 1.14;
    scene.environmentIntensity = night ? .18 : .32;
  };
  return { renderer, scene, canvas, walls, eastWall, southWall, doorTop, roof, furniture, lamp, light, bulb, bulbAnchor, diningTable, displayKit,
    lampBox, lampBounds, modelsByBed, boundsByBed, accessories, fitted, roomMaterials, setNight };
}

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

function texture(pattern, repeatX = 1, repeatY = 1) {
  const size = 128;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const shade = Math.round(pattern(x / size, y / size, (x * 17 + y * 13) % 11));
      pixels.set([shade, shade, shade, 255], (y * size + x) * 4);
    }
  }
  const image = new THREE.DataTexture(pixels, size, size);
  image.colorSpace = THREE.SRGBColorSpace;
  image.wrapS = image.wrapT = THREE.RepeatWrapping;
  image.repeat.set(repeatX, repeatY);
  image.magFilter = THREE.LinearFilter;
  image.minFilter = THREE.LinearMipmapLinearFilter;
  image.generateMipmaps = image.needsUpdate = true;
  return image;
}

const standard = (color, roughness, extras = {}) => new THREE.MeshStandardMaterial({ color, roughness, ...extras });

function add(group, geometry, surface, x, y, z) {
  const mesh = new THREE.Mesh(geometry, surface);
  mesh.position.set(x, y, z);
  mesh.castShadow = mesh.receiveShadow = true;
  group.add(mesh);
  return mesh;
}
const box = (group, width, height, depth, surface, x, y, z, bevel = .009) =>
  add(group, new RoundedBoxGeometry(width, height, depth, 3, bevel), surface, x, y, z);

function leg(group, bottom, top, radius, surface, topRadius = radius) {
  const a = new THREE.Vector3(...bottom);
  const b = new THREE.Vector3(...top);
  const direction = b.clone().sub(a);
  const mesh = add(group, new THREE.CylinderGeometry(topRadius, radius, direction.length(), 24), surface, ...a.lerp(b, .5));
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize());
}

function roundedOutline(width, depth, corner) {
  const x = width / 2;
  const y = depth / 2;
  const shape = new THREE.Shape();
  shape.moveTo(-x + corner, -y);
  shape.lineTo(x - corner, -y);
  shape.quadraticCurveTo(x, -y, x, -y + corner);
  shape.lineTo(x, y - corner);
  shape.quadraticCurveTo(x, y, x - corner, y);
  shape.lineTo(-x + corner, y);
  shape.quadraticCurveTo(-x, y, -x, y - corner);
  shape.lineTo(-x, -y + corner);
  shape.quadraticCurveTo(-x, -y, -x + corner, -y);
  return shape;
}

function tabletop(group, width, depth, corner, thickness, surface) {
  const geometry = new THREE.ExtrudeGeometry(roundedOutline(width, depth, corner), {
    depth: thickness, bevelThickness: .005, bevelSize: .005, bevelSegments: 3, curveSegments: 16,
  });
  return add(group, geometry, surface, 0, .755 - thickness - .005, 0).rotateX(-Math.PI / 2);
}

function lowArch(group, x, metal) {
  box(group, .045, .680, .036, metal, x, .349, -.262);
  box(group, .045, .680, .036, metal, x, .349, .262);
  box(group, .045, .040, .558, metal, x, .024, 0);
  box(group, .045, .040, .558, metal, x, .675, 0);
}

function tableModels(wood, stone, metal) {
  const warm = new THREE.Group();
  tabletop(warm, 1.31, .82, .395, .043, wood);
  for (const x of [-.32, .32]) {
    const core = add(warm, new THREE.CylinderGeometry(.102, .134, .695, 40), wood, x, .3475, 0);
    core.scale.z = 1.22;
    for (let i = 0; i < 28; i++) {
      const angle = i * 2 * Math.PI / 28;
      const c = Math.cos(angle);
      const s = Math.sin(angle) * 1.22;
      leg(warm, [x + .130 * c, .016, .130 * s], [x + .100 * c, .686, .100 * s], .007, wood, .0055);
    }
    const shoe = add(warm, new THREE.CylinderGeometry(.133, .130, .014, 40), metal, x, .008, 0);
    shoe.scale.z = 1.22;
  }
  const urban = new THREE.Group();
  tabletop(urban, 1.39, .80, .105, .026, stone);
  box(urban, 1.275, .030, .683, metal, 0, .705, 0, .012);
  for (const x of [-.50, .50]) lowArch(urban, x, metal);
  return { 'table-warm': warm, 'table-urban': urban };
}

function chairModel(warm, frame, cloth, piping) {
  const group = new THREE.Group();
  const height = warm ? .425 : .435;
  for (const side of [-1, 1]) {
    for (const end of [-1, 1]) {
      leg(group, [side * .192, .014, end * .194], [side * .158, height, end * .142],
        warm ? .013 : .009, frame, warm ? .020 : .012);
    }
    if (!warm) leg(group, [side * .162, height - .025, .14], [side * .166, .793, .215], .012, frame);
  }
  box(group, .419, .032, .399, frame, 0, height, -.018);
  box(group, .427, .065, .413, cloth, 0, height + .032, -.017, .027).name = 'seat-cushion';
  box(group, .430, .008, .416, piping, 0, height + .042, -.017, .004);
  const geometry = new THREE.ExtrudeGeometry(roundedOutline(warm ? .449 : .385, warm ? .336 : .146, warm ? .067 : .04), {
    depth: warm ? .034 : .018, bevelThickness: .011, bevelSize: .011, bevelSegments: 4, curveSegments: 16,
  });
  const positions = geometry.getAttribute('position');
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i);
    const y = positions.getY(i);
    positions.setZ(i, positions.getZ(i) - (warm ? 2.17 : .55) * x * x + .16 * y);
  }
  geometry.computeVertexNormals();
  const back = add(group, geometry, cloth, 0, warm ? .650 : .744, warm ? .178 : .191);
  back.name = '弧形软包椅背';
  if (warm) {
    const border = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-.192, .696, .108), new THREE.Vector3(-.168, .783, .138),
      new THREE.Vector3(0, .811, .192), new THREE.Vector3(.168, .783, .138), new THREE.Vector3(.192, .696, .108),
    ]);
    add(group, new THREE.TubeGeometry(border, 36, .0023, 8, false), piping, 0, 0, 0);
  }
  return group;
}

function pendantModel(warm, brass, metal) {
  const model = new THREE.Group();
  const glow = standard(0xe9ddd2, .51, { emissive: 0xffdeb4, emissiveIntensity: 0 });
  const body = warm ? brass : metal;
  box(model, warm ? .67 : .81, .039, .085, body, 0, .552, 0);
  for (const x of [-.24, .24]) leg(model, [x, .155, 0], [x, .54, 0], .0026, metal);
  if (warm) {
    const profile = [[.177, .025], [.174, .049], [.145, .119], [.095, .163], [.044, .181], [.019, .193]]
      .map(([x, y]) => new THREE.Vector2(x, y));
    for (const x of [-.24, .24]) {
      add(model, new THREE.LatheGeometry(profile, 64), body, x, 0, 0).material.side = THREE.DoubleSide;
      add(model, new THREE.CylinderGeometry(.162, .166, .007, 48), glow, x, .034, 0);
    }
  } else {
    for (const x of [-.24, .24]) leg(model, [x, .037, 0], [x, .156, 0], .0026, metal);
    box(model, 1.04, .045, .054, body, 0, .039, 0, .008);
    box(model, 1.00, .013, .039, glow, 0, .015, 0, .006);
  }
  return { model, glow };
}

export function createModernDining(scannedMaps) {
  const mineral = texture((u, v, n) => 220 + 11 * Math.sin((u * 3 + v * 5) * 6.28 + 2 * Math.sin(u * 6.28)) + n);
  const wood = standard(0x876148, .84, scannedMaps('black_walnut_veneer_01', 1.2, .95, .23));
  const stone = standard(0xb9b9b2, .49, { map: mineral, bumpMap: mineral, bumpScale: .00055 });
  const metal = standard(0x252827, .41, { metalness: .55 });
  const brass = new THREE.MeshPhysicalMaterial({ color: 0xb59663, roughness: .39, metalness: .74, anisotropy: .47 });
  const linen = scannedMaps('rough_linen', 1.2, 1.2, .20);
  const textile = (color) => standard(color, 1, linen);
  return {
    tables: tableModels(wood, stone, metal),
    chairs: {
      'chairs-warm': chairModel(true, wood, textile(0xe5d6bf), textile(0xcbb69d)),
      'chairs-urban': chairModel(false, metal, textile(0x7b8281), textile(0x626c6b)),
    },
    pendants: { 'pendant-warm': pendantModel(true, brass, metal), 'pendant-urban': pendantModel(false, brass, metal) },
  };
}

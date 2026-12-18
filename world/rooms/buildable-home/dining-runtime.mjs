import * as THREE from 'three';
import { chairVariant, diningSeats } from './dining-layout.mjs';
import { room } from '../home-showroom/layout.mjs';
import { dishIds, dishIndex, dishType, heldDish } from './dinner-state.mjs';
import { mealPortion } from './dinner-models.mjs';
import { entryTray } from './entry-layout.mjs';
import { canReachAcrossRooms, faucetOutlet, kitchenStations } from './home-spaces.mjs';

export function ghostCopy(object) {
  const clone = object.clone(true);
  clone.traverse((node) => {
    if (!node.isMesh) return;
    const ghostMaterial = (material) => {
      const copy = material.clone();
      copy.transparent = true;
      copy.opacity = 0.58;
      copy.depthWrite = false;
      return copy;
    };
    node.material = Array.isArray(node.material) ? node.material.map(ghostMaterial) : ghostMaterial(node.material);
    node.castShadow = node.receiveShadow = false;
  });
  return clone;
}

export function createDiningRuntime(assets, furniture, camera, player, stage, redraw) {
  const hud = document.getElementById('dining-hud');
  const seatButton = document.getElementById('dining-seat');
  const chairButton = document.getElementById('dining-chair-move');
  const pendantButton = document.getElementById('dining-pendant');
  const group = new THREE.Group();
  const tableGhosts = Object.fromEntries(Object.entries(assets.tables).map(([id, model]) => [id, ghostCopy(model)]));
  const chairGhosts = Object.fromEntries(Object.entries(assets.chairs).map(([id, model]) => [id, ghostCopy(model)]));
  const pendantGhosts = Object.fromEntries(Object.entries(assets.pendants).map(([id, { model }]) => [id, ghostCopy(model)]));
  const mountHeight = room.height - .572;
  const pendantLight = new THREE.SpotLight(0xffdec1, 0, 4.0, .71, .84, 2);
  pendantLight.position.y = mountHeight - .014;
  pendantLight.target.position.y = .74;
  const dishesGhost = Object.fromEntries(Object.entries(assets.tableware).map(([type, object]) => [type, ghostCopy(object)]));
  const chairPairs = Object.fromEntries(Object.entries(assets.chairs).map(([id, chair]) =>
    [id, [chair.clone(true), chair.clone(true)]]));
  let chairs = [];
  const dishes = assets.slots.map((slots) => Object.fromEntries(Object.entries(slots).map(([type, position]) => {
    const object = assets.tableware[type].clone(true);
    object.position.set(...position);
    return [type, object];
  })));
  const waterSurface = new THREE.CircleGeometry(.039, 30);
  const waterMaterial = new THREE.MeshStandardMaterial({ color: 0x9ec7ce, roughness: .19, metalness: .12 });
  const carryPosition = new THREE.Vector3(.22, -.17, -.42);
  const carryCupRotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -.24);
  const fillPosition = new THREE.Vector3();
  const fillRotation = new THREE.Quaternion();
  const waterMeshes = dishes.map(({ cup }) => {
    const water = new THREE.Mesh(waterSurface, waterMaterial);
    water.rotation.x = -Math.PI / 2;
    water.visible = false;
    cup.add(water);
    return water;
  });
  const meals = dishes.map(({ plate }) => {
    const portions = mealPortion();
    plate.add(portions);
    portions.position.y = .013;
    return portions;
  });
  let dining;
  let dinner;
  let rooms = [];
  let bedroomDoor = false;
  let entryDoor = false;
  let seats = [];
  let seated = null;
  let held = null;
  let building = false;
  let objectsPlaced = 0;
  let chairMotion = null;

  function updateCarry() {
    stage.dataset.diningHeld = held?.type ?? '';
    stage.dataset.diningHeldId = held ? `${held.index}:${held.type}` : '';
    stage.dataset.diningHeldVisible = String(Boolean(held?.object.visible));
    redraw(true);
  }

  function nearbyTable() {
    return dining.table && (seated || Math.hypot(player.x - dining.table.x, player.z - dining.table.z) <= 1.75
      && canReachAcrossRooms(player, dining.table, rooms, bedroomDoor, entryDoor));
  }

  function nearestEnd() {
    return Math.hypot(player.x - seats[0].x, player.z - seats[0].z)
      <= Math.hypot(player.x - seats[1].x, player.z - seats[1].z) ? 0 : 1;
  }

  function availableSeat() {
    if (!dining.chairs) return null;
    return seats.find(({ approaches }) => approaches.some((approach) =>
      Math.hypot(player.x - approach.x, player.z - approach.z) <= 0.37
      && canReachAcrossRooms(player, approach, rooms, bedroomDoor, entryDoor))) ?? null;
  }

  function chairNearby() {
    if (!dining.chairs || seated || building || chairMotion) return null;
    const seat = seats[nearestEnd()];
    return Math.hypot(player.x - seat.x, player.z - seat.z) <= .89
      && canReachAcrossRooms(player, seat, rooms, bedroomDoor, entryDoor) ? seat : null;
  }

  function stand() {
    if (!seated) return;
    Object.assign(player, seated.returnPose);
    seated = null;
    stage.dataset.diningSeated = 'false';
    stage.dataset.diningSeatIndex = '';
    redraw();
  }

  function sitOrStand() {
    if (building || chairMotion || seatButton.hidden) return;
    if (seated) return stand();
    const seat = availableSeat();
    if (!seat) return;
    seated = { returnPose: { ...player }, index: seat.index };
    Object.assign(player, {
      x: seat.x, z: seat.z, yaw: seat.turn * Math.PI / 2, pitch: -0.39,
    });
    stage.dataset.diningSeated = 'true';
    stage.dataset.diningSeatIndex = String(seat.index);
    redraw();
  }

  seatButton.onclick = sitOrStand;

  return {
    setBuilding(active) {
      building = active;
      if (held) held.object.visible = !active;
      updateCarry();
    },
    render(next, nextRooms, water, nextDinner, door, entrance) {
      dining = next;
      dinner = nextDinner;
      rooms = nextRooms;
      bedroomDoor = door;
      entryDoor = entrance;
      waterMeshes.forEach((surface, i) => {
        surface.visible = water.cups[i] > 0;
        surface.position.y = .072;
        surface.scale.setScalar(1);
      });
      group.clear();
      group.removeFromParent();
      for (const place of dishes) for (const object of Object.values(place)) object.removeFromParent();
      for (const chair of chairs) chair.removeFromParent();
      const table = next.table && assets.tables[next.table.id];
      const slots = next.table && assets.slotsByTable[next.table.id];
      const variant = chairVariant(next);
      chairs = next.chairs ? chairPairs[variant] : [];
      seats = next.table ? diningSeats(next.table, next.pulled) : [];
      objectsPlaced = 0;
      if (next.table) {
        group.position.set(next.table.x, 0, next.table.z);
        group.rotation.y = next.table.turn * Math.PI / 2;
        group.add(table);
        furniture.add(group);
        objectsPlaced++;
        if (next.pendant) {
          const { model, glow } = assets.pendants[next.pendant];
          model.position.y = mountHeight;
          glow.emissiveIntensity = next.pendantOn ? 2.65 : 0;
          const warm = next.pendant === 'pendant-warm';
          pendantLight.color.setHex(warm ? 0xffdaae : 0xfff1df);
          pendantLight.intensity = next.pendantOn ? (warm ? 32 : 27) : 0;
          group.add(model, pendantLight, pendantLight.target);
          objectsPlaced++;
        }
        if (next.chairs) {
          for (const [i, seat] of seats.entries()) {
            chairs[i].position.set(seat.x, assets.chairs[variant].position.y, seat.z);
            chairs[i].rotation.y = seat.turn * Math.PI / 2;
            furniture.add(chairs[i]);
          }
          objectsPlaced += chairs.length;
        }
        if (next.tableware) {
          const carry = heldDish(dinner);
          held = null;
          for (const id of dishIds) {
            const index = dishIndex(id);
            const type = dishType(id);
            const object = dishes[index][type];
            const { at, condition } = dinner.items[id];
            object.rotation.set(0, 0, 0);
            object.visible = true;
            if (type === 'plate') {
              meals[index].visible = condition !== 'clean';
              meals[index].scale.setScalar(condition === 'used' ? .24 : 1);
            }
            if (at === 'table') {
              group.add(object);
              object.position.set(...slots[index][type]);
            } else if (at === 'sink') {
              furniture.add(object);
              object.position.set(faucetOutlet.x, .805, faucetOutlet.z);
            } else if (at === 'tray') {
              furniture.add(object);
              object.position.set(entryTray.x, entryTray.y, entryTray.z);
            } else if (at === 'rack') {
              furniture.add(object);
              const rack = kitchenStations.rack.x;
              if (type === 'cup') object.position.set(rack + (index ? .11 : -.06), .924, faucetOutlet.z + .145);
              else {
                const onStack = index === 1 && dinner.items['0:plate'].at === 'rack';
                object.position.set(rack, .924 + (onStack ? .026 : 0), faucetOutlet.z - .068);
              }
            } else if (id === carry) {
              held = { index, type, object };
              camera.add(object);
              object.position.copy(carryPosition);
              object.rotation.set(type === 'plate' ? .13 : 0, -.24, 0);
              object.visible = !building;
            }
          }
          objectsPlaced += dishes.length * 2;
        } else held = null;
      }
      updateCarry();
      Object.assign(stage.dataset, {
        diningPose: next.table ? JSON.stringify(next.table) : '',
        diningCounts: `${Number(Boolean(next.table))},${next.chairs ? 2 : 0},${next.tableware ? 4 : 0}`,
        diningSeats: JSON.stringify(seats),
        diningChairsPulled: next.chairs ? seats.map((seat) => Number(seat.pulled)).join(',') : '',
        diningGround: next.table ? [table, ...chairs]
          .map((model) => new THREE.Box3().setFromObject(model, true).min.y.toFixed(5)).join(',') : '',
        diningSupport: next.tableware ? JSON.stringify(slots) : '',
        diningChairStyle: next.chairs ? variant : '',
        diningPendant: next.pendant ?? '',
        diningPendantOn: String(Boolean(next.pendantOn)),
      });
      return objectsPlaced;
    },
    preview(root, table, showTable, variant, showDishes, pulled, pendant) {
      const preview = new THREE.Group();
      preview.position.set(table.x, 0, table.z);
      preview.rotation.y = table.turn * Math.PI / 2;
      root.add(preview);
      if (showTable) preview.add(tableGhosts[table.id].clone());
      if (pendant) {
        const model = pendantGhosts[pendant].clone();
        model.position.y = mountHeight;
        preview.add(model);
      }
      if (showDishes) {
        for (const [index, slot] of assets.slotsByTable[table.id].entries()) for (const [type, position] of Object.entries(slot)) {
          if (dinner.items[`${index}:${type}`].at !== 'table') continue;
          const object = dishesGhost[type].clone();
          object.position.set(...position);
          preview.add(object);
        }
      }
      if (variant) for (const seat of diningSeats(table, pulled)) {
        const object = chairGhosts[variant].clone();
        object.position.set(seat.x, assets.chairs[variant].position.y, seat.z);
        object.rotation.y = seat.turn * Math.PI / 2;
        root.add(object);
      }
    },
    updateFill(reach, level) {
      if (held?.type !== 'cup') return;
      const { x, y, z } = faucetOutlet;
      camera.worldToLocal(fillPosition.set(x, y - .13, z));
      camera.getWorldQuaternion(fillRotation).invert();
      held.object.position.lerpVectors(carryPosition, fillPosition, reach);
      held.object.quaternion.slerpQuaternions(carryCupRotation, fillRotation, reach);
      const surface = waterMeshes[held.index];
      surface.visible = level > 0;
      surface.position.y = .014 + .058 * level;
      surface.scale.setScalar(.80 + .20 * level);
    },
    updateCarryPose() {
      if (held?.type !== 'cup') return;
      held.object.rotation.set(-player.pitch, -.24, 0);
      carryCupRotation.copy(held.object.quaternion);
    },
    updateHud(unavailable, commands) {
      const seat = !building && !unavailable && Boolean(seated || availableSeat());
      const chair = !unavailable && chairNearby();
      const fixture = !building && !unavailable && dining.pendant && nearbyTable();
      hud.hidden = !fixture && !seat && !chair && !chairMotion && !commands['dining-cup'] && !commands['dining-plate'] && !commands['meal-eat'];
      pendantButton.hidden = !fixture;
      pendantButton.textContent = dining.pendantOn ? '关吊灯' : '开吊灯';
      seatButton.hidden = !seat;
      seatButton.textContent = seated ? '起身' : '坐下';
      chairButton.hidden = !chair && !chairMotion;
      chairButton.disabled = Boolean(chairMotion);
      chairButton.textContent = chairMotion ? '移动中…' : chair?.pulled ? '推回餐椅' : '拉开餐椅';
    },
    chairNearby,
    animateChair(index, from) {
      chairMotion = { index, from, elapsed: 0 };
      chairs[index].position.set(from.x, chairs[index].position.y, from.z);
      stage.dataset.diningChairMoving = String(index);
      redraw(true);
    },
    advanceChair(dt, reduced) {
      if (!chairMotion) return;
      chairMotion.elapsed += dt;
      const { from, index, elapsed } = chairMotion;
      const to = seats[index];
      const progress = THREE.MathUtils.smoothstep(elapsed, 0, reduced ? .18 : .44);
      chairs[index].position.set(THREE.MathUtils.lerp(from.x, to.x, progress),
        chairs[index].position.y, THREE.MathUtils.lerp(from.z, to.z, progress));
      if (progress === 1) {
        chairMotion = null;
        stage.dataset.diningChairMoving = '';
      }
      redraw(true);
    },
    tableContext() {
      const table = Boolean(nearbyTable());
      const end = seated?.index ?? (table ? nearestEnd() : 0);
      return { table, end, seat: seated?.index ?? null };
    },
    leaveInteraction: stand,
    get heldCupIndex() { return held?.type === 'cup' ? held.index : null; },
    get seated() { return Boolean(seated); },
    get eyeHeight() { return assets.seatEyes[chairVariant(dining)]; },
    get seatIndex() { return seated?.index; },
    get chairMoving() { return Boolean(chairMotion); },
    get exitPosition() { return seated?.returnPose ?? player; },
  };
}

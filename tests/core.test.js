'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getBlueprint, materialList, missingMaterials } = require('../src/blueprints');
const { decideNextTask } = require('../src/planner');
const { parseCommand, parseCoords, isOwner } = require('../src/commands');

test('blueprint platform tidak menutup posisi OneBlock', () => {
  const blueprint = getBlueprint('platform');
  assert.ok(blueprint.blocks.length > 80);
  assert.equal(blueprint.blocks.some((entry) => (
    entry.offset.x === 0 && entry.offset.y === -1 && entry.offset.z === 0
  )), false);
  assert.ok(materialList(blueprint).oak_planks > 0);
});

test('missingMaterials menghitung kekurangan', () => {
  const blueprint = getBlueprint('storage');
  const missing = missingMaterials(blueprint, { chest: 8, crafting_table: 1 });
  assert.equal(missing.furnace, 2);
  assert.equal(missing.barrel, 1);
  assert.equal(missing.chest, undefined);
});

test('planner mining dulu jika material build kurang', () => {
  const next = decideNextTask(
    { health: 20, food: 20, inventory: [], storage: { x: 1, y: 64, z: 1 } },
    { type: 'build', blueprint: 'house', mineBatch: 32 },
  );
  assert.equal(next.type, 'mine');
  assert.equal(next.count, 32);
  assert.ok(Object.keys(next.missing).length > 0);
});

test('planner deposit saat inventory penuh', () => {
  const inventory = Array.from({ length: 32 }, (_, index) => ({ name: `item_${index}`, count: 1 }));
  const next = decideNextTask(
    { health: 20, food: 20, inventory, storage: { x: 1, y: 64, z: 1 } },
    { type: 'mine', count: 64 },
  );
  assert.equal(next.type, 'deposit');
});

test('parser perintah dan owner', () => {
  assert.deepEqual(parseCommand('hutao mine 128'), { name: 'mine', args: ['128'], raw: 'hutao mine 128' });
  assert.deepEqual(parseCoords(['10.9', '64', '-3.2']), { x: 10, y: 64, z: -4 });
  assert.equal(isOwner('.Kizakixd', ['kizakixd', '.kizakixd']), true);
  assert.equal(isOwner('oranglain', ['kizakixd']), false);
});

const { selectHuntTarget, isHuntable } = require('../src/skills');

test('selectHuntTarget memilih hewan pasif terdekat dan melewati yang tidak valid', () => {
  const pos = (x, y, z) => ({
    x, y, z,
    distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); },
  });
  const botPos = pos(0, 64, 0);
  const entities = [
    { id: 1, name: 'zombie', position: pos(2, 64, 0), height: 1.95 },
    { id: 2, name: 'villager', position: pos(3, 64, 0), height: 1.95 },
    { id: 3, name: 'cow', position: pos(4, 64, 0), height: 0.7 },
    { id: 4, name: 'pig', position: pos(10, 64, 0), height: 0.9, metadata: { owner_eid: 99 } },
    { id: 5, name: 'sheep', position: pos(20, 64, 0), height: 1.3 },
    { id: 6, name: 'chicken', position: pos(8, 64, 0), height: 0.7 },
    { id: 7, name: 'cow', position: pos(100, 64, 0), height: 1.4 },
  ];
  assert.equal(selectHuntTarget(entities, botPos, 48).id, 6);
  assert.equal(selectHuntTarget(entities, botPos, 48, new Set([6])).id, 5);
  assert.equal(isHuntable(entities[0], botPos, 48), false);
  assert.equal(selectHuntTarget([], botPos, 48), null);
});

const { selectBedBlock, selectGatherBlock, chooseFoodItem } = require('../src/skills');
const { decideAutoTask } = require('../src/planner');

test('selectBedBlock dan selectGatherBlock memilih target terdekat yang valid', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const botPos = pos(0, 64, 0);
  const blocks = [
    { name: 'dirt', position: pos(1, 64, 0) },
    { name: 'bed', position: pos(5, 64, 0) },
    { name: 'white_bed', position: pos(3, 64, 0) },
    { name: 'oak_log', position: pos(8, 64, 0) },
    { name: 'birch_log', position: pos(4, 64, 0) },
    { name: 'stone', position: pos(2, 64, 0) },
    { name: 'cobblestone', position: pos(6, 64, 0) },
  ];
  assert.equal(selectBedBlock(blocks, botPos).name, 'white_bed');
  assert.equal(selectGatherBlock(blocks, botPos, 'wood').name, 'birch_log');
  assert.equal(selectGatherBlock(blocks, botPos, 'stone', new Set(['2,64,0'])).name, 'cobblestone');
  assert.equal(selectBedBlock([], botPos), null);
});

test('chooseFoodItem mengutamakan makanan matang dan menghindari makanan berisiko', () => {
  assert.equal(chooseFoodItem([{ name: 'beef' }, { name: 'cooked_beef' }], 10).name, 'cooked_beef');
  assert.equal(chooseFoodItem([{ name: 'rotten_flesh' }], 10), null);
  assert.equal(chooseFoodItem([{ name: 'rotten_flesh' }], 3).name, 'rotten_flesh');
});

test('decideAutoTask mengikuti prioritas supervisor', () => {
  assert.equal(decideAutoTask({ health: 10, hostileNearby: true, food: 5, hasFood: true }).type, 'retreat');
  assert.equal(decideAutoTask({ health: 20, food: 12, hasFood: true }).type, 'eat');
  assert.equal(decideAutoTask({ health: 20, food: 20, isNight: true, bedKnown: true }).type, 'sleep');
  assert.equal(decideAutoTask({ health: 20, food: 20, isNight: true, bedKnown: true, sleepAttemptedTonight: true, ownerVisible: true }).type, 'follow');
  assert.equal(decideAutoTask({ health: 20, food: 20, hasFood: false }).type, 'hunt');
  assert.equal(decideAutoTask({ health: 20, food: 20, hasFood: false, huntOnCooldown: true, ownerVisible: true, ownerDistance: 10 }).type, 'follow');
  assert.equal(decideAutoTask({ health: 20, food: 20, hasFood: true, usedSlots: 35, storage: { x: 1, y: 64, z: 1 } }).type, 'deposit');
  assert.equal(decideAutoTask({ health: 20, food: 20, hasFood: true }).type, 'idle');
});

const { selectChestBlock } = require('../src/skills');

test('selectGatherBlock hanya memilih log terjangkau dari tanah, terendah per kolom', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const botPos = pos(0, 70, 0);
  const blocks = [
    { name: 'oak_log', position: pos(3, 76, 0) },
    { name: 'oak_log', position: pos(3, 75, 0) },
    { name: 'oak_log', position: pos(5, 72, 0) },
    { name: 'oak_log', position: pos(5, 70, 0) },
    { name: 'oak_log', position: pos(5, 71, 0) },
    { name: 'stone', position: pos(2, 78, 0) },
    { name: 'stone', position: pos(4, 69, 0) },
  ];
  const wood = selectGatherBlock(blocks, botPos, 'wood');
  assert.deepEqual([wood.position.x, wood.position.y, wood.position.z], [5, 70, 0]);
  // Kolom yang di-blacklist dilewati seluruhnya.
  assert.equal(selectGatherBlock(blocks, botPos, 'wood', new Set(['5,0'])), null);
  const stone = selectGatherBlock(blocks, botPos, 'stone');
  assert.deepEqual([stone.position.x, stone.position.y, stone.position.z], [4, 69, 0]);
});

test('selectChestBlock memilih chest/barrel terdekat', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const blocks = [
    { name: 'dirt', position: pos(1, 69, 0) },
    { name: 'chest', position: pos(12, 69, -193) },
    { name: 'barrel', position: pos(3, 69, 0) },
  ];
  assert.equal(selectChestBlock(blocks, pos(0, 69, 0)).name, 'barrel');
  assert.equal(selectChestBlock([], pos(0, 69, 0)), null);
});

const {
  parseGatherArgs, woodTypeOfLog, isProtectedPosition, shouldDeposit,
  planCraft, recipeNeeds, missingTools, armorToEquip, rawMeatCount,
} = require('../src/skills');

test('parseGatherArgs memahami jenis kayu dan jumlah', () => {
  assert.deepEqual(parseGatherArgs(['wood', 'oak', '32']), { type: 'wood', woodType: 'oak', count: 32 });
  assert.deepEqual(parseGatherArgs(['wood', '32']), { type: 'wood', woodType: null, count: 32 });
  assert.deepEqual(parseGatherArgs(['wood', 'dark_oak']), { type: 'wood', woodType: 'dark_oak', count: 16 });
  assert.deepEqual(parseGatherArgs(['wood']), { type: 'wood', woodType: null, count: 16 });
  assert.deepEqual(parseGatherArgs(['food', '5']), { type: 'food', woodType: null, count: 5 });
  assert.equal(parseGatherArgs(['diamond']), null);
  assert.equal(woodTypeOfLog('oak_log'), 'oak');
  assert.equal(woodTypeOfLog('stripped_spruce_wood'), 'spruce');
  assert.equal(woodTypeOfLog('stone'), null);
});

test('selectGatherBlock menyaring jenis kayu dan zona terlindungi', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const botPos = pos(0, 69, -190);
  const blocks = [
    { name: 'oak_log', position: pos(-7, 69, -201) },
    { name: 'oak_log', position: pos(-7, 70, -201) },
    { name: 'birch_log', position: pos(2, 69, -195) },
    { name: 'oak_log', position: pos(6, 69, -210) },
    { name: 'oak_log', position: pos(6, 73, -210) },
  ];
  const zones = [{ x: -7, y: 69, z: -201, radius: 8 }];
  assert.equal(isProtectedPosition(pos(-7, 70, -201), zones), true);
  assert.equal(isProtectedPosition(pos(6, 69, -210), zones), false);
  const oak = selectGatherBlock(blocks, botPos, 'wood', new Set(), { woodType: 'oak', protectedZones: zones });
  assert.deepEqual([oak.position.x, oak.position.y, oak.position.z], [6, 69, -210]);
  const any = selectGatherBlock(blocks, botPos, 'wood', new Set(), { protectedZones: zones });
  assert.equal(any.name, 'birch_log');
  // Log agak di atas (bot.y+4) diambil bila kolomnya mulai dari tanah:
  // setelah log y69..72 ditebang, log y73 menjadi terendah kolom dan terpilih.
  const high = selectGatherBlock([{ name: 'oak_log', position: pos(6, 73, -210) }], botPos, 'wood');
  assert.equal(high, null);
  const column = selectGatherBlock([
    { name: 'oak_log', position: pos(6, 71, -210) },
    { name: 'oak_log', position: pos(6, 73, -210) },
  ], botPos, 'wood');
  assert.equal(column.position.y, 71);
});

test('shouldDeposit memakai ambang 75% slot atau 2 stack hasil', () => {
  const slots = (n) => Array.from({ length: n }, (_, i) => ({ name: `item_${i}`, count: 1 }));
  assert.equal(shouldDeposit(slots(26)).deposit, false);
  assert.equal(shouldDeposit(slots(27)).deposit, true);
  assert.equal(shouldDeposit([{ name: 'oak_log', count: 127 }]).deposit, false);
  assert.equal(shouldDeposit([{ name: 'oak_log', count: 100 }, { name: 'beef', count: 28 }]).deposit, true);
});

test('planCraft menghitung bahan dan kekurangan', () => {
  assert.equal(recipeNeeds('stone_axe').needs.cobblestone, 3);
  assert.equal(planCraft({ oak_log: 2, cobblestone: 3 }, 'stone_axe', 1).ok, true);
  const kurang = planCraft({ oak_log: 1 }, 'stone_pickaxe', 1);
  assert.equal(kurang.ok, false);
  assert.equal(kurang.missing.cobblestone, 3);
  assert.equal(planCraft({ coal: 1, stick: 1 }, 'torch', 4).ok, true);
  assert.equal(planCraft({}, 'diamond_sword', 1), null);
});

test('missingTools dan armorToEquip mendeteksi kebutuhan', () => {
  assert.deepEqual(missingTools([{ name: 'stone_axe' }, { name: 'stone_pickaxe' }, { name: 'stone_sword' }, { name: 'stone_shovel' }]), []);
  assert.deepEqual(missingTools([{ name: 'stone_axe' }]), ['pickaxe', 'sword', 'shovel']);
  assert.deepEqual(
    missingTools([
      { name: 'stone_axe', maxDurability: 131, durabilityUsed: 125 },
      { name: 'stone_pickaxe' }, { name: 'stone_sword' }, { name: 'stone_shovel' },
    ]),
    ['axe'],
  );
  assert.deepEqual(
    armorToEquip([{ name: 'iron_helmet' }, { name: 'iron_boots' }, { name: 'dirt' }], { head: null, torso: 'leather_chestplate', legs: null, feet: null }),
    [{ slot: 'head', name: 'iron_helmet' }, { slot: 'feet', name: 'iron_boots' }],
  );
  assert.equal(rawMeatCount([{ name: 'beef', count: 5 }, { name: 'cooked_beef', count: 3 }]), 5);
});

test('decideAutoTask deposit, cook, dan craft-tools', () => {
  const base = { health: 20, food: 20, hasFood: true, storage: { x: 1, y: 64, z: 1 } };
  assert.equal(decideAutoTask({ ...base, usedSlots: 27 }).type, 'deposit');
  assert.equal(decideAutoTask({ ...base, usedSlots: 5, gatherResults: 128 }).type, 'deposit');
  assert.equal(decideAutoTask({ ...base, rawMeat: 8, nearBase: true }).type, 'cook');
  assert.equal(decideAutoTask({ ...base, rawMeat: 8, nearBase: false }).type, 'idle');
  assert.equal(decideAutoTask({ ...base, missingTools: ['axe'] }).type, 'craft-tools');
});

const {
  isLeavesBlock, isUnstuckDiggable, selectUnstuckDigTargets,
  chooseScaffoldItem, isMovementTask, isStuckMovement,
} = require('../src/skills');

test('unstuck hanya menggali daun/tanaman lunak di luar zona terlindungi', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const zones = [{ x: -7, y: 69, z: -201, radius: 8 }, { x: -16, y: 70, z: -221, radius: 8 }];
  assert.equal(isLeavesBlock({ name: 'poplar_leaves' }), true);
  assert.equal(isLeavesBlock({ name: 'oak_log' }), false);
  assert.equal(isUnstuckDiggable({ name: 'poplar_leaves', position: pos(-36, 72, -122) }, zones), true);
  assert.equal(isUnstuckDiggable({ name: 'oak_leaves', position: pos(-7, 70, -201) }, zones), false);
  assert.equal(isUnstuckDiggable({ name: 'chest', position: pos(-36, 71, -122) }, zones), false);
  assert.equal(isUnstuckDiggable({ name: 'oak_planks', position: pos(-36, 71, -122) }, zones), false);
  assert.equal(isUnstuckDiggable({ name: 'poplar_log', position: pos(-36, 71, -122) }, zones), false);
  assert.equal(isUnstuckDiggable({ name: 'poplar_log', position: pos(-36, 71, -122) }, zones, { allowLog: true }), true);
  const botPos = pos(-36, 71, -122);
  const targets = selectUnstuckDigTargets([
    { name: 'poplar_log', position: pos(-35, 71, -122) },
    { name: 'vine', position: pos(-36, 71, -121) },
    { name: 'poplar_leaves', position: pos(-36, 71, -123) },
    { name: 'poplar_leaves', position: pos(-35, 72, -122) },
    { name: 'chest', position: pos(-37, 72, -122) },
  ], botPos, zones, { allowLog: true });
  assert.deepEqual(targets.map((b) => b.name), ['poplar_leaves', 'poplar_leaves', 'vine', 'poplar_log']);
  assert.equal(targets[0].position.y, 72);
});

test('chooseScaffoldItem memilih bahan menara yang tersedia', () => {
  assert.equal(chooseScaffoldItem([{ name: 'poplar_log', count: 28 }, { name: 'poplar_planks', count: 3 }]).name, 'poplar_planks');
  assert.equal(chooseScaffoldItem([{ name: 'poplar_log', count: 28 }]).name, 'poplar_log');
  assert.equal(chooseScaffoldItem([{ name: 'dirt', count: 2 }, { name: 'oak_planks', count: 64 }]).name, 'oak_planks');
  assert.equal(chooseScaffoldItem([{ name: 'stone_sword', count: 1 }]), null);
});

test('isStuckMovement mendeteksi tugas movement yang tidak bergerak', () => {
  const start = { x: -36.5, y: 71, z: -122.5 };
  assert.equal(isMovementTask('goto 14 69 -193'), true);
  assert.equal(isMovementTask('gather wood 64'), true);
  assert.equal(isMovementTask('craft stone_axe 1'), false);
  assert.equal(isStuckMovement({
    taskName: 'goto 14 69 -193', startedAt: 0, now: 31000,
    startPosition: start, position: { x: -36.4, y: 71, z: -122.4 },
  }), true);
  assert.equal(isStuckMovement({
    taskName: 'goto 14 69 -193', startedAt: 0, now: 31000,
    startPosition: start, position: { x: -30, y: 70, z: -120 },
  }), false);
  assert.equal(isStuckMovement({
    taskName: 'goto 14 69 -193', startedAt: 0, now: 10000,
    startPosition: start, position: start,
  }), false);
  assert.equal(isStuckMovement({
    taskName: 'cook', startedAt: 0, now: 60000,
    startPosition: start, position: start,
  }), false);
});

const { parsePlantArgs, plantGridOffsets, isPlantSpot, selectPlantSpots } = require('../src/skills');

test('parsePlantArgs bawaan oak dan memahami jumlah', () => {
  assert.deepEqual(parsePlantArgs(['oak', '2']), { woodType: 'oak', count: 2 });
  assert.deepEqual(parsePlantArgs([]), { woodType: 'oak', count: 8 });
  assert.deepEqual(parsePlantArgs(['4', 'spruce']), { woodType: 'spruce', count: 4 });
});

test('plantGridOffsets berjarak 4 blok dan mengutamakan timur base', () => {
  const offsets = plantGridOffsets(16, 4);
  assert.ok(offsets.length > 20);
  assert.ok(offsets.every((o) => o.x % 4 === 0 && o.z % 4 === 0));
  assert.ok(offsets[0].x > 0);
});

test('selectPlantSpots memilih tanah aman jauh dari chest, portal, dan zona lebah', () => {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  for (let x = -20; x <= 40; x += 1) for (let z = -230; z <= -170; z += 1) {
    blocks.set(key(x, 68, z), { name: 'grass_block', position: { x, y: 68, z } });
  }
  blocks.set(key(14, 69, -193), { name: 'chest', position: { x: 14, y: 69, z: -193 } });
  blocks.set(key(24, 69, -197), { name: 'nether_portal', position: { x: 24, y: 69, z: -197 } });
  const blockAt = (pos) => blocks.get(key(pos.x, pos.y, pos.z)) || { name: 'air', position: pos };
  const zones = [{ x: -7, y: 69, z: -201, radius: 8 }, { x: -16, y: 70, z: -221, radius: 8 }];
  const avoid = [{ x: 14, y: 69, z: -193, radius: 5 }, { x: 9, y: 69, z: -197, radius: 4 }];
  assert.equal(isPlantSpot(blockAt, { x: 13, y: 68, z: -197 }, { protectedZones: zones, avoid }), false);
  assert.equal(isPlantSpot(blockAt, { x: -7, y: 68, z: -201 }, { protectedZones: zones, avoid }), false);
  const spots = selectPlantSpots(blockAt, { x: 9, y: 69, z: -197 }, 2, { protectedZones: zones, avoid });
  assert.equal(spots.length, 2);
  for (const spot of spots) {
    assert.ok(Math.hypot(spot.x - 14, spot.z + 193) > 5);
    assert.ok(Math.hypot(spot.x + 7, spot.z + 201) > 8);
  }
  assert.ok(Math.hypot(spots[0].x - spots[1].x, spots[0].z - spots[1].z) >= 4);
});

const { normalizeEntityName, scanEntities } = require('../src/skills');

test('scanEntities melaporkan entity dan mengenali nama hewan Bedrock', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  assert.equal(normalizeEntityName({ name: 'minecraft:Cow' }), 'cow');
  assert.equal(normalizeEntityName({ displayName: 'Mooshroom' }), 'mooshroom');
  const scan = scanEntities([
    { id: 1, name: 'minecraft:cow', kind: 'Passive mobs', position: pos(10, 69, -190), health: 10, height: 1.4 },
    { id: 2, name: 'zombie', kind: 'Hostile mobs', position: pos(3, 69, -195), health: 20 },
    { id: 3, username: 'OwnerPlayer', position: pos(1, 69, -196) },
  ], pos(0, 69, -197));
  assert.equal(scan[0].name, 'kizakixd');
  assert.equal(scan.find((e) => e.id === 1).huntable, true);
  assert.equal(scan.find((e) => e.id === 1).distance, 12.2);
  assert.equal(isHuntable({ id: 9, name: 'minecraft:pig', position: pos(50, 69, -197), height: 0.9 }, pos(0, 69, -197)), true);
});

test('goat adalah target hunt dan hoglin hanya saat health penuh', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const botPos = pos(0, 69, -197);
  const goat = { id: 1, name: 'minecraft:goat', position: pos(6, 69, -197), height: 1.3 };
  const hoglin = { id: 2, name: 'hoglin', position: pos(3, 69, -197), height: 1.4 };
  assert.equal(isHuntable(goat, botPos, 96), true);
  assert.equal(isHuntable(hoglin, botPos, 96, new Set(), { botHealth: 19 }), false);
  assert.equal(isHuntable(hoglin, botPos, 96, new Set(), { botHealth: 20 }), true);
  assert.equal(selectHuntTarget([hoglin, goat], botPos, 96, new Set(), { botHealth: 19 }).id, 1);
  assert.equal(scanEntities([goat], botPos)[0].huntable, true);
  assert.equal(isHuntable({ id: 3, name: 'llama', position: pos(2, 69, -197) }, botPos, 96), false);
  assert.equal(isHuntable({ id: 4, name: 'panda', position: pos(2, 69, -197) }, botPos, 96), false);
  assert.equal(isHuntable({ id: 5, name: 'polar_bear', position: pos(2, 69, -197) }, botPos, 96), false);
});

const { isOperationTarget, OPERATION_MIN_DISTANCE_FROM_HOME } = require('../src/skills');

test('target gather dan hunt minimal 300 blok dari home', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const home = { x: 9, y: 69, z: -197 };
  assert.equal(OPERATION_MIN_DISTANCE_FROM_HOME, 300);
  assert.equal(isOperationTarget(pos(9, 69, -497), home), true);
  assert.equal(isOperationTarget(pos(9, 69, -496), home), false);
  const goatNear = { id: 1, name: 'goat', position: pos(20, 69, -190), height: 1.3, metadata: { owner_eid: -1 } };
  const goatFar = { id: 2, name: 'goat', position: pos(9, 69, -520), height: 1.3, metadata: { owner_eid: -1 } };
  assert.equal(isHuntable(goatNear, pos(9, 69, -520), 96, new Set(), { home }), false);
  assert.equal(isHuntable(goatFar, pos(9, 69, -520), 96, new Set(), { home }), true);
  const oakNear = { name: 'oak_log', position: pos(20, 69, -190) };
  const oakFar = { name: 'oak_log', position: pos(12, 69, -520) };
  assert.equal(selectGatherBlock([oakNear, oakFar], pos(9, 69, -520), 'wood', new Set(), { woodType: 'oak', home }).position.z, -520);
  assert.equal(selectGatherBlock([oakNear], pos(20, 69, -190), 'wood', new Set(), { woodType: 'oak', home }), null);
});

const { createEntityTracker } = require('../src/entity-tracker');
const { EventEmitter } = require('node:events');

test('entity tracker mengisi bot.entities dari packet add_entity mentah', () => {
  const bot = { entities: {}, _client: new EventEmitter() };
  const tracker = createEntityTracker(bot);
  assert.equal(tracker.attach(), true);
  bot._client.emit('add_entity', {
    unique_id: -5001n, runtime_id: 501n, entity_type: 'minecraft:goat',
    position: { x: 9, y: 69, z: -520 }, velocity: { x: 0, y: 0, z: 0 },
    attributes: [{ name: 'minecraft:health', value: 10, min: 0, max: 10 }],
    metadata: [{ key: 'owner_eid', value: -1 }],
  });
  bot._client.emit('add_entity', {
    unique_id: -5002n, runtime_id: 502n, entity_type: 'minecraft:chicken',
    position: { x: 12, y: 69, z: -518 }, attributes: [], metadata: [],
  });
  assert.equal(bot.entities[501].name, 'goat');
  assert.equal(bot.entities[501].health, 10);
  assert.equal(bot.entities[501].height, 1.3);
  assert.equal(bot.entities[502].name, 'chicken');
  const pos = { x: 9, y: 69, z: -520, distanceTo(o) { return Math.hypot(9 - o.x, 69 - o.y, -520 - o.z); } };
  const home = { x: 9, y: 69, z: -197 };
  assert.equal(selectHuntTarget(Object.values(bot.entities), pos, 96, new Set(), { home }).name, 'goat');
  bot._client.emit('move_entity', { runtime_entity_id: 501n, position: { x: 20, y: 70, z: -510 } });
  assert.equal(bot.entities[501].position.x, 20);
  bot._client.emit('remove_entity', { entity_id_self: -5001n });
  assert.equal(bot.entities[501], undefined);
  const summary = tracker.summary();
  assert.equal(summary.add_entity, 2);
  assert.equal(summary.remove_entity, 1);
  assert.equal(summary.lastAddEntityType, 'minecraft:chicken');
});

test('entity tracker tidak menimpa entity bedboo yang sehat', () => {
  const bot = { entities: { 601: { id: 601, name: 'cow', position: { x: 0, y: 69, z: 0 } } }, _client: new EventEmitter() };
  const tracker = createEntityTracker(bot);
  tracker.attach();
  bot._client.emit('add_entity', {
    unique_id: -6001n, runtime_id: 601n, entity_type: 'minecraft:cow',
    position: { x: 5, y: 69, z: 5 }, attributes: [], metadata: [],
  });
  assert.equal(bot.entities[601].position.x, 0);
  assert.equal(tracker.summary().add_entity, 1);
});

test('metadata owner Bedrock berbentuk objek nol bukan hewan bertuan', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const chicken = { id: 1, name: 'chicken', position: pos(348, 72, -508), height: 0.8, health: 4, metadata: { owner: { value: 0 }, owner_eid: { value: -1 } } };
  assert.equal(isHuntable(chicken, pos(331, 69, -516), 96, new Set(), { home: { x: 9, y: 69, z: -197 } }), true);
  chicken.metadata.owner = { value: 123 };
  assert.equal(isHuntable(chicken, pos(331, 69, -516), 96, new Set(), { home: { x: 9, y: 69, z: -197 } }), false);
});

const { isBaseClearTarget, selectClearTarget } = require('../src/skills');

test('clear halaman mengecualikan lebah, chest, dan shelter', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  const home = { x: 9, y: 69, z: -197 };
  const zones = [{ x: -7, y: 69, z: -201, radius: 8 }, { x: -16, y: 70, z: -221, radius: 8 }];
  assert.equal(isBaseClearTarget({ name: 'oak_log', position: pos(-7, 72, -201) }, home, { protectedZones: zones }), false);
  assert.equal(isBaseClearTarget({ name: 'oak_log', position: pos(14, 72, -193) }, home, { protectedZones: zones }), false);
  assert.equal(isBaseClearTarget({ name: 'oak_log', position: pos(10, 71, -200) }, home, { protectedZones: zones }), false);
  assert.equal(isBaseClearTarget({ name: 'oak_log', position: pos(20, 75, -210) }, home, { protectedZones: zones }), true);
  assert.equal(isBaseClearTarget({ name: 'oak_log', position: pos(80, 70, -197) }, home, { protectedZones: zones }), false);
  const target = selectClearTarget([
    { name: 'oak_log', position: pos(20, 78, -210) },
    { name: 'spruce_log', position: pos(18, 70, -205) },
  ], pos(14, 69, -193), home, { protectedZones: zones });
  assert.equal(target.name, 'spruce_log');
});

test('entity tracker memberi velocity Vec3 dan shape prismarine-entity lengkap', () => {
  const bot = { entities: {}, _client: new EventEmitter() };
  const tracker = createEntityTracker(bot);
  tracker.attach();
  bot._client.emit('add_entity', {
    unique_id: -7001n, runtime_id: 701n, entity_type: 'minecraft:goat',
    position: { x: 1, y: 69, z: -500 }, velocity: { x: 0.1, y: 0, z: -0.2 },
    attributes: [], metadata: [{ key: 'nametag', value: '' }],
  });
  const goat = bot.entities[701];
  assert.equal(typeof goat.velocity.set, 'function');
  assert.equal(goat.velocity.x, 0.1);
  assert.equal(typeof goat.position.set, 'function');
  assert.equal(Array.isArray(goat.equipment), true);
  assert.equal(Array.isArray(goat.metadata), true);
  assert.equal(Array.isArray(goat.passengers), true);
  assert.deepEqual(goat.effects, {});
  assert.deepEqual(goat.attributes, {});
  assert.equal(goat.vehicle, null);
  assert.equal(goat.onGround, true);
  goat.setEquipment(0, { name: 'stick' });
  assert.equal(goat.heldItem.name, 'stick');
  assert.equal(goat.getCustomName(), null);
  assert.equal(goat.getDroppedItem(), null);
  // set_entity_motion tidak crash dan memperbarui velocity.
  bot._client.emit('set_entity_motion', { runtime_entity_id: 701n, velocity: { x: 1, y: 2, z: 3 } });
  assert.equal(goat.velocity.y, 2);
  assert.equal(tracker.summary().set_entity_motion, 1);
});

test('entity tracker memperbaiki velocity hilang sebelum handler bedboo berjalan', () => {
  // Entity unknown tanpa velocity seperti pemicu crash setVelocity.
  const broken = { id: 801, name: 'unknown', position: { x: 0, y: 69, z: 0 } };
  const bot = { entities: { 801: broken }, _client: new EventEmitter() };
  // Handler ala bedboo didaftarkan lebih dulu.
  let seenVelocity = null;
  bot._client.on('set_entity_motion', (packet) => {
    const entity = bot.entities[Number(packet.runtime_entity_id)];
    entity.velocity.set(packet.velocity.x, packet.velocity.y, packet.velocity.z);
    seenVelocity = entity.velocity;
  });
  const tracker = createEntityTracker(bot);
  tracker.attach(); // prependListener: tracker jalan sebelum handler di atas
  bot._client.emit('set_entity_motion', { runtime_entity_id: 801n, velocity: { x: 4, y: 5, z: 6 } });
  assert.equal(seenVelocity.x, 4);
  assert.equal(bot.entities[801], broken); // objek tidak diganti
  // add_entity berikutnya memberi nama asli tanpa mengganti objek.
  bot._client.emit('add_entity', {
    unique_id: -8001n, runtime_id: 801n, entity_type: 'minecraft:chicken',
    position: { x: 2, y: 69, z: -490 }, velocity: { x: 0, y: 0, z: 0 },
    attributes: [], metadata: [],
  });
  assert.equal(bot.entities[801], broken);
  assert.equal(bot.entities[801].name, 'chicken');
  assert.equal(typeof bot.entities[801].velocity.set, 'function');
});

const {
  FLATTEN_GROUND_Y, FLATTEN_FEET_Y, parseFlattenArgs, isFlattenExcludedColumn,
  planFlattenColumn, planFlattenArea, chooseFlattenFillItem, flattenFillCount,
} = require('../src/skills');

function flattenWorld(entries) {
  const blocks = new Map();
  for (const [x, y, z, name] of entries) blocks.set(`${x},${y},${z}`, name);
  const soft = new Set(['air', 'water', 'lava', 'short_grass', 'tall_grass', 'fern', 'snow_layer', 'torch']);
  return (pos) => {
    const name = blocks.get(`${pos.x},${pos.y},${pos.z}`) || 'air';
    return { name, position: { x: pos.x, y: pos.y, z: pos.z }, boundingBox: soft.has(name) ? 'empty' : 'block' };
  };
}

test('flatten memakai permukaan y68 untuk posisi kaki y69', () => {
  assert.equal(FLATTEN_GROUND_Y, 68);
  assert.equal(FLATTEN_FEET_Y, 69);
  assert.deepEqual(parseFlattenArgs([]), { radius: 16 });
  assert.deepEqual(parseFlattenArgs(['24']), { radius: 24 });
  assert.deepEqual(parseFlattenArgs(['999']), { radius: 32 });
  assert.deepEqual(parseFlattenArgs(['abc']), { radius: 16 });
  // Tanah rata pada y68: tidak ada tindakan.
  const flat = flattenWorld([[20, 68, -197, 'grass_block']]);
  assert.equal(planFlattenColumn(flat, 20, -197).action, null);
  // Lubang pada y68 diisi; tonjolan digali dari yang tertinggi.
  const hole = flattenWorld([[20, 67, -197, 'dirt']]);
  assert.deepEqual(planFlattenColumn(hole, 20, -197).position, { x: 20, y: 68, z: -197 });
  assert.equal(planFlattenColumn(hole, 20, -197).action, 'fill');
  const bump = flattenWorld([
    [20, 68, -197, 'grass_block'], [20, 69, -197, 'dirt'], [20, 70, -197, 'grass_block'],
  ]);
  const dig = planFlattenColumn(bump, 20, -197);
  assert.equal(dig.action, 'dig');
  assert.equal(dig.position.y, 70);
  // Rumput lunak pada y69 dibersihkan, air pada y68 diisi, lava dilewati.
  const grass = flattenWorld([[20, 68, -197, 'grass_block'], [20, 69, -197, 'short_grass']]);
  assert.equal(planFlattenColumn(grass, 20, -197).action, 'dig');
  const pond = flattenWorld([[20, 68, -197, 'water']]);
  assert.equal(planFlattenColumn(pond, 20, -197).action, 'fill');
  const lava = flattenWorld([[20, 68, -197, 'lava']]);
  assert.equal(planFlattenColumn(lava, 20, -197).action, null);
});

test('flatten tidak menyentuh chest, shelter, zona lebah, log, dan bangunan', () => {
  assert.equal(isFlattenExcludedColumn(14, -193), true);
  assert.equal(isFlattenExcludedColumn(8, -201), true);
  assert.equal(isFlattenExcludedColumn(11, -199), true);
  assert.equal(isFlattenExcludedColumn(-7, -201), true);
  assert.equal(isFlattenExcludedColumn(-7, -193), true);
  assert.equal(isFlattenExcludedColumn(-16, -221), true);
  assert.equal(isFlattenExcludedColumn(-16, -213), true);
  assert.equal(isFlattenExcludedColumn(20, -197), false);
  // Lubang di kolom chest dan tonjolan di shelter tetap tidak disentuh.
  assert.equal(planFlattenColumn(flattenWorld([]), 14, -193).action, null);
  const shelter = flattenWorld([[10, 68, -200, 'dirt'], [10, 69, -200, 'dirt']]);
  assert.equal(planFlattenColumn(shelter, 10, -200).action, null);
  // Log, planks, chest, kasur, campfire, dan sapling membuat kolom dilewati.
  for (const name of ['oak_log', 'oak_planks', 'chest', 'white_bed', 'campfire', 'oak_sapling', 'oak_leaves', 'cobblestone']) {
    const world = flattenWorld([[20, 68, -197, 'grass_block'], [20, 69, -197, 'dirt'], [20, 70, -197, name]]);
    assert.equal(planFlattenColumn(world, 20, -197).action, null, name);
  }
  // Tanah di bawah log tidak digali dan lubang di bawah bangunan tidak diisi.
  const underLog = flattenWorld([[20, 69, -197, 'dirt'], [20, 72, -197, 'oak_log']]);
  assert.equal(planFlattenColumn(underLog, 20, -197).action, null);
  const underPlanks = flattenWorld([[20, 70, -197, 'oak_planks']]);
  assert.equal(planFlattenColumn(underPlanks, 20, -197).action, null);
});

test('planFlattenArea menghitung isi, gali, rata, dan dilewati', () => {
  const entries = [];
  for (let x = 5; x <= 13; x += 1) for (let z = -201; z <= -193; z += 1) {
    entries.push([x, 68, z, 'grass_block']);
  }
  entries.push([12, 69, -195, 'dirt']);
  const world = flattenWorld(entries.filter(([x, y, z]) => !(x === 12 && y === 68 && z === -196)));
  const plan = planFlattenArea(world, { x: 9, y: 69, z: -197 }, 4);
  assert.equal(plan.dig, 1);
  assert.equal(plan.fill, 1);
  assert.ok(plan.skipped > 0);
  assert.ok(plan.flat > 0);
  assert.equal(plan.actions.every((a) => !isFlattenExcludedColumn(a.x, a.z)), true);
});

test('bahan pengisi flatten hanya dirt, bukan cobblestone atau planks', () => {
  assert.equal(chooseFlattenFillItem([{ name: 'oak_planks', count: 64 }, { name: 'dirt', count: 2 }]).name, 'dirt');
  assert.equal(chooseFlattenFillItem([{ name: 'oak_planks', count: 64 }, { name: 'cobblestone', count: 64 }]), null);
  assert.equal(chooseFlattenFillItem([{ name: 'spruce_planks', count: 3 }]), null);
  assert.equal(chooseFlattenFillItem([{ name: 'oak_log', count: 64 }, { name: 'stone', count: 64 }]), null);
  assert.equal(flattenFillCount([
    { name: 'dirt', count: 10 }, { name: 'cobblestone', count: 5 },
    { name: 'oak_planks', count: 3 }, { name: 'oak_log', count: 64 },
  ]), 10);
});

const {
  DEFAULT_HOME_POSITION, flattenFillAllowance, flattenBaseYard,
  isDirtGatherBlock, selectDirtGatherBlock, dirtGatherTravelWaypoint, gatherDirt,
} = require('../src/skills');
const { Vec3 } = require('vec3');

test('anggaran isian flatten hanya dari inventory awal dan chest, bukan drop galian', () => {
  assert.equal(flattenFillAllowance({ initial: 10, withdrawn: 0, filled: 0 }), 10);
  assert.equal(flattenFillAllowance({ initial: 10, withdrawn: 5, filled: 12 }), 3);
  assert.equal(flattenFillAllowance({ initial: 2, withdrawn: 0, filled: 2 }), 0);
  assert.equal(flattenFillAllowance({ initial: 0, withdrawn: 0, filled: 0 }), 0);
  // Dirt fisik bertambah karena drop tonjolan tidak membuka izin isian:
  // anggaran tidak mempunyai masukan untuk hasil galian halaman.
  const inventoryAfterDigging = [{ name: 'dirt', count: 12 }];
  assert.equal(flattenFillCount(inventoryAfterDigging), 12);
  assert.equal(flattenFillAllowance({ initial: 2, withdrawn: 0, filled: 2 }), 0);
});

test('flatten tidak menggali permukaan y68 sehingga tidak membuat lubang baru', () => {
  const entries = [];
  for (let x = 5; x <= 13; x += 1) for (let z = -201; z <= -193; z += 1) {
    entries.push([x, 68, z, 'dirt']);
  }
  entries.push([12, 69, -197, 'grass_block'], [12, 70, -197, 'dirt']);
  const plan = planFlattenArea(flattenWorld(entries), { x: 9, y: 69, z: -197 }, 4);
  assert.ok(plan.dig > 0);
  assert.equal(plan.actions.filter((a) => a.action === 'dig').every((a) => a.position.y > FLATTEN_GROUND_Y), true);
  assert.equal(plan.fill, 0);
});

function makeFlattenCtx({ initialDirt = 0, chestDirt = 0, holes = [], protrusion = false } = {}) {
  const world = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  for (let x = 5; x <= 13; x += 1) for (let z = -201; z <= -193; z += 1) {
    world.set(key(x, 67, z), 'dirt');
    world.set(key(x, 68, z), 'grass_block');
  }
  for (const [x, z] of holes) world.delete(key(x, 68, z));
  if (protrusion) world.set(key(12, 69, -197), 'dirt');
  if (chestDirt > 0) world.set(key(14, 69, -193), 'chest');
  const items = initialDirt > 0 ? [{ name: 'dirt', count: initialDirt }] : [];
  const soft = new Set(['air', 'short_grass', 'tall_grass']);
  const bot = {
    health: 20, food: 20,
    entity: { position: new Vec3(9, 69, -197) },
    inventory: { items: () => items },
    blockAt(pos) {
      const name = world.get(key(pos.x, pos.y, pos.z)) || 'air';
      return { name, position: new Vec3(pos.x, pos.y, pos.z), boundingBox: soft.has(name) ? 'empty' : 'block' };
    },
    nearestEntity: () => null,
    pathfinder: {
      goto: async (goal) => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); },
      setGoal() {},
    },
    equip: async () => {},
    lookAt: async () => {},
    dig: async (block) => {
      world.delete(key(block.position.x, block.position.y, block.position.z));
      // Simulasikan drop tonjolan tidak sengaja terambil saat bot lewat.
      const dirt = items.find((i) => i.name === 'dirt');
      if (dirt) dirt.count += 1; else items.push({ name: 'dirt', count: 1 });
    },
    placeBlock: async (reference, face) => {
      const target = reference.position.plus(face);
      world.set(key(target.x, target.y, target.z), 'dirt');
      const dirt = items.find((i) => i.name === 'dirt');
      if (dirt) dirt.count -= 1;
    },
    openChest: async () => ({
      containerItems: () => [{ name: 'dirt', type: 1, metadata: 0, count: chestDirt }],
      withdraw: async (type, metadata, amount) => {
        const dirt = items.find((i) => i.name === 'dirt');
        if (dirt) dirt.count += amount; else items.push({ name: 'dirt', count: amount });
      },
      close() {},
    }),
  };
  const store = {
    memory: {
      home: { x: 9, y: 69, z: -197 },
      protectedZones: [],
      storage: chestDirt > 0 ? { x: 14, y: 69, z: -193 } : null,
    },
    event() {}, addStat() {},
    setMemory(k, v) { this.memory[k] = v; },
  };
  return { ctx: { bot, store, config: { behavior: {} }, shouldStop: () => false }, items, world, key };
}

test('flatten berhenti mengisi saat stok dirt jauh habis walau drop galian terambil', async () => {
  const { ctx, items } = makeFlattenCtx({
    initialDirt: 1, holes: [[12, -196], [12, -195]], protrusion: true,
  });
  const result = await flattenBaseYard(ctx, 4);
  assert.equal(result.dug, 1);
  assert.equal(result.dugDirtNotCounted, 1);
  assert.equal(result.fillStockStart, 1);
  assert.equal(result.fillStockWithdrawn, 0);
  assert.equal(result.filled, 1);
  assert.equal(result.remainingFill, 1);
  assert.equal(result.fillAllowanceRemaining, 0);
  assert.match(result.reason, /kekurangan 1 dirt.*gather dirt/);
  // Dirt fisik masih ada dari drop galian, tetapi tidak dipakai mengisi.
  assert.equal(items.find((i) => i.name === 'dirt').count, 1);
});

test('flatten boleh memakai dirt dari chest sebagai stok isian', async () => {
  const { ctx } = makeFlattenCtx({
    initialDirt: 0, chestDirt: 10, holes: [[12, -196], [12, -195]],
  });
  const result = await flattenBaseYard(ctx, 4);
  assert.equal(result.fillStockStart, 0);
  assert.equal(result.fillStockWithdrawn, 2);
  assert.equal(result.filled, 2);
  assert.equal(result.remainingFill, 0);
});

test('parseGatherArgs memahami gather dirt dengan bawaan satu stack', () => {
  assert.deepEqual(parseGatherArgs(['dirt']), { type: 'dirt', woodType: null, count: 64 });
  assert.deepEqual(parseGatherArgs(['dirt', '128']), { type: 'dirt', woodType: null, count: 128 });
  assert.deepEqual(parseGatherArgs(['dirt', '99999']), { type: 'dirt', woodType: null, count: 1024 });
});

test('selectDirtGatherBlock hanya memilih dirt/grass minimal 300 blok dari home', () => {
  const pos = (x, y, z) => ({ x, y, z, distanceTo(o) { return Math.hypot(x - o.x, y - o.y, z - o.z); } });
  assert.deepEqual(DEFAULT_HOME_POSITION, { x: 9, y: 69, z: -197 });
  const home = { x: 9, y: 69, z: -197 };
  const botPos = pos(9, 69, 103); // tepat 300 blok di selatan home
  const blocks = [
    { name: 'grass_block', position: pos(9, 68, -190) }, // dekat base
    { name: 'dirt', position: pos(9, 68, 102) }, // 299 blok dari home
    { name: 'coarse_dirt', position: pos(10, 68, 103) }, // bukan dirt/grass
    { name: 'stone', position: pos(11, 68, 103) },
    { name: 'dirt', position: pos(12, 67, 103) },
    { name: 'grass_block', position: pos(12, 68, 103) }, // teratas kolomnya
    { name: 'dirt', position: pos(9, 68, 103) }, // di bawah kaki bot
  ];
  assert.equal(isDirtGatherBlock({ name: 'dirt' }), true);
  assert.equal(isDirtGatherBlock({ name: 'grass_block' }), true);
  assert.equal(isDirtGatherBlock({ name: 'coarse_dirt' }), false);
  const target = selectDirtGatherBlock(blocks, botPos, new Set(), { home });
  assert.deepEqual([target.name, target.position.x, target.position.y, target.position.z],
    ['grass_block', 12, 68, 103]);
  // Tanpa target jauh tidak ada pilihan, walau dirt dekat base tersedia.
  assert.equal(selectDirtGatherBlock(blocks.slice(0, 4), pos(9, 69, -197), new Set(), { home }), null);
  // Kolom yang dikecualikan dan zona terlindungi dilewati.
  assert.equal(selectDirtGatherBlock(blocks, botPos, new Set(['12,103']), { home }), null);
  assert.equal(selectDirtGatherBlock(blocks, botPos, new Set(), {
    home, protectedZones: [{ x: 12, y: 68, z: 103, radius: 2 }],
  }), null);
});

test('dirtGatherTravelWaypoint melangkah menjauhi home', () => {
  const home = { x: 9, y: 69, z: -197 };
  assert.deepEqual(dirtGatherTravelWaypoint({ x: 9, y: 69, z: -197 }, home),
    { x: 9, y: 69, z: -165 });
  const east = dirtGatherTravelWaypoint({ x: 109, y: 70, z: -197 }, home);
  assert.deepEqual(east, { x: 141, y: 70, z: -197 });
  assert.ok(Math.hypot(east.x - home.x, east.z - home.z) > 100);
});

test('gatherDirt berjalan keluar radius 300 blok lalu menggali dan melaporkan', async () => {
  const world = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  world.set(key(9, 68, -190), 'grass_block'); // halaman base, tidak boleh digali
  for (let x = 9; x <= 14; x += 1) world.set(key(x, 68, 120), 'grass_block');
  const items = [{ name: 'stone_shovel', count: 1 }];
  const dugAt = [];
  const bot = {
    health: 20, food: 20,
    entity: { position: new Vec3(9, 69, -197) },
    inventory: { items: () => items },
    blockAt(pos) {
      const name = world.get(key(pos.x, pos.y, pos.z)) || 'air';
      return { name, position: new Vec3(pos.x, pos.y, pos.z), boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    findBlocks({ matching, maxDistance, count }) {
      const found = [];
      for (const [k, name] of world) {
        const [x, y, z] = k.split(',').map(Number);
        const block = bot.blockAt({ x, y, z });
        if (matching(block) && bot.entity.position.distanceTo(block.position) <= maxDistance) {
          found.push(block.position);
        }
      }
      return found.slice(0, count);
    },
    nearestEntity: () => null,
    pathfinder: {
      goto: async (goal) => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); },
      setGoal() {},
    },
    equip: async () => {},
    lookAt: async () => {},
    dig: async (block) => {
      dugAt.push({ x: block.position.x, y: block.position.y, z: block.position.z });
      world.delete(key(block.position.x, block.position.y, block.position.z));
      const dirt = items.find((i) => i.name === 'dirt');
      if (dirt) dirt.count += 1; else items.push({ name: 'dirt', count: 1 });
    },
  };
  const store = {
    memory: { home: { x: 9, y: 69, z: -197 }, protectedZones: [] },
    event() {}, addStat() {},
    setMemory(k, v) { this.memory[k] = v; },
  };
  const ctx = { bot, store, config: { behavior: {} }, shouldStop: () => false };
  const result = await gatherDirt(ctx, 3);
  assert.equal(result.gained, 3);
  assert.equal(result.dug, 3);
  assert.deepEqual(result.byType, { grass_block: 3 });
  assert.ok(result.homeDistance >= 300);
  assert.equal(dugAt.every((p) => Math.hypot(p.x - 9, p.z + 197) >= 300), true);
  assert.equal(world.get(key(9, 68, -190)), 'grass_block');
});

const { summarizeFoundation } = require('../src/skills');
test('summarizeFoundation menentukan bounding box lantai planks terbesar', () => {
  const blocks = [];
  for (let x = -20; x <= -11; x++) for (let z = -180; z <= -171; z++) {
    if (x === -20 && z === -180) continue;
    blocks.push({ name: 'oak_planks', position: { x, y: 70, z } });
  }
  blocks.push({ name: 'spruce_planks', position: { x: 0, y: 69, z: -190 } });
  const layers = summarizeFoundation(blocks);
  assert.equal(layers[0].y, 70);
  assert.equal(layers[0].width, 10);
  assert.equal(layers[0].depth, 10);
  assert.equal(layers[0].count, 99);
});

const { modernHousePlan, houseMaterialCounts } = require('../src/skills');
test('modernHousePlan 2 lantai loft balkon tanpa duplikat posisi', () => {
  const plan = modernHousePlan();
  const keys = new Set(plan.map((b) => `${b.x},${b.y},${b.z}`));
  assert.equal(keys.size, plan.length);
  assert.ok(plan.some((b) => b.phase === 'floor1'));
  assert.ok(plan.some((b) => b.phase === 'floor2'));
  assert.ok(plan.some((b) => b.phase === 'loft'));
  assert.ok(plan.some((b) => b.name === 'glass_pane'));
  assert.ok(houseMaterialCounts(plan).oak_log > 40);
});

const viewAudit = require('../src/view-audit');
const { recordScaffoldFromBlockUpdate, cleanupScaffoldLedger } = require('../src/skills');

test('view/audit render top-down dan samping menandai masalah', () => {
  const cells = [
    { x: -34, y: 71, z: -183, name: 'oak_log' },
    { x: -33, y: 71, z: -183, name: 'spruce_planks' },
    { x: -32, y: 71, z: -183, name: 'air' },
    { x: -20, y: 80, z: -175, name: 'oak_planks' },
  ];
  const bounds = { x0: -34, x1: -32, y0: 71, y1: 71, z0: -183, z1: -183 };
  const top = viewAudit.renderTopDown(cells, bounds, 71, new Set(['-33,71,-183']));
  assert.match(top, /Y=71/);
  assert.match(top, /#X\./);
  const side = viewAudit.renderSide(cells,
    { x0: -34, x1: -32, y0: 71, y1: 72, z0: -183, z1: -183 }, 'x');
  assert.match(side, /Samping x-y/);
  assert.match(side, /#=\./);
});

test('auditVoxels mendeteksi jembatan scaffold, bolong plafon, sakura dalam', () => {
  const blueprint = [
    { x: -28, y: 75, z: -175, name: 'oak_slab', phase: 'floor2' },
    { x: -27, y: 75, z: -175, name: 'oak_slab', phase: 'floor2' },
    { x: -12, y: 71, z: -166, name: 'cherry_sapling', phase: 'garden' },
  ];
  const cells = [
    { x: -28, y: 75, z: -175, name: 'air' }, // bolong plafon
    { x: -27, y: 75, z: -175, name: 'oak_slab' },
    { x: -12, y: 71, z: -166, name: 'air' },
    // Jembatan planks melayang keluar fondasi menempel rumah.
    { x: -21, y: 80, z: -175, name: 'oak_planks' },
    { x: -20, y: 80, z: -175, name: 'oak_planks' },
    { x: -19, y: 81, z: -175, name: 'oak_planks' },
    { x: -18, y: 81, z: -175, name: 'oak_slab' },
    // Pohon alami jauh tidak boleh dianggap scaffold.
    { x: 0, y: 72, z: -150, name: 'oak_log' },
    { x: 0, y: 74, z: -150, name: 'oak_leaves' },
    // Sakura dan planter di dalam fondasi.
    { x: -18, y: 72, z: -177, name: 'cherry_sapling' },
    { x: -18, y: 71, z: -177, name: 'dirt' },
  ];
  const report = viewAudit.auditVoxels({ cells, blueprint, protectedZones: [] });
  assert.equal(report.ceilingHoles.length, 1);
  assert.equal(report.floatingScaffold.length, 4);
  assert.equal(report.indoorPlants.length, 1);
  assert.equal(report.indoorPlanters.length, 1);
  assert.match(viewAudit.formatAuditSummary(report), /Scaffold melayang/);
});

test('blueprint rumah sejajar fondasi dan sakura hanya di taman luar', () => {
  const plan = modernHousePlan();
  const foundation = viewAudit.FOUNDATION_BOUNDS;
  const houseBlocks = plan.filter((b) => b.phase !== 'garden');
  assert.equal(houseBlocks.every((b) => (
    b.x >= foundation.x0 - 1 && b.x <= foundation.x1 + 1
    && b.z >= foundation.z0 - 1 && b.z <= foundation.z1 + 1
  )), true);
  const sakura = plan.filter((b) => b.name === 'cherry_sapling');
  assert.ok(sakura.length >= 3);
  assert.equal(sakura.every((b) => b.phase === 'garden'
    && !(b.x >= foundation.x0 && b.x <= foundation.x1
      && b.z >= foundation.z0 && b.z <= foundation.z1)), true);
  assert.equal(plan.some((b) => b.name === 'dirt'), false);
  // Verifikasi penempatan menolak blok meleset dan nama salah.
  const target = plan[0];
  assert.equal(viewAudit.verifyBlueprintPlacement(plan, target).ok, true);
  assert.equal(viewAudit.verifyBlueprintPlacement(plan,
    { x: 0, y: 80, z: -175, name: 'oak_planks' }).ok, false);
  assert.equal(viewAudit.verifyBlueprintPlacement(plan,
    { ...target, name: 'cobblestone' }).ok, false);
});

test('ledger scaffold dicatat, blueprint dikecualikan, cleanup mengosongkan', async () => {
  const plan = modernHousePlan();
  let ledger = viewAudit.recordScaffoldEntry([], { x: -10, y: 80, z: -175 }, 'oak_planks', plan, []);
  ledger = viewAudit.recordScaffoldEntry(ledger, plan[0], plan[0].name, plan, []);
  assert.equal(ledger.length, 1);
  const order = viewAudit.scaffoldCleanupPlan(
    [...ledger, { x: -30, y: 76, z: -175, name: 'oak_planks' }], plan, []);
  assert.equal(order[0].x, -10); // terjauh dari rumah dibongkar dulu

  const world = new Map([['-10,80,-175', 'oak_planks'], ['-30,76,-175', 'oak_planks'],
    ['-11,80,-175', 'oak_planks'], ['-29,76,-175', 'oak_planks']]); // pijakan jembatan
  const bot = {
    entity: { position: new Vec3(-28, 76, -175) },
    inventory: { items: () => [] },
    blockAt(pos) {
      const name = world.get(`${pos.x},${pos.y},${pos.z}`) || 'air';
      return { name, position: new Vec3(pos.x, pos.y, pos.z), boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    pathfinder: {
      goto: async (goal) => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); },
      setGoal() {}, bestHarvestTool: () => null,
    },
    equip: async () => {}, lookAt: async () => {},
    dig: async (block) => { world.delete(`${block.position.x},${block.position.y},${block.position.z}`); },
    nearestEntity: () => null,
  };
  const store = {
    memory: { protectedZones: [], scaffoldLedger: order },
    event() {}, addStat() {}, setMemory(k, v) { this.memory[k] = v; },
  };
  const ctx = { bot, store, config: { behavior: {} }, shouldStop: () => false };
  const result = await cleanupScaffoldLedger(ctx);
  assert.equal(result.removed, 2);
  assert.equal(result.remaining, 0);
  assert.deepEqual(store.memory.scaffoldLedger, []);

  // BlockUpdate scaffold saat buildhouse masuk ledger; blok blueprint tidak.
  const store2 = {
    memory: { protectedZones: [], scaffoldLedger: [] },
    event() {}, setMemory(k, v) { this.memory[k] = v; },
  };
  assert.equal(recordScaffoldFromBlockUpdate(store2, { name: 'air' },
    { name: 'oak_planks', position: { x: -5, y: 82, z: -175 } }, 'buildhouse floor2'), true);
  assert.equal(recordScaffoldFromBlockUpdate(store2, { name: 'air' },
    { name: plan[0].name, position: plan[0] }, 'buildhouse floor2'), false);
  assert.equal(store2.memory.scaffoldLedger.length, 1);
});

test('build planner: material, orientasi, verifikasi, lighting, taman, titik berdiri', () => {
  const planner = require('../src/build-planner');
  const plan = modernHousePlan();
  const material = planner.planMaterials(plan, { oak_log: 10 });
  assert.equal(material.totalBlocks, plan.length);
  assert.ok(material.missingTotal > 0);
  const slab = material.rows.find((r) => r.name === 'oak_slab');
  assert.ok(slab.crafts >= 1 && slab.rawName === 'oak_planks');
  assert.equal(planner.planMaterials([{ name: 'oak_log' }], { oak_log: 1 }).ready, true);

  const stairs = plan.find((b) => b.name === 'oak_stairs' && b.x === -22);
  assert.equal(planner.expectedOrientation(stairs, { x1: -22, z1: -167 }).facing, 'north');
  assert.equal(planner.verifyPlacedBlock(stairs, { name: 'oak_stairs' }).ok, true);
  assert.equal(planner.verifyPlacedBlock(stairs, { name: 'air' }).ok, false);
  assert.equal(planner.verifyPlacedBlock({ ...stairs, facing: 'north' },
    { name: 'oak_stairs', properties: { facing: 'south' } }).ok, false);

  const lighting = planner.lightingReport(plan);
  assert.equal(lighting.ok, true, JSON.stringify(lighting));
  assert.deepEqual(planner.gardenViolations(plan, viewAudit.FOUNDATION_BOUNDS), []);
  assert.equal(planner.gardenViolations(
    [{ name: 'cherry_sapling', x: -28, y: 72, z: -175 }], viewAudit.FOUNDATION_BOUNDS).length, 1);

  const stands = planner.standCandidates({ x: -28, y: 75, z: -175 });
  assert.ok(stands.length > 0 && stands.every((s) => s.dist <= 4.5));
  assert.ok(!stands.some((s) => s.x === -28 && s.z === -175 && s.y === 75));
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Vec3, chooseToolForBlock, toolKindsForBlock, requiresToolForBlock,
  equipVerified, digCell, placeCell, referenceCandidates, placeStandCandidates,
} = require('../src/cell-actions');
const scaffold = require('../src/scaffold');

const key = (x, y, z) => `${x},${y},${z}`;

// Bot palsu: dunia Map nama blok, inventory array, heldItem nyata.
// opts: world { 'x,y,z': name }, items, position, entities,
// equipMode 'ok'|'mismatch'|'throw', digMode 'remove'|'noop'|'throw'|'hang',
// placeMode 'place'|'noop'|'throw', placeRejectFaces Set 'x,y,z' muka,
// placedProperties untuk blok hasil place.
function makeBot(opts = {}) {
  const world = new Map(Object.entries(opts.world || {}));
  const items = (opts.items || []).map((item) => ({ count: 1, ...item }));
  const calls = { equip: [], dig: [], place: [], lookAt: [] };
  const bot = {
    entity: { position: new Vec3(...(opts.position || [0.5, 64, 2.5])) },
    entities: opts.entities || {},
    heldItem: opts.heldItem || null,
    inventory: { items: () => items },
    blockAt(pos) {
      const name = world.get(key(pos.x, pos.y, pos.z)) || 'air';
      const soft = ['air', 'cave_air', 'void_air', 'water', 'short_grass', 'torch', 'oak_sapling'];
      return {
        name,
        position: new Vec3(pos.x, pos.y, pos.z),
        boundingBox: soft.includes(name) ? 'empty' : 'block',
        properties: opts.propertiesAt
          ? opts.propertiesAt(pos, name)
          : (world.get(`${key(pos.x, pos.y, pos.z)}:props`) || undefined),
      };
    },
    async equip(item) {
      calls.equip.push(item.name);
      if (opts.equipMode === 'throw') throw new Error('equip ditolak server');
      if (opts.equipMode === 'mismatch') {
        bot.heldItem = { name: 'stick', count: 1 };
        return;
      }
      bot.heldItem = items.find((entry) => entry.name === item.name) || item;
    },
    async lookAt(pos) { calls.lookAt.push(pos); },
    async dig(block) {
      calls.dig.push({ name: block.name, held: bot.heldItem && bot.heldItem.name });
      if (opts.digMode === 'throw') throw new Error('dig ditolak server');
      if (opts.digMode === 'hang') return new Promise(() => {});
      if (typeof opts.onDig === 'function') return opts.onDig(bot, world, block, calls);
      if (opts.digMode !== 'noop') {
        world.delete(key(block.position.x, block.position.y, block.position.z));
      }
      return undefined;
    },
    async placeBlock(reference, face) {
      const target = {
        x: reference.position.x + face.x,
        y: reference.position.y + face.y,
        z: reference.position.z + face.z,
      };
      calls.place.push({ reference: { ...reference.position }, face: { ...face }, target });
      if (opts.placeRejectFaces && opts.placeRejectFaces.has(key(face.x, face.y, face.z))) {
        throw new Error('place ditolak server');
      }
      if (opts.placeMode === 'throw') throw new Error('place ditolak server');
      if (typeof opts.onPlace === 'function') return opts.onPlace(bot, world, target, calls);
      if (opts.placeMode !== 'noop') {
        world.set(key(target.x, target.y, target.z), opts.placedName || bot.heldItem.name);
        if (opts.placedProperties) {
          world.set(`${key(target.x, target.y, target.z)}:props`, opts.placedProperties);
        }
        const held = items.find((entry) => entry.name === bot.heldItem.name);
        if (held) held.count -= 1;
      }
      return undefined;
    },
  };
  const sleeps = [];
  const ctx = {
    bot,
    shouldStop: opts.shouldStop || (() => false),
    sleep: async (ms) => { sleeps.push(ms); if (opts.onSleep) opts.onSleep(sleeps.length); },
  };
  if (opts.gotoStand !== false) {
    ctx.gotoStand = async (stand) => {
      bot.entity.position = new Vec3(stand.x + 0.5, stand.y, stand.z + 0.5);
    };
  }
  return { bot, ctx, world, items, calls, sleeps };
}

test('chooseToolForBlock: tier netherite>diamond>iron>stone>golden>wooden', () => {
  const items = [
    { name: 'wooden_pickaxe', count: 1 }, { name: 'golden_pickaxe', count: 1 },
    { name: 'stone_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 },
  ];
  assert.equal(chooseToolForBlock('stone', items).name, 'iron_pickaxe');
  assert.equal(chooseToolForBlock('stone', items.slice(0, 3)).name, 'stone_pickaxe');
  assert.equal(chooseToolForBlock('stone', [...items, { name: 'diamond_pickaxe', count: 1 }]).name, 'diamond_pickaxe');
  assert.equal(chooseToolForBlock('obsidian', [
    { name: 'diamond_pickaxe', count: 1 }, { name: 'netherite_pickaxe', count: 1 },
  ]).name, 'netherite_pickaxe');
  assert.equal(chooseToolForBlock('stone', [{ name: 'iron_pickaxe', count: 0 }]), null);
});

test('chooseToolForBlock: mapping axe/pickaxe/shovel/shears/hoe dan tangan kosong', () => {
  const all = [
    'netherite_axe', 'netherite_pickaxe', 'netherite_shovel', 'netherite_hoe', 'shears',
  ].map((name) => ({ name, count: 1 }));
  assert.equal(chooseToolForBlock('oak_log', all).name, 'netherite_axe');
  assert.equal(chooseToolForBlock('oak_fence', all).name, 'netherite_axe');
  assert.equal(chooseToolForBlock('spruce_planks', all).name, 'netherite_axe');
  assert.equal(chooseToolForBlock('nether_brick_fence', all).name, 'netherite_pickaxe');
  assert.equal(chooseToolForBlock('stone', all).name, 'netherite_pickaxe');
  assert.equal(chooseToolForBlock('diamond_ore', all).name, 'netherite_pickaxe');
  assert.equal(chooseToolForBlock('glass', all).name, 'netherite_pickaxe');
  assert.equal(chooseToolForBlock('glass_pane', all).name, 'netherite_pickaxe');
  assert.equal(chooseToolForBlock('dirt', all).name, 'netherite_shovel');
  assert.equal(chooseToolForBlock('grass_block', all).name, 'netherite_shovel');
  assert.equal(chooseToolForBlock('sand', all).name, 'netherite_shovel');
  assert.equal(chooseToolForBlock('oak_leaves', all).name, 'shears');
  assert.equal(chooseToolForBlock('cobweb', all).name, 'shears');
  assert.equal(chooseToolForBlock('sculk', all).name, 'netherite_hoe');
  assert.equal(chooseToolForBlock('moss_block', all).name, 'netherite_hoe');
  assert.equal(chooseToolForBlock('hay_block', all).name, 'netherite_hoe');
  // Sapling dan torch memang tangan kosong, bukan tool.
  assert.equal(chooseToolForBlock('oak_sapling', all), null);
  assert.equal(chooseToolForBlock('torch', all), null);
  assert.deepEqual(toolKindsForBlock('wall_torch'), []);
  assert.equal(chooseToolForBlock('stone', []), null);
});

test('requiresToolForBlock hanya blok yang panennya butuh tool', () => {
  assert.equal(requiresToolForBlock('stone'), true);
  assert.equal(requiresToolForBlock('iron_ore'), true);
  assert.equal(requiresToolForBlock('cobweb'), true);
  assert.equal(requiresToolForBlock('glass'), false);
  assert.equal(requiresToolForBlock('oak_log'), false);
  assert.equal(requiresToolForBlock('dirt'), false);
  assert.equal(requiresToolForBlock('oak_leaves'), false);
  assert.equal(requiresToolForBlock({ name: 'stone', harvestTools: {} }), false);
  assert.equal(requiresToolForBlock({ name: 'dirt', harvestTools: { 1: true } }), true);
});

test('equipVerified memverifikasi heldItem, NoItem, dan EquipMismatch', async () => {
  const { ctx, bot, calls } = makeBot({ items: [{ name: 'iron_axe' }, { name: 'oak_planks', count: 5 }] });
  const held = await equipVerified(ctx, 'iron_axe');
  assert.equal(held.name, 'iron_axe');
  assert.equal(bot.heldItem.name, 'iron_axe');
  // Sudah memegang item yang sama: tidak equip ulang.
  await equipVerified(ctx, 'iron_axe');
  assert.equal(calls.equip.length, 1);
  // Alternatif dan predicate.
  assert.equal((await equipVerified(ctx, ['spruce_planks', 'oak_planks'])).name, 'oak_planks');
  assert.equal((await equipVerified(ctx, (item) => item.name.endsWith('_axe'))).name, 'iron_axe');

  await assert.rejects(equipVerified(ctx, 'diamond_axe'), (error) => {
    assert.equal(error.name, 'NoItem');
    assert.equal(error.code, 'NO_ITEM');
    return true;
  });
  assert.equal(await equipVerified(ctx, 'diamond_axe', { require: false }), null);

  const mismatch = makeBot({ items: [{ name: 'iron_axe' }], equipMode: 'mismatch' });
  await assert.rejects(equipVerified(mismatch.ctx, 'iron_axe'), (error) => {
    assert.equal(error.name, 'EquipMismatch');
    assert.equal(error.code, 'EQUIP_MISMATCH');
    return true;
  });
  const thrown = makeBot({ items: [{ name: 'iron_axe' }], equipMode: 'throw' });
  await assert.rejects(equipVerified(thrown.ctx, 'iron_axe'), /EquipMismatch|gagal terverifikasi/);
});

test('digCell menggali dengan tool benar dan memverifikasi blok hilang', async () => {
  const { ctx, world, calls } = makeBot({
    world: { '0,64,0': 'stone' },
    items: [{ name: 'wooden_pickaxe' }, { name: 'iron_pickaxe' }],
  });
  const result = await digCell(ctx, { x: 0, y: 64, z: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'dug');
  assert.equal(result.tool, 'iron_pickaxe');
  assert.equal(result.attempts, 1);
  assert.equal(world.has('0,64,0'), false);
  assert.deepEqual(calls.dig, [{ name: 'stone', held: 'iron_pickaxe' }]);
  assert.equal(calls.lookAt.length, 1);
});

test('digCell: sudah air, terlindungi, dan berhenti tidak menggali', async () => {
  const air = makeBot({});
  assert.equal((await digCell(air.ctx, { x: 0, y: 64, z: 0 })).status, 'already-air');

  const guarded = makeBot({ world: { '0,64,0': 'oak_log' }, items: [{ name: 'iron_axe' }] });
  const protectedResult = await digCell(guarded.ctx, { x: 0, y: 64, z: 0 }, {
    isProtected: (pos) => pos.x === 0,
  });
  assert.equal(protectedResult.ok, false);
  assert.equal(protectedResult.status, 'protected');
  assert.equal(guarded.calls.dig.length, 0);

  const stopped = makeBot({
    world: { '0,64,0': 'stone' }, items: [{ name: 'iron_pickaxe' }],
    shouldStop: () => true,
  });
  assert.equal((await digCell(stopped.ctx, { x: 0, y: 64, z: 0 })).status, 'stopped');
  assert.equal(stopped.calls.dig.length, 0);

  const controller = new AbortController();
  controller.abort();
  const aborted = makeBot({ world: { '0,64,0': 'stone' }, items: [{ name: 'iron_pickaxe' }] });
  assert.equal((await digCell(aborted.ctx, { x: 0, y: 64, z: 0 }, { signal: controller.signal })).status, 'stopped');
});

test('digCell: requireTool bawaan, allowHand, dan glass tanpa tool', async () => {
  const noTool = makeBot({ world: { '0,64,0': 'stone' }, items: [{ name: 'iron_axe' }] });
  const refused = await digCell(noTool.ctx, { x: 0, y: 64, z: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'no-tool');
  assert.equal(noTool.calls.dig.length, 0);

  const hand = makeBot({ world: { '0,64,0': 'stone' }, items: [] });
  const dugByHand = await digCell(hand.ctx, { x: 0, y: 64, z: 0 }, { allowHand: true });
  assert.equal(dugByHand.status, 'dug');
  assert.equal(dugByHand.tool, null);

  const glass = makeBot({ world: { '0,64,0': 'glass' }, items: [] });
  assert.equal((await digCell(glass.ctx, { x: 0, y: 64, z: 0 })).status, 'dug');
});

test('digCell tidak sukses palsu: unverified, timeout, tanpa retry yang sama', async () => {
  const noop = makeBot({
    world: { '0,64,0': 'stone' }, items: [{ name: 'iron_pickaxe' }], digMode: 'noop',
  });
  const unverified = await digCell(noop.ctx, { x: 0, y: 64, z: 0 }, { retries: 2 });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.status, 'unverified');
  // Hanya satu tool dan tidak ada stand lain: retry identik dilarang.
  assert.equal(unverified.attempts, 1);
  assert.equal(noop.calls.dig.length, 1);

  const hang = makeBot({
    world: { '0,64,0': 'stone' }, items: [{ name: 'iron_pickaxe' }], digMode: 'hang',
  });
  const timedOut = await digCell(hang.ctx, { x: 0, y: 64, z: 0 }, { timeoutMs: 20 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 'timeout');
});

test('digCell retry hanya dengan stand atau tool yang berubah', async () => {
  let digCount = 0;
  const byStand = makeBot({
    world: { '0,64,0': 'oak_log' },
    items: [{ name: 'iron_axe' }],
    onDig: (bot, world, block) => {
      digCount += 1;
      if (digCount >= 2) world.delete(key(block.position.x, block.position.y, block.position.z));
    },
  });
  const standsSeen = [];
  const standResult = await digCell(byStand.ctx, { x: 0, y: 64, z: 0 }, {
    retries: 1,
    stands: [{ x: 0, y: 64, z: 2 }, { x: 2, y: 64, z: 0 }],
    gotoStand: async (stand) => {
      standsSeen.push({ ...stand });
      byStand.bot.entity.position = new Vec3(stand.x + 0.5, stand.y, stand.z + 0.5);
    },
  });
  assert.equal(standResult.status, 'dug');
  assert.equal(standResult.attempts, 2);
  assert.deepEqual(standsSeen, [{ x: 0, y: 64, z: 2 }, { x: 2, y: 64, z: 0 }]);

  let toolDigCount = 0;
  const byTool = makeBot({
    world: { '0,64,0': 'stone' },
    items: [{ name: 'iron_pickaxe' }, { name: 'stone_pickaxe' }],
    onDig: (bot, world, block) => {
      toolDigCount += 1;
      if (toolDigCount >= 2) world.delete(key(block.position.x, block.position.y, block.position.z));
    },
  });
  const toolResult = await digCell(byTool.ctx, { x: 0, y: 64, z: 0 }, { retries: 1 });
  assert.equal(toolResult.status, 'dug');
  assert.equal(toolResult.attempts, 2);
  assert.deepEqual(byTool.calls.dig.map((entry) => entry.held), ['iron_pickaxe', 'stone_pickaxe']);
});

// Dunia place dasar: lantai y63 di sekitar target 0,64,0 supaya ada
// titik berdiri yang pijakannya solid.
function placeBot(opts = {}) {
  const { world: extraWorld, ...rest } = opts;
  const floor = {};
  for (let x = -3; x <= 3; x += 1) {
    for (let z = -3; z <= 3; z += 1) floor[key(x, 63, z)] = 'stone';
  }
  return makeBot({
    world: { ...floor, ...(extraWorld || {}) },
    items: opts.items || [{ name: 'oak_planks', count: 10 }],
    ...rest,
  });
}

test('placeCell memasang, equip terverifikasi, dan memverifikasi blockAt', async () => {
  const { ctx, world, calls } = placeBot();
  const result = await placeCell(ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'placed');
  assert.equal(result.item, 'oak_planks');
  assert.deepEqual(result.reference, { x: 0, y: 63, z: 0 });
  assert.deepEqual(result.face, { x: 0, y: 1, z: 0 });
  assert.equal(world.get('0,64,0'), 'oak_planks');
  assert.equal(calls.place.length, 1);
});

test('placeCell already dengan nama alternatif dan properties', async () => {
  const { ctx, calls } = placeBot({
    world: { '0,64,0': 'spruce_planks' },
    items: [],
  });
  const result = await placeCell(ctx, {
    x: 0, y: 64, z: 0, name: 'oak_planks', alternatives: ['spruce_planks'],
  });
  assert.equal(result.status, 'already');
  assert.equal(result.ok, true);
  assert.equal(calls.place.length, 0);

  const stairs = placeBot({
    world: { '0,64,0': 'oak_stairs', '0,64,0:props': { facing: 'north', half: 'bottom' } },
    items: [{ name: 'oak_stairs', count: 2 }],
  });
  const okStairs = await placeCell(stairs.ctx, {
    x: 0, y: 64, z: 0, name: 'oak_stairs', properties: { facing: 'north' },
  });
  assert.equal(okStairs.status, 'already');
  const wrongStairs = await placeCell(stairs.ctx, {
    x: 0, y: 64, z: 0, name: 'oak_stairs',
    checkProperties: (block) => block.properties.facing === 'south',
  });
  assert.equal(wrongStairs.status, 'occupied');
  assert.equal(wrongStairs.ok, false);
});

test('placeCell occupied, dig-first, no-item, dan no-reference', async () => {
  const occupied = placeBot({ world: { '0,64,0': 'dirt' } });
  const occupiedResult = await placeCell(occupied.ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' });
  assert.equal(occupiedResult.status, 'occupied');
  assert.equal(occupied.calls.place.length, 0);

  const digFirst = placeBot({
    world: { '0,64,0': 'dirt' },
    items: [{ name: 'oak_planks', count: 10 }, { name: 'iron_shovel' }],
  });
  const dugResult = await placeCell(digFirst.ctx,
    { x: 0, y: 64, z: 0, name: 'oak_planks' }, { digFirst: true });
  assert.equal(dugResult.status, 'placed');
  assert.equal(digFirst.calls.dig[0].held, 'iron_shovel');
  assert.equal(digFirst.world.get('0,64,0'), 'oak_planks');

  const noItem = placeBot({ items: [] });
  assert.equal((await placeCell(noItem.ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' })).status, 'no-item');

  const floating = makeBot({ items: [{ name: 'oak_planks', count: 10 }] });
  assert.equal((await placeCell(floating.ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' })).status, 'no-reference');
});

test('placeCell menolak referensi door/chest/table/furnace', async () => {
  const { ctx, bot } = makeBot({
    world: {
      '0,63,0': 'chest', '1,64,0': 'oak_door', '-1,64,0': 'crafting_table',
      '0,64,1': 'furnace', '0,64,-1': 'trapped_chest', '0,65,0': 'barrel',
    },
    items: [{ name: 'oak_planks', count: 10 }],
  });
  assert.deepEqual(referenceCandidates(bot, { x: 0, y: 64, z: 0 }), []);
  const result = await placeCell(ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' });
  assert.equal(result.status, 'no-reference');
});

test('placeCell menunggu entity keluar, lalu entity-blocked bila tetap ada', async () => {
  const cow = { name: 'cow', position: { x: 0.5, y: 64, z: 0.5 }, height: 1.4, width: 0.9 };
  const blocked = placeBot({ entities: { 1: cow } });
  const blockedResult = await placeCell(blocked.ctx,
    { x: 0, y: 64, z: 0, name: 'oak_planks' }, { entityWaitMs: 400, entityPollMs: 200 });
  assert.equal(blockedResult.status, 'entity-blocked');
  assert.equal(blocked.calls.place.length, 0);
  assert.ok(blocked.sleeps.length >= 2);

  const movingCow = { name: 'cow', position: { x: 0.5, y: 64, z: 0.5 }, height: 1.4, width: 0.9 };
  const moving = placeBot({
    entities: { 1: movingCow },
    onSleep: () => { movingCow.position = { x: 5.5, y: 64, z: 5.5 }; },
  });
  const placed = await placeCell(moving.ctx,
    { x: 0, y: 64, z: 0, name: 'oak_planks' }, { entityWaitMs: 1000, entityPollMs: 200 });
  assert.equal(placed.status, 'placed');
});

test('placeCell unreachable tanpa gotoStand dan stand tidak menyentuh target/atasnya', async () => {
  const far = placeBot({ position: [20.5, 64, 20.5], gotoStand: false });
  const result = await placeCell(far.ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' });
  assert.equal(result.status, 'unreachable');
  assert.equal(far.calls.place.length, 0);

  const world = {};
  for (let x = -3; x <= 3; x += 1) {
    for (let z = -3; z <= 3; z += 1) world[key(x, 63, z)] = 'stone';
  }
  const { bot } = makeBot({ world });
  const stands = placeStandCandidates(bot, { x: 0, y: 64, z: 0 });
  assert.ok(stands.length > 0);
  for (const stand of stands) {
    assert.notDeepEqual({ ...stand }, { x: 0, y: 64, z: 0 });
    assert.notDeepEqual({ ...stand }, { x: 0, y: 65, z: 0 });
    assert.notDeepEqual({ x: stand.x, y: stand.y + 1, z: stand.z }, { x: 0, y: 64, z: 0 });
  }
});

test('placeCell mengingat kombinasi muka+stand yang ditolak antar attempt dan panggilan', async () => {
  // Dua referensi: lantai (muka atas ditolak server) dan dinding timur.
  const { ctx, calls } = makeBot({
    world: { '0,63,0': 'stone', '1,64,0': 'stone' },
    items: [{ name: 'oak_planks', count: 10 }],
    placeRejectFaces: new Set(['0,1,0']),
  });
  const rejectedCombos = new Set();
  const result = await placeCell(ctx,
    { x: 0, y: 64, z: 0, name: 'oak_planks' }, { rejectedCombos });
  assert.equal(result.status, 'placed');
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.face, { x: -1, y: 0, z: 0 });
  assert.equal(rejectedCombos.size, 1);
  assert.equal(calls.place.length, 2);

  // Panggilan berikutnya dengan Set yang sama tidak mengulang muka ditolak.
  const second = makeBot({
    world: { '0,63,0': 'stone', '1,64,0': 'stone' },
    items: [{ name: 'oak_planks', count: 10 }],
    placeRejectFaces: new Set(['0,1,0']),
  });
  const secondResult = await placeCell(second.ctx,
    { x: 0, y: 64, z: 0, name: 'oak_planks' }, { rejectedCombos });
  assert.equal(secondResult.status, 'placed');
  assert.equal(secondResult.attempts, 1);
  assert.equal(second.calls.place.length, 1);
});

test('placeCell rejected dan unverified tidak dilaporkan sukses', async () => {
  const rejected = placeBot({ placeMode: 'throw' });
  const rejectedResult = await placeCell(rejected.ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' });
  assert.equal(rejectedResult.ok, false);
  assert.equal(rejectedResult.status, 'rejected');
  // Setiap attempt memakai kombinasi stand+muka yang berbeda dan semuanya
  // tercatat sebagai ditolak.
  assert.ok(rejectedResult.attempts > 1);
  assert.equal(rejectedResult.rejectedCombos.size, rejectedResult.attempts);

  const noop = placeBot({ placeMode: 'noop' });
  const unverified = await placeCell(noop.ctx, { x: 0, y: 64, z: 0, name: 'oak_planks' });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.status, 'unverified');

  const wrongProps = placeBot({
    items: [{ name: 'oak_stairs', count: 2 }],
    placedProperties: { facing: 'south' },
  });
  const propsResult = await placeCell(wrongProps.ctx, {
    x: 0, y: 64, z: 0, name: 'oak_stairs', properties: { facing: 'north' },
  });
  assert.equal(propsResult.ok, false);
  assert.equal(propsResult.status, 'unverified');
  assert.match(propsResult.reason, /facing/);
});

// ---- Scaffold ----

test('chooseScaffoldItem tidak pernah dirt/coarse_dirt/sand/gravel atau material blueprint', () => {
  const items = [
    { name: 'dirt', count: 64 }, { name: 'coarse_dirt', count: 64 },
    { name: 'sand', count: 64 }, { name: 'gravel', count: 64 },
    { name: 'oak_planks', count: 64 }, { name: 'cobblestone', count: 3 },
  ];
  assert.equal(scaffold.chooseScaffoldItem(items).name, 'cobblestone');
  assert.equal(scaffold.chooseScaffoldItem(items, {
    blueprintMaterials: ['cobblestone', 'oak_planks'],
  }), null);
  assert.equal(scaffold.chooseScaffoldItem(items.slice(0, 4)), null);
  assert.equal(scaffold.chooseScaffoldItem([
    { name: 'spruce_planks', count: 2 }, { name: 'birch_planks', count: 40 },
  ]).name, 'birch_planks');
  assert.equal(scaffold.chooseScaffoldItem([
    { name: 'oak_planks', count: 64 }, { name: 'oak_log', count: 64 },
  ], { blueprintMaterials: { oak_planks: 128 }, forbidden: ['oak_log'] }), null);
  assert.equal(scaffold.chooseScaffoldItem([{ name: 'stone_sword', count: 1 }]), null);
});

test('configureBuildMovements mematikan dig/scaffold/tower dan exclusion bounds+1', () => {
  const movements = {};
  const bounds = { x0: -34, x1: -22, y0: 70, y1: 84, z0: -183, z1: -167 };
  const returned = scaffold.configureBuildMovements(movements, {
    bounds,
    protectedZones: [{ x: -7, y: 69, z: -201, radius: 8 }],
  });
  assert.equal(returned, movements);
  assert.equal(movements.canDig, false);
  assert.equal(movements.allow1by1towers, false);
  assert.deepEqual(movements.scafoldingBlocks, []);
  assert.equal('scaffoldingBlocks' in movements, false);
  assert.equal(movements.maxDropDown, 1);
  for (const exclusion of [movements.exclusionAreasBreak[0], movements.exclusionAreasPlace[0]]) {
    assert.equal(exclusion({ position: { x: -28, y: 75, z: -175 } }), 100);
    assert.equal(exclusion({ position: { x: -35, y: 85, z: -175 } }), 100); // bounds+1
    assert.equal(exclusion({ position: { x: -7, y: 69, z: -201 } }), 100); // zona lebah
    assert.equal(exclusion({ position: { x: 0, y: 69, z: -197 } }), 0);
  }
  // Konfigurasi ulang tidak menggandakan exclusion.
  scaffold.configureBuildMovements(movements, { bounds });
  assert.equal(movements.exclusionAreasBreak.length, 1);
  assert.equal(movements.exclusionAreasPlace.length, 1);
});

test('ledger scaffold: record owner/task/time, dedupe, blueprint/protected dikeluarkan', () => {
  const blueprint = [{ x: 1, y: 64, z: 1, name: 'oak_planks' }];
  const protectedZones = [{ x: 10, y: 64, z: 10, radius: 2 }];
  let ledger = scaffold.recordLedger([], {
    x: 0, y: 65, z: 0, name: 'cobblestone', owner: 'bot', task: 'buildhouse floor2',
  }, { blueprint, protectedZones, now: '2026-12-30T01:00:00.000Z' });
  assert.deepEqual(ledger, [{
    x: 0, y: 65, z: 0, name: 'cobblestone', owner: 'bot',
    task: 'buildhouse floor2', time: '2026-12-30T01:00:00.000Z',
  }]);
  // Duplikat posisi digabung, waktu awal dipertahankan.
  ledger = scaffold.recordLedger(ledger, {
    x: 0, y: 65, z: 0, name: 'stone', owner: 'bot', task: 'buildhouse loft',
  }, { blueprint, protectedZones, now: '2026-12-30T02:00:00.000Z' });
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].name, 'stone');
  assert.equal(ledger[0].time, '2026-12-30T01:00:00.000Z');
  // Blueprint dan zona terlindungi tidak dicatat.
  ledger = scaffold.recordLedger(ledger, { x: 1, y: 64, z: 1, name: 'cobblestone' },
    { blueprint, protectedZones });
  ledger = scaffold.recordLedger(ledger, { x: 10, y: 64, z: 10, name: 'cobblestone' },
    { blueprint, protectedZones });
  assert.equal(ledger.length, 1);
  // Entri rusak dibuang saat normalisasi; alias posisional tetap bekerja.
  assert.deepEqual(scaffold.normalizeLedger([{ x: 'a', y: 1, z: 2 }, null]), []);
  const alias = scaffold.recordScaffoldEntry([], { x: 2, y: 66, z: 2 }, 'cobblestone',
    blueprint, protectedZones, { owner: 'bot', task: 'audit', now: '2026-12-30T03:00:00.000Z' });
  assert.equal(alias[0].task, 'audit');
});

test('cleanupPlan ledger dari atas ke bawah', () => {
  const plan = scaffold.cleanupPlan([
    { x: 0, y: 64, z: 0, name: 'cobblestone', time: '2026-12-30T01:00:00.000Z' },
    { x: 0, y: 67, z: 0, name: 'cobblestone', time: '2026-12-30T03:00:00.000Z' },
    { x: 1, y: 65, z: 0, name: 'cobblestone', time: '2026-12-30T02:00:00.000Z' },
    { x: 2, y: 67, z: 0, name: 'cobblestone', time: '2026-12-30T01:30:00.000Z' },
  ]);
  assert.deepEqual(plan.map((entry) => entry.y), [67, 67, 65, 64]);
  assert.deepEqual(plan.slice(0, 2).map((entry) => entry.x), [2, 0]);
});

test('validateScaffoldPlacement: luar footprint, limit, dan material', () => {
  const footprint = { x0: -34, x1: -22, z0: -183, z1: -167 };
  const inside = scaffold.validateScaffoldPlacement(
    { x: -28, y: 80, z: -175 }, { footprint, material: 'cobblestone', ledger: [], limit: 16 });
  assert.equal(inside.ok, false);
  assert.ok(inside.reasons.includes('inside-footprint'));

  const outside = scaffold.validateScaffoldPlacement(
    { x: -21, y: 80, z: -175 }, { footprint, material: 'cobblestone', ledger: [], limit: 16 });
  assert.equal(outside.ok, true);

  const dirt = scaffold.validateScaffoldPlacement(
    { x: -21, y: 80, z: -175 }, { footprint, material: 'dirt', ledger: [], limit: 16 });
  assert.equal(dirt.ok, false);
  assert.ok(dirt.reasons.includes('material-forbidden'));

  const blueprintMaterial = scaffold.validateScaffoldPlacement(
    { x: -21, y: 80, z: -175 },
    { footprint, material: 'oak_planks', blueprintMaterials: ['oak_planks'], ledger: [], limit: 16 });
  assert.equal(blueprintMaterial.ok, false);

  const ledger = [{ x: -21, y: 79, z: -175, name: 'cobblestone' }];
  const limited = scaffold.validateScaffoldPlacement(
    { x: -21, y: 80, z: -175 }, { footprint, material: 'cobblestone', ledger, limit: 1 });
  assert.equal(limited.ok, false);
  assert.ok(limited.reasons.includes('limit-reached'));
  // Sel yang sudah tercatat tidak kena limit dua kali.
  const recorded = scaffold.validateScaffoldPlacement(
    { x: -21, y: 79, z: -175 }, { footprint, material: 'cobblestone', ledger, limit: 1 });
  assert.equal(recorded.ok, true);

  // Bounds saja berperan sebagai footprint struktur.
  const boundsOnly = scaffold.validateScaffoldPlacement(
    { x: -28, y: 80, z: -175 },
    { bounds: { ...footprint, y0: 70, y1: 84 }, material: 'cobblestone' });
  assert.equal(boundsOnly.ok, false);
  // Footprint + bounds: bounds adalah area izin (bounds+1).
  const tooFar = scaffold.validateScaffoldPlacement(
    { x: 0, y: 80, z: -175 },
    { footprint, bounds: { ...footprint, y0: 70, y1: 84 }, material: 'cobblestone' });
  assert.equal(tooFar.ok, false);
  assert.ok(tooFar.reasons.includes('outside-bounds'));
});

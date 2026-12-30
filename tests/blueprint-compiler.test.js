'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  compileBlueprint, compileBlockList, auditCompiled, repairPlan,
} = require('../src/blueprint-compiler');

test('support: blok melayang ditolak, rantai diagonal tangga diterima', () => {
  assert.throws(
    () => compileBlueprint({
      palette: { '#': 'oak_planks' },
      layers: [['#'], [' '], ['#']],
      origin: { x: 0, y: 70, z: 0 },
      groundY: 69,
    }),
    (err) => err.code === 'UNSUPPORTED_PLACEMENTS'
      && err.unsupported.length === 1
      && err.unsupported[0].y === 72,
  );
  // Anak tangga berikutnya bertumpu diagonal pada anak tangga sebelumnya.
  const stairs = compileBlockList([
    { x: 0, y: 71, z: 0, name: 'oak_stairs' },
    { x: 1, y: 72, z: 0, name: 'oak_stairs' },
    { x: 2, y: 73, z: 0, name: 'oak_stairs' },
  ], { groundY: 70 });
  assert.deepEqual(stairs.placements.map((p) => p.y), [71, 72, 73]);
});

test('urutan fase mengikuti phaseOrder, lalu bottom-up di dalam fase', () => {
  const blocks = [
    { x: 0, y: 72, z: 0, name: 'oak_slab', phase: 'roof' },
    { x: 0, y: 71, z: 0, name: 'oak_log', phase: 'walls' },
  ];
  const compiled = compileBlockList(blocks, {
    groundY: 70, phaseOrder: ['walls', 'roof'],
  });
  assert.deepEqual(compiled.placements.map((p) => p.phase), ['walls', 'roof']);
  // Tanpa phaseOrder, fase yang muncul pertama jalan dulu dan roof melayang.
  assert.throws(() => compileBlockList(blocks, { groundY: 70 }), /tanpa dukungan/);
});

test('air adalah planned air, null dan spasi diabaikan', () => {
  const compiled = compileBlueprint({
    palette: { '#': 'oak_planks', '.': 'air', x: null, o: { air: true } },
    layers: [['# .xo#']],
    origin: { x: 10, y: 71, z: 20 },
    groundY: 70,
  });
  assert.equal(compiled.placements.length, 2);
  assert.deepEqual(compiled.air.map((a) => a.x), [12, 14]);
  assert.equal(compiled.checks.length, 2);
  assert.deepEqual(
    [compiled.bounds.x0, compiled.bounds.x1, compiled.size.x], [10, 15, 6]);
  assert.throws(
    () => compileBlueprint({ palette: {}, layers: [['?']] }),
    /Simbol palette tidak dikenal/,
  );
});

test('tall: pintu satu placement/item, sel atas menjadi check dan tergabung', () => {
  const palette = { '#': 'oak_planks', D: 'oak_door' };
  const implicit = compileBlueprint({
    palette, layers: [['#D#'], ['# #']],
    origin: { x: 0, y: 71, z: 0 }, groundY: 70,
  });
  assert.equal(implicit.materials.oak_door, 1);
  const upper = implicit.checks.find((c) => c.kind === 'upper');
  assert.deepEqual([upper.x, upper.y, upper.z, upper.name], [1, 72, 0, 'oak_door']);

  // Sel atas pintu yang ditulis eksplisit di layer berikutnya tidak dobel.
  const explicit = compileBlueprint({
    palette, layers: [['#D#'], ['#D#']],
    origin: { x: 0, y: 71, z: 0 }, groundY: 70,
  });
  assert.equal(explicit.placements.length, 5);
  assert.equal(explicit.materials.oak_door, 1);
  assert.equal(explicit.checks.length, 6);

  // Planned air menutup bagian atas pintu adalah konflik.
  assert.throws(
    () => compileBlueprint({
      palette: { D: 'oak_door', '.': 'air' }, layers: [['D'], ['.']],
      origin: { x: 0, y: 71, z: 0 }, groundY: 70,
    }),
    (err) => err.code === 'BLUEPRINT_CONFLICT',
  );
});

test('kasur: foot/head eksplisit tergabung, sel tunggal tetap sah', () => {
  const pair = compileBlockList([
    { x: 0, y: 71, z: 0, name: 'white_bed', properties: { part: 'foot' } },
    { x: 0, y: 71, z: 1, name: 'white_bed', properties: { part: 'head' } },
  ], { groundY: 70 });
  assert.equal(pair.placements.length, 1);
  assert.equal(pair.materials.white_bed, 1);
  assert.equal(pair.checks.find((c) => c.kind === 'bed-head').z, 1);

  const single = compileBlockList([
    { x: 0, y: 71, z: 0, name: 'white_bed' },
  ], { groundY: 70 });
  assert.equal(single.placements.length, 1);
  assert.equal(single.checks.length, 1);

  assert.throws(
    () => compileBlockList([
      { x: 0, y: 71, z: 0, name: 'white_bed', properties: { part: 'head' } },
    ], { groundY: 70 }),
    /tanpa kaki/,
  );
});

test('alternatif nama diterima audit, material memakai item', () => {
  const compiled = compileBlueprint({
    palette: {
      W: ['oak_planks', 'spruce_planks'],
      G: { names: ['glass', 'glass_pane'], item: 'glass' },
    },
    layers: [['WWG']],
    origin: { x: 0, y: 71, z: 0 },
    groundY: 70,
  });
  assert.deepEqual(compiled.placements[0].names, ['oak_planks', 'spruce_planks']);
  assert.deepEqual(compiled.materials, { glass: 1, oak_planks: 2 });
  const audit = auditCompiled(compiled, [
    { x: 0, y: 71, z: 0, name: 'spruce_planks' },
    { x: 1, y: 71, z: 0, name: 'oak_planks' },
    { x: 2, y: 71, z: 0, name: 'glass_pane' },
  ]);
  assert.equal(audit.progress.matched, 3);
  assert.equal(audit.ok, true);
});

test('fondasi dan taman: sapling/planter di dalam footprint ditolak', () => {
  const foundationBounds = { x0: 0, x1: 2, y0: 70, y1: 70, z0: 0, z1: 2 };
  assert.throws(
    () => compileBlueprint({
      palette: {
        '#': 'oak_planks',
        S: { name: 'cherry_sapling', zone: 'garden' },
      },
      layers: [['#S#']],
      origin: { x: 0, y: 71, z: 0 },
      groundY: 70,
      foundationBounds,
      allowOutsideZones: ['garden'],
    }),
    (err) => err.code === 'BLUEPRINT_VALIDATION'
      && err.violations.some((v) => v.type === 'indoor-plant'),
  );
  // Planter dirt di dalam footprint juga ditolak.
  assert.throws(
    () => compileBlockList(
      [{ x: 1, y: 71, z: 1, name: 'dirt', zone: 'garden' }],
      { groundY: 70, foundationBounds, allowOutsideZones: ['garden'] },
    ),
    (err) => err.violations.some((v) => v.type === 'indoor-planter'),
  );
  // Di luar fondasi: ditolak tanpa izin zona, diterima dengan allowOutsideZones.
  const sapling = [{ x: 5, y: 71, z: 1, name: 'cherry_sapling', zone: 'garden' }];
  assert.throws(
    () => compileBlockList(sapling, { groundY: 70, foundationBounds }),
    (err) => err.violations.some((v) => v.type === 'outside-foundation'),
  );
  const garden = compileBlockList(sapling, {
    groundY: 70, foundationBounds, allowOutsideZones: ['garden'],
  });
  assert.equal(garden.placements.length, 1);
});

test('plafon: bolong di persegi panjang deklarasi ditolak kecuali plannedAir', () => {
  const base = {
    palette: { '#': 'oak_planks', '.': 'air' },
    origin: { x: 0, y: 71, z: 0 },
    groundY: 70,
    ceilingLayers: [{ y: 72, bounds: { x0: 0, x1: 2, z0: 0, z1: 2 } }],
  };
  const floor = ['###', '###', '###'];
  assert.throws(
    () => compileBlueprint({ ...base, layers: [floor, ['# #', '###', '##.']] }),
    (err) => err.code === 'BLUEPRINT_VALIDATION'
      && err.violations.filter((v) => v.type === 'ceiling-hole').length === 1
      && err.violations[0].x === 1 && err.violations[0].z === 0,
  );
  const ok = compileBlueprint({ ...base, layers: [floor, ['###', '###', '##.']] });
  assert.equal(ok.air.length, 1);

  // Audit: sel plafon yang hilang terdeteksi, planned air bukan bolong.
  const cells = ok.checks
    .filter((c) => !(c.x === 0 && c.y === 72 && c.z === 0))
    .map((c) => ({ x: c.x, y: c.y, z: c.z, name: c.name }));
  cells.push({ x: 0, y: 72, z: 0, name: 'air' });
  cells.push({ x: 2, y: 72, z: 2, name: 'air' });
  const audit = auditCompiled(ok, cells);
  assert.equal(audit.ceilingHoles.length, 1);
  assert.deepEqual(
    [audit.ceilingHoles[0].x, audit.ceilingHoles[0].y, audit.ceilingHoles[0].z],
    [0, 72, 0]);
});

test('allowedBounds dan protectedZones menolak placement di luar/di dalam zona', () => {
  assert.throws(
    () => compileBlockList(
      [{ x: 9, y: 71, z: 0, name: 'oak_planks' }],
      { groundY: 70, allowedBounds: { x0: 0, x1: 4, y0: 70, y1: 80, z0: -4, z1: 4 } },
    ),
    (err) => err.violations.some((v) => v.type === 'outside-allowed-bounds'),
  );
  assert.throws(
    () => compileBlockList(
      [{ x: 0, y: 71, z: 0, name: 'oak_planks' }],
      { groundY: 70, protectedZones: [{ x: 0, y: 71, z: 0, radius: 3 }] },
    ),
    (err) => err.violations.some((v) => v.type === 'protected-zone'),
  );
});

test('compileBlockList: offset, dedupe identik, konflik terdeteksi', () => {
  const compiled = compileBlockList([
    { offset: { x: 0, y: 0, z: 0 }, name: 'oak_planks' },
    { offset: { x: 0, y: 0, z: 0 }, name: 'oak_planks' },
    { offset: { x: 1, y: 0, z: 0 }, name: 'air' },
  ], { origin: { x: 10, y: 71, z: 20 }, groundY: 70 });
  assert.equal(compiled.placements.length, 1);
  assert.deepEqual(
    [compiled.placements[0].x, compiled.placements[0].y, compiled.placements[0].z],
    [10, 71, 20]);
  assert.equal(compiled.air.length, 1);

  assert.throws(
    () => compileBlockList([
      { x: 0, y: 71, z: 0, name: 'oak_planks' },
      { x: 0, y: 71, z: 0, name: 'cobblestone' },
    ], { groundY: 70 }),
    (err) => err.code === 'BLUEPRINT_CONFLICT' && err.conflicts.length === 1,
  );
  assert.throws(
    () => compileBlockList(
      [{ x: 0, y: 71, z: 0, name: 'oak_planks' }],
      { groundY: 70, air: [{ x: 0, y: 71, z: 0 }] },
    ),
    (err) => err.code === 'BLUEPRINT_CONFLICT',
  );
});

test('audit dan repair: present/missing/wrong/unknown/air/extra/ledger', () => {
  const compiled = compileBlueprint({
    palette: { '#': 'oak_planks', D: 'oak_door', '.': 'air' },
    layers: [['##', '##'], ['D.']],
    origin: { x: 10, y: 71, z: 20 },
    groundY: 70,
  });
  const audit = auditCompiled(compiled, [
    { x: 10, y: 71, z: 20, name: 'oak_planks' }, // present
    { x: 11, y: 71, z: 20, name: 'air' }, // missing
    { x: 10, y: 71, z: 21, name: 'cobblestone' }, // wrong
    // 11,71,21 tidak dipindai: unknown
    { x: 10, y: 72, z: 20, name: 'oak_door' }, // pintu bawah present
    { x: 10, y: 73, z: 20, name: 'air' }, // pintu atas missing
    { x: 11, y: 72, z: 20, name: 'dirt' }, // planned air terisi
    { x: 11, y: 72, z: 21, name: 'torch' }, // extra di dalam bounds
    { x: 9, y: 72, z: 20, name: 'oak_planks' }, // scaffold ledger tersisa
    { x: 9, y: 73, z: 20, name: 'air' }, // ledger sudah dibongkar
  ], {
    scaffoldLedger: [
      { x: 9, y: 72, z: 20, name: 'oak_planks' },
      { x: 9, y: 73, z: 20, name: 'oak_planks' },
    ],
  });
  assert.equal(audit.present.length, 2);
  assert.equal(audit.missing.length, 2);
  assert.equal(audit.wrong.length, 1);
  assert.equal(audit.unknown.length, 1);
  assert.equal(audit.airFilled.length, 1);
  assert.equal(audit.extraInside.length, 1);
  assert.equal(audit.ledgerRemaining.length, 1);
  assert.deepEqual(
    [audit.progress.matched, audit.progress.total], [2, 6]);
  assert.equal(audit.ok, false);

  const plan = repairPlan(audit);
  const digs = plan.filter((a) => a.action === 'dig');
  const places = plan.filter((a) => a.action === 'place');
  assert.equal(plan.indexOf(places[0]), digs.length); // semua dig sebelum place
  assert.deepEqual(digs.map((d) => d.reason),
    ['wrong', 'extra-inside', 'air-filled', 'scaffold-ledger']);
  assert.deepEqual(places.map((p) => [p.name, p.x, p.y, p.z]), [
    ['oak_planks', 11, 71, 20], // missing
    ['oak_planks', 10, 71, 21], // wrong diganti
    ['oak_door', 10, 72, 20], // atas pintu hilang: pasang ulang dari bawah
  ]);
});

test('audit: sapling di dalam footprint terdeteksi dan digali sekali', () => {
  const foundationBounds = { x0: 0, x1: 2, y0: 70, y1: 70, z0: 0, z1: 2 };
  const compiled = compileBlockList([
    { x: 0, y: 71, z: 0, name: 'oak_planks' },
    { x: 2, y: 71, z: 2, name: 'oak_planks' },
  ], { groundY: 70, foundationBounds });
  const audit = auditCompiled(compiled, [
    { x: 0, y: 71, z: 0, name: 'oak_planks' },
    { x: 2, y: 71, z: 2, name: 'oak_planks' },
    { x: 1, y: 71, z: 1, name: 'cherry_sapling' },
    { x: 1, y: 71, z: 2, name: 'dirt' },
  ]);
  assert.equal(audit.indoorPlants.length, 2); // sapling + planter
  assert.equal(audit.indoorPlanters.length, 1);
  const digs = repairPlan(audit).filter((a) => a.action === 'dig');
  assert.equal(digs.length, 2);
});

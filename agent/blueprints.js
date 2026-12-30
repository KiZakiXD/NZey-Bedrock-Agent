'use strict';

function block(x, y, z, name) {
  return { offset: { x, y, z }, name };
}

function platformBlueprint(radius = 4, material = 'oak_planks') {
  const blocks = [];
  for (let x = -radius; x <= radius; x += 1) {
    for (let z = -radius; z <= radius; z += 1) {
      if (x === 0 && z === 0) continue; // posisi blok OneBlock
      blocks.push(block(x, -1, z, material));
    }
  }
  // Pagar sederhana di tepi agar tidak mudah jatuh ke void.
  for (let i = -radius; i <= radius; i += 1) {
    blocks.push(block(i, 0, -radius, 'oak_fence'));
    blocks.push(block(i, 0, radius, 'oak_fence'));
    if (i > -radius && i < radius) {
      blocks.push(block(-radius, 0, i, 'oak_fence'));
      blocks.push(block(radius, 0, i, 'oak_fence'));
    }
  }
  return { id: 'platform', title: 'Platform aman OneBlock', blocks };
}

function storageBlueprint() {
  const blocks = [];
  for (let x = 0; x < 4; x += 1) {
    blocks.push(block(x, 0, 0, 'chest'));
    blocks.push(block(x, 1, 0, 'chest'));
  }
  blocks.push(block(0, 0, 2, 'crafting_table'));
  blocks.push(block(1, 0, 2, 'furnace'));
  blocks.push(block(2, 0, 2, 'furnace'));
  blocks.push(block(3, 0, 2, 'barrel'));
  return { id: 'storage', title: 'Dinding storage dan crafting', blocks };
}

function farmBlueprint() {
  const blocks = [];
  // Lahan 9x5, parit air di tengah, pagar keliling.
  for (let x = -4; x <= 4; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      blocks.push(block(x, -1, z, z === 0 ? 'water' : 'dirt'));
    }
  }
  for (let x = -5; x <= 5; x += 1) {
    blocks.push(block(x, 0, -3, 'oak_fence'));
    blocks.push(block(x, 0, 3, 'oak_fence'));
  }
  for (let z = -2; z <= 2; z += 1) {
    blocks.push(block(-5, 0, z, 'oak_fence'));
    blocks.push(block(5, 0, z, 'oak_fence'));
  }
  blocks.push(block(-4, 0, -2, 'torch'));
  blocks.push(block(4, 0, -2, 'torch'));
  blocks.push(block(-4, 0, 2, 'torch'));
  blocks.push(block(4, 0, 2, 'torch'));
  return { id: 'farm', title: 'Farm tanaman awal', blocks };
}

function houseBlueprint(material = 'oak_planks', log = 'oak_log') {
  const blocks = [];
  const half = 3;
  for (let x = -half; x <= half; x += 1) {
    for (let z = -half; z <= half; z += 1) {
      blocks.push(block(x, -1, z, material));
    }
  }
  for (let y = 0; y <= 2; y += 1) {
    for (let i = -half; i <= half; i += 1) {
      const corner = Math.abs(i) === half;
      blocks.push(block(i, y, -half, corner ? log : material));
      blocks.push(block(i, y, half, corner ? log : material));
      if (i > -half && i < half) {
        blocks.push(block(-half, y, i, material));
        blocks.push(block(half, y, i, material));
      }
    }
  }
  // Lubang pintu di sisi selatan dan jendela sederhana.
  const filtered = blocks.filter(({ offset }) => {
    const door = offset.x === 0 && offset.z === half && offset.y >= 0 && offset.y <= 1;
    const window = offset.y === 1 && Math.abs(offset.x) === 2 && Math.abs(offset.z) === half;
    return !door && !window;
  });
  filtered.push(block(0, 0, half, 'oak_door'));
  for (let x = -half - 1; x <= half + 1; x += 1) {
    for (let z = -half - 1; z <= half + 1; z += 1) {
      const edge = Math.abs(x) === half + 1 || Math.abs(z) === half + 1;
      filtered.push(block(x, 3, z, edge ? 'oak_slab' : material));
    }
  }
  filtered.push(block(-2, 0, -2, 'crafting_table'));
  filtered.push(block(-1, 0, -2, 'furnace'));
  filtered.push(block(2, 0, -2, 'chest'));
  filtered.push(block(2, 0, 2, 'red_bed'));
  filtered.push(block(0, 0, 0, 'torch'));
  return { id: 'house', title: 'Rumah awal 7x7', blocks: filtered };
}

const BLUEPRINTS = {
  platform: () => platformBlueprint(),
  storage: () => storageBlueprint(),
  farm: () => farmBlueprint(),
  house: () => houseBlueprint(),
};

function getBlueprint(id) {
  const make = BLUEPRINTS[String(id || '').toLowerCase()];
  if (!make) return null;
  const blueprint = make();
  blueprint.blocks.sort((a, b) => a.offset.y - b.offset.y || a.offset.x - b.offset.x || a.offset.z - b.offset.z);
  return blueprint;
}

function materialList(blueprint) {
  const totals = {};
  for (const item of blueprint.blocks) totals[item.name] = (totals[item.name] || 0) + 1;
  return totals;
}

function missingMaterials(blueprint, inventoryCounts = {}) {
  const needed = materialList(blueprint);
  const missing = {};
  for (const [name, count] of Object.entries(needed)) {
    const have = inventoryCounts[name] || 0;
    if (have < count) missing[name] = count - have;
  }
  return missing;
}

module.exports = { BLUEPRINTS, getBlueprint, materialList, missingMaterials };

'use strict';

// Kompiler blueprint murni (tanpa bot): palette+layers atau daftar blok
// menjadi placements terurut fase lalu bottom-up dengan dukungan (support),
// planned air, checks (termasuk bagian atas pintu / kepala kasur), material,
// bounds, dan validasi zona. Plus audit terhadap sel dunia dan rencana repair.
//
// Konvensi penting:
// - origin adalah offset yang ditambahkan ke koordinat lokal. Pada layers,
//   kolom = +x, baris = +z, indeks layer (bottom-up) = +y dari origin.
// - groundY adalah Y permukaan tanah/fondasi yang sudah ada; blok pada
//   groundY+1 dianggap bertumpu. Default: origin.y-1 (palette) atau
//   minY-1 (block list), jadi layer/blok terbawah selalu bertumpu.
// - Dukungan (support): blok di bawahnya, tanah/fondasi, sel existing,
//   atau blok yang sudah terurut dan berdekatan (horizontal, diagonal di
//   bawah seperti tangga, atau tepat di atasnya untuk blok gantung).
// - Pintu (*_door) otomatis tall: satu placement/item, sel atasnya menjadi
//   check. Kasur hanya diperluas bila eksplisit (part foot/head, head,
//   headOffset, atau expandBed+facing); satu sel kasur tunggal tetap sah.

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const PLANTER_NAMES = new Set([
  'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block', 'farmland',
  'podzol', 'mycelium', 'moss_block', 'mud', 'packed_mud',
]);
const DIRS = {
  north: { x: 0, z: -1 }, south: { x: 0, z: 1 },
  west: { x: -1, z: 0 }, east: { x: 1, z: 0 },
};

function keyOf(x, y, z) { return `${x},${y},${z}`; }
function posKey(p) { return keyOf(p.x, p.y, p.z); }
function isObj(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }

function normalizeName(name) {
  if (name == null) return null;
  const s = String(name).trim().toLowerCase().replace(/^minecraft:/, '');
  return s || null;
}
function isAirName(name) { return AIR_NAMES.has(normalizeName(name)); }
function isDoorName(name) { return /_door$/.test(normalizeName(name) || ''); }
function isBedName(name) {
  const n = normalizeName(name) || '';
  return n === 'bed' || /_bed$/.test(n);
}
function isPlantName(name) {
  const n = normalizeName(name) || '';
  return /(_sapling|_propagule)$/.test(n) || n === 'sapling'
    || n === 'azalea' || n === 'flowering_azalea' || /^potted_/.test(n);
}
function isPlanterName(name) { return PLANTER_NAMES.has(normalizeName(name)); }
function isPlantOrPlanter(name) { return isPlantName(name) || isPlanterName(name); }

function stableStringify(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
function cloneProps(props) {
  return isObj(props) ? JSON.parse(JSON.stringify(props)) : {};
}
function intCoord(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Koordinat ${label} tidak valid: ${value}`);
  return Math.floor(n);
}
function normalizePos(pos, label = 'posisi') {
  if (!isObj(pos)) throw new Error(`${label} harus objek {x,y,z}`);
  return {
    x: intCoord(pos.x ?? 0, `${label}.x`),
    y: intCoord(pos.y ?? 0, `${label}.y`),
    z: intCoord(pos.z ?? 0, `${label}.z`),
  };
}

// Bounds menerima {x0,x1,y0,y1,z0,z1}, {min,max}, atau {x:[a,b],y:[..],z:[..]}.
// Sumbu yang tidak disebut berarti tak terbatas (null).
function normalizeBounds(input, label = 'bounds') {
  if (!input) return null;
  if (!isObj(input)) throw new Error(`${label} harus objek bounds`);
  const axis = (name, lo, hi) => {
    let a = input[lo]; let b = input[hi];
    if (Array.isArray(input[name])) [a, b] = input[name];
    if (isObj(input.min) && a == null) a = input.min[name];
    if (isObj(input.max) && b == null) b = input.max[name];
    a = a == null ? null : intCoord(a, `${label}.${lo}`);
    b = b == null ? null : intCoord(b, `${label}.${hi}`);
    if (a != null && b != null && a > b) [a, b] = [b, a];
    return [a, b];
  };
  const [x0, x1] = axis('x', 'x0', 'x1');
  const [y0, y1] = axis('y', 'y0', 'y1');
  const [z0, z1] = axis('z', 'z0', 'z1');
  return { x0, x1, y0, y1, z0, z1 };
}
function inBounds(pos, bounds) {
  if (!pos || !bounds) return false;
  return (bounds.x0 == null || pos.x >= bounds.x0)
    && (bounds.x1 == null || pos.x <= bounds.x1)
    && (bounds.y0 == null || pos.y >= bounds.y0)
    && (bounds.y1 == null || pos.y <= bounds.y1)
    && (bounds.z0 == null || pos.z >= bounds.z0)
    && (bounds.z1 == null || pos.z <= bounds.z1);
}
function inFootprint(pos, bounds) {
  if (!pos || !bounds) return false;
  return (bounds.x0 == null || pos.x >= bounds.x0)
    && (bounds.x1 == null || pos.x <= bounds.x1)
    && (bounds.z0 == null || pos.z >= bounds.z0)
    && (bounds.z1 == null || pos.z <= bounds.z1);
}
function boundsOfPositions(positions) {
  if (!positions.length) return null;
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  for (const p of positions) {
    b.x0 = Math.min(b.x0, p.x); b.x1 = Math.max(b.x1, p.x);
    b.y0 = Math.min(b.y0, p.y); b.y1 = Math.max(b.y1, p.y);
    b.z0 = Math.min(b.z0, p.z); b.z1 = Math.max(b.z1, p.z);
  }
  return b;
}
function sizeOfBounds(bounds) {
  if (!bounds) return { x: 0, y: 0, z: 0, width: 0, height: 0, depth: 0 };
  const x = bounds.x1 - bounds.x0 + 1;
  const y = bounds.y1 - bounds.y0 + 1;
  const z = bounds.z1 - bounds.z0 + 1;
  return { x, y, z, width: x, height: y, depth: z };
}
function fmtPos(p) { return `${p.x},${p.y},${p.z}`; }

// ---- Normalisasi spec satu sel ----
// spec: null/spasi = abaikan | 'air' = planned air | string = nama |
// array = alternatif nama | objek {name/names, item, phase, tall, upper,
// air, properties, zone, part, half, head, headOffset, facing, expandBed}.
function normalizeSpec(spec, defaults = {}) {
  if (spec == null) return null;
  if (typeof spec === 'string') {
    if (!spec.trim()) return null;
    const name = normalizeName(spec);
    if (isAirName(name)) return { air: true, phase: defaults.phase, zone: defaults.zone || null };
    return finishSpec({ names: [name] }, defaults);
  }
  if (Array.isArray(spec)) {
    const names = [];
    let inherited = {};
    for (const entry of spec) {
      if (entry == null || (typeof entry === 'string' && !entry.trim())) continue;
      if (typeof entry === 'string') {
        const n = normalizeName(entry);
        if (!isAirName(n)) names.push(n);
      } else if (isObj(entry)) {
        if (!Object.keys(inherited).length) inherited = entry;
        for (const n of specNames(entry)) names.push(n);
      }
    }
    if (!names.length) throw new Error(`Alternatif blok kosong: ${JSON.stringify(spec)}`);
    return finishSpec({ ...inherited, names: [...new Set(names)] }, defaults);
  }
  if (isObj(spec)) {
    if (spec.ignore) return null;
    if (spec.air === true || isAirName(spec.name)) {
      return {
        air: true,
        phase: spec.phase ?? defaults.phase,
        zone: spec.zone ?? defaults.zone ?? null,
      };
    }
    return finishSpec({ ...spec, names: specNames(spec) }, defaults);
  }
  throw new Error(`Spec blok tidak dikenal: ${JSON.stringify(spec)}`);
}
function specNames(spec) {
  const raw = spec.names ?? spec.alternatives ?? spec.name ?? spec.block ?? spec.item;
  const list = Array.isArray(raw) ? raw : [raw];
  const names = [...new Set(list.map(normalizeName).filter((n) => n && !isAirName(n)))];
  if (!names.length) throw new Error(`Spec blok tanpa nama: ${JSON.stringify(spec)}`);
  return names;
}
function finishSpec(spec, defaults) {
  const names = spec.names;
  const upper = normalizeUpper(spec, names);
  const tall = spec.tall != null ? Boolean(spec.tall)
    : Boolean(upper) || isDoorName(names[0]);
  const properties = cloneProps(spec.properties ?? spec.state);
  return {
    air: false,
    names,
    name: names[0],
    item: normalizeName(spec.item) || names[0],
    phase: spec.phase ?? defaults.phase ?? 'default',
    zone: spec.zone ?? defaults.zone ?? null,
    properties,
    tall: tall && spec.tall !== false,
    upperNames: tall && spec.tall !== false ? (upper || names) : null,
    part: spec.part ?? properties.part ?? null,
    half: spec.half ?? properties.half ?? null,
    head: spec.head || null,
    headOffset: spec.headOffset || null,
    facing: spec.facing ?? properties.facing ?? null,
    expandBed: Boolean(spec.expandBed),
  };
}
function normalizeUpper(spec, names) {
  if (spec.upper == null || spec.upper === false) return null;
  if (spec.upper === true) return names;
  const normalized = normalizeSpec(spec.upper, {});
  if (!normalized || normalized.air) throw new Error('upper tidak boleh air/abaikan');
  return normalized.names;
}

// ---- Konteks validasi dari options ----
function normalizeAllowOutside(list) {
  const zones = new Set();
  const areas = [];
  for (const entry of list || []) {
    if (typeof entry === 'string') zones.add(entry);
    else if (isObj(entry)) {
      const bounds = normalizeBounds(entry.bounds || entry, 'allowOutsideZones');
      const hasBounds = ['x0', 'x1', 'z0', 'z1'].some((k) => bounds[k] != null);
      if (hasBounds) areas.push(bounds);
      else if (entry.name || entry.zone) zones.add(entry.name || entry.zone);
    }
  }
  return { zones, areas };
}
function normalizeProtectedZones(list) {
  return (list || []).map((zone) => {
    if (!isObj(zone)) throw new Error('protectedZones harus objek bounds atau {x,y,z,radius}');
    if (zone.bounds || zone.x0 != null || zone.x1 != null || zone.z0 != null || zone.z1 != null) {
      return { bounds: normalizeBounds(zone.bounds || zone, 'protectedZones') };
    }
    return {
      x: Number(zone.x), y: zone.y == null ? null : Number(zone.y), z: Number(zone.z),
      radius: zone.radius == null ? 8 : Number(zone.radius),
    };
  });
}
function inProtectedZone(pos, zones) {
  return (zones || []).some((zone) => {
    if (zone.bounds) return inBounds(pos, zone.bounds);
    const dx = pos.x - zone.x; const dz = pos.z - zone.z;
    const dy = zone.y == null ? 0 : pos.y - zone.y;
    return dx * dx + dy * dy + dz * dz <= zone.radius * zone.radius;
  });
}
function normalizeCeilingLayers(options, fallbackBounds) {
  const raw = options.ceilingLayers || [];
  const globalRect = normalizeBounds(
    options.ceilingBounds || options.ceilingRectangle || null, 'ceilingBounds');
  return raw.map((entry) => {
    const obj = isObj(entry) ? entry : { y: entry };
    const y = intCoord(obj.y, 'ceilingLayers.y');
    const bounds = normalizeBounds(obj.bounds || obj.rectangle || obj.footprint || null,
      'ceilingLayers.bounds') || globalRect || fallbackBounds;
    const plannedAir = [...(obj.plannedAir || []), ...(options.plannedAir || [])]
      .map((p) => normalizePos(p.position || p.offset || p, 'plannedAir'));
    return { y, bounds, plannedAir };
  });
}
function validationContext(options, fallbackCeilingBounds) {
  const foundationBounds = normalizeBounds(options.foundationBounds || options.foundation || null,
    'foundationBounds');
  const footprint = normalizeBounds(
    options.footprint || options.foundationFootprint || options.houseFootprint || null,
    'footprint') || foundationBounds;
  const gardenZoneRaw = options.gardenZone ?? options.garden ?? null;
  const gardenBoundsRaw = isObj(gardenZoneRaw)
    ? (gardenZoneRaw.bounds
      || (['x0', 'x1', 'z0', 'z1', 'min', 'max'].some((k) => gardenZoneRaw[k] != null)
        ? gardenZoneRaw : null))
    : null;
  const gardenZone = typeof gardenZoneRaw === 'string'
    ? { name: gardenZoneRaw, bounds: null }
    : gardenZoneRaw
      ? { name: gardenZoneRaw.name || 'garden', bounds: normalizeBounds(gardenBoundsRaw, 'gardenZone') }
      : null;
  return {
    allowedBounds: normalizeBounds(options.allowedBounds || null, 'allowedBounds'),
    foundationBounds,
    footprint,
    gardenZone,
    allowOutside: normalizeAllowOutside(options.allowOutsideZones),
    protectedZones: normalizeProtectedZones(options.protectedZones),
    ceilingLayers: normalizeCeilingLayers(options, footprint || fallbackCeilingBounds),
    allowIndoorPlants: Boolean(options.allowIndoorPlants),
  };
}
function serializeContext(ctx, groundY) {
  return {
    groundY,
    allowedBounds: ctx.allowedBounds,
    foundationBounds: ctx.foundationBounds,
    footprint: ctx.footprint,
    gardenZone: ctx.gardenZone,
    allowOutsideZones: {
      zones: [...ctx.allowOutside.zones], areas: ctx.allowOutside.areas,
    },
    protectedZones: ctx.protectedZones,
    ceilingLayers: ctx.ceilingLayers,
  };
}

// ---- Penggabungan tall/bed, dedupe, konflik ----
function samePlacement(a, b) {
  return stableStringify({
    names: a.names, item: a.item, phase: a.phase, zone: a.zone,
    properties: a.properties, tall: a.tall, upperNames: a.upperNames,
    part: a.part, half: a.half,
  }) === stableStringify({
    names: b.names, item: b.item, phase: b.phase, zone: b.zone,
    properties: b.properties, tall: b.tall, upperNames: b.upperNames,
    part: b.part, half: b.half,
  });
}
function conflictError(conflicts) {
  const err = new Error(`Konflik blueprint (${conflicts.length}): `
    + conflicts.map((c) => `${c.message} @${fmtPos(c)}`).join('; '));
  err.code = 'BLUEPRINT_CONFLICT';
  err.conflicts = conflicts;
  return err;
}

function mergePlacements(rawPlacements, rawAir) {
  const conflicts = [];
  const byKey = new Map();
  for (const p of rawPlacements) {
    const key = posKey(p);
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, p); continue; }
    if (!samePlacement(existing, p)) {
      conflicts.push({
        ...p, message: `sel diisi ${existing.names.join('/')} dan ${p.names.join('/')}`,
      });
    }
    // Duplikat identik: dedupe diam-diam.
  }
  const airByKey = new Map();
  for (const a of rawAir) {
    const key = posKey(a);
    if (byKey.has(key)) {
      conflicts.push({ ...a, message: `planned air bertabrakan dengan ${byKey.get(key).names.join('/')}` });
    } else if (!airByKey.has(key)) airByKey.set(key, a);
  }

  // Bagian atas blok tall: sel eksplisit yang cocok digabung menjadi check,
  // bukan placement/item kedua. Sel berbeda atau planned air = konflik.
  for (const p of [...byKey.values()]) {
    if (!p.tall) continue;
    const upperPos = { x: p.x, y: p.y + 1, z: p.z };
    const upperKey = posKey(upperPos);
    p.upper = { ...upperPos, names: p.upperNames, name: p.upperNames[0] };
    const occupant = byKey.get(upperKey);
    if (occupant && occupant !== p) {
      const matches = occupant.half === 'upper' || occupant.half === 'top'
        || occupant.names.some((n) => p.upperNames.includes(n));
      if (matches) byKey.delete(upperKey);
      else conflicts.push({ ...upperPos, message: `bagian atas ${p.name} bertabrakan dengan ${occupant.names.join('/')}` });
    }
    if (airByKey.has(upperKey)) {
      conflicts.push({ ...upperPos, message: `planned air menutup bagian atas ${p.name}` });
    }
  }
  // Sel upper yatim (half upper tanpa blok tall di bawahnya).
  for (const p of byKey.values()) {
    if (p.half === 'upper' || p.half === 'top') {
      conflicts.push({ ...p, message: `bagian atas ${p.name} tanpa blok bawah` });
    }
  }

  // Kasur: hanya digabung/diperluas bila eksplisit.
  for (const p of [...byKey.values()]) {
    if (!isBedName(p.name)) continue;
    if (p.part === 'head') continue; // ditangani dari sisi foot / yatim di bawah
    let headPos = null;
    if (p.head) headPos = normalizePos(p.head, 'head');
    else if (p.headOffset) {
      headPos = {
        x: p.x + intCoord(p.headOffset.x ?? 0, 'headOffset.x'),
        y: p.y + intCoord(p.headOffset.y ?? 0, 'headOffset.y'),
        z: p.z + intCoord(p.headOffset.z ?? 0, 'headOffset.z'),
      };
    } else if (p.expandBed && p.facing && DIRS[p.facing]) {
      headPos = { x: p.x + DIRS[p.facing].x, y: p.y, z: p.z + DIRS[p.facing].z };
    } else if (p.part === 'foot') {
      // Cari head eksplisit yang berdekatan.
      for (const d of Object.values(DIRS)) {
        const cand = byKey.get(keyOf(p.x + d.x, p.y, p.z + d.z));
        if (cand && cand.part === 'head' && cand.names.some((n) => p.names.includes(n))) {
          headPos = { x: cand.x, y: cand.y, z: cand.z };
          break;
        }
      }
    }
    if (!headPos) continue;
    if (posKey(headPos) === posKey(p)) {
      conflicts.push({ ...p, message: 'kepala kasur sama dengan kaki kasur' });
      continue;
    }
    p.bedHead = { ...headPos, names: p.names, name: p.name };
    const occupant = byKey.get(posKey(headPos));
    if (occupant && occupant !== p) {
      const matches = occupant.part === 'head'
        || occupant.names.some((n) => p.names.includes(n));
      if (matches && occupant.part === 'head') byKey.delete(posKey(headPos));
      else if (!matches) {
        conflicts.push({ ...headPos, message: `kepala kasur bertabrakan dengan ${occupant.names.join('/')}` });
      }
      // Sel kasur tetangga tanpa part dibiarkan sebagai kasur lain;
      // head check tetap menunjuk sel itu.
    }
    if (airByKey.has(posKey(headPos))) {
      conflicts.push({ ...headPos, message: 'planned air menutup kepala kasur' });
    }
  }
  for (const p of byKey.values()) {
    if (isBedName(p.name) && p.part === 'head') {
      conflicts.push({ ...p, message: 'kepala kasur (part head) tanpa kaki (part foot)' });
    }
  }
  if (conflicts.length) throw conflictError(conflicts);
  return { placements: [...byKey.values()], air: [...airByKey.values()] };
}

// ---- Validasi zona ----
function validateCompiledShape(placements, air, ctx) {
  const violations = [];
  const add = (type, pos, name, message) => violations.push({ type, ...pos, name: name || null, message });
  const checkCells = [];
  for (const p of placements) {
    checkCells.push(p);
    if (p.upper) checkCells.push({ ...p.upper, name: p.upper.name, zone: p.zone });
    if (p.bedHead) checkCells.push({ ...p.bedHead, name: p.bedHead.name, zone: p.zone });
  }

  if (ctx.allowedBounds) {
    for (const c of [...checkCells, ...air]) {
      if (!inBounds(c, ctx.allowedBounds)) {
        add('outside-allowed-bounds', c, c.name, 'di luar allowedBounds');
      }
    }
  }
  if (ctx.protectedZones.length) {
    for (const c of [...checkCells, ...air]) {
      if (inProtectedZone(c, ctx.protectedZones)) {
        add('protected-zone', c, c.name, 'masuk protectedZones');
      }
    }
  }
  if (ctx.foundationBounds) {
    for (const p of placements) {
      if (inFootprint(p, ctx.foundationBounds)) continue;
      const allowed = (p.zone && ctx.allowOutside.zones.has(p.zone))
        || ctx.allowOutside.areas.some((area) => inBounds(p, area));
      if (!allowed) {
        add('outside-foundation', p, p.name,
          `di luar foundationBounds${p.zone ? ` (zone ${p.zone} tidak di allowOutsideZones)` : ''}`);
      }
    }
  }
  if (ctx.footprint && !ctx.allowIndoorPlants) {
    for (const p of placements) {
      if (isPlantOrPlanter(p.name) && inFootprint(p, ctx.footprint)) {
        add(isPlantName(p.name) ? 'indoor-plant' : 'indoor-planter', p, p.name,
          'sapling/planter di dalam footprint bangunan; taman harus di luar');
      }
    }
  }
  if (ctx.gardenZone) {
    for (const p of placements) {
      const isGarden = p.zone === ctx.gardenZone.name || isPlantName(p.name);
      if (!isGarden) continue;
      if (ctx.gardenZone.bounds && !inBounds(p, ctx.gardenZone.bounds)) {
        add('outside-garden-zone', p, p.name, 'tanaman/zone taman di luar gardenZone');
      }
      if (!ctx.gardenZone.bounds && ctx.footprint && p.zone === ctx.gardenZone.name
        && inFootprint(p, ctx.footprint) && !isPlantOrPlanter(p.name)) {
        add('garden-inside-footprint', p, p.name, 'zone taman di dalam footprint bangunan');
      }
    }
  }
  // Plafon: setiap sel persegi panjang yang dideklarasikan harus terisi
  // placement/check atau planned air eksplisit; sel abaikan = bolong.
  const filled = new Set(checkCells.map(posKey));
  const plannedAirKeys = new Set(air.map(posKey));
  for (const layer of ctx.ceilingLayers) {
    if (!layer.bounds) continue;
    const layerAir = new Set(layer.plannedAir.map(posKey));
    const { x0, x1, z0, z1 } = layer.bounds;
    if (x0 == null || x1 == null || z0 == null || z1 == null) continue;
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) {
        const key = keyOf(x, layer.y, z);
        if (filled.has(key) || plannedAirKeys.has(key) || layerAir.has(key)) continue;
        add('ceiling-hole', { x, y: layer.y, z }, null,
          `bolong plafon y=${layer.y} tanpa plannedAir`);
      }
    }
  }
  // Dedupe pelanggaran identik (mis. sapling kena dua aturan taman).
  const seen = new Set();
  return violations.filter((v) => {
    const k = `${v.type}@${fmtPos(v)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function validationError(violations) {
  const err = new Error(`Blueprint tidak valid (${violations.length}): `
    + violations.slice(0, 20).map((v) => `${v.type} ${v.name || ''}@${fmtPos(v)} ${v.message}`).join('; ')
    + (violations.length > 20 ? `; …dan ${violations.length - 20} lainnya` : ''));
  err.code = 'BLUEPRINT_VALIDATION';
  err.violations = violations;
  return err;
}

// ---- Pengurutan support BFS per fase ----
function supportCellsOf(p) {
  const cells = [{ x: p.x, y: p.y, z: p.z }];
  if (p.upper) cells.push({ x: p.upper.x, y: p.upper.y, z: p.upper.z });
  if (p.bedHead) cells.push({ x: p.bedHead.x, y: p.bedHead.y, z: p.bedHead.z });
  return cells;
}
// Posisi placement lain yang bisa ditopang oleh sel `cell` yang sudah terurut.
function supportedPositionsFrom(cell) {
  const out = [];
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) out.push({ x: cell.x + dx, y: cell.y + 1, z: cell.z + dz });
  }
  out.push(
    { x: cell.x + 1, y: cell.y, z: cell.z }, { x: cell.x - 1, y: cell.y, z: cell.z },
    { x: cell.x, y: cell.y, z: cell.z + 1 }, { x: cell.x, y: cell.y, z: cell.z - 1 },
    { x: cell.x, y: cell.y - 1, z: cell.z },
  );
  return out;
}
function comparePlacement(a, b) {
  return a.y - b.y || a.z - b.z || a.x - b.x || a.sourceIndex - b.sourceIndex;
}
class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(item) {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (comparePlacement(a[parent], a[i]) <= 0) break;
      [a[parent], a[i]] = [a[i], a[parent]];
      i = parent;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1; const r = l + 1; let smallest = i;
        if (l < a.length && comparePlacement(a[l], a[smallest]) < 0) smallest = l;
        if (r < a.length && comparePlacement(a[r], a[smallest]) < 0) smallest = r;
        if (smallest === i) break;
        [a[smallest], a[i]] = [a[i], a[smallest]];
        i = smallest;
      }
    }
    return top;
  }
}

function orderPlacements(placements, options, ctx, groundY) {
  const phaseOrder = options.phaseOrder || options.phases || [];
  const phaseRank = new Map(phaseOrder.map((p, i) => [p, i]));
  const firstSeen = new Map();
  for (const p of placements) {
    if (!firstSeen.has(p.phase)) firstSeen.set(p.phase, p.sourceIndex);
  }
  const phases = [...firstSeen.keys()].sort((a, b) => {
    const ra = phaseRank.has(a) ? phaseRank.get(a) : phaseOrder.length;
    const rb = phaseRank.has(b) ? phaseRank.get(b) : phaseOrder.length;
    return ra - rb || firstSeen.get(a) - firstSeen.get(b);
  });

  const orderedCells = new Set();
  for (const cell of options.existingCells || options.supportCells || []) {
    orderedCells.add(posKey(normalizePos(cell.position || cell.offset || cell, 'existingCells')));
  }
  const foundation = ctx.foundationBounds;
  const groundSupported = (p) => {
    if (groundY != null && p.y === groundY + 1) return true;
    if (foundation && inFootprint(p, foundation)) {
      if (foundation.y1 != null && p.y === foundation.y1 + 1) return true;
      if (foundation.y0 != null && foundation.y1 != null
        && p.y >= foundation.y0 && p.y <= foundation.y1) return true;
    }
    return false;
  };
  const adjacentSupported = (p) => {
    // Sel penopang yang sudah terurut: di bawah (termasuk diagonal),
    // horizontal, atau tepat di atas.
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        if (orderedCells.has(keyOf(p.x + dx, p.y - 1, p.z + dz))) return true;
      }
    }
    return orderedCells.has(keyOf(p.x + 1, p.y, p.z))
      || orderedCells.has(keyOf(p.x - 1, p.y, p.z))
      || orderedCells.has(keyOf(p.x, p.y, p.z + 1))
      || orderedCells.has(keyOf(p.x, p.y, p.z - 1))
      || orderedCells.has(keyOf(p.x, p.y + 1, p.z));
  };

  const ordered = [];
  for (const phase of phases) {
    const remaining = new Map();
    for (const p of placements) if (p.phase === phase) remaining.set(posKey(p), p);
    const ready = new MinHeap();
    const queued = new Set();
    const enqueue = (p) => {
      const k = posKey(p);
      if (queued.has(k) || !remaining.has(k)) return;
      queued.add(k);
      ready.push(p);
    };
    for (const p of remaining.values()) {
      if (groundSupported(p) || adjacentSupported(p)) enqueue(p);
    }
    while (ready.size) {
      const p = ready.pop();
      if (!remaining.delete(posKey(p))) continue;
      ordered.push(p);
      for (const cell of supportCellsOf(p)) {
        orderedCells.add(posKey(cell));
        for (const pos of supportedPositionsFrom(cell)) {
          const next = remaining.get(posKey(pos));
          if (next) enqueue(next);
        }
      }
    }
    if (remaining.size) {
      const unsupported = [...remaining.values()].sort(comparePlacement);
      if (!options.allowUnsupported && options.requireSupport !== false) {
        const err = new Error(`Placement tanpa dukungan fase ${phase} (${unsupported.length}): `
          + unsupported.map((p) => `${p.name}@${fmtPos(p)}`).join('; '));
        err.code = 'UNSUPPORTED_PLACEMENTS';
        err.unsupported = unsupported.map((p) => ({
          x: p.x, y: p.y, z: p.z, name: p.name, names: p.names, phase: p.phase,
        }));
        throw err;
      }
      for (const p of unsupported) {
        p.unsupported = true;
        ordered.push(p);
        for (const cell of supportCellsOf(p)) orderedCells.add(posKey(cell));
      }
    }
  }
  return ordered;
}

// ---- Perakitan hasil akhir ----
function buildCompiled(rawPlacements, rawAir, options, origin, defaultGroundY) {
  const groundY = options.groundY == null ? defaultGroundY : intCoord(options.groundY, 'groundY');
  const { placements, air } = mergePlacements(rawPlacements, rawAir);
  const allCells = [];
  for (const p of placements) allCells.push(...supportCellsOf(p));
  allCells.push(...air);
  const preliminaryBounds = boundsOfPositions(allCells);
  const ctx = validationContext(options, preliminaryBounds);
  const violations = validateCompiledShape(placements, air, ctx);
  if (violations.length && options.validate !== false) throw validationError(violations);

  const ordered = orderPlacements(placements, options, ctx, groundY);
  const outPlacements = ordered.map((p, index) => ({
    x: p.x, y: p.y, z: p.z,
    name: p.name, names: [...p.names], item: p.item,
    phase: p.phase, zone: p.zone, properties: cloneProps(p.properties),
    tall: Boolean(p.tall),
    upper: p.upper ? { ...p.upper, names: [...p.upper.names] } : null,
    bedHead: p.bedHead ? { ...p.bedHead, names: [...p.bedHead.names] } : null,
    layer: p.layer ?? null,
    unsupported: Boolean(p.unsupported),
    order: index, index,
  }));
  const checks = [];
  outPlacements.forEach((p, placementIndex) => {
    checks.push({
      x: p.x, y: p.y, z: p.z, name: p.name, names: [...p.names], item: p.item,
      phase: p.phase, zone: p.zone, properties: cloneProps(p.properties),
      kind: 'block', index: checks.length, placementIndex,
      source: { x: p.x, y: p.y, z: p.z },
    });
    if (p.upper) {
      checks.push({
        x: p.upper.x, y: p.upper.y, z: p.upper.z,
        name: p.upper.name, names: [...p.upper.names], item: p.item,
        phase: p.phase, zone: p.zone, properties: cloneProps(p.properties),
        kind: 'upper', index: checks.length, placementIndex,
        source: { x: p.x, y: p.y, z: p.z },
      });
    }
    if (p.bedHead) {
      checks.push({
        x: p.bedHead.x, y: p.bedHead.y, z: p.bedHead.z,
        name: p.bedHead.name, names: [...p.bedHead.names], item: p.item,
        phase: p.phase, zone: p.zone, properties: cloneProps(p.properties),
        kind: 'bed-head', index: checks.length, placementIndex,
        source: { x: p.x, y: p.y, z: p.z },
      });
    }
  });
  const outAir = air
    .map((a) => ({ x: a.x, y: a.y, z: a.z, phase: a.phase ?? 'default', zone: a.zone ?? null }))
    .sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  const materials = {};
  for (const p of outPlacements) materials[p.item] = (materials[p.item] || 0) + 1;
  const sortedMaterials = Object.fromEntries(
    Object.entries(materials).sort(([a], [b]) => a.localeCompare(b)));
  const bounds = boundsOfPositions([...checks, ...outAir]);
  return {
    placements: outPlacements,
    air: outAir,
    plannedAir: outAir,
    checks,
    materials: sortedMaterials,
    bounds,
    size: sizeOfBounds(bounds),
    origin: { ...origin },
    groundY,
    phases: [...new Set(outPlacements.map((p) => p.phase))],
    violations,
    context: serializeContext(ctx, groundY),
  };
}

// ---- Compiler palette + layers ----
function compileBlueprint(input, options = {}) {
  let palette; let layers; let mergedOptions;
  if (isObj(input) && (input.palette || input.layers)) {
    palette = input.palette;
    layers = input.layers;
    mergedOptions = { ...input, ...options };
    delete mergedOptions.palette;
    delete mergedOptions.layers;
  } else if (Array.isArray(input)) {
    layers = input;
    palette = options.palette;
    mergedOptions = { ...options };
  } else {
    throw new Error('compileBlueprint butuh {palette, layers, origin?, ...options}');
  }
  if (!isObj(palette)) throw new Error('palette harus objek simbol -> spec');
  if (!Array.isArray(layers)) throw new Error('layers harus array layer bottom-up');
  const origin = normalizePos(mergedOptions.origin || { x: 0, y: 0, z: 0 }, 'origin');
  const topDown = mergedOptions.layerOrder === 'top-down';

  const rawPlacements = [];
  const rawAir = [];
  let sourceIndex = 0;
  layers.forEach((layer, layerIndex) => {
    const layerObj = isObj(layer) && !Array.isArray(layer) ? layer : null;
    const rowsRaw = layerObj ? (layerObj.rows ?? layerObj.grid ?? layerObj.map) : layer;
    const rows = typeof rowsRaw === 'string' ? rowsRaw.split('\n') : rowsRaw;
    if (!Array.isArray(rows)) throw new Error(`Layer ${layerIndex} harus array baris/string`);
    const dy = layerObj && layerObj.dy != null ? intCoord(layerObj.dy, 'layer.dy')
      : layerObj && layerObj.y != null ? intCoord(layerObj.y, 'layer.y')
        : topDown ? layers.length - 1 - layerIndex : layerIndex;
    const y = layerObj && layerObj.absoluteY != null
      ? intCoord(layerObj.absoluteY, 'layer.absoluteY') : origin.y + dy;
    const layerPhase = (layerObj && layerObj.phase) ?? mergedOptions.defaultPhase ?? 'default';
    const layerZone = (layerObj && layerObj.zone) ?? mergedOptions.defaultZone ?? null;

    rows.forEach((row, rowIndex) => {
      const cells = typeof row === 'string' ? [...row] : row;
      if (!Array.isArray(cells)) throw new Error(`Baris layer ${layerIndex} harus string/array`);
      cells.forEach((token, colIndex) => {
        if (token == null || token === ' ') return;
        let spec;
        if (typeof token === 'string' && Object.prototype.hasOwnProperty.call(palette, token)) {
          spec = palette[token];
        } else if (typeof token === 'string' && token.length === 1) {
          throw new Error(`Simbol palette tidak dikenal '${token}' di layer ${layerIndex} baris ${rowIndex} kolom ${colIndex}`);
        } else {
          spec = token; // token langsung: nama, 'air', alternatif, atau objek spec
        }
        const normalized = normalizeSpec(spec, { phase: layerPhase, zone: layerZone });
        if (!normalized) return;
        const pos = { x: origin.x + colIndex, y, z: origin.z + rowIndex };
        if (normalized.air) rawAir.push({ ...pos, phase: normalized.phase, zone: normalized.zone });
        else {
          rawPlacements.push({
            ...pos, ...normalized, layer: dy, sourceIndex: sourceIndex++,
          });
        }
      });
    });
  });
  return buildCompiled(rawPlacements, rawAir, mergedOptions, origin, origin.y - 1);
}

// ---- Compiler daftar blok ----
function entryPosition(entry, origin, absolute) {
  if (entry.offset) {
    const o = normalizePos(entry.offset, 'offset');
    return { x: origin.x + o.x, y: origin.y + o.y, z: origin.z + o.z };
  }
  if (entry.dx != null || entry.dy != null || entry.dz != null) {
    return {
      x: origin.x + intCoord(entry.dx ?? 0, 'dx'),
      y: origin.y + intCoord(entry.dy ?? 0, 'dy'),
      z: origin.z + intCoord(entry.dz ?? 0, 'dz'),
    };
  }
  const raw = entry.position || entry.pos || entry;
  const p = normalizePos(raw, 'blok');
  return absolute ? p : { x: origin.x + p.x, y: origin.y + p.y, z: origin.z + p.z };
}
function compileBlockList(blocks, options = {}) {
  if (!Array.isArray(blocks)) throw new Error('compileBlockList butuh array blocks');
  const origin = normalizePos(options.origin || { x: 0, y: 0, z: 0 }, 'origin');
  const absolute = Boolean(options.absolute);
  const rawPlacements = [];
  const rawAir = [];
  let sourceIndex = 0;
  const pushAir = (pos, phase, zone) => rawAir.push({ ...pos, phase, zone });

  for (const entry of blocks) {
    if (entry == null) continue;
    if (!isObj(entry)) throw new Error(`Entri blok tidak valid: ${JSON.stringify(entry)}`);
    const specInput = entry.spec ?? entry;
    const normalized = normalizeSpec(specInput, {
      phase: options.defaultPhase ?? 'default',
      zone: options.defaultZone ?? null,
    });
    if (!normalized) continue;
    const pos = entryPosition(entry, origin, absolute);
    if (normalized.air) pushAir(pos, normalized.phase, normalized.zone);
    else {
      rawPlacements.push({
        ...pos, ...normalized,
        layer: entry.layer ?? null, sourceIndex: sourceIndex++,
      });
    }
  }
  for (const entry of [...(options.air || []), ...(options.plannedAir || [])]) {
    const pos = isObj(entry) ? entryPosition(entry, origin, absolute) : null;
    if (!pos) throw new Error('options.air harus daftar posisi {x,y,z}');
    pushAir(pos, entry.phase ?? options.defaultPhase ?? 'default', entry.zone ?? null);
  }
  const minY = rawPlacements.length
    ? Math.min(...rawPlacements.map((p) => p.y)) : origin.y;
  return buildCompiled(rawPlacements, rawAir, options, origin, minY - 1);
}

// ---- Audit ----
function normalizeCells(cells) {
  const map = new Map();
  const put = (pos, name, properties) => {
    const p = normalizePos(pos, 'cell');
    map.set(posKey(p), {
      ...p,
      name: name == null ? 'unknown' : normalizeName(name),
      properties: isObj(properties) ? properties : null,
    });
  };
  if (!cells) return map;
  if (cells instanceof Map) {
    for (const [k, v] of cells) {
      if (isObj(v) && (v.x != null || v.position)) {
        put(v.position || v, v.name ?? v.block?.name, v.properties ?? v.state);
      } else {
        const [x, y, z] = String(k).split(',').map(Number);
        put({ x, y, z }, isObj(v) ? (v.name ?? v.block?.name) : v,
          isObj(v) ? (v.properties ?? v.state) : null);
      }
    }
    return map;
  }
  if (isObj(cells)) {
    for (const [k, v] of Object.entries(cells)) {
      const [x, y, z] = k.split(',').map(Number);
      put({ x, y, z }, isObj(v) ? (v.name ?? v.block?.name) : v,
        isObj(v) ? (v.properties ?? v.state) : null);
    }
    return map;
  }
  for (const cell of cells) {
    if (!cell) continue;
    put(cell.position || cell.pos || cell,
      cell.name ?? cell.block?.name,
      cell.properties ?? cell.state ?? cell.block?.properties);
  }
  return map;
}
function propertiesMatch(expected, actual) {
  if (!actual) return true; // sel tanpa state tidak dihukum
  for (const [k, v] of Object.entries(expected || {})) {
    if (k === 'part' || k === 'half') continue;
    if (actual[k] != null && String(actual[k]) !== String(v)) return false;
  }
  return true;
}

function auditCompiled(compiled, cells, options = {}) {
  if (!compiled || !Array.isArray(compiled.checks)) {
    throw new Error('auditCompiled butuh hasil compileBlueprint/compileBlockList');
  }
  const stored = compiled.context || {};
  const ctx = validationContext({
    allowedBounds: options.allowedBounds ?? stored.allowedBounds,
    foundationBounds: options.foundationBounds ?? stored.foundationBounds,
    footprint: options.footprint ?? stored.footprint,
    gardenZone: options.gardenZone ?? stored.gardenZone,
    protectedZones: options.protectedZones ?? stored.protectedZones,
    ceilingLayers: options.ceilingLayers ?? stored.ceilingLayers,
    plannedAir: options.plannedAir,
    allowIndoorPlants: options.allowIndoorPlants ?? stored.allowIndoorPlants,
  }, compiled.bounds);
  const map = normalizeCells(cells);
  const cellAt = (p) => map.get(posKey(p)) || null;
  const isUnknown = (cell) => !cell || !cell.name || cell.name === 'unknown';

  const present = []; const missing = []; const wrong = []; const unknown = [];
  for (const check of compiled.checks) {
    const cell = cellAt(check);
    if (isUnknown(cell)) unknown.push({ ...check, actual: 'unknown' });
    else if (isAirName(cell.name)) missing.push({ ...check, actual: 'air' });
    else if (check.names.includes(cell.name)
      && propertiesMatch(check.properties, cell.properties)) {
      present.push({ ...check, actual: cell.name });
    } else {
      wrong.push({ ...check, actual: cell.name });
    }
  }

  const airFilled = [];
  let airMatched = 0;
  for (const a of compiled.air || []) {
    const cell = cellAt(a);
    if (isUnknown(cell)) continue;
    if (isAirName(cell.name)) airMatched += 1;
    else airFilled.push({ ...a, actual: cell.name, name: cell.name });
  }

  const checkKeys = new Set(compiled.checks.map(posKey));
  const airKeys = new Set((compiled.air || []).map(posKey));
  const footprint = ctx.footprint;
  const insideBounds = normalizeBounds(options.insideBounds || null, 'insideBounds')
    || (footprint && compiled.bounds
      ? {
        x0: footprint.x0, x1: footprint.x1,
        y0: Math.max(compiled.bounds.y0,
          ctx.foundationBounds?.y1 != null ? ctx.foundationBounds.y1 + 1 : compiled.bounds.y0),
        y1: compiled.bounds.y1, z0: footprint.z0, z1: footprint.z1,
      }
      : compiled.bounds);
  const extraInside = [];
  const indoorPlants = [];
  const indoorPlanters = [];
  for (const cell of map.values()) {
    if (isUnknown(cell) || isAirName(cell.name)) continue;
    const key = posKey(cell);
    if (insideBounds && inBounds(cell, insideBounds)
      && !checkKeys.has(key) && !airKeys.has(key)
      && !inProtectedZone(cell, ctx.protectedZones)) {
      extraInside.push({ x: cell.x, y: cell.y, z: cell.z, name: cell.name, actual: cell.name });
    }
    if (footprint && inFootprint(cell, footprint) && !checkKeys.has(key)
      && (ctx.foundationBounds?.y1 == null || cell.y > ctx.foundationBounds.y1)) {
      if (isPlantName(cell.name)) {
        indoorPlants.push({ ...cell, actual: cell.name, kind: 'plant' });
      } else if (isPlanterName(cell.name)) {
        const entry = { ...cell, actual: cell.name, kind: 'planter' };
        indoorPlants.push(entry);
        indoorPlanters.push(entry);
      }
    }
  }
  const byPosDesc = (a, b) => b.y - a.y || a.z - b.z || a.x - b.x;
  extraInside.sort(byPosDesc);
  indoorPlants.sort(byPosDesc);

  // Bolong plafon: sel persegi panjang deklarasi yang diketahui air/salah,
  // kecuali planned air. Sel unknown tidak dihitung bolong.
  const ceilingHoles = [];
  const wrongKeys = new Set(wrong.map(posKey));
  const missingKeys = new Set(missing.map(posKey));
  for (const layer of ctx.ceilingLayers) {
    if (!layer.bounds) continue;
    const layerAir = new Set(layer.plannedAir.map(posKey));
    const { x0, x1, z0, z1 } = layer.bounds;
    if (x0 == null || x1 == null || z0 == null || z1 == null) continue;
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) {
        const pos = { x, y: layer.y, z };
        const key = posKey(pos);
        if (airKeys.has(key) || layerAir.has(key)) continue;
        const cell = cellAt(pos);
        if (isUnknown(cell)) continue;
        if (isAirName(cell.name) || wrongKeys.has(key)) {
          const check = compiled.checks.find((c) => posKey(c) === key);
          ceilingHoles.push({
            ...pos, actual: cell.name,
            expected: check ? check.name : null,
            names: check ? check.names : null,
            planned: Boolean(check),
            missingCheck: missingKeys.has(key),
          });
        }
      }
    }
  }

  const ledgerRemaining = [];
  const seenLedger = new Set();
  for (const entry of options.scaffoldLedger || []) {
    if (!entry) continue;
    const pos = normalizePos(entry.position || entry, 'scaffoldLedger');
    const key = posKey(pos);
    if (seenLedger.has(key) || checkKeys.has(key)) continue;
    seenLedger.add(key);
    const cell = cellAt(pos);
    if (isUnknown(cell)) {
      ledgerRemaining.push({ ...pos, name: entry.name || null, actual: 'unknown', unknown: true });
    } else if (!isAirName(cell.name)) {
      ledgerRemaining.push({ ...pos, name: entry.name || cell.name, actual: cell.name, unknown: false });
    }
  }
  ledgerRemaining.sort(byPosDesc);

  const total = compiled.checks.length;
  const matched = present.length;
  const ok = !missing.length && !wrong.length && !unknown.length
    && !airFilled.length && !extraInside.length && !ceilingHoles.length
    && !indoorPlants.length && !ledgerRemaining.length;
  return {
    present, missing, wrong, unknown,
    airFilled, extraInside, ceilingHoles, indoorPlants, indoorPlanters,
    ledgerRemaining,
    progress: {
      matched, total,
      ratio: total ? matched / total : 1,
      percent: total ? Math.round((matched / total) * 100) : 100,
      airMatched, airTotal: (compiled.air || []).length,
    },
    counts: {
      present: present.length, missing: missing.length, wrong: wrong.length,
      unknown: unknown.length, airFilled: airFilled.length,
      extraInside: extraInside.length, ceilingHoles: ceilingHoles.length,
      indoorPlants: indoorPlants.length, ledgerRemaining: ledgerRemaining.length,
    },
    ok,
  };
}

// ---- Rencana repair ----
// Semua dig dulu (wrong, extraInside, airFilled, indoor/ledger sisa),
// lalu place (missing+wrong) mengikuti urutan support checks.
function repairPlan(audit, options = {}) {
  if (!audit || !Array.isArray(audit.missing)) {
    throw new Error('repairPlan butuh hasil auditCompiled');
  }
  const digs = [];
  const digKeys = new Set();
  const addDig = (entry, reason) => {
    const key = posKey(entry);
    if (digKeys.has(key)) return;
    digKeys.add(key);
    digs.push({
      action: 'dig', x: entry.x, y: entry.y, z: entry.z,
      name: entry.actual || entry.name || null,
      expected: entry.names ? [...entry.names] : (entry.name ? [entry.name] : null),
      reason,
    });
  };
  const digOrder = (list) => [...list].sort((a, b) => b.y - a.y || a.z - b.z || a.x - b.x);
  for (const e of digOrder(audit.wrong || [])) addDig(e, 'wrong');
  for (const e of digOrder(audit.extraInside || [])) addDig(e, 'extra-inside');
  for (const e of digOrder(audit.airFilled || [])) addDig(e, 'air-filled');
  for (const e of digOrder(audit.indoorPlants || [])) addDig(e, 'indoor-plant');
  if (options.includeLedger !== false) {
    for (const e of digOrder((audit.ledgerRemaining || []).filter((l) => !l.unknown))) {
      addDig(e, 'scaffold-ledger');
    }
  }

  const placeEntries = [...(audit.missing || []), ...(audit.wrong || [])]
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const places = [];
  const placedSources = new Set();
  for (const e of placeEntries) {
    const isPart = e.kind === 'upper' || e.kind === 'bed-head';
    const source = e.source || { x: e.x, y: e.y, z: e.z };
    const sourceKey = posKey(source);
    if (isPart && placedSources.has(sourceKey)) continue; // satu item untuk dua sel
    if (!isPart) placedSources.add(sourceKey);
    places.push({
      action: 'place',
      x: isPart ? source.x : e.x,
      y: isPart ? source.y : e.y,
      z: isPart ? source.z : e.z,
      name: e.name, names: [...(e.names || [e.name])], item: e.item || e.name,
      phase: e.phase, zone: e.zone ?? null,
      properties: cloneProps(e.properties),
      kind: e.kind || 'block',
      forCheck: { x: e.x, y: e.y, z: e.z },
      reason: (audit.wrong || []).includes(e) ? 'wrong' : 'missing',
    });
  }
  return [...digs, ...places];
}

// Validasi non-throwing untuk compiled yang sudah jadi (mis. dari JSON).
function validateCompiled(compiled, options = {}) {
  const ctx = validationContext({
    ...compiled.context, ...options,
    allowOutsideZones: options.allowOutsideZones
      ?? compiled.context?.allowOutsideZones?.zones,
  }, compiled.bounds);
  return validateCompiledShape(compiled.placements || [], compiled.air || [], ctx);
}

module.exports = {
  compileBlueprint,
  compilePaletteLayers: compileBlueprint,
  compileBlockList,
  auditCompiled,
  repairPlan,
  validateCompiled,
  normalizeBounds,
  inBounds,
  inFootprint,
  isAirName,
  isDoorName,
  isBedName,
  isPlantName,
  isPlanterName,
};

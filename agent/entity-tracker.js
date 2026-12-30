'use strict';

// Pelacak entity cadangan dari packet mentah bedrock-protocol.
//
// Latar belakang: pada sesi live 25 Desember 2026, `scan` hanya melihat
// player bot sendiri dan hunt selalu 0 hewan, padahal pemain melihat banyak
// kambing/ayam. Handler add_entity bedboo dan skema protokol 1.26.70
// (packet id 13, field entity_type string) terlihat benar, dan tidak ada
// error decode di log. Artinya ada dua kemungkinan: server memang tidak
// mengirim add_entity untuk hewan di sekitar bot (jarak simulasi/tracking),
// atau entity hilang di jalur bedboo. Tracker ini membedakan keduanya:
// counter packet terlihat di hasil scan, dan entity dari packet mentah
// dimasukkan ke bot.entities bila bedboo tidak mendaftarkannya, sehingga
// scan/hunt tetap bekerja dari data packet langsung.
//
// Crash 25 Desember 2026: bedboo entities.js setVelocity membaca
// entity.velocity.set(...) dan velocity entity di bot.entities undefined.
// Karena itu entity tracker dibuat lengkap seperti prismarine-entity
// (velocity/position Vec3, equipment, metadata array berproperti,
// passengers, effects, attributes, setEquipment, getDroppedItem,
// getCustomName), entity bedboo yang sudah ada tidak diganti objeknya
// melainkan diperbaiki field-nya, dan listener tracker dipasang dengan
// prependListener agar perbaikan berjalan sebelum handler bedboo.

const { Vec3 } = require('vec3');

const HEIGHTS = {
  cow: 1.4, mooshroom: 1.4, pig: 0.9, sheep: 1.3, chicken: 0.7,
  rabbit: 0.5, goat: 1.3, hoglin: 1.4, player: 1.8, item: 0.25,
};

function normalizeName(identifier) {
  return String(identifier || '')
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/[\s-]+/g, '_');
}

function metadataObject(metadata) {
  const out = {};
  for (const entry of metadata || []) {
    if (entry && entry.key !== undefined) out[entry.key] = entry.value;
  }
  return out;
}

// Metadata prismarine-entity/bedboo berbentuk array yang juga membawa
// properti bernama (entity.metadata.flags, .nametag, .item, dst).
function metadataArray(metadata) {
  const out = [];
  const entries = Array.isArray(metadata)
    ? metadata
    : Object.entries(metadata || {}).map(([key, value]) => ({ key, value }));
  for (const entry of entries) {
    if (entry && entry.key !== undefined) out[entry.key] = entry.value;
  }
  return out;
}

function healthFromAttributes(attributes) {
  for (const attr of attributes || []) {
    if (attr && /health$/.test(String(attr.name || ''))) {
      const value = attr.value !== undefined ? attr.value : attr.current;
      if (value !== undefined) return value;
    }
  }
  return null;
}

function isVec3Like(value) {
  return !!value && typeof value.set === 'function'
    && Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z);
}

function toBigIntOrNull(value) {
  try {
    if (value === undefined || value === null) return null;
    if (Array.isArray(value)) return BigInt.asIntN(64, (BigInt(value[0]) << 32n) | BigInt(value[1] >>> 0));
    return BigInt(value);
  } catch {
    return null;
  }
}

// Lengkapi entity agar aman disentuh bedboo (setVelocity, setRotation,
// mergeMetadata, applyLink, setEquipment, armor attributes, dst).
function ensureEntityShape(entity, name, position, extra = {}) {
  if (!entity || typeof entity !== 'object') return entity;
  if (!isVec3Like(entity.position)) {
    const p = entity.position || position || { x: 0, y: 0, z: 0 };
    entity.position = new Vec3(p.x || 0, p.y || 0, p.z || 0);
  }
  if (!isVec3Like(entity.velocity)) {
    const v = entity.velocity || extra.velocity || { x: 0, y: 0, z: 0 };
    entity.velocity = new Vec3(v.x || 0, v.y || 0, v.z || 0);
  }
  if (!Array.isArray(entity.equipment)) entity.equipment = new Array(7);
  if (!Array.isArray(entity.metadata)) entity.metadata = metadataArray(entity.metadata);
  if (!Array.isArray(entity.passengers)) entity.passengers = [];
  if (!entity.effects || typeof entity.effects !== 'object') entity.effects = {};
  if (!entity.attributes || typeof entity.attributes !== 'object') entity.attributes = {};
  if (entity.vehicle === undefined) entity.vehicle = null;
  if (entity.onGround === undefined) entity.onGround = true;
  if (entity.yaw === undefined) entity.yaw = 0;
  if (entity.pitch === undefined) entity.pitch = 0;
  if (entity.headYaw === undefined) entity.headYaw = entity.yaw || 0;
  if (entity.height === undefined || entity.height === 0) entity.height = HEIGHTS[name] ?? 1;
  if (entity.width === undefined || entity.width === 0) entity.width = name === 'item' ? 0.25 : 0.6;
  if (entity.eyeHeight === undefined) entity.eyeHeight = name === 'player' ? 1.62 : entity.height * 0.9;
  if (entity.isValid === undefined) entity.isValid = true;
  if (entity.crouching === undefined) entity.crouching = false;
  if (entity.sprinting === undefined) entity.sprinting = false;
  if (entity.swimming === undefined) entity.swimming = false;
  if (entity.onFire === undefined) entity.onFire = false;
  if (entity.elytraFlying === undefined) entity.elytraFlying = false;
  if (typeof entity.setEquipment !== 'function') {
    entity.setEquipment = function setEquipment(index, item) { this.equipment[index] = item; };
  }
  if (!Object.getOwnPropertyDescriptor(entity, 'heldItem')?.get) {
    try {
      Object.defineProperty(entity, 'heldItem', {
        configurable: true,
        enumerable: true,
        get() { return this.equipment ? this.equipment[0] : null; },
        set(item) { if (Array.isArray(this.equipment)) this.equipment[0] = item; },
      });
    } catch { /* entity bedboo mungkin sudah punya getter sendiri */ }
  }
  if (typeof entity.getCustomName !== 'function') {
    entity.getCustomName = function getCustomName() {
      const nametag = this.metadata ? this.metadata.nametag : undefined;
      return nametag === undefined || nametag === '' ? null : String(nametag);
    };
  }
  if (typeof entity.getDroppedItem !== 'function') {
    entity.getDroppedItem = function getDroppedItem() {
      if (this.name !== 'item') return null;
      return this.metadata && this.metadata.item ? this.metadata.item : null;
    };
  }
  return entity;
}

function createEntityTracker(bot) {
  const tracked = new Map(); // runtimeId (number) -> entity-like
  const uniqueToRuntime = new Map(); // uniqueId (string) -> runtimeId (number)
  const counters = {
    add_entity: 0, add_player: 0, add_item_entity: 0,
    remove_entity: 0, move_entity: 0, move_entity_delta: 0,
    set_entity_motion: 0,
    lastAddEntityAt: null, lastAddEntityType: null,
  };

  function upsert(runtimeId, uniqueId, name, position, extra = {}) {
    const id = Number(runtimeId);
    if (!Number.isFinite(id) || !position) return null;
    if (uniqueId !== undefined && uniqueId !== null) uniqueToRuntime.set(String(uniqueId), id);

    // Entity yang sudah didaftarkan bedboo tidak diganti objeknya; field
    // yang hilang diperbaiki di tempat agar referensi bedboo tetap valid.
    const existing = bot.entities ? bot.entities[id] : null;
    let entity = tracked.get(id) || existing || null;
    if (!entity) {
      entity = {
        id,
        runtimeId: toBigIntOrNull(runtimeId),
        uniqueId: toBigIntOrNull(uniqueId),
        name,
        displayName: name,
        kind: extra.kind || null,
        type: name === 'player' ? 'player' : (name === 'item' ? 'object' : 'mob'),
        entityType: name,
        username: extra.username || null,
        position: new Vec3(position.x, position.y, position.z),
        velocity: new Vec3(
          extra.velocity?.x || 0, extra.velocity?.y || 0, extra.velocity?.z || 0,
        ),
        yaw: extra.yaw || 0, pitch: extra.pitch || 0, headYaw: extra.headYaw || extra.yaw || 0,
        equipment: new Array(7),
        height: HEIGHTS[name] ?? 1,
        width: name === 'item' ? 0.25 : 0.6,
        eyeHeight: name === 'player' ? 1.62 : (HEIGHTS[name] ?? 1) * 0.9,
        health: extra.health ?? null,
        metadata: metadataArray(extra.metadata),
        attributes: {},
        effects: {},
        passengers: [],
        vehicle: null,
        onGround: true,
        isValid: true,
        fromRawPacket: true,
      };
    } else {
      // Perbaiki shape dulu, baru perbarui data packet.
      ensureEntityShape(entity, name, position, extra);
      if (!entity.name || entity.name === 'unknown') {
        entity.name = name;
        entity.displayName = name;
        entity.entityType = name;
        entity.type = name === 'player' ? 'player' : (name === 'item' ? 'object' : 'mob');
        entity.height = HEIGHTS[name] ?? entity.height ?? 1;
      }
      if (entity.runtimeId === undefined) entity.runtimeId = toBigIntOrNull(runtimeId);
      if (entity.uniqueId === undefined) entity.uniqueId = toBigIntOrNull(uniqueId);
      if (extra.username && !entity.username) entity.username = extra.username;
      // Entity bedboo yang sehat posisinya diatur bedboo sendiri; tracker
      // hanya menggerakkan entity buatannya atau entity unknown yang diperbaiki.
      if (entity.fromRawPacket || !existing || existing.name === 'unknown') {
        entity.position.set(position.x, position.y, position.z);
        if (extra.velocity) entity.velocity.set(extra.velocity.x || 0, extra.velocity.y || 0, extra.velocity.z || 0);
      }
      if (extra.health !== undefined && extra.health !== null) entity.health = extra.health;
      if (extra.metadata) {
        for (const [key, value] of Object.entries(metadataObject(
          Array.isArray(extra.metadata) ? extra.metadata : [],
        ))) entity.metadata[key] = value;
        if (!Array.isArray(extra.metadata)) {
          for (const [key, value] of Object.entries(extra.metadata)) entity.metadata[key] = value;
        }
      }
    }
    ensureEntityShape(entity, name, position, extra);
    tracked.set(id, entity);
    if (bot.entities && !bot.entities[id]) bot.entities[id] = entity;
    return entity;
  }

  // Perbaiki entity yang sudah ada sebelum handler bedboo menyentuhnya,
  // misalnya set_entity_motion untuk entity yang velocity-nya hilang.
  function repair(runtimeId) {
    const id = Number(runtimeId);
    if (!Number.isFinite(id)) return null;
    const entity = (bot.entities && bot.entities[id]) || tracked.get(id) || null;
    if (entity) ensureEntityShape(entity, entity.name || 'unknown', entity.position);
    return entity;
  }

  function onAddEntity(packet) {
    counters.add_entity += 1;
    counters.lastAddEntityAt = new Date().toISOString();
    counters.lastAddEntityType = packet.entity_type || null;
    const name = normalizeName(packet.entity_type);
    if (!name || name === 'player') { repair(packet.runtime_id); return; }
    upsert(packet.runtime_id, packet.unique_id, name, packet.position, {
      velocity: packet.velocity,
      health: healthFromAttributes(packet.attributes),
      metadata: packet.metadata,
    });
  }

  function onAddPlayer(packet) {
    counters.add_player += 1;
    upsert(packet.runtime_id, packet.unique_id, 'player', packet.position, {
      username: packet.username || null,
      velocity: packet.velocity,
      metadata: packet.metadata,
    });
  }

  function onAddItemEntity(packet) {
    counters.add_item_entity += 1;
    const entity = upsert(packet.runtime_entity_id, packet.entity_id_self, 'item', packet.position, {
      velocity: packet.velocity,
      metadata: packet.metadata,
    });
    if (entity && packet.item) entity.metadata.item = packet.item;
  }

  function onRemoveEntity(packet) {
    counters.remove_entity += 1;
    const runtime = uniqueToRuntime.get(String(packet.entity_id_self));
    if (runtime === undefined) return;
    uniqueToRuntime.delete(String(packet.entity_id_self));
    tracked.delete(runtime);
    if (bot.entities && bot.entities[runtime] && bot.entities[runtime].fromRawPacket) {
      delete bot.entities[runtime];
    }
  }

  function onMoveEntity(packet) {
    counters.move_entity += 1;
    const entity = repair(packet.runtime_entity_id) || tracked.get(Number(packet.runtime_entity_id));
    if (entity && packet.position) {
      entity.position.set(packet.position.x, packet.position.y, packet.position.z);
    }
  }

  function onMoveEntityDelta(packet) {
    counters.move_entity_delta += 1;
    const entity = repair(packet.runtime_entity_id) || tracked.get(Number(packet.runtime_entity_id));
    if (!entity) return;
    if (packet.x !== undefined) entity.position.x = packet.x;
    if (packet.y !== undefined) entity.position.y = packet.y;
    if (packet.z !== undefined) entity.position.z = packet.z;
  }

  function onSetEntityMotion(packet) {
    counters.set_entity_motion += 1;
    const entity = repair(packet.runtime_entity_id) || tracked.get(Number(packet.runtime_entity_id));
    if (entity && packet.velocity) {
      entity.velocity.set(packet.velocity.x || 0, packet.velocity.y || 0, packet.velocity.z || 0);
    }
  }

  function onSetEntityData(packet) {
    const entity = repair(packet.runtime_entity_id) || tracked.get(Number(packet.runtime_entity_id));
    if (entity) {
      for (const [key, value] of Object.entries(metadataObject(packet.metadata))) {
        entity.metadata[key] = value;
      }
    }
  }

  function onUpdateAttributes(packet) {
    const entity = repair(packet.runtime_entity_id) || tracked.get(Number(packet.runtime_entity_id));
    if (!entity) return;
    const health = healthFromAttributes(packet.attributes);
    if (health !== null) entity.health = health;
  }

  const handlers = {
    add_entity: onAddEntity,
    add_player: onAddPlayer,
    add_item_entity: onAddItemEntity,
    remove_entity: onRemoveEntity,
    move_entity: onMoveEntity,
    move_entity_delta: onMoveEntityDelta,
    set_entity_motion: onSetEntityMotion,
    set_entity_data: onSetEntityData,
    update_attributes: onUpdateAttributes,
  };

  let attached = false;
  function attach() {
    if (attached || !bot._client || typeof bot._client.on !== 'function') return false;
    // prependListener: tracker memperbaiki/mendaftarkan entity sebelum
    // handler bedboo (setVelocity dan kawan-kawan) berjalan.
    const add = typeof bot._client.prependListener === 'function'
      ? bot._client.prependListener.bind(bot._client)
      : bot._client.on.bind(bot._client);
    for (const [name, handler] of Object.entries(handlers)) add(name, handler);
    attached = true;
    return true;
  }

  return {
    attach,
    handlers,
    counters,
    tracked,
    repair,
    summary() {
      return { ...counters, tracked: tracked.size };
    },
  };
}

module.exports = {
  createEntityTracker, normalizeName, metadataObject, metadataArray,
  healthFromAttributes, ensureEntityShape,
};

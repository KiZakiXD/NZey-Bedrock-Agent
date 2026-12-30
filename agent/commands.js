'use strict';

const PREFIXES = ['hutao', 'nzey', 'bot'];

function parseCommand(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const parts = text.split(/\s+/);
  let index = 0;
  if (PREFIXES.includes(parts[0].toLowerCase().replace(/[:,]$/, ''))) index = 1;
  const name = (parts[index] || 'help').toLowerCase();
  const args = parts.slice(index + 1);
  return { name, args, raw: text };
}

function parseCoords(args) {
  if (args.length < 3) return null;
  const values = args.slice(0, 3).map(Number);
  if (values.some((value) => !Number.isFinite(value))) return null;
  return { x: Math.floor(values[0]), y: Math.floor(values[1]), z: Math.floor(values[2]) };
}

function isOwner(username, owners = []) {
  const normalize = (value) => String(value || '').trim().toLowerCase();
  return owners.map(normalize).includes(normalize(username));
}

module.exports = { parseCommand, parseCoords, isOwner };

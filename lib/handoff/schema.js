// A small JSON Schema (2020-12) validator for the subset the handoff schemas in docs/schemas/ use, so the manifest Barnstorm
// writes and the acks and metrics it reads are checked against the same files the publisher is given, with no new dependency.
// Keywords: type, const, enum, required, properties, additionalProperties, items, prefixItems, minItems, maxItems, minLength,
// maxLength, pattern, minimum, maximum, format (date-time, date, uri), allOf, anyOf, if/then/else and $ref to "#/...".
// Anything else (title, description, $id...) is an annotation and ignored.
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../store.js';

export const SCHEMA_FILES = { manifest: 'handoff-manifest.v1.json', ack: 'handoff-ack.v1.json', metrics: 'handoff-metrics.v1.json' };
export const schemaDir = () => path.join(projectRoot(), 'docs', 'schemas');

const cache = new Map();
export function loadSchema(name) {
  if (!cache.has(name)) {
    const file = SCHEMA_FILES[name];
    if (!file) throw new Error(`Unknown handoff schema "${name}"`);
    cache.set(name, JSON.parse(fs.readFileSync(path.join(schemaDir(), file), 'utf8')));
  }
  return cache.get(name);
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const FORMATS = {
  'date-time': (s) => DATE_TIME.test(s) && !Number.isNaN(Date.parse(s)),
  date: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)),
  uri: (s) => /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(s),
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const TYPES = {
  null: (v) => v === null, boolean: (v) => typeof v === 'boolean', string: (v) => typeof v === 'string',
  integer: (v) => Number.isInteger(v), number: (v) => typeof v === 'number' && Number.isFinite(v),
  array: Array.isArray, object: isObject,
};

function equal(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => equal(a[k], b[k]));
}

function resolve(root, ref) {
  if (!ref.startsWith('#')) throw new Error(`Only local $ref is supported, not "${ref}"`);
  return ref.slice(1).split('/').filter(Boolean).reduce((node, key) => {
    const next = node?.[key.replace(/~1/g, '/').replace(/~0/g, '~')];
    if (next === undefined) throw new Error(`Unresolved $ref "${ref}"`);
    return next;
  }, root);
}

const show = (v) => JSON.stringify(v);
const child = (at, key) => (typeof key === 'number' ? `${at}[${key}]` : at === '(root)' ? key : `${at}.${key}`);

function check(schema, v, at, root, errors) {
  if (schema === true || schema === undefined) return;
  if (schema === false) { errors.push(`${at}: is not allowed`); return; }
  if (schema.$ref) check(resolve(root, schema.$ref), v, at, root, errors);
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some((t) => TYPES[t]?.(v))) { errors.push(`${at}: should be ${types.join(' or ')}, not ${v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v}`); return; }
  }
  if ('const' in schema && !equal(v, schema.const)) errors.push(`${at}: should be ${show(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => equal(e, v))) errors.push(`${at}: should be one of ${schema.enum.map(show).join(', ')}`);

  if (typeof v === 'string') {
    const n = [...v].length;
    if (schema.minLength != null && n < schema.minLength) errors.push(`${at}: should have at least ${schema.minLength} characters`);
    if (schema.maxLength != null && n > schema.maxLength) errors.push(`${at}: should have at most ${schema.maxLength} characters (has ${n})`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) errors.push(`${at}: ${show(v.length > 80 ? `${v.slice(0, 80)}…` : v)} does not match ${schema.pattern}`);
    if (schema.format && FORMATS[schema.format] && !FORMATS[schema.format](v)) errors.push(`${at}: ${show(v)} is not a valid ${schema.format}`);
  }
  if (typeof v === 'number') {
    if (schema.minimum != null && v < schema.minimum) errors.push(`${at}: should be at least ${schema.minimum}`);
    if (schema.maximum != null && v > schema.maximum) errors.push(`${at}: should be at most ${schema.maximum}`);
  }
  if (Array.isArray(v)) {
    if (schema.minItems != null && v.length < schema.minItems) errors.push(`${at}: should have at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`);
    if (schema.maxItems != null && v.length > schema.maxItems) errors.push(`${at}: should have at most ${schema.maxItems} items`);
    const prefix = schema.prefixItems || [];
    v.forEach((item, i) => {
      if (i < prefix.length) check(prefix[i], item, child(at, i), root, errors);
      else if (schema.items !== undefined) check(schema.items, item, child(at, i), root, errors);
    });
  }
  if (isObject(v)) {
    for (const k of schema.required || []) if (!(k in v)) errors.push(`${child(at, k)}: is required`);
    const props = schema.properties || {};
    for (const [k, value] of Object.entries(v)) {
      if (k in props) check(props[k], value, child(at, k), root, errors);
      else if (schema.additionalProperties === false) errors.push(`${child(at, k)}: is not an allowed field`);
      else if (isObject(schema.additionalProperties)) check(schema.additionalProperties, value, child(at, k), root, errors);
    }
  }
  for (const s of schema.allOf || []) check(s, v, at, root, errors);
  if (schema.anyOf) {
    const tries = schema.anyOf.map((s) => { const e = []; check(s, v, at, root, e); return e; });
    if (!tries.some((e) => !e.length)) errors.push(...tries.flat().slice(0, 1).map((e) => `${e} (no alternative matched)`));
  }
  if (schema.if !== undefined) {
    const e = [];
    check(schema.if, v, at, root, e);
    if (!e.length) check(schema.then, v, at, root, errors); else check(schema.else, v, at, root, errors);
  }
}

// validate('manifest' | 'ack' | 'metrics' | schemaObject, value) -> { valid, errors: ['targets[0].media[1].sha256: ...'] }
export function validate(schemaName, obj) {
  const schema = typeof schemaName === 'string' ? loadSchema(schemaName) : schemaName;
  const errors = [];
  check(schema, obj, '(root)', schema, errors);
  return { valid: errors.length === 0, errors };
}

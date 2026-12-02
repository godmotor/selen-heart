export const NATIVE_OPERATOR_IDS = Object.freeze([
  'alike', 'same', 'amount', 'order', 'together_replace', 'relate', 'space', 'good',
]);

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function identityKey(value, key) {
  if (key !== undefined && key !== null && value !== null && typeof value === 'object') {
    return value[key];
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'id' in value) {
    return value.id;
  }
  return value;
}

export function same(a, b, key = null) {
  if (a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return Object.is(a, b);
  if (Array.isArray(a) || Array.isArray(b)) return a === b;
  if (key !== null) {
    if (a !== null && typeof a === 'object') {
      if (!(key in a) || !(key in b) || a[key] == null || b[key] == null) return false;
    }
    return Object.is(identityKey(a, key), identityKey(b, key));
  }
  if ('id' in a || 'id' in b) {
    return 'id' in a && 'id' in b && Object.is(a.id, b.id);
  }
  return a === b;
}

function codePoints(value) {
  return Array.from(value);
}

function ngrams(value, n) {
  const chars = ['#', ...codePoints(value), '#'];
  const result = new Set();
  if (chars.length < n) return new Set([chars.join('')]);
  for (let i = 0; i <= chars.length - n; i += 1) {
    result.add(chars.slice(i, i + n).join(''));
  }
  return result;
}

function overlapCoefficient(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const value of left) if (right.has(value)) shared += 1;
  return shared / Math.max(left.size, right.size);
}

function valueSet(values) {
  const result = [];
  for (const value of values) {
    if (!result.some((existing) => same(existing, value))) result.push(value);
  }
  return result;
}

export function alike(a, b) {
  if (a === null || b === null) return 0;
  if (isFiniteNumber(a) && isFiniteNumber(b)) {
    const scale = Math.max(Math.abs(a), Math.abs(b), 1e-9);
    return clamp(1 - Math.abs(a - b) / scale, 0, 1);
  }
  if ((Array.isArray(a) || a instanceof Set) && (Array.isArray(b) || b instanceof Set)) {
    const left = valueSet(a);
    const right = valueSet(b);
    if (left.length === 0 || right.length === 0) return 0;
    const shared = left.filter((item) => right.some((other) => same(item, other))).length;
    return shared / Math.max(left.length, right.length);
  }
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    return overlapCoefficient(new Set(Object.keys(a)), new Set(Object.keys(b)));
  }
  const leftText = String(a);
  const rightText = String(b);
  if (leftText === rightText) return 1;
  if (leftText.length === 0 || rightText.length === 0) return 0;
  const shortest = Math.min(codePoints(leftText).length, codePoints(rightText).length);
  const n = shortest < 2 ? 1 : shortest < 5 ? 2 : 3;
  const left = ngrams(leftText, n);
  const right = ngrams(rightText, n);
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

export function amount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') return codePoints(value).length;
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === 'object') return Object.keys(value).length;
  return value === null ? 0 : 1;
}

function timestampOf(value) {
  if (value === null || typeof value !== 'object') return null;
  for (const key of ['at', 't', 'time']) {
    if (isFiniteNumber(value[key])) return value[key];
  }
  return null;
}

export function order(a, b) {
  const at = timestampOf(a);
  const bt = timestampOf(b);
  if (at === null || bt === null) return null;
  if (at === bt) return 0;
  return at < bt ? -1 : 1;
}

export function together(sequence, a, b) {
  if (!Array.isArray(sequence)) return 0;
  let countA = 0;
  let countB = 0;
  for (const item of sequence) {
    if (same(item, a)) countA += 1;
    if (same(item, b)) countB += 1;
  }
  return countA * countB;
}

export function replace(sequence, from, to, { key = null } = {}) {
  if (!Array.isArray(sequence)) return [];
  return sequence.map((item) => same(item, from, key) ? to : item);
}

export function relate(a, b, kind = 'near', w = 1) {
  if (typeof kind !== 'string' || kind.length === 0) throw new TypeError('kind must be a non-empty string');
  if (!isFiniteNumber(w)) throw new TypeError('w must be finite');
  return { a, b, kind, w };
}

function coordinates(value) {
  if (isFiniteNumber(value)) return [value];
  if (Array.isArray(value) && value.every(isFiniteNumber)) return value;
  throw new TypeError('coordinates must be finite numbers');
}

export function space(a, b, { dims = null } = {}) {
  const left = coordinates(a);
  const right = coordinates(b);
  const dimension = dims ?? left.length;
  if (!Number.isInteger(dimension) || dimension < 1) throw new RangeError('dims must be a positive integer');
  if (left.length !== dimension || right.length !== dimension) {
    throw new RangeError('coordinate dimension mismatch');
  }
  const delta = left.map((value, index) => right[index] - value);
  const dist = Math.sqrt(delta.reduce((sum, value) => sum + value * value, 0));
  const result = { dist, near: 1 / (1 + dist) };
  if (dimension === 1) result.dir = delta[0] === 0 ? 'same' : delta[0] > 0 ? 'left' : 'right';
  return result;
}

export function good(value) {
  if (isFiniteNumber(value)) return clamp(value, -1, 1);
  if (value !== null && typeof value === 'object' && isFiniteNumber(value.pos) && isFiniteNumber(value.neg)) {
    if (value.pos < 0 || value.neg < 0) throw new RangeError('pos and neg counts must be non-negative');
    const total = value.pos + value.neg;
    return total === 0 ? null : (value.pos - value.neg) / total;
  }
  return null;
}

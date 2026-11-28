import { createHash } from 'node:crypto';

export const VERSION = 'selen-heart/0.2';
export const id = x => typeof x === 'string' && x.length > 0 && x.trim() === x && !/[\u0000-\u001f\u007f]/u.test(x);
export const ms = x => Number.isSafeInteger(x) && x >= 0;
export const unit = x => Number.isFinite(x) && x >= 0 && x <= 1;
export const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const refs = x => Array.isArray(x) && x.length > 0 && x.every(id);
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const own = (object, key) => object != null && Object.hasOwn(object, key);

const SCOPE = ['profile_id', 'account_id', 'conversation_id', 'workspace_id'];
export function scopeKey(scope) {
  if (scope == null || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.keys(scope).some(k => !SCOPE.includes(k)) ||
      !SCOPE.slice(0, 3).every(k => own(scope, k) && id(scope[k])) ||
      (own(scope, 'workspace_id') && !id(scope.workspace_id))) return null;
  return JSON.stringify(SCOPE.map(k => scope[k] ?? null));
}
export const sameScope = (a, b) => scopeKey(a) !== null && scopeKey(a) === scopeKey(b);

// Hash and compare versioned JSON data independent of object key insertion order.
export function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('Expected JSON data');
  }
  return `{${Object.keys(value).sort(cmp).map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
export const digest = value => sha256(canonical(value));
export const unique = values => [...new Set(values)];
export const keyed = (rows, key) => new Map(rows.map(row => [row[key], row]));
export const positiveFinite = x => Number.isFinite(x) && x > 0;
export const halfOpen = (at, start, end) => ms(at) && ms(start) && at >= start && (end === null || ms(end) && at < end);

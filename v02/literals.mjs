import { id, sha256 } from './contracts.mjs';

const HAN_DIGITS = '零一二三四五六七八九';
export const ORDINAL_PATTERN = '[1-9][0-9]*|[一二两三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?';
export function ordinal(text) {
  if (/^[1-9][0-9]*$/u.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (text === '两') return 2;
  if (text.length === 1 && HAN_DIGITS.indexOf(text) > 0) return HAN_DIGITS.indexOf(text);
  const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(text);
  return match ? (match[1] ? HAN_DIGITS.indexOf(match[1]) : 1) * 10 + (match[2] ? HAN_DIGITS.indexOf(match[2]) : 0) : null;
}

export function original(event) {
  const text = event?.payload?.text;
  if (!id(event?.event_id) || !id(event?.content_ref) || typeof text !== 'string' || !text.isWellFormed() || !text.trim()) return null;
  const raw_sha256 = sha256(text);
  if (event.payload.raw_sha256 != null && event.payload.raw_sha256 !== raw_sha256) return null;
  return { text, raw_ref: event.content_ref, raw_sha256 };
}

export function span(event, raw, start, end) {
  return { event_id: event.event_id, raw_ref: raw.raw_ref, raw_sha256: raw.raw_sha256,
    start_byte: Buffer.byteLength(raw.text.slice(0, start)), end_byte: Buffer.byteLength(raw.text.slice(0, end)) };
}

const PATH = '[\\p{L}\\p{N}._@/\\-]+';
const SINGLE = new RegExp(`^读[ \\t]+(?<path>${PATH})[ \\t]*的第[ \\t]*(?<start>${ORDINAL_PATTERN})[ \\t]*行[。]?$`, 'du');
const SCAN = new RegExp(`^扫一眼[ \\t]+(?<path>${PATH})[。]?$`, 'du');
export const safeRelativePath = p => typeof p === 'string' && p.length <= 1024 &&
  new RegExp(`^(?:${PATH})$`, 'u').test(p) && p.split('/').every(s => s && s !== '.' && s !== '..');

// Capability syntax is separate from the notion of a semantic node. The
// authorized host must still resolve and check the real workspace resource.
export function bindReadLines(event, registryVersion) {
  const raw = original(event);
  if (!raw || !id(registryVersion) || !id(event.turn_id) || !id(event.actor_id) || event.trust !== 'user' ||
      event.payload.address !== 'direct' || event.payload.final === false || !id(event.scope?.workspace_id)) return null;
  const match = SINGLE.exec(raw.text) ?? SCAN.exec(raw.text);
  if (!match || match[0] !== raw.text || !safeRelativePath(match.groups.path)) return null;
  const single = match.groups.start != null;
  const start = single ? ordinal(match.groups.start) : 1;
  if (start === null) return null;
  const take = key => span(event, raw, ...match.indices.groups[key]);
  return {
    capability: 'read_lines@1', registry_version: registryVersion, event_id: event.event_id, turn_id: event.turn_id,
    principal_id: event.actor_id, scope: { ...event.scope }, grammar_id: single ? 'read_single_line@1' : 'read_first_five@1',
    args: {
      path: { value: match.groups.path, literal_ref: take('path') },
      start: { value: start, literal_ref: single ? take('start') : null },
      count: { value: single ? 1 : 5, literal_ref: null },
    },
  };
}

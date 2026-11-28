import { canonical, digest, id, sameScope } from './contracts.mjs';
import { bindReadLines } from './literals.mjs';

const FIELDS = Object.freeze([
  Object.freeze({ key: 'path', type: 'relative_path' }),
  Object.freeze({ key: 'start', type: 'positive_integer' }),
  Object.freeze({ key: 'count', type: 'integer', min: 1, max: 20 }),
]);
export const READ_LINES = Object.freeze({ capability: 'read_lines@1', name: 'read_lines', args: FIELDS });

export function supportsReadLines(registry) {
  if (!id(registry?.version) || !Array.isArray(registry.capabilities)) return false;
  const matches = registry.capabilities.filter(x => x?.capability === READ_LINES.capability);
  return matches.length === 1 && canonical(matches[0]) === canonical(READ_LINES);
}

export function encodeFc({ binding, event, registry, approval } = {}) {
  const rejected = reason => ({ status: 'rejected', reason, call: null });
  try {
    if (!supportsReadLines(registry)) return rejected('unsupported_capability_schema');
    if (approval?.status !== 'approved' || approval.turn_id !== binding?.turn_id ||
        approval.registry_version !== registry.version || !sameScope(approval.scope, binding?.scope) ||
        !sameScope(event?.scope, binding?.scope) || approval.binding_digest !== digest(binding)) return rejected('binding_not_approved');
    const canonicalBinding = bindReadLines(event, registry.version);
    if (canonicalBinding === null || canonical(canonicalBinding) !== canonical(binding)) return rejected('literal_binding_mismatch');
    const args = Object.fromEntries(FIELDS.map(({ key }) => [key, canonicalBinding.args[key].value]));
    const bytes = JSON.stringify({ name: READ_LINES.name, args });
    return { status: 'encoded', reason: null, call: {
      turn_id: binding.turn_id, scope: { ...binding.scope }, capability: READ_LINES.capability,
      tool_registry_version: registry.version, name: READ_LINES.name, args, bytes,
    } };
  } catch (err) {
    if (err instanceof TypeError) return rejected('invalid_binding_data');
    throw err;
  }
}

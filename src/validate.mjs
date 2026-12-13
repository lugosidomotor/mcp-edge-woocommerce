/**
 * Server-side validation of MCP tool arguments against the (small) JSON Schema subset the tools use:
 * object with typed properties, `additionalProperties: false`, string enum / maxLength, integer
 * minimum / maximum, boolean, arrays of those (minItems / maxItems), and plain objects (whose content
 * the tool checks itself, e.g. UCP requests).
 *
 * Clients usually validate against `inputSchema`, but nothing forces them to, so every call is checked
 * again here. Common model habits are tolerated where the meaning is unambiguous: integers and booleans
 * sent as strings ("10", "true"), numbers sent for string fields (category 42). Everything else is
 * rejected with a message that names the argument and the allowed range.
 */

const show = (value) => {
  const text = typeof value === 'string' ? `"${value}"` : JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

function describeRange(min, max) {
  if (min !== undefined && max !== undefined) {
    return `between ${min} and ${max}`;
  }
  return min !== undefined ? `at least ${min}` : `at most ${max}`;
}

function checkValue(key, spec, raw) {
  switch (spec.type) {
    case 'string': {
      if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) {
        return { error: `${key} must be a string (got ${show(raw)})` };
      }
      const value = String(raw).trim();
      if (spec.enum && !spec.enum.includes(value)) {
        return { error: `${key} must be one of: ${spec.enum.join(', ')} (got ${show(raw)})` };
      }
      if (spec.maxLength !== undefined && value.length > spec.maxLength) {
        return { error: `${key} must be at most ${spec.maxLength} characters long` };
      }
      return { value };
    }
    case 'integer': {
      let n = NaN;
      if (typeof raw === 'number') {
        n = raw;
      } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
        n = Number(raw.trim());
      }
      if (!Number.isSafeInteger(n)) {
        return { error: `${key} must be an integer (got ${show(raw)})` };
      }
      const { minimum: min, maximum: max } = spec;
      if ((min !== undefined && n < min) || (max !== undefined && n > max)) {
        return { error: `${key} must be ${describeRange(min, max)} (got ${n})` };
      }
      return { value: n };
    }
    case 'number': {
      let n = NaN;
      if (typeof raw === 'number') {
        n = raw;
      } else if (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim())) {
        n = Number(raw.trim());
      }
      if (!Number.isFinite(n)) {
        return { error: `${key} must be a number (got ${show(raw)})` };
      }
      const { minimum: min, maximum: max } = spec;
      if ((min !== undefined && n < min) || (max !== undefined && n > max)) {
        return { error: `${key} must be ${describeRange(min, max)} (got ${n})` };
      }
      return { value: n };
    }
    case 'boolean': {
      if (typeof raw === 'boolean') {
        return { value: raw };
      }
      if (raw === 'true' || raw === 'false') {
        return { value: raw === 'true' };
      }
      return { error: `${key} must be true or false (got ${show(raw)})` };
    }
    case 'array': {
      const itemSpec = spec.items ?? { type: 'string' };
      // Models sometimes send "1,2,3" or a single value for a list.
      let list = raw;
      if (typeof raw === 'string' && itemSpec.type !== 'object') {
        list = raw.split(',').map((s) => s.trim()).filter(Boolean);
      } else if (!Array.isArray(raw)) {
        list = [raw];
      }
      if (spec.minItems !== undefined && list.length < spec.minItems) {
        return { error: `${key} must have at least ${spec.minItems} item(s)` };
      }
      if (spec.maxItems !== undefined && list.length > spec.maxItems) {
        return { error: `${key} must have at most ${spec.maxItems} items (got ${list.length})` };
      }
      const value = [];
      for (const [i, item] of list.entries()) {
        const checked = checkValue(`${key}[${i}]`, itemSpec, item);
        if (checked.error) {
          return checked;
        }
        value.push(checked.value);
      }
      return { value };
    }
    case 'object': {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: `${key} must be a JSON object (got ${show(raw)})` };
      }
      return { value: raw };
    }
    default:
      return { error: `${key} uses an unsupported schema type` };
  }
}

/**
 * @returns {{ok: true, value: object} | {ok: false, errors: string[]}}
 */
export function validateArgs(schema, args) {
  if (args === undefined || args === null) {
    args = {};
  }
  if (typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, errors: ['arguments must be a JSON object'] };
  }
  const properties = schema.properties || {};
  const allowed = Object.keys(properties);
  const errors = [];
  const value = {};
  for (const [key, raw] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) {
      if (schema.additionalProperties === false) {
        errors.push(`unknown argument "${key}" (allowed: ${allowed.join(', ') || 'none'})`);
      }
      continue;
    }
    if (raw === undefined || raw === null) {
      continue; // null is treated as "not given"
    }
    const result = checkValue(key, properties[key], raw);
    if (result.error) {
      errors.push(result.error);
    } else {
      value[key] = result.value;
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

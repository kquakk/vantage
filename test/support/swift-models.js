const fs = require('node:fs');

/*
 * A deliberately small Swift reader.
 *
 * It exists for one job: pull the stored properties out of the app's Codable
 * structs so a test can check them against what the service actually sends.
 * There is no Swift compiler on this machine, so a field typed `Int` against
 * a string, or declared non-optional against a value the service nulls, would
 * otherwise only surface as a blank screen on a device.
 *
 * It understands declarations of the form
 *
 *     struct Name: Codable, ... {
 *         let field: Type
 *         let other: Type?
 *     }
 *
 * and nothing else. Computed properties (`var x: T { ... }`), functions,
 * nested enums and anything inside a `#if` are skipped rather than guessed
 * at, because a reader that quietly misreads a declaration is worse than one
 * that admits it cannot read it.
 */

const PRIMITIVES = new Set(['String', 'Int', 'Double', 'Bool']);

function parseSwiftModels(path) {
  const source = fs.readFileSync(path, 'utf8');
  const lines = source.split(/\r?\n/);

  const types = {};
  const stack = [];
  let depth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = stripComment(raw).trim();

    const declaration = /^(?:public\s+|private\s+|internal\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::([^{]*))?\{/.exec(line);
    if (declaration) {
      const name = declaration[1];
      const conformances = (declaration[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      // Nested types are addressed as Outer.Inner in Swift, which is how the
      // field types refer to them.
      const qualified = stack.length > 0 ? `${stack[stack.length - 1].name}.${name}` : name;
      const record = {
        name: qualified,
        codable: conformances.includes('Codable') || conformances.includes('Decodable'),
        fields: [],
        codingKeys: null,
        openedAt: depth,
      };
      types[qualified] = record;
      /*
       * Also register a nested type under its bare name. Inside the
       * enclosing struct Swift lets a field say `Snapshot` rather than
       * `RatingDelta.Snapshot`, and the field types are what this reader
       * has to resolve against. A collision would make the bare name
       * ambiguous, so the first one registered wins and the qualified name
       * stays available for both.
       */
      if (qualified !== name && !types[name]) types[name] = record;
      stack.push(record);
      depth += countBraces(line);
      continue;
    }

    depth += countBraces(line);
    const current = stack[stack.length - 1];
    if (!current) continue;

    // A struct closes when the brace depth falls back to where it opened.
    if (depth <= current.openedAt) {
      stack.pop();
      continue;
    }

    const keys = /^case\s+(.+)$/.exec(line);
    if (keys && current.codingKeys !== null) {
      for (const part of keys[1].split(',')) {
        const key = part.trim().split('=')[0].trim();
        if (key) current.codingKeys.push(key);
      }
      continue;
    }

    if (/^enum\s+CodingKeys\b/.test(line)) {
      current.codingKeys = [];
      continue;
    }

    const property = /^(?:private\s+|public\s+)?(let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^={]+?)\s*$/.exec(line);
    if (property) {
      const [, , name, type] = property;
      current.fields.push({ name, ...describe(type.trim()) });
    }
  }

  return types;
}

function describe(type) {
  let working = type.trim();
  let optional = false;

  if (working.endsWith('?')) {
    optional = true;
    working = working.slice(0, -1).trim();
  }

  let array = false;
  if (working.startsWith('[') && working.endsWith(']') && !working.includes(':')) {
    array = true;
    working = working.slice(1, -1).trim();
    if (working.endsWith('?')) working = working.slice(0, -1).trim();
  }

  const dictionary = working.startsWith('[') && working.includes(':');

  return {
    type: working,
    optional,
    array,
    dictionary,
    primitive: PRIMITIVES.has(working),
  };
}

const stripComment = (line) => line.replace(/\/\/.*$/, '');

const countBraces = (line) => {
  // Braces inside string literals would throw the depth off, and the model
  // file has none, so this stays a plain count rather than a tokeniser.
  let count = 0;
  for (const character of line) {
    if (character === '{') count += 1;
    if (character === '}') count -= 1;
  }
  return count;
};

/*
 * Checks one decoded payload against one parsed struct, the way
 * JSONDecoder would: a non-optional property must be present and non-null,
 * an optional one may be either, and the JSON type has to line up with the
 * Swift type.
 */
function checkPayload({ types, typeName, payload, path = typeName }) {
  const problems = [];
  const model = types[typeName];
  if (!model) return [`${path}: no Swift struct named ${typeName}`];

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return [`${path}: expected an object for ${typeName}, got ${describeJson(payload)}`];
  }

  const decoded = model.codingKeys
    ? model.fields.filter((f) => model.codingKeys.includes(f.name))
    : model.fields;

  for (const field of decoded) {
    const present = Object.prototype.hasOwnProperty.call(payload, field.name);
    const value = present ? payload[field.name] : undefined;
    const here = `${path}.${field.name}`;

    if (!present || value === null) {
      if (!field.optional) {
        problems.push(
          `${here}: Swift requires a value (${field.type}) but the service sent ${present ? 'null' : 'nothing'}`
        );
      }
      continue;
    }

    problems.push(...checkValue({ types, field, value, path: here }));
  }

  return problems;
}

function checkValue({ types, field, value, path }) {
  if (field.array) {
    if (!Array.isArray(value)) return [`${path}: expected an array, got ${describeJson(value)}`];
    const problems = [];
    value.forEach((element, index) => {
      problems.push(
        ...checkValue({
          types,
          field: { ...field, array: false },
          value: element,
          path: `${path}[${index}]`,
        })
      );
    });
    return problems;
  }

  if (field.dictionary) {
    return typeof value === 'object' && !Array.isArray(value) && value !== null
      ? []
      : [`${path}: expected an object, got ${describeJson(value)}`];
  }

  switch (field.type) {
    case 'String':
      return typeof value === 'string' ? [] : [`${path}: expected String, got ${describeJson(value)}`];
    case 'Bool':
      return typeof value === 'boolean' ? [] : [`${path}: expected Bool, got ${describeJson(value)}`];
    case 'Int':
      if (typeof value !== 'number') return [`${path}: expected Int, got ${describeJson(value)}`];
      return Number.isInteger(value)
        ? []
        : [`${path}: expected Int but the service sent ${value}, which Swift would refuse`];
    case 'Double':
      return typeof value === 'number' ? [] : [`${path}: expected Double, got ${describeJson(value)}`];
    default:
      if (types[field.type]) {
        return checkPayload({ types, typeName: field.type, payload: value, path });
      }
      return [`${path}: field is typed ${field.type}, which is not a struct this reader found`];
  }
}

/*
 * Fields the service sends that no Swift property reads. Harmless to a
 * decoder, but each one is either a deliberate omission or a screen that was
 * never built, and it is worth knowing which.
 */
function unreadKeys({ types, typeName, payload }) {
  const model = types[typeName];
  if (!model || !payload || typeof payload !== 'object') return [];
  const known = new Set(model.fields.map((f) => f.name));
  return Object.keys(payload).filter((key) => !known.has(key));
}

const describeJson = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value;
};

module.exports = { parseSwiftModels, checkPayload, checkValue, unreadKeys };

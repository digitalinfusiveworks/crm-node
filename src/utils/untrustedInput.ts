/**
 * Guards for objects that arrive from outside the system (request bodies,
 * public form submissions) before they are stored or merged by Mongoose.
 *
 * Why: mongoose < 9.11.4 copied keys onto objects without checking whether a
 * key was the object's own property or inherited from Object.prototype
 * (CVE-2026-125117). A key such as "toString" or "meta.toString.call" could
 * overwrite shared built-ins and break every query in the process. 9.11.4
 * fixes mongoose itself; this is the second layer, so a hostile key never
 * reaches the driver in the first place.
 */

/** Every name that exists on Object.prototype (constructor, toString, __proto__, ...) plus "prototype". */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  'prototype',
]);

export interface UnsafeKeyOptions {
  /** Deepest nesting allowed. Default 32. */
  maxDepth?: number;
  /** Most keys/array items inspected. Default 100000. */
  maxNodes?: number;
  /** Flag Object.prototype member names and "prototype". Default true. */
  prototypeKeys?: boolean;
  /** Flag keys containing "." (read by mongoose as nested paths). Default true. */
  dottedKeys?: boolean;
  /**
   * Flag keys starting with "$" (MongoDB query/update operators such as $ne, $gt,
   * $where). Default false, because the strict default above is meant for stored
   * form data; request-wide guards switch this on. See middleware/blockMongoOperators.
   */
  operatorKeys?: boolean;
  /** Extra exact key names to flag. */
  bannedKeys?: readonly string[];
}

export interface UnsafeKeyFinding {
  /** Dotted path to the offending key, e.g. "data.toString". */
  path: string;
  reason: 'prototype-key' | 'dotted-key' | 'operator-key' | 'banned-key' | 'too-deep' | 'too-large';
}

/** True for names that live on Object.prototype (or "prototype"). */
export function isPrototypeKey(key: string): boolean {
  return PROTOTYPE_KEYS.has(key);
}

function isWalkable(value: unknown): value is Record<string, unknown> | unknown[] {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Walks plain objects/arrays (iteratively, so a deeply nested payload cannot
 * overflow the stack) and returns the first unsafe key it meets, or null.
 *
 * Unsafe (each rule can be switched via options): a key named like an
 * Object.prototype member, a key containing "." (Mongoose reads it as a nested
 * path), a "$"-prefixed operator key, any explicitly banned key, a payload nested
 * deeper than maxDepth, or one with more than maxNodes entries.
 */
export function findUnsafeKey(input: unknown, options: UnsafeKeyOptions = {}): UnsafeKeyFinding | null {
  const maxDepth = options.maxDepth ?? 32;
  const maxNodes = options.maxNodes ?? 100_000;
  const checkPrototype = options.prototypeKeys ?? true;
  const checkDotted = options.dottedKeys ?? true;
  const checkOperators = options.operatorKeys ?? false;
  const banned = options.bannedKeys?.length ? new Set(options.bannedKeys) : null;
  if (!isWalkable(input)) return null;

  const stack: Array<{ value: Record<string, unknown> | unknown[]; path: string; depth: number }> = [
    { value: input, path: '', depth: 0 },
  ];
  let seen = 0;

  while (stack.length) {
    const { value, path, depth } = stack.pop()!;
    if (depth > maxDepth) return { path, reason: 'too-deep' };

    const entries: Array<[string, unknown]> = Array.isArray(value)
      ? value.map((v, i): [string, unknown] => [String(i), v])
      : Object.keys(value).map((k): [string, unknown] => [k, (value as Record<string, unknown>)[k]]);

    for (const [key, child] of entries) {
      if (++seen > maxNodes) return { path, reason: 'too-large' };
      const childPath = path ? `${path}.${key}` : key;
      if (!Array.isArray(value)) {
        if (checkPrototype && isPrototypeKey(key)) return { path: childPath, reason: 'prototype-key' };
        if (checkOperators && key.startsWith('$')) return { path: childPath, reason: 'operator-key' };
        if (banned && banned.has(key)) return { path: childPath, reason: 'banned-key' };
        if (checkDotted && key.includes('.')) return { path: childPath, reason: 'dotted-key' };
      }
      if (isWalkable(child)) stack.push({ value: child, path: childPath, depth: depth + 1 });
    }
  }
  return null;
}

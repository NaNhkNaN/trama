/**
 * Recursively check that a value is strictly JSON-serializable.
 * Throws TypeError with the path to the offending value.
 */
export function assertSerializable(value: unknown, path: string): void {
  // The objects on the way down to the value being checked. An ancestor chain
  // rather than a set of everything seen, so that a structure that is shared
  // but not circular — { a: shared, b: shared } — passes.
  const ancestors = new Set<unknown>();

  const check = (value: unknown, path: string): void => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError(`${path} is not JSON-serializable (${value})`);
      return;
    }
    if (typeof value !== "object") {
      throw new TypeError(`${path} is not JSON-serializable (${typeof value})`);
    }
    if (ancestors.has(value)) {
      throw new TypeError(`${path} contains a circular reference`);
    }
    ancestors.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) check(value[i], `${path}[${i}]`);
    } else {
      if (!isPlainObject(value)) {
        const name = (value as object).constructor?.name ?? "unknown";
        throw new TypeError(`${path} is not a plain object (${name})`);
      }
      for (const [k, v] of Object.entries(value)) check(v, `${path}.${k}`);
    }
    ancestors.delete(value);
  };
  check(value, path);
}

/** What a parsed JSON value is, for saying what was found where an object was expected. */
export const describeJson = (value: unknown): string =>
  Array.isArray(value) ? "an array" : value === null ? "null" : typeof value;

export const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a value is a plain object (created by `{}` or `Object.create(null)`). */
export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isJsonObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** JSON text with object keys in deterministic code-unit order, so equal values produce identical text. */
export const canonicalJson = (value: unknown): string | undefined =>
  JSON.stringify(value, (_key, held) => (
    isJsonObject(held)
      ? Object.fromEntries(Object.entries(held).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : held
  ));

/**
 * Log data as a log line will hold it: what JSON makes of it — or, where JSON
 * can make nothing of it (a circular reference, a BigInt), a note that says
 * so. A log call does not fail over what it was handed.
 */
export function toLogData(data: unknown): unknown {
  try {
    const text = JSON.stringify(data);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    let described: string;
    // An object with no prototype cannot even be turned into text.
    try { described = String(data); } catch { described = Object.prototype.toString.call(data); }
    return { __trama_unserializable: described };
  }
}

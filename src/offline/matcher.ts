/**
 * Evaluates MongoDB filters and updates against cached documents.
 *
 * Covers the operators apps use most. `canMatchLocally` tells the cache
 * whether a filter can be answered offline; filters it cannot answer are
 * served from their last server result instead.
 */

type Doc = Record<string, unknown>;

const FIELD_OPS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists']);
const LOGICAL_OPS = new Set(['$and', '$or', '$nor']);

function isPlainObject(v: unknown): v is Doc {
    return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array);
}

/** Read a dotted path; arrays along the path fan out. */
function getPath(doc: unknown, path: string): unknown[] {
    let current: unknown[] = [doc];
    for (const part of path.split('.')) {
        const next: unknown[] = [];
        for (const v of current) {
            if (Array.isArray(v)) {
                const idx = Number(part);
                if (Number.isInteger(idx) && String(idx) === part) {
                    if (idx < v.length) next.push(v[idx]);
                } else {
                    for (const item of v) if (isPlainObject(item) && part in item) next.push(item[part]);
                }
            } else if (isPlainObject(v) && part in v) {
                next.push(v[part]);
            }
        }
        current = next;
    }
    return current;
}

function comparable(v: unknown): unknown {
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'bigint') return Number(v);
    return v;
}

export function valuesEqual(a: unknown, b: unknown): boolean {
    a = comparable(a);
    b = comparable(b);
    if (a === b) return true;
    if (a instanceof Uint8Array && b instanceof Uint8Array) {
        return a.length === b.length && a.every((x, i) => x === b[i]);
    }
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((x, i) => valuesEqual(x, b[i]));
    }
    if (isPlainObject(a) && isPlainObject(b)) {
        const ka = Object.keys(a);
        const kb = Object.keys(b);
        return ka.length === kb.length && ka.every((k, i) => k === kb[i] && valuesEqual(a[k], b[k]));
    }
    return false;
}

/** Order used by $gt/$lt and sorting; values of different kinds don't compare. */
export function compareValues(a: unknown, b: unknown): number | undefined {
    a = comparable(a);
    b = comparable(b);
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
    if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
    return undefined;
}

/** A value at a path matches `expected` directly or through an array element. */
function anyMatches(values: unknown[], test: (v: unknown) => boolean): boolean {
    for (const v of values) {
        if (test(v)) return true;
        if (Array.isArray(v) && v.some(test)) return true;
    }
    return false;
}

function matchField(doc: Doc, path: string, cond: unknown): boolean {
    const values = getPath(doc, path);
    const isOperatorObject = isPlainObject(cond) && Object.keys(cond).length > 0 && Object.keys(cond).every((k) => k.startsWith('$'));
    if (!isOperatorObject) {
        if (cond === null) return values.length === 0 || anyMatches(values, (v) => v === null);
        return anyMatches(values, (v) => valuesEqual(v, cond));
    }
    for (const [op, arg] of Object.entries(cond as Doc)) {
        switch (op) {
            case '$eq':
                if (!matchField(doc, path, arg === null ? null : { $__eq: arg })) return false;
                break;
            case '$__eq':
                if (!anyMatches(values, (v) => valuesEqual(v, arg))) return false;
                break;
            case '$ne':
                if (matchField(doc, path, { $eq: arg })) return false;
                break;
            case '$gt':
            case '$gte':
            case '$lt':
            case '$lte':
                if (!anyMatches(values, (v) => {
                    const c = compareValues(v, arg);
                    if (c === undefined) return false;
                    return op === '$gt' ? c > 0 : op === '$gte' ? c >= 0 : op === '$lt' ? c < 0 : c <= 0;
                })) return false;
                break;
            case '$in':
                if (!Array.isArray(arg) || !arg.some((x) => matchField(doc, path, { $eq: x }))) return false;
                break;
            case '$nin':
                if (!Array.isArray(arg) || arg.some((x) => matchField(doc, path, { $eq: x }))) return false;
                break;
            case '$exists':
                if ((values.length > 0) !== Boolean(arg)) return false;
                break;
            default:
                throw new Error(`unsupported operator ${op}`);
        }
    }
    return true;
}

/** Whether `doc` matches `filter`. Throws on operators it cannot evaluate. */
export function matches(doc: Doc, filter: Doc | undefined): boolean {
    if (!filter) return true;
    for (const [key, cond] of Object.entries(filter)) {
        if (key === '$and' || key === '$or' || key === '$nor') {
            const parts = cond as Doc[];
            const results = parts.map((p) => matches(doc, p));
            if (key === '$and' && !results.every(Boolean)) return false;
            if (key === '$or' && !results.some(Boolean)) return false;
            if (key === '$nor' && results.some(Boolean)) return false;
        } else if (key.startsWith('$')) {
            throw new Error(`unsupported operator ${key}`);
        } else if (!matchField(doc, key, cond)) {
            return false;
        }
    }
    return true;
}

function hasRegExp(v: unknown): boolean {
    if (v instanceof RegExp) return true;
    if (Array.isArray(v)) return v.some(hasRegExp);
    if (isPlainObject(v)) return Object.values(v).some(hasRegExp);
    return false;
}

/** Whether every operator in `filter` is one `matches` understands. */
export function canMatchLocally(filter: unknown): boolean {
    if (filter === undefined) return true;
    if (!isPlainObject(filter)) return false;
    for (const [key, cond] of Object.entries(filter)) {
        // Regex filters are left to the server (the cache keeps its result).
        if (hasRegExp(cond)) return false;
        if (LOGICAL_OPS.has(key)) {
            if (!Array.isArray(cond) || !cond.every(canMatchLocally)) return false;
        } else if (key.startsWith('$')) {
            return false;
        } else if (isPlainObject(cond) && Object.keys(cond).some((k) => k.startsWith('$'))) {
            if (!Object.keys(cond).every((k) => FIELD_OPS.has(k))) return false;
        }
    }
    return true;
}

/** Sort documents by a `{ field: 1 | -1 }` spec. */
export function sortDocs<D extends Doc>(docs: D[], sort: Record<string, 1 | -1 | 'asc' | 'desc'> | undefined): D[] {
    if (!sort || Object.keys(sort).length === 0) return docs;
    const keys = Object.entries(sort).map(([f, d]) => [f, d === -1 || d === 'desc' ? -1 : 1] as const);
    return [...docs].sort((a, b) => {
        for (const [field, dir] of keys) {
            const av = getPath(a, field)[0];
            const bv = getPath(b, field)[0];
            if (av === undefined && bv === undefined) continue;
            if (av === undefined) return -dir;
            if (bv === undefined) return dir;
            const c = compareValues(av, bv) ?? 0;
            if (c !== 0) return c * dir;
        }
        return 0;
    });
}

function setPath(doc: Doc, path: string, value: unknown): void {
    const parts = path.split('.');
    let target: Doc = doc;
    for (const part of parts.slice(0, -1)) {
        if (!isPlainObject(target[part])) target[part] = {};
        target = target[part] as Doc;
    }
    target[parts[parts.length - 1]] = value;
}

function unsetPath(doc: Doc, path: string): void {
    const parts = path.split('.');
    let target: unknown = doc;
    for (const part of parts.slice(0, -1)) {
        if (!isPlainObject(target)) return;
        target = target[part];
    }
    if (isPlainObject(target)) delete target[parts[parts.length - 1]];
}

/**
 * Apply an update to a copy of `doc`. Supports $set, $unset, $inc, $mul,
 * $min, $max, $push (with $each), $addToSet (with $each), $pull (by value)
 * and $rename. A document without operators replaces the document.
 */
export function applyUpdate(doc: Doc, update: Doc): Doc {
    const out = structuredClone(doc);
    const keys = Object.keys(update);
    if (keys.length > 0 && !keys.some((k) => k.startsWith('$'))) {
        return { ...structuredClone(update), _id: doc._id };
    }
    for (const [op, fields] of Object.entries(update)) {
        for (const [path, arg] of Object.entries(fields as Doc)) {
            const current = getPath(out, path)[0];
            switch (op) {
                case '$set':
                    setPath(out, path, structuredClone(arg));
                    break;
                case '$unset':
                    unsetPath(out, path);
                    break;
                case '$inc':
                    setPath(out, path, (Number(current) || 0) + Number(arg));
                    break;
                case '$mul':
                    setPath(out, path, (Number(current) || 0) * Number(arg));
                    break;
                case '$min':
                    if (current === undefined || (compareValues(arg, current) ?? 0) < 0) setPath(out, path, arg);
                    break;
                case '$max':
                    if (current === undefined || (compareValues(arg, current) ?? 0) > 0) setPath(out, path, arg);
                    break;
                case '$push':
                case '$addToSet': {
                    const list = Array.isArray(current) ? [...current] : [];
                    const items = isPlainObject(arg) && Array.isArray(arg.$each) ? arg.$each : [arg];
                    for (const item of items) {
                        if (op === '$addToSet' && list.some((x) => valuesEqual(x, item))) continue;
                        list.push(structuredClone(item));
                    }
                    setPath(out, path, list);
                    break;
                }
                case '$pull':
                    if (Array.isArray(current)) {
                        setPath(out, path, current.filter((x) => !(isPlainObject(arg) ? matches(x as Doc, arg) : valuesEqual(x, arg))));
                    }
                    break;
                case '$rename':
                    if (current !== undefined) {
                        unsetPath(out, path);
                        setPath(out, String(arg), current);
                    }
                    break;
                default:
                    throw new Error(`unsupported update operator ${op}`);
            }
        }
    }
    return out;
}

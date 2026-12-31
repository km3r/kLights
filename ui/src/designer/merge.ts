/**
 * Putting two people's changes to one document together.
 *
 * Studio and an assistant (or two Studio pages) can be editing the same
 * timeline at the same moment. Each started from the same `base`; the merge
 * keeps what either changed. Rows and clips are matched by their `id`, so one
 * moving a clip and the other adding a hit is no conflict at all. Where both
 * changed the very same value, this page's hand wins -- it is on the mouse --
 * and the place is named, so the page can say so.
 */
type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => typeof v === "object" && v !== null && !Array.isArray(v);
const ids = (v: unknown): v is { id: string }[] =>
  Array.isArray(v) && v.every((x) => isBag(x) && typeof x.id === "string")
  && new Set(v.map((x: { id: string }) => x.id)).size === v.length;

/** The same data, whatever order its keys are in. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (isBag(a) && isBag(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]));
  }
  return false;
}

/** Two lists of things with ids. The order is mine if I changed the order,
 *  else theirs; what only the other has goes after what it follows there. */
function mergeLists(base: { id: string }[], mine: { id: string }[], theirs: { id: string }[],
                    at: string, clashes: string[]): unknown[] {
  const find = (list: { id: string }[], id: string) => list.find((x) => x.id === id);
  const both = (list: { id: string }[], other: { id: string }[]) =>
    list.filter((x) => find(other, x.id)).map((x) => x.id);
  const reordered = !same(both(mine, base), both(base, mine));
  const [lead, rest] = reordered ? [mine, theirs] : [theirs, mine];
  const order = lead.map((x) => x.id);
  rest.forEach((x, i) => {
    if (order.includes(x.id)) return;
    const before = rest.slice(0, i).reverse().find((y) => order.includes(y.id));
    order.splice(before ? order.indexOf(before.id) + 1 : 0, 0, x.id);
  });
  const out: unknown[] = [];
  for (const id of order) {
    const b = find(base, id), m = find(mine, id), t = find(theirs, id);
    if (m && t) { out.push(merge(b, m, t, `${at}${id}`, clashes)); continue; }
    const left = (m ?? t)!;
    // In one list only: new there, or taken out of the other. A thing one
    // side removed and the other changed stays: a change is worth more.
    if (!b) out.push(left);
    else if (!same(left, b)) { out.push(left); clashes.push(`${at}${id}`); }
  }
  return out;
}

function merge(base: unknown, mine: unknown, theirs: unknown, at: string, clashes: string[]): unknown {
  if (same(mine, theirs) || same(theirs, base)) return mine;
  if (same(mine, base)) return theirs;
  if (isBag(mine) && isBag(theirs)) {
    const from = isBag(base) ? base : {};
    const out: Bag = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const v = merge(from[k], mine[k], theirs[k], at ? `${at}.${k}` : k, clashes);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (ids(mine) && ids(theirs) && mine.length + theirs.length > 0) {
    return mergeLists(ids(base) ? base : [], mine, theirs, "", clashes);
  }
  clashes.push(at);
  return mine;
}

/** `mine` and `theirs`, both edits of `base`, as one -- and the places both
 *  changed, where mine was kept. */
export function merge3<T>(base: T, mine: T, theirs: T): { doc: T; clashes: string[] } {
  const clashes: string[] = [];
  const doc = merge(base, mine, theirs, "", clashes) as T;
  return { doc: oneOfEach(doc, mine), clashes };
}

/** A clip I dragged to another lane while they changed it is then in both:
 *  keep it once, in the lane I put it in. */
function oneOfEach<T>(doc: T, mine: T): T {
  type Lanes = { rows?: { id: string; items?: { id: string }[] }[] };
  const rows = isBag(doc) ? (doc as Lanes).rows : undefined;
  if (!ids(rows)) return doc;
  const home = new Map<string, string>();
  for (const r of (mine as Lanes).rows ?? []) for (const i of r.items ?? []) home.set(i.id, r.id);
  const count = new Map<string, number>();
  for (const r of rows) for (const i of r.items ?? []) count.set(i.id, (count.get(i.id) ?? 0) + 1);
  if (![...count.values()].some((n) => n > 1)) return doc;
  return { ...doc, rows: rows.map((r) => !r.items ? r : { ...r, items: r.items.filter((i) =>
    count.get(i.id) === 1 || (home.get(i.id) ?? r.id) === r.id) }) };
}

/** What is unsaved in a form, and the saved version it was started from:
 *  kept together, so a save made meanwhile can be merged rather than undone. */
export interface Unsaved<T> { edit: T; base: T }

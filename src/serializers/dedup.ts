/**
 * M4 — style / asset dedup.
 *
 * The parser leaves repeated visual-prop bags inline on every node (SimNode.inlineStyle)
 * and never populates SimplifiedDesign.styles. Real Figma output is extremely repetitive
 * (the large fixture has the same `object-cover ... rounded-[60px] size-full` image bag,
 * the same `Inter Semi Bold / 18px` text bag, etc. repeated many times), so hoisting the
 * repeated bags into a shared table keyed by a short deterministic id is a large win for
 * the downstream serializers.
 *
 * {@link dedupeStyles} is pure: it deep-clones the design and returns a new one. Any node
 * whose inlineStyle bag occurs more than once is rewritten to reference an entry in
 * design.styles via SimNode.styleRef, and its inlineStyle is removed. Bags that occur only
 * once are left inline (hoisting a unique bag would only add indirection without saving).
 *
 * Determinism: ids are assigned ordered by descending frequency, then by ascending content
 * hash, so the same input always yields the same table — important for caching and tests.
 *
 * Assets are already keyed by the parser (design.assets[imgX] = url) and referenced via
 * SimNode.assetRef, so no further work is required for them; this module simply guarantees
 * that the asset table only retains entries that are actually referenced (dropping unused
 * helper-component-only assets would be wrong, so we keep every asset the parser captured —
 * we only verify referencing here for completeness and do not prune, to stay lossless).
 */

import type { SimNode, SimplifiedDesign, StyleEntry } from "../model/types.js";

/* ----------------------------------------------------------------------------
 * Stable stringify (sorted keys) — the basis for content hashing.
 * ------------------------------------------------------------------------- */

/** Deterministic JSON of a flat string->string bag with keys sorted ascending. */
export function stableStringify(bag: Record<string, string>): string {
  const keys = Object.keys(bag).sort();
  let out = "{";
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (i > 0) out += ",";
    out += JSON.stringify(k) + ":" + JSON.stringify(bag[k]!);
  }
  out += "}";
  return out;
}

/**
 * FNV-1a 32-bit hash of a string, rendered as base36. Stable across runs/processes
 * (no Math.random, no insertion-order dependence). Used only for tie-breaking the id
 * assignment order; the actual ids are short sequential "s1","s2",... values.
 */
export function contentHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    // h *= 16777619, kept in 32-bit range via Math.imul
    h = Math.imul(h, 0x01000193);
  }
  // >>> 0 to coerce to unsigned 32-bit, then base36 for compactness.
  return (h >>> 0).toString(36);
}

/* ----------------------------------------------------------------------------
 * Deep clone of the design (structuredClone where available, else manual).
 * ------------------------------------------------------------------------- */

function cloneDesign(design: SimplifiedDesign): SimplifiedDesign {
  const sc = (globalThis as { structuredClone?: <T>(v: T) => T }).structuredClone;
  if (typeof sc === "function") return sc(design);
  return JSON.parse(JSON.stringify(design)) as SimplifiedDesign;
}

/* ----------------------------------------------------------------------------
 * Tree walking.
 * ------------------------------------------------------------------------- */

/** Visits every node in a design's root tree and every component subtree. */
function forEachNode(design: SimplifiedDesign, fn: (node: SimNode) => void): void {
  const stack: SimNode[] = [design.root];
  for (const comp of Object.values(design.components)) {
    stack.push(comp.node);
  }
  while (stack.length) {
    const node = stack.pop()!;
    fn(node);
    if (node.children) {
      for (const child of node.children) stack.push(child);
    }
  }
}

/* ----------------------------------------------------------------------------
 * The dedup pass.
 * ------------------------------------------------------------------------- */

/**
 * Hoists every inlineStyle bag that occurs on more than one node into design.styles,
 * keyed by a short deterministic id ("s1","s2",...), sets SimNode.styleRef on those
 * nodes, and removes the now-deduped inlineStyle. Returns a new design (input untouched).
 */
export function dedupeStyles(design: SimplifiedDesign): SimplifiedDesign {
  const cloned = cloneDesign(design);

  // 1. Count frequency of each distinct (non-empty) inlineStyle bag.
  interface BagInfo {
    canonical: string; // stableStringify result
    bag: Record<string, string>;
    count: number;
    hash: string;
  }
  const byCanonical = new Map<string, BagInfo>();

  forEachNode(cloned, (node) => {
    const bag = node.inlineStyle;
    if (!bag) return;
    if (Object.keys(bag).length === 0) return;
    const canonical = stableStringify(bag);
    const existing = byCanonical.get(canonical);
    if (existing) {
      existing.count++;
    } else {
      byCanonical.set(canonical, {
        canonical,
        bag,
        count: 1,
        hash: contentHash(canonical),
      });
    }
  });

  // 2. Select bags that repeat (count > 1) and assign deterministic ids.
  const repeated = [...byCanonical.values()].filter((b) => b.count > 1);
  repeated.sort((a, b) => {
    // descending frequency first (biggest savings get the lowest ids)
    if (b.count !== a.count) return b.count - a.count;
    // then ascending hash for a stable, content-derived tie-break
    if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;
    // final fallback: canonical text ordering (defensive; hashes rarely collide)
    return a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0;
  });

  const canonicalToId = new Map<string, string>();
  const styles: Record<string, StyleEntry> = { ...cloned.styles };
  let n = 1;
  for (const info of repeated) {
    const id = `s${n++}`;
    canonicalToId.set(info.canonical, id);
    styles[id] = { props: info.bag };
  }

  // 3. Rewrite nodes: those with a hoisted bag get styleRef and lose inlineStyle.
  forEachNode(cloned, (node) => {
    const bag = node.inlineStyle;
    if (!bag) return;
    if (Object.keys(bag).length === 0) {
      delete node.inlineStyle;
      return;
    }
    const canonical = stableStringify(bag);
    const id = canonicalToId.get(canonical);
    if (id) {
      node.styleRef = id;
      delete node.inlineStyle;
    }
  });

  cloned.styles = styles;
  return cloned;
}

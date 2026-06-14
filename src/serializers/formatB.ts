/**
 * Format B — the RECOMMENDED DEFAULT serializer.
 *
 * Compact, minified JSON with short keys. It is LOSSLESS with respect to the
 * SimplifiedDesign facts (ids, names, kinds, text, geometry, layout, style refs, inline
 * styles, tokens, asset refs, component refs, instanceOf, flags, the token/style/asset/
 * component tables, meta, and design-wide flags). The win over passing the raw
 * get_design_context comes from (a) dropping React/JSX boilerplate, (b) hoisting repeated
 * style bags into a shared table via {@link dedupeStyles}, and (c) using single/double-char
 * keys plus compact value encodings (kind codes, array geometry, short layout keys, tuple
 * tokens).
 *
 * Top-level shape:
 *   { v, lg, t, s, a, c, tree, meta, flags }
 * where
 *   v    = format version,
 *   lg   = legend (decodes the compact value encodings — keeps the format self-describing),
 *   t    = tokens, s = styles, a = assets, c = components, tree = node, meta, flags.
 *
 * Node shape (every empty/undefined field omitted):
 *   { id, nm, k, tx, g, ly, sr, is(inlineStyle), tk, ar, cr, io, fl, ch }
 *
 * Compact value encodings (documented in `lg`):
 *   k  -> a 1-char NodeKind code (see KIND_CODE)
 *   g  -> [x,y,w,h] with null for absent components
 *   ly -> { d:display, dr:direction, gp:gap, pd:[t,r,b,l], ma:mainAxisAlign,
 *           ca:crossAxisAlign, wr:wrap, gr:grow, sh:shrink, ps:position }
 *   tk -> [property, valueOrName, flags] where flags bit 1 = name (token-backed),
 *         bit 2 = fallbackUsed. When name-backed, element[1] is the semantic name; else
 *         the resolved value.
 */

import type {
  Geometry,
  LayoutInfo,
  NodeKind,
  OutputFormat,
  Serializer,
  SimNode,
  SimplifiedDesign,
  TokenRef,
} from "../model/types.js";
import { dedupeStyles } from "./dedup.js";

export const FORMAT_B_VERSION = 1;

/* ----------------------------------------------------------------------------
 * Kind codes (lossless 1-char encoding).
 * ------------------------------------------------------------------------- */

const KIND_CODE: Record<NodeKind, string> = {
  frame: "F",
  group: "G",
  text: "T",
  image: "I",
  vector: "V",
  instance: "N",
  component: "C",
  rectangle: "R",
  ellipse: "E",
  line: "L",
  unknown: "U",
};

const CODE_KIND: Record<string, NodeKind> = Object.fromEntries(
  Object.entries(KIND_CODE).map(([k, v]) => [v, k as NodeKind]),
) as Record<string, NodeKind>;

/* ----------------------------------------------------------------------------
 * Value encoders.
 * ------------------------------------------------------------------------- */

type GeomTuple = [number | null, number | null, number | null, number | null];

function encodeGeometry(g: Geometry | undefined): GeomTuple | undefined {
  if (!g) return undefined;
  const hasAny =
    g.x !== undefined || g.y !== undefined || g.w !== undefined || g.h !== undefined;
  if (!hasAny) return undefined;
  return [g.x ?? null, g.y ?? null, g.w ?? null, g.h ?? null];
}

interface EncodedLayout {
  d?: LayoutInfo["display"];
  dr?: LayoutInfo["direction"];
  gp?: number;
  pd?: [number, number, number, number];
  ma?: string;
  ca?: string;
  wr?: boolean;
  gr?: boolean;
  sh?: boolean;
  ps?: LayoutInfo["position"];
}

function encodeLayout(l: LayoutInfo | undefined): EncodedLayout | undefined {
  if (!l) return undefined;
  const out: EncodedLayout = {};
  if (l.display !== undefined) out.d = l.display;
  if (l.direction !== undefined) out.dr = l.direction;
  if (l.gap !== undefined) out.gp = l.gap;
  if (l.padding !== undefined) out.pd = l.padding;
  if (l.mainAxisAlign !== undefined) out.ma = l.mainAxisAlign;
  if (l.crossAxisAlign !== undefined) out.ca = l.crossAxisAlign;
  if (l.wrap !== undefined) out.wr = l.wrap;
  if (l.grow !== undefined) out.gr = l.grow;
  if (l.shrink !== undefined) out.sh = l.shrink;
  if (l.position !== undefined) out.ps = l.position;
  return Object.keys(out).length ? out : undefined;
}

type TokenTuple = [string, string, number];

function encodeToken(t: TokenRef): TokenTuple {
  let flags = 0;
  let ref: string;
  if (t.name) {
    flags |= 1; // name-backed: element[1] holds the semantic name
    ref = t.name;
  } else {
    ref = t.value;
  }
  if (t.fallbackUsed) flags |= 2;
  return [t.property, ref, flags];
}

/* ----------------------------------------------------------------------------
 * Node encoding.
 * ------------------------------------------------------------------------- */

interface EncodedNode {
  k: string;
  id?: string;
  nm?: string;
  tx?: string;
  g?: GeomTuple;
  ly?: EncodedLayout;
  sr?: string;
  is?: Record<string, string>;
  tk?: TokenTuple[];
  ar?: string;
  cr?: string;
  io?: string;
  fl?: string[];
  ch?: EncodedNode[];
}

function encodeNode(node: SimNode): EncodedNode {
  const out: EncodedNode = { k: KIND_CODE[node.kind] ?? "U" };
  if (node.id !== undefined) out.id = node.id;
  if (node.name !== undefined) out.nm = node.name;
  if (node.text !== undefined) out.tx = node.text;

  const g = encodeGeometry(node.geometry);
  if (g) out.g = g;

  const ly = encodeLayout(node.layout);
  if (ly) out.ly = ly;

  if (node.styleRef !== undefined) out.sr = node.styleRef;
  if (node.inlineStyle && Object.keys(node.inlineStyle).length) out.is = node.inlineStyle;
  if (node.tokens && node.tokens.length) out.tk = node.tokens.map(encodeToken);
  if (node.assetRef !== undefined) out.ar = node.assetRef;
  if (node.componentRef !== undefined) out.cr = node.componentRef;
  if (node.instanceOf !== undefined) out.io = node.instanceOf;
  if (node.flags && node.flags.length) out.fl = node.flags;

  if (node.children && node.children.length) {
    out.ch = node.children.map(encodeNode);
  }
  return out;
}

/* ----------------------------------------------------------------------------
 * Top-level encoding.
 * ------------------------------------------------------------------------- */

interface EncodedDesign {
  v: number;
  lg: Record<string, unknown>;
  t?: Record<string, string>;
  s?: Record<string, { props: Record<string, string> }>;
  a?: Record<string, string>;
  c?: Record<string, { name: string; nodeId?: string; node: EncodedNode }>;
  tree: EncodedNode;
  meta: SimplifiedDesign["meta"];
  flags?: string[];
}

const LEGEND = {
  k: CODE_KIND,
  node: {
    id: "data-node-id",
    nm: "name",
    k: "kind",
    tx: "text",
    g: "[x,y,w,h]",
    ly: "layout",
    sr: "styleRef -> s",
    is: "inlineStyle",
    tk: "[property,nameOrValue,flags] flags&1=name flags&2=fallback",
    ar: "assetRef -> a",
    cr: "componentRef -> c",
    io: "instanceOf",
    fl: "flags",
    ch: "children",
  },
  ly: {
    d: "display",
    dr: "direction",
    gp: "gap",
    pd: "padding[t,r,b,l]",
    ma: "mainAxisAlign",
    ca: "crossAxisAlign",
    wr: "wrap",
    gr: "grow",
    sh: "shrink",
    ps: "position",
  },
} as const;

export function encodeDesignB(design: SimplifiedDesign): EncodedDesign {
  const deduped = dedupeStyles(design);

  const out: EncodedDesign = {
    v: FORMAT_B_VERSION,
    lg: LEGEND,
    tree: encodeNode(deduped.root),
    meta: deduped.meta,
  };

  if (Object.keys(deduped.tokens).length) out.t = deduped.tokens;
  if (Object.keys(deduped.styles).length) out.s = deduped.styles;
  if (Object.keys(deduped.assets).length) out.a = deduped.assets;

  if (Object.keys(deduped.components).length) {
    const c: NonNullable<EncodedDesign["c"]> = {};
    for (const [key, comp] of Object.entries(deduped.components)) {
      c[key] = {
        name: comp.name,
        ...(comp.nodeId !== undefined ? { nodeId: comp.nodeId } : {}),
        node: encodeNode(comp.node),
      };
    }
    out.c = c;
  }

  if (deduped.flags.length) out.flags = deduped.flags;
  return out;
}

/* ----------------------------------------------------------------------------
 * Serializer.
 * ------------------------------------------------------------------------- */

export const formatB: Serializer = {
  format: "B" as OutputFormat,
  serialize(design: SimplifiedDesign): string {
    return JSON.stringify(encodeDesignB(design));
  },
};

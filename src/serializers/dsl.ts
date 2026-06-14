/**
 * Shared building blocks for the terse text serializers (Format A and Format C).
 *
 * Both formats render the design as a header block of small tables ($tokens, $styles,
 * $assets, $components) followed by an indented one-node-per-line tree. Format C adds an
 * explicit @tokens table and a screenshot pointer on top of the same tree. Keeping the
 * line/tree rendering here guarantees A and C agree on the node grammar and avoids drift.
 *
 * Node line grammar (one node per line, indentation = depth):
 *   <kind>#<id> "<name>" [<w>x<h>] @<x>,<y> pad:t,r,b,l gap:<n> <dir> pos:<p> {<styleRef>}
 *   inline(<k=v;...>) tok(<prop=val;...>) asset:<key> comp:<name> inst:<id> "<text>" !flag,flag
 *
 * Every emitted segment is omitted when its underlying field is absent, so simple nodes
 * stay short. The format preserves all of: id, name, text, geometry, layout, styleRef,
 * inlineStyle, token refs, asset refs, component refs, instanceOf, and node flags.
 */

import type {
  LayoutInfo,
  SimNode,
  SimplifiedDesign,
  TokenRef,
} from "../model/types.js";
import { dedupeStyles } from "./dedup.js";

/* ----------------------------------------------------------------------------
 * Number formatting — trim to at most 2 decimals, drop trailing zeros.
 * ------------------------------------------------------------------------- */

export function num(n: number): string {
  if (Number.isInteger(n)) return String(n);
  // round to 2dp then strip trailing zeros
  const r = Math.round(n * 100) / 100;
  return String(r);
}

/* ----------------------------------------------------------------------------
 * Header tables.
 * ------------------------------------------------------------------------- */

/** $name=value lines for the token table. Returns [] when empty. */
export function renderTokenTable(tokens: Record<string, string>): string[] {
  const keys = Object.keys(tokens).sort();
  return keys.map((k) => `$${k}=${tokens[k]}`);
}

/** s1{k=v;k=v} lines for the deduped style table. Returns [] when empty. */
export function renderStyleTable(styles: SimplifiedDesign["styles"]): string[] {
  // numeric-aware ordering so s1,s2,...,s10 come out in order
  const keys = Object.keys(styles).sort(styleIdCompare);
  return keys.map((k) => `${k}{${renderProps(styles[k]!.props)}}`);
}

function styleIdCompare(a: string, b: string): number {
  const na = Number.parseInt(a.replace(/^\D+/, ""), 10);
  const nb = Number.parseInt(b.replace(/^\D+/, ""), 10);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** key=url lines for the asset table. Returns [] when empty. */
export function renderAssetTable(assets: Record<string, string>): string[] {
  const keys = Object.keys(assets).sort();
  return keys.map((k) => `${k}=${assets[k]}`);
}

/** name#nodeId lines for the component table (the subtree itself is rendered below). */
export function renderComponentTable(
  components: SimplifiedDesign["components"],
): string[] {
  const keys = Object.keys(components).sort();
  return keys.map((k) => {
    const c = components[k]!;
    return c.nodeId ? `${c.name}#${c.nodeId}` : c.name;
  });
}

/* ----------------------------------------------------------------------------
 * Prop / token rendering.
 * ------------------------------------------------------------------------- */

export function renderProps(props: Record<string, string>): string {
  const keys = Object.keys(props).sort();
  return keys.map((k) => `${k}=${props[k]}`).join(";");
}

function renderTokens(tokens: TokenRef[]): string {
  return tokens
    .map((t) => {
      const ref = t.name ? `$${t.name}` : t.value;
      return `${t.property}=${ref}`;
    })
    .join(";");
}

/* ----------------------------------------------------------------------------
 * Layout rendering helpers.
 * ------------------------------------------------------------------------- */

function renderPadding(p: [number, number, number, number]): string {
  return `pad:${num(p[0])},${num(p[1])},${num(p[2])},${num(p[3])}`;
}

function renderLayout(l: LayoutInfo): string[] {
  const segs: string[] = [];
  if (l.display && l.display !== "block") {
    // direction conveys row/col for flex; only emit display for non-flex displays
    if (l.display !== "flex") segs.push(l.display);
  }
  if (l.direction) segs.push(l.direction);
  if (l.gap !== undefined) segs.push(`gap:${num(l.gap)}`);
  if (l.padding) segs.push(renderPadding(l.padding));
  if (l.mainAxisAlign) segs.push(`main:${l.mainAxisAlign}`);
  if (l.crossAxisAlign) segs.push(`cross:${l.crossAxisAlign}`);
  if (l.wrap) segs.push("wrap");
  if (l.grow) segs.push("grow");
  if (l.shrink) segs.push("shrink");
  if (l.position) segs.push(`pos:${l.position}`);
  return segs;
}

/* ----------------------------------------------------------------------------
 * Node line.
 * ------------------------------------------------------------------------- */

/** Renders a single SimNode as a one-line DSL string (no indentation). */
export function renderNodeLine(node: SimNode): string {
  const segs: string[] = [];

  // head: kind#id
  let head = node.kind;
  if (node.id) head += `#${node.id}`;
  segs.push(head);

  // name
  if (node.name) segs.push(`"${escapeQuoted(node.name)}"`);

  // geometry: [WxH] and @x,y
  const g = node.geometry;
  if (g) {
    if (g.w !== undefined || g.h !== undefined) {
      segs.push(`[${g.w !== undefined ? num(g.w) : "?"}x${g.h !== undefined ? num(g.h) : "?"}]`);
    }
    if (g.x !== undefined || g.y !== undefined) {
      segs.push(`@${g.x !== undefined ? num(g.x) : "?"},${g.y !== undefined ? num(g.y) : "?"}`);
    }
  }

  // layout
  if (node.layout) {
    for (const s of renderLayout(node.layout)) segs.push(s);
  }

  // style ref
  if (node.styleRef) segs.push(`{${node.styleRef}}`);

  // inline (non-deduped) style
  if (node.inlineStyle && Object.keys(node.inlineStyle).length) {
    segs.push(`inline(${renderProps(node.inlineStyle)})`);
  }

  // tokens
  if (node.tokens && node.tokens.length) {
    segs.push(`tok(${renderTokens(node.tokens)})`);
  }

  // refs
  if (node.assetRef) segs.push(`asset:${node.assetRef}`);
  if (node.componentRef) segs.push(`comp:${node.componentRef}`);
  if (node.instanceOf) segs.push(`inst:${node.instanceOf}`);

  // text last (can be long)
  if (node.text) segs.push(`"${escapeQuoted(node.text)}"`);

  // flags
  if (node.flags && node.flags.length) segs.push(`!${node.flags.join(",")}`);

  return segs.join(" ");
}

function escapeQuoted(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
}

/* ----------------------------------------------------------------------------
 * Tree rendering.
 * ------------------------------------------------------------------------- */

const INDENT = "  ";

/** Renders a SimNode subtree as indented lines, appended to `out`. */
export function renderTree(node: SimNode, depth: number, out: string[]): void {
  out.push(INDENT.repeat(depth) + renderNodeLine(node));
  if (node.children) {
    for (const child of node.children) renderTree(child, depth + 1, out);
  }
}

/* ----------------------------------------------------------------------------
 * Shared body builder used by Format A and Format C.
 * ------------------------------------------------------------------------- */

export interface DslBodyOptions {
  /** include the $tokens header table (Format A folds tokens into header; C also prints @tokens) */
  includeTokenHeader: boolean;
}

/**
 * Produces the common DSL body lines for a (already-deduped) design:
 * header tables ($tokens/$styles/$assets/$components), the component subtrees, and the
 * root tree. Does NOT include any Format-C-specific extras (@tokens / screenshot).
 */
export function renderDslBody(
  design: SimplifiedDesign,
  opts: DslBodyOptions,
): string[] {
  const lines: string[] = [];

  if (opts.includeTokenHeader) {
    const tokenLines = renderTokenTable(design.tokens);
    if (tokenLines.length) {
      lines.push("$tokens");
      for (const l of tokenLines) lines.push(INDENT + l);
    }
  }

  const styleLines = renderStyleTable(design.styles);
  if (styleLines.length) {
    lines.push("$styles");
    for (const l of styleLines) lines.push(INDENT + l);
  }

  const assetLines = renderAssetTable(design.assets);
  if (assetLines.length) {
    lines.push("$assets");
    for (const l of assetLines) lines.push(INDENT + l);
  }

  const componentNames = Object.keys(design.components).sort();
  if (componentNames.length) {
    lines.push("$components");
    for (const name of componentNames) {
      const c = design.components[name]!;
      lines.push(INDENT + (c.nodeId ? `${c.name}#${c.nodeId}` : c.name));
      renderTree(c.node, 2, lines);
    }
  }

  // meta line: a compact, single line of completeness facts.
  lines.push(renderMetaLine(design));

  // the tree
  lines.push("$tree");
  renderTree(design.root, 1, lines);

  return lines;
}

export function renderMetaLine(design: SimplifiedDesign): string {
  const m = design.meta;
  const segs = [`@meta src=${m.source}`];
  if (m.fileKey) segs.push(`file=${m.fileKey}`);
  if (m.nodeId) segs.push(`node=${m.nodeId}`);
  segs.push(`nodes=${m.nodesReturned}`);
  if (m.nodesTotal !== undefined) segs.push(`total=${m.nodesTotal}`);
  if (m.truncated) segs.push("truncated");
  if (design.flags.length) segs.push(`flags=${design.flags.join(",")}`);
  return segs.join(" ");
}

/** Applies dedup once and returns the deduped design (so A and C share the same pass). */
export function prepare(design: SimplifiedDesign): SimplifiedDesign {
  return dedupeStyles(design);
}

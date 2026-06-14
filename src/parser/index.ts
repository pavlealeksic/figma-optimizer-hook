/**
 * M3 — the get_design_context parser.
 *
 * Turns the upstream Figma MCP get_design_context output (a React + arbitrary-value
 * Tailwind JSX string, accompanied by optional variable_defs and metadata XML) into a
 * normalized {@link SimplifiedDesign}.
 *
 * Design notes:
 *  - Uses @babel/parser (typescript + jsx) to build an AST and a manual recursive walk
 *    of the default-export component's JSX (we do NOT use @babel/traverse for the tree
 *    build because we need precise parent/child structure; traverse is used only where a
 *    top-down scan is convenient).
 *  - Asset consts (`const imgX = "https://.../asset/uuid"`) become design.assets[imgX].
 *  - Helper function components (e.g. DropdownArrow) become design.components[name] and are
 *    NOT re-expanded inline; uses of <DropdownArrow/> become a single SimNode with
 *    componentRef set.
 *  - Tailwind classNames are interpreted by ./tailwind.ts into geometry/layout/style/tokens.
 *  - Style dedup into design.styles is explicitly deferred to M4 (the serializer). We leave
 *    design.styles = {} and populate SimNode.inlineStyle + SimNode.rawClassName instead.
 *  - This function NEVER throws: any failure returns { ok:false, reason, design:<minimal> }.
 */

import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type {
  ComponentEntry,
  Geometry,
  LayoutInfo,
  NodeKind,
  ParserInputs,
  ParseResult,
  SimNode,
  SimplifiedDesign,
  TokenRef,
} from "../model/types.js";
import { parseClassName } from "./tailwind.js";

// ESM/CJS interop: @babel/traverse ships as CJS with a default export.
const traverse = ((_traverse as unknown as { default?: typeof _traverse }).default ??
  _traverse) as typeof _traverse;

/* ----------------------------------------------------------------------------
 * Public entry point.
 * ------------------------------------------------------------------------- */

export function parseDesignContext(inputs: ParserInputs): ParseResult {
  try {
    return parseInternal(inputs);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, reason, design: minimalDesign(inputs) };
  }
}

function minimalDesign(inputs: ParserInputs): SimplifiedDesign {
  const tokens = mergeTokens(inputs.variableDefs);
  return {
    root: { kind: "unknown" },
    tokens,
    styles: {},
    assets: {},
    components: {},
    meta: {
      source: inputs.source,
      fileKey: inputs.fileKey,
      nodeId: inputs.nodeId,
      nodesReturned: 0,
      truncated: false,
    },
    flags: [],
  };
}

function mergeTokens(variableDefs?: Record<string, string>): Record<string, string> {
  const tokens: Record<string, string> = {};
  if (variableDefs) {
    for (const [k, v] of Object.entries(variableDefs)) {
      if (typeof v === "string") tokens[k] = v;
    }
  }
  return tokens;
}

/* ----------------------------------------------------------------------------
 * variable_defs name resolution.
 *
 * variableDefs keys are display names like "Color 3", "grey text". Tailwind var()
 * uses kebab names like "color-3", "grey-text". We resolve by normalising both sides:
 * lowercase, strip all non-alphanumerics. So "Color 3" -> "color3" and "color-3" ->
 * "color3" match.
 * ------------------------------------------------------------------------- */

function normalizeTokenKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function buildTokenIndex(variableDefs?: Record<string, string>): Map<string, string> {
  const index = new Map<string, string>();
  if (variableDefs) {
    for (const name of Object.keys(variableDefs)) {
      index.set(normalizeTokenKey(name), name);
    }
  }
  return index;
}

/* ----------------------------------------------------------------------------
 * Parse pipeline.
 * ------------------------------------------------------------------------- */

function parseInternal(inputs: ParserInputs): ParseResult {
  const tokens = mergeTokens(inputs.variableDefs);
  const tokenIndex = buildTokenIndex(inputs.variableDefs);

  const ast = parse(inputs.code, {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
    errorRecovery: true,
  });

  // 1. Collect asset consts: const imgX = "https://.../asset/uuid"
  const assets: Record<string, string> = {};
  collectAssets(ast, assets);

  // 2. Collect helper function components + locate the default export component.
  const componentFns = new Map<string, t.Function>();
  let defaultExportFn: t.Function | undefined;
  let defaultExportName: string | undefined;

  collectFunctions(ast, componentFns, (fn, name) => {
    defaultExportFn = fn;
    defaultExportName = name;
  });

  if (!defaultExportFn) {
    return {
      ok: false,
      reason: "no default-export component found",
      design: { ...minimalDesign(inputs), assets, tokens },
    };
  }

  // Build a parse context shared across node creation.
  const ctx: BuildContext = {
    assets,
    tokenIndex,
    componentNames: new Set(componentFns.keys()),
  };

  // 3. Build component subtrees (each helper component parsed once).
  const components: Record<string, ComponentEntry> = {};
  for (const [name, fn] of componentFns) {
    const jsx = extractReturnedJsx(fn);
    if (!jsx) continue;
    const node = buildNode(jsx, ctx);
    if (node) {
      components[name] = {
        name,
        nodeId: node.id,
        node,
      };
    }
  }

  // 4. Build the default-export JSX tree -> root.
  const rootJsx = extractReturnedJsx(defaultExportFn);
  if (!rootJsx) {
    return {
      ok: false,
      reason: "default-export component has no returned JSX",
      design: { ...minimalDesign(inputs), assets, tokens, components },
    };
  }

  const root = buildNode(rootJsx, ctx);
  if (!root) {
    return {
      ok: false,
      reason: "could not build root SimNode",
      design: { ...minimalDesign(inputs), assets, tokens, components },
    };
  }

  // Derive a human root name: prefer data-name, else humanize the export fn name.
  const rootName = root.name ?? humanizeComponentName(defaultExportName);
  if (!root.name && rootName) root.name = rootName;

  // 5. Completeness metadata from metadata XML.
  // nodesReturned reflects the nodes in the RETURNED tree the model consumes. Helper
  // component definitions live in design.components (referenced, not inlined), so they
  // are excluded; we count the root subtree directly rather than ctx.nodeCount.
  const nodesTotal =
    inputs.metadataXml !== undefined ? countXmlElements(inputs.metadataXml) : undefined;
  const nodesReturned = countTree(root);
  const truncated = nodesTotal !== undefined ? nodesTotal > nodesReturned : false;

  const design: SimplifiedDesign = {
    root,
    rootNodeId: root.id,
    rootName,
    tokens,
    styles: {},
    assets,
    components,
    meta: {
      source: inputs.source,
      fileKey: inputs.fileKey,
      nodeId: inputs.nodeId,
      nodesReturned,
      nodesTotal,
      truncated,
    },
    flags: [],
  };

  return { ok: true, design };
}

/* ----------------------------------------------------------------------------
 * AST collection helpers.
 * ------------------------------------------------------------------------- */

const ASSET_URL_RE = /\/api\/mcp\/asset\//;

function collectAssets(ast: t.File, assets: Record<string, string>): void {
  traverse(ast, {
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      const id = path.node.id;
      const init = path.node.init;
      if (!t.isIdentifier(id)) return;
      if (!init) return;
      const url = stringLiteralValue(init);
      if (url && (ASSET_URL_RE.test(url) || /^https?:\/\//.test(url))) {
        // Only treat top-level-ish module string consts that look like asset urls.
        assets[id.name] = url;
      }
    },
  });
}

function stringLiteralValue(node: t.Node): string | undefined {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0]!.value.cooked ?? node.quasis[0]!.value.raw;
  }
  return undefined;
}

/**
 * Collects all named function components (function Foo(){...} and
 * `const Foo = (...) => {...}`), and finds the default-export component.
 */
function collectFunctions(
  ast: t.File,
  componentFns: Map<string, t.Function>,
  onDefault: (fn: t.Function, name: string | undefined) => void,
): void {
  for (const stmt of ast.program.body) {
    // export default function Name() {}
    if (t.isExportDefaultDeclaration(stmt)) {
      const decl = stmt.declaration;
      if (t.isFunctionDeclaration(decl)) {
        onDefault(decl, decl.id?.name);
      } else if (t.isFunctionExpression(decl)) {
        onDefault(decl, decl.id?.name);
      } else if (t.isArrowFunctionExpression(decl)) {
        onDefault(decl, undefined);
      } else if (t.isIdentifier(decl)) {
        // export default Name; — resolve Name to its declaration below.
        const resolved = componentFns.get(decl.name);
        if (resolved) {
          componentFns.delete(decl.name);
          onDefault(resolved, decl.name);
        }
      }
      continue;
    }

    // function Foo() {}
    if (t.isFunctionDeclaration(stmt) && stmt.id) {
      if (isComponentName(stmt.id.name)) componentFns.set(stmt.id.name, stmt);
      continue;
    }

    // const Foo = (...) => {...}  /  const Foo = function(){...}
    if (t.isVariableDeclaration(stmt)) {
      for (const d of stmt.declarations) {
        if (
          t.isIdentifier(d.id) &&
          isComponentName(d.id.name) &&
          d.init &&
          (t.isArrowFunctionExpression(d.init) || t.isFunctionExpression(d.init))
        ) {
          componentFns.set(d.id.name, d.init);
        }
      }
      continue;
    }

    // export function Foo() {} (named export, not default)
    if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
      const decl = stmt.declaration;
      if (t.isFunctionDeclaration(decl) && decl.id && isComponentName(decl.id.name)) {
        componentFns.set(decl.id.name, decl);
      } else if (t.isVariableDeclaration(decl)) {
        for (const d of decl.declarations) {
          if (
            t.isIdentifier(d.id) &&
            isComponentName(d.id.name) &&
            d.init &&
            (t.isArrowFunctionExpression(d.init) || t.isFunctionExpression(d.init))
          ) {
            componentFns.set(d.id.name, d.init);
          }
        }
      }
    }
  }
}

/** PascalCase identifiers are React components. */
function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name);
}

/** Finds the single JSX element returned by a function component. */
function extractReturnedJsx(fn: t.Function): t.JSXElement | t.JSXFragment | undefined {
  const body = fn.body;
  // arrow with expression body: () => (<jsx/>)
  if (!t.isBlockStatement(body)) {
    return unwrapJsx(body);
  }
  for (const stmt of body.body) {
    if (t.isReturnStatement(stmt) && stmt.argument) {
      const jsx = unwrapJsx(stmt.argument);
      if (jsx) return jsx;
    }
  }
  return undefined;
}

function unwrapJsx(node: t.Node | null | undefined): t.JSXElement | t.JSXFragment | undefined {
  if (!node) return undefined;
  if (t.isJSXElement(node) || t.isJSXFragment(node)) return node;
  if (t.isParenthesizedExpression(node)) return unwrapJsx(node.expression);
  return undefined;
}

/* ----------------------------------------------------------------------------
 * SimNode tree construction.
 * ------------------------------------------------------------------------- */

interface BuildContext {
  assets: Record<string, string>;
  tokenIndex: Map<string, string>;
  componentNames: Set<string>;
}

function buildNode(
  node: t.JSXElement | t.JSXFragment,
  ctx: BuildContext,
): SimNode | undefined {
  if (t.isJSXFragment(node)) {
    // A fragment is a transparent grouping; represent as a group whose children are
    // the fragment's JSX children.
    const children = buildChildren(node.children, ctx);
    return { kind: "group", children: children.length ? children : undefined };
  }

  const opening = node.openingElement;
  const tagName = jsxTagName(opening.name);
  if (!tagName) return undefined;

  // Reused helper component: <DropdownArrow .../> -> componentRef, NOT re-expanded.
  if (ctx.componentNames.has(tagName)) {
    const attrs = readAttrs(opening, ctx);
    const sim: SimNode = {
      kind: "instance",
      componentRef: tagName,
    };
    applyAttrs(sim, attrs, ctx);
    return sim;
  }

  const attrs = readAttrs(opening, ctx);
  const sim: SimNode = { kind: classifyKind(tagName, attrs) };

  applyAttrs(sim, attrs, ctx);

  // <img src={imgX}> -> assetRef + image kind
  if (tagName.toLowerCase() === "img" && attrs.srcRef) {
    sim.assetRef = attrs.srcRef;
    sim.kind = "image";
  }

  // instance id of the form I<...>;<...> -> instanceOf + kind instance
  if (sim.id && isInstanceId(sim.id)) {
    sim.instanceOf = sim.id;
    sim.kind = "instance";
  }

  // children
  const childNodes = buildChildren(node.children, ctx);
  const directText = collectDirectText(node.children);
  if (directText) {
    sim.text = directText;
    if (sim.kind === "frame" || sim.kind === "group" || sim.kind === "unknown") {
      // a bare div/span with only text becomes text
      if (childNodes.length === 0) sim.kind = "text";
    }
  }
  if (childNodes.length) sim.children = childNodes;

  // text tags: capture text from descendant text too (handles <p>{`...`}</p> and nested)
  if (isTextTag(tagName) && !sim.text) {
    const t2 = collectDeepText(node);
    if (t2) sim.text = t2;
  }

  return sim;
}

function buildChildren(children: readonly t.Node[], ctx: BuildContext): SimNode[] {
  const out: SimNode[] = [];
  for (const child of children) {
    if (t.isJSXElement(child) || t.isJSXFragment(child)) {
      const node = buildNode(child, ctx);
      if (node) out.push(node);
    } else if (t.isJSXExpressionContainer(child)) {
      const expr = child.expression;
      // {<jsx/>} expression children
      if (t.isJSXElement(expr) || t.isJSXFragment(expr)) {
        const node = buildNode(expr, ctx);
        if (node) out.push(node);
      }
      // {cond && <jsx/>} / {cond ? <a/> : <b/>}
      else if (t.isLogicalExpression(expr)) {
        const j = unwrapJsx(expr.right);
        if (j) {
          const node = buildNode(j, ctx);
          if (node) out.push(node);
        }
      } else if (t.isConditionalExpression(expr)) {
        for (const branch of [expr.consequent, expr.alternate]) {
          const j = unwrapJsx(branch);
          if (j) {
            const node = buildNode(j, ctx);
            if (node) out.push(node);
          }
        }
      } else if (t.isArrayExpression(expr)) {
        for (const el of expr.elements) {
          if (el && (t.isJSXElement(el) || t.isJSXFragment(el))) {
            const node = buildNode(el, ctx);
            if (node) out.push(node);
          }
        }
      }
      // {map(...)} and other dynamic children are not statically expandable; skipped.
    }
    // JSXText handled as text content, not a child node.
  }
  return out;
}

/* ----------------------------------------------------------------------------
 * JSX attribute extraction.
 * ------------------------------------------------------------------------- */

interface JsxAttrs {
  className?: string;
  nodeId?: string;
  name?: string;
  srcRef?: string;
}

function readAttrs(opening: t.JSXOpeningElement, _ctx: BuildContext): JsxAttrs {
  const attrs: JsxAttrs = {};
  for (const attr of opening.attributes) {
    if (!t.isJSXAttribute(attr)) continue; // skip spread
    const attrName = jsxAttrName(attr.name);
    if (!attrName) continue;
    const value = attr.value;

    if (attrName === "className") {
      attrs.className = readClassNameValue(value);
    } else if (attrName === "data-node-id") {
      attrs.nodeId = readStringAttr(value);
    } else if (attrName === "data-name") {
      attrs.name = readStringAttr(value);
    } else if (attrName === "src") {
      attrs.srcRef = readRefAttr(value);
    }
  }
  return attrs;
}

function applyAttrs(sim: SimNode, attrs: JsxAttrs, ctx: BuildContext): void {
  if (attrs.nodeId) sim.id = attrs.nodeId;
  if (attrs.name) sim.name = attrs.name;
  if (attrs.className) {
    sim.rawClassName = attrs.className;
    const parsed = parseClassName(attrs.className);
    applyTailwind(sim, parsed, ctx);
  }
}

function applyTailwind(
  sim: SimNode,
  parsed: ReturnType<typeof parseClassName>,
  ctx: BuildContext,
): void {
  if (hasGeometry(parsed.geometry)) sim.geometry = parsed.geometry;
  if (hasLayout(parsed.layout)) sim.layout = parsed.layout;

  const inline: Record<string, string> = { ...parsed.style };
  if (parsed.unknownClasses.length) {
    inline["_unknown"] = parsed.unknownClasses.join(" ");
  }
  if (Object.keys(inline).length) sim.inlineStyle = inline;

  if (parsed.tokens.length) {
    sim.tokens = parsed.tokens.map((tok) => resolveToken(tok, ctx.tokenIndex));
  }
}

/**
 * Finalises a TokenRef: if the tailwind parser stashed a kebab var name in `name`,
 * resolve it against the variableDefs index. If matched, set `name` to the display
 * name; if not matched (or there was never a var), drop `name` and mark fallbackUsed
 * when only a fallback value was available.
 */
function resolveToken(tok: TokenRef, tokenIndex: Map<string, string>): TokenRef {
  const kebab = tok.name; // tailwind stashed the kebab var name here
  if (!kebab) {
    // plain literal color (no var()): not token-backed, not a fallback.
    return { property: tok.property, value: tok.value };
  }
  const display = tokenIndex.get(normalizeTokenKey(kebab));
  if (display) {
    return { property: tok.property, name: display, value: tok.value };
  }
  // var() was used but no matching token definition -> only the fallback was usable.
  return { property: tok.property, value: tok.value, fallbackUsed: true };
}

function readClassNameValue(value: t.JSXAttribute["value"]): string | undefined {
  if (!value) return undefined;
  if (t.isStringLiteral(value)) return value.value;
  if (t.isJSXExpressionContainer(value)) {
    return extractStringFromExpression(value.expression);
  }
  return undefined;
}

/**
 * Handles className={cond || "literal"} and className={"literal"} and
 * className={`literal`} and className={cond ? "a" : "b"} (picks the first literal).
 */
function extractStringFromExpression(expr: t.Node): string | undefined {
  if (t.isStringLiteral(expr)) return expr.value;
  if (t.isTemplateLiteral(expr) && expr.expressions.length === 0) {
    return expr.quasis.map((q) => q.value.cooked ?? q.value.raw).join("");
  }
  if (t.isLogicalExpression(expr)) {
    // className || "literal"
    const right = extractStringFromExpression(expr.right);
    if (right) return right;
    return extractStringFromExpression(expr.left);
  }
  if (t.isConditionalExpression(expr)) {
    return (
      extractStringFromExpression(expr.consequent) ??
      extractStringFromExpression(expr.alternate)
    );
  }
  if (t.isParenthesizedExpression(expr)) {
    return extractStringFromExpression(expr.expression);
  }
  return undefined;
}

function readStringAttr(value: t.JSXAttribute["value"]): string | undefined {
  if (!value) return undefined;
  if (t.isStringLiteral(value)) return value.value;
  if (t.isJSXExpressionContainer(value)) {
    return extractStringFromExpression(value.expression);
  }
  return undefined;
}

/** Reads an attribute that references an identifier, e.g. src={imgX} -> "imgX". */
function readRefAttr(value: t.JSXAttribute["value"]): string | undefined {
  if (!value) return undefined;
  if (t.isJSXExpressionContainer(value)) {
    const e = value.expression;
    if (t.isIdentifier(e)) return e.name;
    if (t.isMemberExpression(e) && t.isIdentifier(e.property)) return e.property.name;
  }
  if (t.isStringLiteral(value)) return value.value;
  return undefined;
}

/* ----------------------------------------------------------------------------
 * Tag / kind classification.
 * ------------------------------------------------------------------------- */

function jsxTagName(name: t.JSXOpeningElement["name"]): string | undefined {
  if (t.isJSXIdentifier(name)) return name.name;
  if (t.isJSXMemberExpression(name)) {
    // e.g. <Foo.Bar/> — use the leaf
    return t.isJSXIdentifier(name.property) ? name.property.name : undefined;
  }
  if (t.isJSXNamespacedName(name)) return `${name.namespace.name}:${name.name.name}`;
  return undefined;
}

function jsxAttrName(name: t.JSXAttribute["name"]): string | undefined {
  if (t.isJSXIdentifier(name)) return name.name;
  if (t.isJSXNamespacedName(name)) return `${name.namespace.name}:${name.name.name}`;
  return undefined;
}

function isTextTag(tag: string): boolean {
  const lower = tag.toLowerCase();
  return lower === "p" || lower === "span" || lower === "text" || lower === "label";
}

function classifyKind(tag: string, attrs: JsxAttrs): NodeKind {
  const lower = tag.toLowerCase();
  switch (lower) {
    case "img":
      return "image";
    case "p":
    case "span":
    case "label":
    case "text":
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "text";
    case "svg":
    case "path":
    case "g":
    case "circle":
    case "rect":
    case "polygon":
    case "polyline":
    case "line":
    case "use":
    case "defs":
      return "vector";
    case "div":
    case "section":
    case "article":
    case "main":
    case "header":
    case "footer":
    case "nav":
    case "aside":
    case "button":
    case "a": {
      // "contents" display -> group; otherwise frame.
      const cn = attrs.className ?? "";
      if (/\bcontents\b/.test(cn)) return "group";
      return "frame";
    }
    default:
      return "unknown";
  }
}

function isInstanceId(id: string): boolean {
  // Instance node ids look like I2930:2644;1:576
  return /^I[^;]+;/.test(id);
}

/* ----------------------------------------------------------------------------
 * Text extraction.
 * ------------------------------------------------------------------------- */

/** Collects direct JSXText + simple template/string expression children of an element. */
function collectDirectText(children: readonly t.Node[]): string | undefined {
  const parts: string[] = [];
  for (const child of children) {
    if (t.isJSXText(child)) {
      const trimmed = normalizeText(child.value);
      if (trimmed) parts.push(trimmed);
    } else if (t.isJSXExpressionContainer(child)) {
      const lit = stringLiteralValue(child.expression);
      if (lit !== undefined) {
        const trimmed = lit.replace(/\s+/g, " ").trim();
        if (trimmed) parts.push(trimmed);
      }
    }
  }
  if (!parts.length) return undefined;
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Recursively collects all text under an element (for nested <p> structures). */
function collectDeepText(node: t.JSXElement | t.JSXFragment): string | undefined {
  const parts: string[] = [];
  const walk = (children: readonly t.Node[]): void => {
    for (const child of children) {
      if (t.isJSXText(child)) {
        const trimmed = normalizeText(child.value);
        if (trimmed) parts.push(trimmed);
      } else if (t.isJSXExpressionContainer(child)) {
        const lit = stringLiteralValue(child.expression);
        if (lit !== undefined) {
          const trimmed = lit.replace(/\s+/g, " ").trim();
          if (trimmed) parts.push(trimmed);
        }
      } else if (t.isJSXElement(child)) {
        walk(child.children);
      } else if (t.isJSXFragment(child)) {
        walk(child.children);
      }
    }
  };
  walk(node.children);
  if (!parts.length) return undefined;
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function normalizeText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/* ----------------------------------------------------------------------------
 * Misc helpers.
 * ------------------------------------------------------------------------- */

function hasGeometry(g: Geometry): boolean {
  return g.x !== undefined || g.y !== undefined || g.w !== undefined || g.h !== undefined;
}

function hasLayout(l: LayoutInfo): boolean {
  return (
    l.display !== undefined ||
    l.direction !== undefined ||
    l.gap !== undefined ||
    l.padding !== undefined ||
    l.mainAxisAlign !== undefined ||
    l.crossAxisAlign !== undefined ||
    l.wrap !== undefined ||
    l.grow !== undefined ||
    l.shrink !== undefined ||
    l.position !== undefined
  );
}

/** "InternationalUserMobile" -> "international user mobile" (best-effort humanization). */
function humanizeComponentName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Counts every SimNode in a subtree (including the root). */
function countTree(node: SimNode): number {
  let count = 1;
  for (const child of node.children ?? []) {
    count += countTree(child);
  }
  return count;
}

/** Counts XML element open tags (each element counted once, including self-closing). */
function countXmlElements(xml: string): number {
  let count = 0;
  // match <tag ...> and <tag .../> but not closing </tag> or comments/declarations.
  const re = /<([A-Za-z][\w:-]*)\b[^>]*?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const full = m[0];
    if (full.startsWith("</")) continue;
    if (full.startsWith("<?") || full.startsWith("<!")) continue;
    count++;
  }
  return count;
}

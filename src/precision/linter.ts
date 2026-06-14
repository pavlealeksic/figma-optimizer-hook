/**
 * M5 — the precision linter (anti-hallucination flags).
 *
 * Walks a parsed {@link SimplifiedDesign} and annotates it with {@link HallucinationFlag}s
 * that tell the downstream model where the design-to-code translation is *uncertain* and
 * therefore where it must NOT invent details. Two surfaces are annotated:
 *
 *  - `design.flags`            — design-wide risks (deduped).
 *  - `node.flags`              — per-node risks, set on the specific offending SimNode.
 *
 * The flags are derived from the contract's fixed {@link HallucinationFlag} union; this
 * module never invents new flag names. Rules (see the milestone brief):
 *
 *  - untokenizedValues          A node carries a color/border/background value that has no
 *                               matching design token (raw hex/rgba, or a var() whose name
 *                               could not be resolved -> fallbackUsed). Set per-node + design.
 *  - noAutoLayout               Absolute positioning dominates over flex auto-layout
 *                               (> 60% of positioned nodes). The Figma file lacks
 *                               auto-layout; responsiveness is unknown. Design-level.
 *  - unresolvedInstances        A node is a component instance (`instanceOf` set) whose
 *                               component identity could not be resolved (`componentRef`
 *                               missing). Set per-node + design.
 *  - codeConnectUnavailable     Instances exist but no Code Connect data is present, so
 *                               component identity is unverified (non-Enterprise plans).
 *                               Design-level, informational.
 *  - treeTruncated              `design.meta.truncated === true`. Design-level.
 *  - defaultModeOnlyVariables   `design.tokens` is non-empty: variable values are DEFAULT
 *                               mode only (light/dark/theme modes not resolved).
 *                               Design-level, informational.
 *  - genericLayerNames          Many nodes have a non-semantic auto-generated name
 *                               (Frame/Group/Rectangle/...) or no name at all. Design-level
 *                               ONLY (per-node would flag most wrapper nodes — pure bloat).
 *  - screenshotOmitted          `design.meta.screenshotResourceUri` is undefined.
 *                               Design-level.
 *
 * Purity / safety: the linter clones the design before mutating and NEVER throws — any
 * internal failure returns the original design unchanged.
 */

import type {
  HallucinationFlag,
  LayoutInfo,
  PrecisionLinter,
  SimNode,
  SimplifiedDesign,
  TokenRef,
} from "../model/types.js";

/* ----------------------------------------------------------------------------
 * Tunables.
 * ------------------------------------------------------------------------- */

/** Fraction of positioned nodes that must be absolute for `noAutoLayout` to fire. */
const ABSOLUTE_DOMINANCE_THRESHOLD = 0.6;

/** Number of generic/anonymous-named nodes above which the design-level flag fires. */
const GENERIC_NAME_DESIGN_THRESHOLD = 5;

/** Auto-generated, non-semantic Figma layer names. */
const GENERIC_NAME_RE = /^(Frame|Group|Rectangle|Ellipse|Vector|Line)\s*\d*$/;

/** CSS-ish props whose values represent colors and should be token-backed. */
const COLOR_PROPS = new Set([
  "color",
  "background",
  "backgroundColor",
  "borderColor",
  "fill",
  "stroke",
]);

/** Matches a concrete color literal (hex or rgb/rgba) that the model could hallucinate. */
const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\(/;

/* ----------------------------------------------------------------------------
 * Public entry point.
 * ------------------------------------------------------------------------- */

export const precisionLint: PrecisionLinter = (design: SimplifiedDesign): SimplifiedDesign => {
  try {
    return lintInternal(design);
  } catch {
    // Never throw: a linter failure must not break the pipeline.
    return design;
  }
};

/* ----------------------------------------------------------------------------
 * Implementation.
 * ------------------------------------------------------------------------- */

function lintInternal(design: SimplifiedDesign): SimplifiedDesign {
  const next = cloneDesign(design);

  const designFlags = new Set<HallucinationFlag>(next.flags);

  // The set of resolved token *values* (e.g. "#162a3d"), normalized, so we can tell a raw
  // literal apart from one that simply happens to equal a declared token's value.
  const tokenValues = new Set<string>();
  for (const v of Object.values(next.tokens)) {
    const n = normalizeColor(v);
    if (n) tokenValues.add(n);
  }

  // Aggregates collected during the walk.
  let absoluteCount = 0;
  let flexCount = 0;
  let positionedCount = 0;
  let instanceCount = 0;
  let unresolvedInstanceCount = 0;
  let untokenizedNodeCount = 0;
  let genericNameCount = 0;

  const visit = (node: SimNode): void => {
    const nodeFlags = new Set<HallucinationFlag>(node.flags);

    /* ----- layout accounting (noAutoLayout) ----- */
    const layout: LayoutInfo | undefined = node.layout;
    if (layout?.position) {
      positionedCount++;
      if (layout.position === "absolute") absoluteCount++;
    }
    if (layout?.display === "flex") flexCount++;

    /* ----- unresolvedInstances ----- */
    if (node.instanceOf) {
      instanceCount++;
      if (!node.componentRef) {
        unresolvedInstanceCount++;
        nodeFlags.add("unresolvedInstances");
      }
    }

    /* ----- untokenizedValues ----- */
    if (hasUntokenizedColor(node, tokenValues)) {
      untokenizedNodeCount++;
      nodeFlags.add("untokenizedValues");
    }

    /* ----- genericLayerNames -----
     * Tracked design-level ONLY. A per-node flag here would mark the majority of wrapper
     * nodes (≈70% of a typical Figma tree has no semantic name), adding pure token bloat
     * with no actionable per-node signal — the (absent/generic) name is already visible on
     * the serialized node line. The design-level flag still warns "do not invent names". */
    if (hasGenericName(node)) {
      genericNameCount++;
    }

    // Commit per-node flags (deduped) or clear an empty array.
    if (nodeFlags.size) node.flags = [...nodeFlags];
    else delete node.flags;

    for (const child of node.children ?? []) visit(child);
  };

  visit(next.root);

  /* ----- roll up design-level flags ----- */

  if (untokenizedNodeCount > 0) designFlags.add("untokenizedValues");

  if (positionedCount > 0 && absoluteCount / positionedCount > ABSOLUTE_DOMINANCE_THRESHOLD) {
    designFlags.add("noAutoLayout");
  }

  if (unresolvedInstanceCount > 0) designFlags.add("unresolvedInstances");

  // Code Connect is never resolvable through the proxy; if any instances exist at all,
  // component identity is unverified.
  if (instanceCount > 0) designFlags.add("codeConnectUnavailable");

  if (next.meta.truncated === true) designFlags.add("treeTruncated");

  if (Object.keys(next.tokens).length > 0) designFlags.add("defaultModeOnlyVariables");

  if (genericNameCount >= GENERIC_NAME_DESIGN_THRESHOLD) designFlags.add("genericLayerNames");

  if (next.meta.screenshotResourceUri === undefined) designFlags.add("screenshotOmitted");

  next.flags = [...designFlags];
  return next;
}

/* ----------------------------------------------------------------------------
 * Rule predicates.
 * ------------------------------------------------------------------------- */

/**
 * A node carries an untokenized color when:
 *  - one of its {@link TokenRef}s resolved to a raw value with no semantic `name`
 *    (or only a var() fallback was usable, i.e. `fallbackUsed`), OR
 *  - one of its inline/style color props holds a concrete color literal that is not
 *    present among the design's declared token values.
 */
function hasUntokenizedColor(node: SimNode, tokenValues: Set<string>): boolean {
  for (const tok of node.tokens ?? []) {
    if (isUntokenizedRef(tok)) return true;
  }
  if (node.inlineStyle && hasUntokenizedColorBag(node.inlineStyle, tokenValues)) return true;
  return false;
}

function isUntokenizedRef(tok: TokenRef): boolean {
  if (!COLOR_PROPS.has(tok.property)) return false;
  // A var() fallback that could not be matched to a token name.
  if (tok.fallbackUsed) return true;
  // A concrete color value with no resolved semantic token name.
  if (!tok.name && tok.value && COLOR_LITERAL_RE.test(tok.value)) return true;
  return false;
}

function hasUntokenizedColorBag(
  bag: Record<string, string>,
  tokenValues: Set<string>,
): boolean {
  for (const [prop, value] of Object.entries(bag)) {
    if (!COLOR_PROPS.has(prop)) continue;
    if (!value || !COLOR_LITERAL_RE.test(value)) continue;
    const norm = normalizeColor(value);
    if (norm && tokenValues.has(norm)) continue; // value equals a declared token value
    return true;
  }
  return false;
}

/** A node has a generic/auto-generated name, or no semantic name at all. */
function hasGenericName(node: SimNode): boolean {
  const name = node.name;
  if (name === undefined || name.trim() === "") return true;
  return GENERIC_NAME_RE.test(name.trim());
}

/* ----------------------------------------------------------------------------
 * Color normalization for token-value equality checks.
 * ------------------------------------------------------------------------- */

/**
 * Normalizes a color literal so equal colors written differently still compare equal.
 * - hex is lowercased and #rgb / #rgba expanded to #rrggbb / #rrggbbaa.
 * - rgb()/rgba() are stripped of whitespace and lowercased.
 * Returns undefined for values that are not concrete color literals.
 */
function normalizeColor(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  const hex = v.match(/^#([0-9a-f]{3,8})$/);
  if (hex) {
    let digits = hex[1]!;
    if (digits.length === 3 || digits.length === 4) {
      digits = digits
        .split("")
        .map((c) => c + c)
        .join("");
    }
    return `#${digits}`;
  }
  const rgb = v.match(/^rgba?\(([^)]*)\)$/);
  if (rgb) {
    const parts = rgb[1]!
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    return `rgb(${parts.join(",")})`;
  }
  return undefined;
}

/* ----------------------------------------------------------------------------
 * Defensive deep clone (mutate the clone, leave the caller's design untouched).
 * ------------------------------------------------------------------------- */

function cloneDesign(design: SimplifiedDesign): SimplifiedDesign {
  return {
    ...design,
    tokens: { ...design.tokens },
    styles: { ...design.styles },
    assets: { ...design.assets },
    components: { ...design.components },
    meta: { ...design.meta },
    flags: [...design.flags],
    root: cloneNode(design.root),
  };
}

function cloneNode(node: SimNode): SimNode {
  const clone: SimNode = { ...node };
  if (node.geometry) clone.geometry = { ...node.geometry };
  if (node.layout) clone.layout = { ...node.layout };
  if (node.inlineStyle) clone.inlineStyle = { ...node.inlineStyle };
  if (node.tokens) clone.tokens = node.tokens.map((t) => ({ ...t }));
  if (node.flags) clone.flags = [...node.flags];
  if (node.children) clone.children = node.children.map(cloneNode);
  return clone;
}

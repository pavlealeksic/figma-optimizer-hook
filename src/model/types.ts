/**
 * THE SHARED CONTRACT.
 *
 * Every transform module (parser, serializers, precision linter, caching) is built
 * against the interfaces in this file. Keep this file dependency-free of runtime code
 * (types/interfaces only) so it can be imported anywhere without creating cycles.
 *
 * Pipeline:
 *   upstream get_design_context (React+Tailwind JSX string)
 *     --parser-->  SimplifiedDesign  (normalized, deduped, token-resolved)
 *       --precision linter-->  SimplifiedDesign + HallucinationFlag[]
 *         --serializer (A|B|C|passthrough)-->  string emitted to the model
 */

/* ----------------------------------------------------------------------------
 * Core type aliases
 * ------------------------------------------------------------------------- */

/** Where the design data originated (recorded on DesignMeta / ParserInputs). */
export type UpstreamTarget = "remote" | "local";
/** Output serialization format: A (min DSL), B (JSON), C (hybrid, default), passthrough. */
export type OutputFormat = "A" | "B" | "C" | "passthrough";

/* ----------------------------------------------------------------------------
 * Hallucination risk flags (precision)
 * ------------------------------------------------------------------------- */

export type HallucinationFlag =
  | "untokenizedValues"
  | "noAutoLayout"
  | "unresolvedInstances"
  | "codeConnectUnavailable"
  | "treeTruncated"
  | "defaultModeOnlyVariables"
  | "screenshotOmitted"
  | "genericLayerNames";

/* ----------------------------------------------------------------------------
 * SimplifiedDesign — the normalized model produced by the parser
 * ------------------------------------------------------------------------- */

export type NodeKind =
  | "frame"
  | "group"
  | "text"
  | "image"
  | "vector"
  | "instance"
  | "component"
  | "rectangle"
  | "ellipse"
  | "line"
  | "unknown";

export interface Geometry {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface LayoutInfo {
  display?: "flex" | "block" | "contents" | "grid" | "none";
  direction?: "row" | "col";
  gap?: number;
  /** [top, right, bottom, left] */
  padding?: [number, number, number, number];
  mainAxisAlign?: string;
  crossAxisAlign?: string;
  wrap?: boolean;
  grow?: boolean;
  shrink?: boolean;
  position?: "absolute" | "relative" | "sticky" | "fixed";
}

export interface TokenRef {
  /** css-ish property the token applies to, e.g. "color" | "background" | "borderColor" */
  property: string;
  /** semantic token name resolved from variable_defs, when matched */
  name?: string;
  /** resolved value, e.g. "#162a3d" */
  value: string;
  /** true when only a var() fallback was available and `name` could not be matched */
  fallbackUsed?: boolean;
}

export interface SimNode {
  /** data-node-id */
  id?: string;
  /** data-name (semantic layer name) */
  name?: string;
  kind: NodeKind;
  text?: string;
  geometry?: Geometry;
  layout?: LayoutInfo;
  /** reference into SimplifiedDesign.styles (deduped visual props) */
  styleRef?: string;
  /** style props that were not deduped */
  inlineStyle?: Record<string, string>;
  /** original className verbatim — kept for debug/passthrough serializers only */
  rawClassName?: string;
  tokens?: TokenRef[];
  /** reference into SimplifiedDesign.assets */
  assetRef?: string;
  /** reference into SimplifiedDesign.components (helper component reused by instances) */
  componentRef?: string;
  /** raw Figma instance id of the form `I<instanceId>;<componentNodeId>` */
  instanceOf?: string;
  flags?: HallucinationFlag[];
  children?: SimNode[];
}

export interface StyleEntry {
  /** a deduped bag of visual/layout css props referenced by a short content-hash id */
  props: Record<string, string>;
}

export interface ComponentEntry {
  /** e.g. "DropdownArrow" */
  name: string;
  nodeId?: string;
  /** the component's own subtree, defined once and referenced by instances */
  node: SimNode;
}

export interface DesignMeta {
  source: UpstreamTarget;
  fileKey?: string;
  nodeId?: string;
  nodesReturned: number;
  /** total node count from get_metadata when known */
  nodesTotal?: number;
  truncated: boolean;
  /** resource uri of the screenshot, if exposed as a resource_link */
  screenshotResourceUri?: string;
}

export interface SimplifiedDesign {
  root: SimNode;
  rootNodeId?: string;
  rootName?: string;
  /** merged variable_defs: semantic name -> resolved value */
  tokens: Record<string, string>;
  /** id -> deduped style */
  styles: Record<string, StyleEntry>;
  /** key -> asset url */
  assets: Record<string, string>;
  /** key -> helper component reused by instances */
  components: Record<string, ComponentEntry>;
  meta: DesignMeta;
  /** top-level (design-wide) risk flags */
  flags: HallucinationFlag[];
}

/* ----------------------------------------------------------------------------
 * Parser / serializer contracts
 * ------------------------------------------------------------------------- */

/** Side inputs the parser can fold into the model. */
export interface ParserInputs {
  /** raw get_design_context code text (React+Tailwind JSX) */
  code: string;
  /** merged get_variable_defs map (name -> value), if fetched */
  variableDefs?: Record<string, string>;
  /** raw get_metadata XML, if fetched (used for completeness + node totals) */
  metadataXml?: string;
  source: UpstreamTarget;
  fileKey?: string;
  nodeId?: string;
}

export interface ParseResult {
  design: SimplifiedDesign;
  /** true if parsing fully succeeded; when false the caller must fall back to passthrough */
  ok: boolean;
  /** human-readable reason when ok === false */
  reason?: string;
}

/** Parses the raw get_design_context code into a SimplifiedDesign. Must never throw. */
export type DesignParser = (inputs: ParserInputs) => ParseResult;

/** Serializes a SimplifiedDesign into the text the model will consume. */
export interface Serializer {
  format: OutputFormat;
  serialize(design: SimplifiedDesign): string;
}

/** Adds/derives HallucinationFlags on a parsed design (mutates or returns a new design). */
export type PrecisionLinter = (design: SimplifiedDesign) => SimplifiedDesign;

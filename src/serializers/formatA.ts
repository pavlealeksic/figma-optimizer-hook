/**
 * Format A — terse indentation DSL (minimum-token opt-in).
 *
 * One node per line, indentation encodes depth. A small header block prints the design
 * tables ($tokens, $styles, $assets, $components) as `$name=value` / `s1{...}` lines, then
 * the node tree under `$tree`. Aimed at the smallest practical token count.
 *
 * Example node line:
 *   frame#2931:3466 "Card" [753x60] @0,0 pad:16,16,16,16 gap:8 row pos:absolute {s1} "text"
 *
 * It may be lossy on rare CSS edge cases, but it preserves all of: ids, names, text,
 * geometry, layout, token refs (via $name), style refs, inline (non-deduped) styles, asset
 * refs, component refs, and instanceOf.
 */

import type { OutputFormat, Serializer, SimplifiedDesign } from "../model/types.js";
import { prepare, renderDslBody } from "./dsl.js";

export function serializeA(design: SimplifiedDesign): string {
  const deduped = prepare(design);
  const lines = renderDslBody(deduped, { includeTokenHeader: true });
  return lines.join("\n");
}

export const formatA: Serializer = {
  format: "A" as OutputFormat,
  serialize: serializeA,
};

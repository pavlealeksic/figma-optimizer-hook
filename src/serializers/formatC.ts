/**
 * Format C — hybrid high-fidelity serializer.
 *
 * Format A's compact tree structure PLUS an explicit @tokens table (rendered separately
 * from the inline $tokens header so a token-aware reader can find every semantic token in
 * one place) PLUS a screenshot pointer line referencing design.meta.screenshotResourceUri
 * when set. This is the format to use when fidelity matters more than absolute minimum
 * tokens: it gives the model the structure, the resolved token catalogue, and a handle to
 * the rendered screenshot resource.
 *
 * Layout:
 *   @screenshot <uri>            (only when meta.screenshotResourceUri is set)
 *   @tokens
 *     $Name=value
 *     ...
 *   <Format-A body: $styles / $assets / $components / @meta / $tree>
 */

import type { OutputFormat, Serializer, SimplifiedDesign } from "../model/types.js";
import { prepare, renderDslBody, renderTokenTable } from "./dsl.js";

const INDENT = "  ";

export function serializeC(design: SimplifiedDesign): string {
  const deduped = prepare(design);
  const lines: string[] = [];

  // 1. screenshot pointer (if available).
  if (deduped.meta.screenshotResourceUri) {
    lines.push(`@screenshot ${deduped.meta.screenshotResourceUri}`);
  }

  // 2. explicit @tokens table.
  const tokenLines = renderTokenTable(deduped.tokens);
  if (tokenLines.length) {
    lines.push("@tokens");
    for (const l of tokenLines) lines.push(INDENT + l);
  }

  // 3. the shared DSL body WITHOUT the redundant inline $tokens header (we already
  //    printed the explicit @tokens table above).
  const body = renderDslBody(deduped, { includeTokenHeader: false });
  for (const l of body) lines.push(l);

  return lines.join("\n");
}

export const formatC: Serializer = {
  format: "C" as OutputFormat,
  serialize: serializeC,
};

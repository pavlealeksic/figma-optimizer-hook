/**
 * Serializer registry.
 *
 * Maps an {@link OutputFormat} to its {@link Serializer}. The transform registry normally
 * short-circuits "passthrough" before reaching a serializer (it returns the upstream result
 * verbatim), so the passthrough serializer here is a safe fallback only: it emits the full
 * SimplifiedDesign as JSON so no facts are lost if it is ever invoked.
 */

import type { OutputFormat, Serializer, SimplifiedDesign } from "../model/types.js";
import { formatA } from "./formatA.js";
import { formatB } from "./formatB.js";
import { formatC } from "./formatC.js";

export { dedupeStyles } from "./dedup.js";
export { formatA } from "./formatA.js";
export { formatB } from "./formatB.js";
export { formatC } from "./formatC.js";

const passthrough: Serializer = {
  format: "passthrough" as OutputFormat,
  serialize(design: SimplifiedDesign): string {
    return JSON.stringify(design);
  },
};

export const serializers: Record<OutputFormat, Serializer> = {
  A: formatA,
  B: formatB,
  C: formatC,
  passthrough,
};

export function getSerializer(format: OutputFormat): Serializer {
  return serializers[format] ?? serializers.B;
}

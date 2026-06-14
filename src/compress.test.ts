import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { compressDesignContext } from "./compress.js";

const FIX = join(process.cwd(), "tests", "fixtures");
const read = (size: string, file: string) => readFileSync(join(FIX, size, file), "utf8");

describe("compressDesignContext", () => {
  it("compresses a dense screen and preserves facts", () => {
    const code = read("large", "design_context.txt");
    const variableDefs = JSON.parse(read("large", "variable_defs.json"));
    const res = compressDesignContext(code, { format: "C", variableDefs });

    expect(res.ok).toBe(true);
    expect(res.compressedTokens).toBeLessThan(res.originalTokens);
    // structure markers present, raw React gone
    expect(res.text).toContain("$tree");
    expect(res.text).toContain("@meta");
    expect(res.text).not.toContain("className");
    // real content survives
    expect(res.text).toContain("international user mobile");
    // design returned for downstream use
    expect(res.design).toBeDefined();
    expect(res.design!.flags).toContain("noAutoLayout");
  });

  it("never makes a trivial node larger (passthrough)", () => {
    const code = read("medium", "design_context.txt"); // a single <p>
    const res = compressDesignContext(code, { format: "C" });
    expect(res.ok).toBe(false); // not smaller -> passthrough
    expect(res.text).toBe(code); // original returned unchanged
  });

  it("passes through unparseable input without throwing", () => {
    const res = compressDesignContext("this is not figma code at all", { format: "C" });
    expect(res.ok).toBe(false);
    expect(res.text).toBe("this is not figma code at all");
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { transformPayload } from "./hook.js";

const FIX = join(process.cwd(), "tests", "fixtures");
const read = (size: string, file: string) => readFileSync(join(FIX, size, file), "utf8");
const designCode = read("large", "design_context.txt");
const trivialCode = read("medium", "design_context.txt");

function payload(toolResponse: unknown, toolName = "mcp__figma__get_design_context") {
  return { hook_event_name: "PostToolUse", tool_name: toolName, tool_input: {}, tool_response: toolResponse };
}

function textOf(out: ReturnType<typeof transformPayload>): string {
  const o = out!.hookSpecificOutput.updatedToolOutput as { content: { type: string; text?: string }[] };
  return o.content.find((b) => b.type === "text")!.text!;
}

describe("hook transformPayload — happy path", () => {
  it("rewrites a content-array get_design_context result, mirroring shape", () => {
    const out = transformPayload(payload({ content: [{ type: "text", text: designCode }] }));
    expect(out).toBeDefined();
    expect(out!.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    const text = textOf(out);
    expect(text).toContain("$tree");
    expect(text.length).toBeLessThan(designCode.length); // smaller
    expect(text).not.toContain("className"); // raw React gone
  });

  it("handles the real bare-array tool_response (verified live Figma shape)", () => {
    // tool_response IS the content-block array (not { content: [...] }), with the code first
    // followed by Figma's instruction/notes blocks and a screenshot.
    const blocks: unknown[] = [
      { type: "text", text: designCode },
      { type: "text", text: "SUPER CRITICAL: convert this code to the target stack..." },
      { type: "text", text: "Node ids have been added..." },
      { type: "image", data: "x", mimeType: "image/png" },
    ];
    const out = transformPayload(payload(blocks));
    expect(out).toBeDefined();
    const arr = out!.hookSpecificOutput.updatedToolOutput as { type: string; text?: string }[];
    expect(Array.isArray(arr)).toBe(true);
    // the code block is compressed...
    expect(arr.some((b) => b.type === "text" && b.text?.includes("$tree"))).toBe(true);
    // ...and Figma's other blocks (notes + screenshot) are preserved verbatim.
    expect(arr.some((b) => b.type === "text" && b.text?.startsWith("SUPER CRITICAL"))).toBe(true);
    expect(arr.some((b) => b.type === "image")).toBe(true);
  });

  it("handles a bare-string tool_response", () => {
    const out = transformPayload(payload(designCode));
    expect(out).toBeDefined();
    expect(typeof out!.hookSpecificOutput.updatedToolOutput).toBe("string");
    expect(out!.hookSpecificOutput.updatedToolOutput as string).toContain("$tree");
  });

  it("handles a { content: string } tool_response", () => {
    const out = transformPayload(payload({ content: designCode }));
    expect(out).toBeDefined();
    const o = out!.hookSpecificOutput.updatedToolOutput as { content: string };
    expect(o.content).toContain("$tree");
  });

  it("preserves non-text blocks (e.g. a screenshot) alongside the compressed code", () => {
    const out = transformPayload(
      payload({ content: [{ type: "text", text: designCode }, { type: "image", data: "x", mimeType: "image/png" }] }),
    );
    const o = out!.hookSpecificOutput.updatedToolOutput as { content: { type: string }[] };
    expect(o.content.some((b) => b.type === "image")).toBe(true);
  });
});

describe("hook transformPayload — never breaks the tool (passthrough => undefined)", () => {
  it("ignores non-figma tools", () => {
    expect(transformPayload(payload({ content: [{ type: "text", text: designCode }] }, "Bash"))).toBeUndefined();
    expect(transformPayload(payload(designCode, "mcp__other__get_design_context"))).toBeDefined(); // matches by suffix
  });

  it("ignores get_screenshot / non-target figma tools", () => {
    expect(transformPayload(payload(designCode, "mcp__figma__get_screenshot"))).toBeUndefined();
  });

  it("returns undefined when tool_response has no design code", () => {
    expect(transformPayload(payload({ content: [{ type: "text", text: "hello world" }] }))).toBeUndefined();
    expect(transformPayload(payload("just some prose"))).toBeUndefined();
  });

  it("returns undefined on a trivial node (never makes it larger)", () => {
    expect(transformPayload(payload({ content: [{ type: "text", text: trivialCode }] }))).toBeUndefined();
  });

  it("returns undefined for malformed / missing fields", () => {
    expect(transformPayload({})).toBeUndefined();
    expect(transformPayload({ tool_name: "mcp__figma__get_design_context" })).toBeUndefined(); // no tool_response
    expect(transformPayload(payload(null))).toBeUndefined();
    expect(transformPayload(payload(42))).toBeUndefined();
    expect(transformPayload(payload({ content: 42 }))).toBeUndefined();
    expect(transformPayload({ tool_name: 123, tool_response: designCode } as never)).toBeUndefined();
  });

  it("never throws on garbage input", () => {
    expect(() => transformPayload({ tool_name: "mcp__figma__get_design_context", tool_response: { content: [{ type: "text", text: "<div className={" }] } })).not.toThrow();
  });
});

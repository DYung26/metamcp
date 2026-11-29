import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { getAppToolAliases } from "./app-tool-names";

function tool(name: string, visibility?: string[]): Tool {
  return {
    name,
    inputSchema: { type: "object" },
    _meta: { ui: { resourceUri: "ui://skill-config/app.html", visibility } },
  };
}

describe("MCP app tool aliases", () => {
  it("preserves original names only for app-only tools", () => {
    const aliases = getAppToolAliases(
      [
        tool("skilljack__skill-config"),
        tool("skilljack__skill-config-set-static-mode", ["app"]),
        tool("skilljack__shared", ["model", "app"]),
      ],
      () => false,
    );
    expect([...aliases]).toEqual([
      [
        "skill-config-set-static-mode",
        "skilljack__skill-config-set-static-mode",
      ],
    ]);
  });

  it("skips ambiguous, canonical, and reserved names", () => {
    const aliases = getAppToolAliases(
      [
        tool("a__duplicate", ["app"]),
        tool("b__duplicate", ["app"]),
        tool("c__duplicate", ["app"]),
        tool("a__b__target", ["app"]),
        tool("b__target"),
        tool("a__reserved", ["app"]),
        tool("private__cross-visibility", ["app"]),
        tool("public__cross-visibility"),
      ],
      (name) => name === "reserved",
    );
    expect(aliases.size).toBe(0);
  });
});

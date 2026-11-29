import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { getToolUiResourceUris } from "./resource-uri";
import { parseToolName } from "./tool-name-parser";

export function getAppToolAliases(
  tools: readonly Tool[],
  isReservedName: (name: string) => boolean,
): Map<string, string> {
  const names = new Set(tools.map((tool) => tool.name));
  const upstreamNameCounts = new Map<string, number>();
  for (const tool of tools) {
    const name = parseToolName(tool.name)?.originalToolName;
    if (name) {
      upstreamNameCounts.set(name, (upstreamNameCounts.get(name) ?? 0) + 1);
    }
  }
  const aliases = new Map<string, string>();

  for (const tool of tools) {
    const visibility = (tool._meta?.ui as { visibility?: unknown } | undefined)
      ?.visibility;
    if (
      !Array.isArray(visibility) ||
      visibility.length !== 1 ||
      visibility[0] !== "app" ||
      getToolUiResourceUris(tool._meta).length === 0
    )
      continue;

    const name = parseToolName(tool.name)?.originalToolName;
    if (
      name &&
      upstreamNameCounts.get(name) === 1 &&
      !names.has(name) &&
      !isReservedName(name)
    ) {
      aliases.set(name, tool.name);
    }
  }

  return aliases;
}

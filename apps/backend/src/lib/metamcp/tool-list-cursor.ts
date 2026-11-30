import { createHash } from "node:crypto";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

export function getToolListSnapshotId(
  tools: readonly { name: string }[],
): string {
  return createHash("sha256")
    .update(JSON.stringify(tools.map(({ name }) => name)))
    .digest("base64url");
}

export function readToolListCursor(cursor: string): {
  snapshotId: string;
  offset: number;
} {
  if (cursor.length <= 256) {
    try {
      const decoded = JSON.parse(
        Buffer.from(cursor, "base64url").toString("utf8"),
      );
      if (
        typeof decoded?.snapshotId === "string" &&
        /^[a-zA-Z0-9_-]{43}$/.test(decoded.snapshotId) &&
        Number.isSafeInteger(decoded.offset) &&
        decoded.offset > 0
      ) {
        return decoded;
      }
    } catch {
      // Report malformed cursors as an invalid MCP parameter.
    }
  }
  throw new McpError(
    ErrorCode.InvalidParams,
    "Invalid tools/list cursor. Start a new listing without a cursor.",
  );
}

export function writeToolListCursor(
  snapshotId: string,
  offset: number,
): string {
  return Buffer.from(JSON.stringify({ snapshotId, offset })).toString(
    "base64url",
  );
}

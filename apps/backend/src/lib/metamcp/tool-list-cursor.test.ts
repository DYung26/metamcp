import { describe, expect, it } from "vitest";

import {
  getToolListSnapshotId,
  readToolListCursor,
  writeToolListCursor,
} from "./tool-list-cursor";

describe("tools/list cursor", () => {
  it("keeps the offset when a new connection builds the same ordered list", () => {
    const tools = [{ name: "admin" }, { name: "server__tool" }];
    const cursor = writeToolListCursor(getToolListSnapshotId(tools), 1);
    const rebuilt = tools.map((tool) => ({ ...tool }));
    expect(readToolListCursor(cursor)).toEqual({
      snapshotId: getToolListSnapshotId(rebuilt),
      offset: 1,
    });
  });

  it("changes identity when the ordered list changes", () => {
    const tools = [{ name: "a" }, { name: "b" }];
    const original = getToolListSnapshotId(tools);
    expect(getToolListSnapshotId(tools.slice(1))).not.toBe(original);
    expect(getToolListSnapshotId([...tools].reverse())).not.toBe(original);
  });

  it.each(["", "invalid", writeToolListCursor("legacy-id", 100)])(
    "rejects invalid or legacy cursors instead of returning page one",
    (cursor) =>
      expect(() => readToolListCursor(cursor)).toThrow(
        "Invalid tools/list cursor",
      ),
  );
});

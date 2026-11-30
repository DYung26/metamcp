import { describe, expect, it } from "vitest";

import { planServerPartitions } from "./server-partition-plan";
import { isToolInPartition } from "./tool-partition";

describe("server partition plans", () => {
  it("keeps 886 tools together and grows when a new group exceeds the budget", () => {
    const servers = [
      { serverName: "a", toolCount: 600 },
      { serverName: "b", toolCount: 286 },
    ];
    expect(planServerPartitions(servers, 900, 1)).toHaveLength(1);
    servers.push({ serverName: "c", toolCount: 90 });
    const plan = planServerPartitions(servers, 900, 1);
    expect(plan).toHaveLength(2);
    expect(plan.every((partition) => partition.toolCount <= 900)).toBe(true);
    expect(planServerPartitions([...servers].reverse(), 900, 1)).toEqual(plan);
    for (const { serverName } of servers) {
      const partition = plan.find(({ serverNames }) =>
        serverNames.has(serverName),
      )!;
      expect(
        isToolInPartition(`${serverName}__launcher`, {
          ...partition,
          index: 0,
          total: 2,
        }),
      ).toBe(true);
      expect(
        isToolInPartition(`${serverName}__private-action`, {
          ...partition,
          index: 0,
          total: 2,
        }),
      ).toBe(true);
    }
  });

  it("preserves requested endpoint slots and isolates oversized servers", () => {
    const plan = planServerPartitions(
      [
        { serverName: "oversized", toolCount: 1100 },
        { serverName: "other", toolCount: 10 },
      ],
      900,
      3,
    );
    expect(plan.map(({ toolCount }) => toolCount)).toEqual([1100, 10, 0]);
  });
});

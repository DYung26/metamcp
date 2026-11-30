import type { Request, Response } from "express";

import type { ApiKeyAuthenticatedRequest } from "@/middleware/api-key-oauth.middleware";

import {
  getNamespaceServerToolCounts,
  planNamespacePartitions,
} from "../../lib/metamcp/server-partitions";
import type { ToolPartition } from "../../lib/metamcp/tool-partition";

export async function resolveToolPartition(
  req: Request,
  res: Response,
): Promise<ToolPartition | null> {
  const endpoint = req as ApiKeyAuthenticatedRequest;
  const indexParam = req.query.toolPartition ?? "0";
  const totalParam = req.query.toolPartitions;
  const validNumber = (value: unknown) =>
    typeof value === "string" &&
    /^\d+$/.test(value) &&
    Number.isSafeInteger(Number(value));
  if (
    !validNumber(indexParam) ||
    (totalParam !== undefined && !validNumber(totalParam))
  ) {
    res.status(400).json({ error: "Invalid tool partition index or count" });
    return null;
  }

  const inventory = await getNamespaceServerToolCounts([
    endpoint.namespaceUuid,
  ]);
  const plan = planNamespacePartitions(
    inventory.get(endpoint.namespaceUuid) ?? [],
    endpoint.toolPartitionCount,
    endpoint.endpoint.enable_metamcp_admin_tools,
  );
  const index = Number(indexParam);
  if (
    index >= plan.length ||
    (totalParam !== undefined &&
      Number(totalParam) !== plan.length &&
      Number(totalParam) !== endpoint.toolPartitionCount)
  ) {
    res
      .status(400)
      .json({ error: "Invalid tool partition", partitionCount: plan.length });
    return null;
  }
  return { index, total: plan.length, serverNames: plan[index].serverNames };
}

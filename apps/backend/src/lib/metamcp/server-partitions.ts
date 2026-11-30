import { and, eq, inArray, sql } from "drizzle-orm";

import { db } from "../../db";
import {
  mcpServersTable,
  namespaceServerMappingsTable,
  namespaceToolMappingsTable,
  toolsTable,
} from "../../db/schema";
import { getAdminToolsForMcp } from "../admin-mcp/tools-registry";
import {
  planServerPartitions,
  type ServerToolCount,
} from "./server-partition-plan";
import { sanitizeName } from "./utils";

const configuredLimit = Number.parseInt(
  process.env.MCP_TOOLS_LIST_MAX_TOOLS || "1000",
  10,
);
export const maxExposedTools = Number.isFinite(configuredLimit)
  ? Math.max(1, Math.min(configuredLimit, 1000))
  : 1000;

export async function getNamespaceServerToolCounts(namespaceUuids: string[]) {
  const inventory = new Map<string, ServerToolCount[]>();
  if (!namespaceUuids.length) return inventory;
  const rows = await db
    .select({
      namespaceUuid: namespaceServerMappingsTable.namespace_uuid,
      serverName: mcpServersTable.name,
      toolCount:
        sql<number>`count(${toolsTable.uuid}) filter (where ${namespaceToolMappingsTable.status} is distinct from 'INACTIVE')`.mapWith(
          Number,
        ),
    })
    .from(namespaceServerMappingsTable)
    .innerJoin(
      mcpServersTable,
      eq(mcpServersTable.uuid, namespaceServerMappingsTable.mcp_server_uuid),
    )
    .leftJoin(toolsTable, eq(toolsTable.mcp_server_uuid, mcpServersTable.uuid))
    .leftJoin(
      namespaceToolMappingsTable,
      and(
        eq(
          namespaceToolMappingsTable.namespace_uuid,
          namespaceServerMappingsTable.namespace_uuid,
        ),
        eq(namespaceToolMappingsTable.mcp_server_uuid, mcpServersTable.uuid),
        eq(namespaceToolMappingsTable.tool_uuid, toolsTable.uuid),
      ),
    )
    .where(
      and(
        inArray(namespaceServerMappingsTable.namespace_uuid, namespaceUuids),
        eq(namespaceServerMappingsTable.status, "ACTIVE"),
        eq(mcpServersTable.enabled, true),
        eq(mcpServersTable.error_status, "NONE"),
      ),
    )
    .groupBy(
      namespaceServerMappingsTable.namespace_uuid,
      mcpServersTable.uuid,
      mcpServersTable.name,
    );
  for (const { namespaceUuid, serverName, toolCount } of rows) {
    let servers = inventory.get(namespaceUuid);
    if (!servers) {
      servers = [];
      inventory.set(namespaceUuid, servers);
    }
    servers.push({
      serverName: sanitizeName(serverName).split("__", 1)[0],
      toolCount,
    });
  }
  return inventory;
}

export function planNamespacePartitions(
  servers: readonly ServerToolCount[],
  minimumPartitions: number,
  adminToolsEnabled: boolean,
) {
  const reserved = adminToolsEnabled ? getAdminToolsForMcp().length : 0;
  const hardLimit = Math.max(1, maxExposedTools - reserved);
  // An oversized server gets a dedicated endpoint, with the normal hard tool cap.
  return planServerPartitions(
    servers,
    Math.max(1, Math.min(900 - reserved, hardLimit)),
    minimumPartitions,
  );
}

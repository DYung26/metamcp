import http from "node:http";
import { AddressInfo } from "node:net";

import type { DatabaseEndpoint } from "@repo/zod-types";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const validateApiKeyMock = vi.fn();
vi.mock("../db/repositories/api-keys.repo", () => ({
  ApiKeysRepository: vi.fn().mockImplementation(() => ({
    validateApiKey: validateApiKeyMock,
  })),
}));

import {
  type ApiKeyAuthenticatedRequest,
  authenticateApiKey,
} from "./api-key-oauth.middleware";

const ORIGINAL_APP_URL = process.env.APP_URL;

function createEndpoint(
  overrides: Partial<DatabaseEndpoint>,
): DatabaseEndpoint {
  return {
    uuid: "endpoint-uuid-1",
    name: "unified",
    description: null,
    namespace_uuid: "namespace-uuid-1",
    enable_api_key_auth: true,
    enable_oauth: true,
    enable_max_rate: false,
    enable_client_max_rate: false,
    max_rate: null,
    max_rate_seconds: null,
    client_max_rate: null,
    client_max_rate_seconds: null,
    client_max_rate_strategy: null,
    client_max_rate_strategy_key: null,
    use_query_param_auth: false,
    enable_metamcp_admin_tools: false,
    user_id: "user-1",
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

async function startMiddlewareServer(endpoint: DatabaseEndpoint) {
  const app = express();
  app.use("/metamcp", (req, _res, next) => {
    const authReq = req as ApiKeyAuthenticatedRequest;
    authReq.endpoint = endpoint;
    authReq.endpointName = endpoint.name;
    authReq.namespaceUuid = endpoint.namespace_uuid;
    authReq.toolPartitionCount = 1;
    next();
  });
  app.post("/metamcp/:endpoint_name/mcp", authenticateApiKey, (_req, res) => {
    res.json({ ok: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("authenticateApiKey OAuth challenge responses", () => {
  beforeEach(() => {
    process.env.APP_URL = "https://vps-mcp.dyung.me";
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.APP_URL = ORIGINAL_APP_URL;
    vi.restoreAllMocks();
  });

  it("advertises path-scoped resource_metadata in WWW-Authenticate for unauthenticated OAuth endpoints", async () => {
    const server = await startMiddlewareServer(
      createEndpoint({ enable_oauth: true, enable_api_key_auth: true }),
    );
    try {
      const response = await fetch(
        `${server.baseUrl}/metamcp/unified/mcp?toolPartition=1`,
        { method: "POST" },
      );

      expect(response.status).toBe(401);
      const expectedMetadataUrl =
        "https://vps-mcp.dyung.me/.well-known/oauth-protected-resource/metamcp/unified/mcp";
      expect(response.headers.get("www-authenticate")).toBe(
        `Bearer realm="MetaMCP", scope="admin", resource_metadata="${expectedMetadataUrl}"`,
      );

      const body = (await response.json()) as { resource_metadata?: string };
      expect(body.resource_metadata).toBe(expectedMetadataUrl);
    } finally {
      await server.close();
    }
  });

  it("includes WWW-Authenticate invalid_token challenge when rejecting an invalid OAuth token", async () => {
    const server = await startMiddlewareServer(
      createEndpoint({ enable_oauth: true, enable_api_key_auth: false }),
    );
    try {
      const response = await fetch(`${server.baseUrl}/metamcp/unified/mcp`, {
        method: "POST",
        headers: { Authorization: "Bearer invalid-token" },
      });

      expect(response.status).toBe(401);
      const expectedMetadataUrl =
        "https://vps-mcp.dyung.me/.well-known/oauth-protected-resource/metamcp/unified/mcp";
      expect(response.headers.get("www-authenticate")).toBe(
        `Bearer realm="MetaMCP", error="invalid_token", scope="admin", resource_metadata="${expectedMetadataUrl}"`,
      );

      const body = (await response.json()) as {
        error: string;
        resource_metadata?: string;
      };
      expect(body.error).toBe("invalid_token");
      expect(body.resource_metadata).toBe(expectedMetadataUrl);
    } finally {
      await server.close();
    }
  });

  it("omits WWW-Authenticate header when OAuth is disabled and only API key auth is enabled", async () => {
    const server = await startMiddlewareServer(
      createEndpoint({ enable_oauth: false, enable_api_key_auth: true }),
    );
    try {
      const response = await fetch(`${server.baseUrl}/metamcp/unified/mcp`, {
        method: "POST",
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBeNull();
    } finally {
      await server.close();
    }
  });
});

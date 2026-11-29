import type { DatabaseEndpoint } from "@repo/zod-types";
import type express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../db/repositories/api-keys.repo", () => ({
  ApiKeysRepository: class {
    validateApiKey = vi.fn();
  },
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

function createMockRequest(
  endpoint: DatabaseEndpoint,
  options: {
    originalUrl: string;
    headers?: Record<string, string>;
  },
): ApiKeyAuthenticatedRequest {
  const headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );

  return {
    endpoint,
    endpointName: endpoint.name,
    namespaceUuid: endpoint.namespace_uuid,
    toolPartitionCount: 1,
    originalUrl: options.originalUrl,
    url: options.originalUrl,
    headers,
    query: {},
    protocol: "https",
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as ApiKeyAuthenticatedRequest;
}

function createMockResponse() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let jsonBody: unknown;

  const res = {
    set(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: unknown) {
      jsonBody = body;
      return res;
    },
  } as unknown as express.Response;

  return {
    res,
    getStatus: () => statusCode,
    getHeader: (name: string) => headers.get(name.toLowerCase()) ?? null,
    getBody: <T>() => jsonBody as T,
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
    const endpoint = createEndpoint({
      enable_oauth: true,
      enable_api_key_auth: true,
    });
    const req = createMockRequest(endpoint, {
      originalUrl: "/metamcp/unified/mcp?toolPartition=1",
    });
    const response = createMockResponse();
    const next = vi.fn();

    await authenticateApiKey(req, response.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.getStatus()).toBe(401);
    const expectedMetadataUrl =
      "https://vps-mcp.dyung.me/.well-known/oauth-protected-resource/metamcp/unified/mcp";
    expect(response.getHeader("www-authenticate")).toBe(
      `Bearer realm="MetaMCP", scope="admin", resource_metadata="${expectedMetadataUrl}"`,
    );
    expect(
      response.getBody<{ resource_metadata?: string }>().resource_metadata,
    ).toBe(expectedMetadataUrl);
  });

  it("includes WWW-Authenticate invalid_token challenge when rejecting an invalid OAuth token", async () => {
    const endpoint = createEndpoint({
      enable_oauth: true,
      enable_api_key_auth: false,
    });
    const req = createMockRequest(endpoint, {
      originalUrl: "/metamcp/unified/mcp",
      headers: { Authorization: "Bearer invalid-token" },
    });
    const response = createMockResponse();
    const next = vi.fn();

    await authenticateApiKey(req, response.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.getStatus()).toBe(401);
    const expectedMetadataUrl =
      "https://vps-mcp.dyung.me/.well-known/oauth-protected-resource/metamcp/unified/mcp";
    expect(response.getHeader("www-authenticate")).toBe(
      `Bearer realm="MetaMCP", error="invalid_token", scope="admin", resource_metadata="${expectedMetadataUrl}"`,
    );

    const body = response.getBody<{
      error: string;
      resource_metadata?: string;
    }>();
    expect(body.error).toBe("invalid_token");
    expect(body.resource_metadata).toBe(expectedMetadataUrl);
  });

  it("omits WWW-Authenticate header when an invalid X-API-Key is sent to a dual API-key and OAuth endpoint", async () => {
    const endpoint = createEndpoint({
      enable_oauth: true,
      enable_api_key_auth: true,
    });
    const req = createMockRequest(endpoint, {
      originalUrl: "/metamcp/unified/mcp",
      headers: { "X-API-Key": "invalid-api-key" },
    });
    const response = createMockResponse();
    const next = vi.fn();

    await authenticateApiKey(req, response.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.getStatus()).toBe(401);
    expect(response.getHeader("www-authenticate")).toBeNull();
    expect(
      response.getBody<{ resource_metadata?: string }>().resource_metadata,
    ).toBeUndefined();
  });

  it("includes WWW-Authenticate invalid_token challenge when an invalid Bearer token is sent to a dual API-key and OAuth endpoint", async () => {
    const endpoint = createEndpoint({
      enable_oauth: true,
      enable_api_key_auth: true,
    });
    const req = createMockRequest(endpoint, {
      originalUrl: "/metamcp/unified/mcp",
      headers: { Authorization: "Bearer invalid-bearer-token" },
    });
    const response = createMockResponse();
    const next = vi.fn();

    await authenticateApiKey(req, response.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.getStatus()).toBe(401);
    const expectedMetadataUrl =
      "https://vps-mcp.dyung.me/.well-known/oauth-protected-resource/metamcp/unified/mcp";
    expect(response.getHeader("www-authenticate")).toBe(
      `Bearer realm="MetaMCP", error="invalid_token", scope="admin", resource_metadata="${expectedMetadataUrl}"`,
    );
    expect(
      response.getBody<{ resource_metadata?: string }>().resource_metadata,
    ).toBe(expectedMetadataUrl);
  });

  it("omits WWW-Authenticate header when OAuth is disabled and only API key auth is enabled", async () => {
    const endpoint = createEndpoint({
      enable_oauth: false,
      enable_api_key_auth: true,
    });
    const req = createMockRequest(endpoint, {
      originalUrl: "/metamcp/unified/mcp",
    });
    const response = createMockResponse();
    const next = vi.fn();

    await authenticateApiKey(req, response.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.getStatus()).toBe(401);
    expect(response.getHeader("www-authenticate")).toBeNull();
  });
});

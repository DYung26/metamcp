import http from "node:http";
import { AddressInfo } from "node:net";

import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../db/repositories", () => ({
  oauthRepository: {
    upsertClient: vi.fn().mockResolvedValue(undefined),
  },
}));

import metadataRouter from "./metadata";
import registrationRouter from "./registration";
import {
  buildProtectedResourceMetadataUrl,
  resolveProtectedResourceUrl,
  validateRedirectUri,
} from "./utils";

const ORIGINAL_APP_URL = process.env.APP_URL;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

async function startRouterServer(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use(router);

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

describe("OAuth discovery metadata and registration", () => {
  beforeEach(() => {
    process.env.APP_URL = "https://vps-mcp.dyung.me";
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.APP_URL = ORIGINAL_APP_URL;
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it("serves path-scoped protected resource metadata matching the MCP endpoint URL", async () => {
    const server = await startRouterServer(metadataRouter);
    try {
      const response = await fetch(
        `${server.baseUrl}/.well-known/oauth-protected-resource/metamcp/unified/mcp`,
      );
      expect(response.status).toBe(200);

      const body = (await response.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      expect(body.resource).toBe(
        "https://vps-mcp.dyung.me/metamcp/unified/mcp",
      );
      expect(body.authorization_servers).toEqual(["https://vps-mcp.dyung.me"]);
    } finally {
      await server.close();
    }
  });

  it("serves root protected resource metadata for backward compatibility", async () => {
    const server = await startRouterServer(metadataRouter);
    try {
      const response = await fetch(
        `${server.baseUrl}/.well-known/oauth-protected-resource`,
      );
      expect(response.status).toBe(200);

      const body = (await response.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      expect(body.resource).toBe("https://vps-mcp.dyung.me/");
      expect(body.authorization_servers).toEqual(["https://vps-mcp.dyung.me"]);
    } finally {
      await server.close();
    }
  });

  it("rejects traversal segments in protected resource metadata paths", async () => {
    const server = await startRouterServer(metadataRouter);
    try {
      const url = new URL(server.baseUrl);
      const statusCode = await new Promise<number | undefined>(
        (resolve, reject) => {
          const req = http.get(
            {
              hostname: url.hostname,
              port: url.port,
              path: "/.well-known/oauth-protected-resource/%2e%2e/secret",
            },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          );
          req.on("error", reject);
        },
      );
      expect(statusCode).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("matches authorization server metadata issuer with protected resource authorization_servers", async () => {
    process.env.APP_URL = "https://vps-mcp.dyung.me/";
    const server = await startRouterServer(metadataRouter);
    try {
      const [prmRes, asRes] = await Promise.all([
        fetch(
          `${server.baseUrl}/.well-known/oauth-protected-resource/metamcp/unified/mcp`,
        ),
        fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`),
      ]);

      expect(prmRes.status).toBe(200);
      expect(asRes.status).toBe(200);

      const prm = (await prmRes.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      const asMeta = (await asRes.json()) as {
        issuer: string;
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint: string;
      };

      expect(prm.resource).toBe("https://vps-mcp.dyung.me/metamcp/unified/mcp");
      expect(asMeta.issuer).toBe("https://vps-mcp.dyung.me");
      expect(asMeta.issuer).toBe(prm.authorization_servers[0]);
      expect(asMeta.authorization_endpoint).toBe(
        "https://vps-mcp.dyung.me/oauth/authorize",
      );
      expect(asMeta.token_endpoint).toBe(
        "https://vps-mcp.dyung.me/oauth/token",
      );
      expect(asMeta.registration_endpoint).toBe(
        "https://vps-mcp.dyung.me/oauth/register",
      );
    } finally {
      await server.close();
    }
  });

  it("uses APP_URL rather than internal host in dynamic client registration responses", async () => {
    const server = await startRouterServer(registrationRouter);
    try {
      const postRes = await fetch(`${server.baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Antigravity CLI",
          redirect_uris: ["https://antigravity.google/oauth-callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });

      expect(postRes.status).toBe(201);
      const created = (await postRes.json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
      };
      expect(created.authorization_endpoint).toBe(
        "https://vps-mcp.dyung.me/oauth/authorize",
      );
      expect(created.token_endpoint).toBe(
        "https://vps-mcp.dyung.me/oauth/token",
      );

      const infoRes = await fetch(`${server.baseUrl}/oauth/register`);
      expect(infoRes.status).toBe(200);
      const info = (await infoRes.json()) as { registration_endpoint: string };
      expect(info.registration_endpoint).toBe(
        "https://vps-mcp.dyung.me/oauth/register",
      );
    } finally {
      await server.close();
    }
  });
});

describe("OAuth URL and redirect URI utilities", () => {
  afterEach(() => {
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it("builds path-scoped protected resource metadata URLs without query strings", () => {
    expect(
      buildProtectedResourceMetadataUrl(
        "https://vps-mcp.dyung.me/",
        "/metamcp/unified/mcp?toolPartition=1",
      ),
    ).toBe(
      "https://vps-mcp.dyung.me/.well-known/oauth-protected-resource/metamcp/unified/mcp",
    );

    expect(
      buildProtectedResourceMetadataUrl("https://vps-mcp.dyung.me", "/"),
    ).toBe("https://vps-mcp.dyung.me/.well-known/oauth-protected-resource");
  });

  it("rejects malformed or double-slash resource metadata paths", () => {
    expect(
      resolveProtectedResourceUrl(
        "https://vps-mcp.dyung.me",
        "/.well-known/oauth-protected-resource//evil.example/mcp",
      ),
    ).toBeNull();
    expect(
      resolveProtectedResourceUrl(
        "https://vps-mcp.dyung.me",
        "/.well-known/oauth-protected-resource/metamcp/../admin",
      ),
    ).toBeNull();
  });

  it("allows HTTPS and loopback redirect URIs in production while blocking private LAN and plain HTTP", () => {
    process.env.NODE_ENV = "production";

    expect(
      validateRedirectUri("https://antigravity.google/oauth-callback"),
    ).toBe(true);
    expect(validateRedirectUri("http://127.0.0.1:43210/callback")).toBe(true);
    expect(validateRedirectUri("http://localhost:8080/callback")).toBe(true);
    expect(validateRedirectUri("http://[::1]:8080/callback")).toBe(true);

    expect(validateRedirectUri("http://example.com/callback")).toBe(false);
    expect(validateRedirectUri("https://192.168.1.10/callback")).toBe(false);
    expect(validateRedirectUri("https://10.0.0.5/callback")).toBe(false);
    expect(validateRedirectUri("https://172.16.0.1/callback")).toBe(false);
  });
});

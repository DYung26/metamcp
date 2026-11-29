import express from "express";

import logger from "@/utils/logger";

import { getBaseUrl, resolveProtectedResourceUrl } from "./utils";

const metadataRouter = express.Router();

const PROTECTED_RESOURCE_METADATA_ROUTE =
  /^\/\.well-known\/oauth-protected-resource(?:\/.*)?$/;

/**
 * OAuth 2.0 Protected Resource Metadata endpoint
 * Implementation follows RFC 9728 and MCP OAuth specification
 * https://datatracker.ietf.org/doc/rfc9728/
 * https://modelcontextprotocol.io/specification/draft/basic/authorization
 */
metadataRouter.get(PROTECTED_RESOURCE_METADATA_ROUTE, async (req, res) => {
  try {
    const baseUrl = getBaseUrl(req);
    const resourceUrl = resolveProtectedResourceUrl(baseUrl, req.path);

    if (!resourceUrl) {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "Invalid protected resource metadata path",
      });
    }

    const metadata = {
      resource: resourceUrl,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: ["admin"],
      resource_name: "MetaMCP Protected Resource",
      dpop_bound_access_tokens_required: false,
      authorization_details_types_supported: ["mcp_endpoint_access"],
      resource_server_capabilities: {
        token_types_supported: ["Bearer"],
        introspection_endpoint: `${baseUrl}/oauth/introspect`,
        revocation_endpoint: `${baseUrl}/oauth/revoke`,
      },
    };

    res.set({
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET",
      "Access-Control-Allow-Headers": "Content-Type",
    });

    return res.json(metadata);
  } catch (error) {
    logger.error(
      "Error generating OAuth protected resource metadata:",
      error,
    );
    return res.status(500).json({
      error: "internal_server_error",
      error_description: "Failed to generate OAuth metadata",
    });
  }
});

/**
 * OAuth 2.0 Authorization Server Metadata endpoint
 * Implementation follows RFC 8414 for OAuth 2.0 Authorization Server Metadata
 */
metadataRouter.get(
  "/.well-known/oauth-authorization-server",
  async (req, res) => {
    try {
      const baseUrl = getBaseUrl(req);

      const metadata = {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        userinfo_endpoint: `${baseUrl}/oauth/userinfo`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: [
          "client_secret_basic",
          "client_secret_post",
          "none",
        ],
        revocation_endpoint: `${baseUrl}/oauth/revoke`,
        code_challenge_methods_supported: ["S256"],
        require_pushed_authorization_requests: false,
        require_request_uri_registration: false,
      };

      res.set({
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET",
        "Access-Control-Allow-Headers": "Content-Type",
      });

      return res.json(metadata);
    } catch (error) {
      logger.error(
        "Error generating OAuth authorization server metadata:",
        error,
      );
      return res.status(500).json({
        error: "server_error",
        error_description: "Failed to generate authorization server metadata",
      });
    }
  },
);

export default metadataRouter;

import express from "express";

import logger from "@/utils/logger";

import { endpointsRepository } from "../db/repositories/endpoints.repo";
import { namespacesRepository } from "../db/repositories/namespaces.repo";
import { ApiKeyAuthenticatedRequest } from "./api-key-oauth.middleware";

const TRANSIENT_DB_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08003",
  "08006",
]);

function isTransientDbError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; message?: string; cause?: unknown };
  if (err.code && TRANSIENT_DB_CODES.has(err.code)) return true;
  if (
    typeof err.message === "string" &&
    /connection terminated|timeout exceeded when trying to connect|ECONNRESET|ETIMEDOUT/i.test(
      err.message,
    )
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isTransientDbError(err.cause);
  }
  return false;
}

// Middleware to lookup endpoint by name and add namespace info to request
export const lookupEndpoint = async (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  const endpointName = req.params.endpoint_name;

  try {
    let endpoint;
    try {
      endpoint = await endpointsRepository.findByName(endpointName);
    } catch (firstError) {
      if (!isTransientDbError(firstError)) {
        throw firstError;
      }
      logger.warn(
        `Transient DB error looking up endpoint "${endpointName}"; retrying once.`,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      endpoint = await endpointsRepository.findByName(endpointName);
    }
    if (!endpoint) {
      return res.status(404).json({
        error: "Endpoint not found",
        message: `No endpoint found with name: ${endpointName}`,
        timestamp: new Date().toISOString(),
      });
    }

    // Add the endpoint info to the request for use in handlers
    const authReq = req as ApiKeyAuthenticatedRequest;
    authReq.namespaceUuid = endpoint.namespace_uuid;
    authReq.endpointName = endpointName;
    authReq.endpoint = endpoint;
    const namespace = await namespacesRepository.findByUuid(
      endpoint.namespace_uuid,
    );
    authReq.toolPartitionCount = namespace?.tool_partition_count ?? 1;

    next();
  } catch (error) {
    logger.error("Error looking up endpoint:", error);
    return res.status(500).json({
      error: "Internal server error",
      message: "Failed to lookup endpoint",
      timestamp: new Date().toISOString(),
    });
  }
};

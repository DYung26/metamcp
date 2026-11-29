import {
  DatabaseOAuthSession,
  OAuthSessionCreateInput,
  OAuthSessionUpdateInput,
} from "@repo/zod-types";
import { and, eq, inArray, sql } from "drizzle-orm";

import { db } from "../index";
import { oauthSessionsTable } from "../schema";

export class OAuthSessionsRepository {
  async findServersRequiringReauthorization(
    uuids: string[],
  ): Promise<Set<string>> {
    if (uuids.length === 0) return new Set();

    const rows = await db
      .select({ uuid: oauthSessionsTable.mcp_server_uuid })
      .from(oauthSessionsTable)
      .where(
        and(
          inArray(oauthSessionsTable.mcp_server_uuid, uuids),
          eq(oauthSessionsTable.reauthorization_required, true),
        ),
      );
    return new Set(rows.map(({ uuid }) => uuid));
  }

  async markReauthorizationRequired(
    serverUuid: string,
    accessToken: string,
    refreshToken: string,
  ): Promise<void> {
    // An older refresh failure must not mark credentials saved by a newer consent flow.
    await db
      .update(oauthSessionsTable)
      .set({ reauthorization_required: true })
      .where(
        and(
          eq(oauthSessionsTable.mcp_server_uuid, serverUuid),
          sql`${oauthSessionsTable.tokens}->>'access_token' = ${accessToken}`,
          sql`${oauthSessionsTable.tokens}->>'refresh_token' = ${refreshToken}`,
        ),
      );
  }

  async findByMcpServerUuids(
    mcpServerUuids: string[],
  ): Promise<DatabaseOAuthSession[]> {
    if (mcpServerUuids.length === 0) return [];

    return db
      .select()
      .from(oauthSessionsTable)
      .where(inArray(oauthSessionsTable.mcp_server_uuid, mcpServerUuids));
  }

  async findByMcpServerUuid(
    mcpServerUuid: string,
  ): Promise<DatabaseOAuthSession | undefined> {
    const [session] = await db
      .select()
      .from(oauthSessionsTable)
      .where(eq(oauthSessionsTable.mcp_server_uuid, mcpServerUuid))
      .limit(1);

    return session;
  }

  async create(input: OAuthSessionCreateInput): Promise<DatabaseOAuthSession> {
    const [createdSession] = await db
      .insert(oauthSessionsTable)
      .values({
        mcp_server_uuid: input.mcp_server_uuid,
        ...(input.client_information && {
          client_information: input.client_information,
        }),
        ...(input.tokens && {
          tokens: input.tokens,
          reauthorization_required: false,
        }),
        ...(input.code_verifier && { code_verifier: input.code_verifier }),
        ...(input.expected_state && {
          expected_state: input.expected_state,
        }),
      })
      .returning();

    return createdSession;
  }

  async update(
    input: OAuthSessionUpdateInput,
  ): Promise<DatabaseOAuthSession | undefined> {
    const [updatedSession] = await db
      .update(oauthSessionsTable)
      .set({
        ...(input.client_information && {
          client_information: input.client_information,
        }),
        ...(input.tokens && {
          tokens: input.tokens,
          reauthorization_required: false,
        }),
        ...(input.code_verifier && { code_verifier: input.code_verifier }),
        ...(input.expected_state && {
          expected_state: input.expected_state,
        }),
        updated_at: sql`NOW()`,
      })
      .where(eq(oauthSessionsTable.mcp_server_uuid, input.mcp_server_uuid))
      .returning();

    return updatedSession;
  }

  // Dedicated clear path for `expected_state`. The truthy-spread upsert
  // cannot write NULL through `input.expected_state` (a `null` value would
  // be elided by the `&&` guard), so the one-shot clear after a successful
  // token exchange goes through this method instead. Returns the updated
  // row, or undefined if no row exists for the server.
  async clearExpectedState(
    mcpServerUuid: string,
  ): Promise<DatabaseOAuthSession | undefined> {
    const [updatedSession] = await db
      .update(oauthSessionsTable)
      .set({
        expected_state: null,
        updated_at: sql`NOW()`,
      })
      .where(eq(oauthSessionsTable.mcp_server_uuid, mcpServerUuid))
      .returning();

    return updatedSession;
  }

  async upsert(input: OAuthSessionUpdateInput): Promise<DatabaseOAuthSession> {
    // Single-statement atomic upsert. Concurrent callers for the same
    // mcp_server_uuid resolve via ON CONFLICT instead of racing a
    // SELECT-then-INSERT, which previously crashed the loser with a
    // unique-constraint violation. Only fields present on `input` are written
    // so a partial update (e.g. tokens only) does not clear unrelated columns
    // such as code_verifier.
    const [row] = await db
      .insert(oauthSessionsTable)
      .values({
        mcp_server_uuid: input.mcp_server_uuid,
        ...(input.client_information && {
          client_information: input.client_information,
        }),
        ...(input.tokens && {
          tokens: input.tokens,
          reauthorization_required: false,
        }),
        ...(input.code_verifier && { code_verifier: input.code_verifier }),
        ...(input.expected_state && { expected_state: input.expected_state }),
      })
      .onConflictDoUpdate({
        target: oauthSessionsTable.mcp_server_uuid,
        set: {
          ...(input.client_information && {
            client_information: input.client_information,
          }),
          ...(input.tokens && {
            tokens: input.tokens,
            reauthorization_required: false,
          }),
          ...(input.code_verifier && { code_verifier: input.code_verifier }),
          ...(input.expected_state && { expected_state: input.expected_state }),
          updated_at: sql`NOW()`,
        },
      })
      .returning();

    if (!row) {
      throw new Error("Failed to upsert OAuth session");
    }

    return row;
  }

  async deleteByMcpServerUuid(
    mcpServerUuid: string,
  ): Promise<DatabaseOAuthSession | undefined> {
    const [deletedSession] = await db
      .delete(oauthSessionsTable)
      .where(eq(oauthSessionsTable.mcp_server_uuid, mcpServerUuid))
      .returning();

    return deletedSession;
  }
}

export const oauthSessionsRepository = new OAuthSessionsRepository();

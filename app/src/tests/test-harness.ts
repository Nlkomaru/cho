import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";

import { api, type ApiBindings } from "../api";
import { createDbClient } from "../db/client";
import { mcpToolNames, readOnlyMcpToolNames } from "../domain/mcp";
import { TEST_MCP_READ_TOKEN, TEST_MCP_TOKEN, testAuthServer } from "./mcp-auth-server";

const readOnlyTools: ReadonlySet<string> = new Set(readOnlyMcpToolNames);

export const rpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

export interface TestD1HarnessOptions {
  enforceVariableLimit?: boolean;
  maxVariablesPerStatement?: number;
  maxBatchStatements?: number;
}

export interface TestD1Harness {
  sqlite: DatabaseSync;
  binding: D1Database;
  env: ApiBindings;
  db: ReturnType<typeof createDbClient>;
  /** Returns an OAuth token whose scope covers the given tools. */
  issueToken: (allowedTools?: readonly string[]) => Promise<{ secret: string }>;
  callMcp: (
    secret: string,
    toolName: string,
    args: Record<string, unknown>,
    id?: number,
  ) => Promise<{
    response: Response;
    body: z.infer<typeof rpcResponseSchema>;
  }>;
  cleanup: () => void;
}

export function createTestD1Harness(options: TestD1HarnessOptions = {}): TestD1Harness {
  const enforceLimit = options.enforceVariableLimit ?? true;
  const maxVars = options.maxVariablesPerStatement ?? 100;
  const maxBatch = options.maxBatchStatements ?? 100;

  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = new URL("../../migrations/", import.meta.url);
  const migrationFiles = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const file of migrationFiles) {
    const sqlContent = readFileSync(new URL(file, migrationsDir), "utf8");
    // Strip drizzle migration comments if needed, exec raw statements
    sqlite.exec(sqlContent);
  }

  const binding = {
    prepare(sql: string) {
      return {
        bind(...parameters: SQLInputValue[]) {
          if (enforceLimit && parameters.length > maxVars) {
            throw new Error(
              `D1_ERROR: too many SQL variables at offset 505: statement has ${parameters.length} bound variables (limit is ${maxVars})`,
            );
          }
          const statement = sqlite.prepare(sql);
          return {
            async run() {
              return statement.run(...parameters);
            },
            async all() {
              return { results: statement.all(...parameters) };
            },
            async raw() {
              return statement.all(...parameters).map((row) => Object.values(row));
            },
          };
        },
      };
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      if (statements.length > maxBatch) {
        throw new Error(
          `D1_ERROR: batch statement count ${statements.length} exceeds limit of ${maxBatch}`,
        );
      }
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          const meta = await statement.run();
          results.push({ success: true, results: [], meta });
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;

  const env = {
    DB: binding,
    IMAGES_BUCKET: {} as R2Bucket,
    AUTH_SERVER: testAuthServer,
  } as ApiBindings;
  const db = createDbClient(binding);

  const issueToken = (allowedTools: readonly string[] = mcpToolNames) =>
    Promise.resolve({
      secret: allowedTools.every((name) => readOnlyTools.has(name))
        ? TEST_MCP_READ_TOKEN
        : TEST_MCP_TOKEN,
    });

  const callMcp = async (
    secret: string,
    toolName: string,
    args: Record<string, unknown>,
    id = 1,
  ) => {
    const response = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      }),
      env,
    );
    const json = await response.json();
    return {
      response,
      body: rpcResponseSchema.parse(json),
    };
  };

  const cleanup = () => {
    try {
      sqlite.close();
    } catch {
      // ignore double close
    }
  };

  return {
    sqlite,
    binding,
    env,
    db,
    issueToken,
    callMcp,
    cleanup,
  };
}

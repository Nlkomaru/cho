import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";

import { api, type ApiBindings } from "./index";
import { createDbClient } from "../db/client";
import { createMcpTokenService } from "../services/mcp-tokens";
import { TEST_MCP_READ_TOKEN, TEST_MCP_TOKEN, testAuthServer } from "../tests/mcp-auth-server";
import { readOnlyMcpToolNames } from "../domain/mcp";
import { MCP_RESOURCE_URL, protectedResourceMetadata } from "./mcp-oauth";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../migrations/", import.meta.url);
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  const binding = {
    prepare(sql: string) {
      return {
        bind(...parameters: SQLInputValue[]) {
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
  return { sqlite, binding };
}

const rpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

async function callTool(
  env: ApiBindings,
  secret: string,
  name: string,
  args: Record<string, unknown>,
  id = 1,
  scheme = "Bearer",
) {
  const response = await api.fetch(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        Authorization: `${scheme} ${secret}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
  );
  return { response, body: rpcResponseSchema.parse(await response.json()) };
}

const ingredientInput = {
  name: "MCP test rice",
  baseDimension: "mass",
  baseUnit: "g",
  nutritionBasisAmount: 100,
  nutritionPerBasis: {
    caloriesKcal: 350,
    proteinG: 6,
    fatG: 1,
    carbohydrateG: 78,
    fiberG: 1,
    saltEquivalentG: 0,
    micronutrients: [],
  },
};

const recipeInput = {
  name: "MCP test rice bowl",
  category: "test",
  servings: 1,
  recipe: {
    ingredients: [
      {
        id: "rice",
        ingredientId: "",
        amount: 100,
        unit: "g",
        displayAmount: "100 g",
      },
    ],
    steps: [
      {
        id: "cook",
        stepNumber: 1,
        phase: "cook",
        title: "Cook rice",
        instruction: "Cook the rice.",
        executionMode: "active",
        timing: { activeDurationSec: 60 },
        inputs: [{ type: "ingredient", ingredientEntryId: "rice" }],
      },
    ],
  },
};

test("MCP HTTP requests register ingredients and recipes, and record meals, and the management API lists, reports, and revokes legacy tokens", async () => {
  const { sqlite, binding } = database();
  const env = {
    DB: binding,
    IMAGES_BUCKET: {} as R2Bucket,
    AUTH_SERVER: testAuthServer,
  } as ApiBindings;
  try {
    const tokens = createMcpTokenService(createDbClient(binding));
    const issued = await tokens.issueRoot({
      name: "Integration test client",
      allowedTools: [
        "list_ingredients",
        "create_ingredient",
        "list_recipes",
        "create_recipe",
        "record_meal",
      ],
    });
    expect(issued.secret).toMatch(/^cho_mcp_[0-9a-f]{64}$/);
    const stored = sqlite
      .prepare("SELECT secret_hash, allowed_tools FROM mcp_api_tokens WHERE id = ?")
      .get(issued.id) as {
      secret_hash: string;
      allowed_tools: string;
    };
    expect(stored.secret_hash).not.toBe(issued.secret);
    expect(stored.allowed_tools).toContain("create_recipe");
    expect(JSON.stringify(stored)).not.toContain(issued.secret);
    const listed = await tokens.listRoot();
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty("secret");
    expect(listed[0]).not.toHaveProperty("ownerSubject");
    expect(JSON.stringify(listed)).not.toContain(issued.secret);

    const ingredient = await callTool(env, TEST_MCP_TOKEN, "create_ingredient", ingredientInput);
    expect(ingredient.response.status).toBe(200);
    expect(ingredient.body.error).toBeUndefined();
    const ingredientResult = z
      .object({ ingredient: z.object({ id: z.string() }) })
      .parse(ingredient.body.result?.structuredContent);
    const ingredientId = ingredientResult.ingredient.id;

    const recipeArgs = {
      ...recipeInput,
      recipe: {
        ...recipeInput.recipe,
        ingredients: recipeInput.recipe.ingredients.map((item) => ({ ...item, ingredientId })),
      },
    };
    const recipe = await callTool(env, TEST_MCP_TOKEN, "create_recipe", recipeArgs, 2);
    expect(recipe.response.status).toBe(200);
    expect(recipe.body.error).toBeUndefined();
    const recipeResult = z
      .object({
        recipe: z.object({
          id: z.string(),
          recipe: z.object({
            ingredients: z.array(z.object({ label: z.string().nullable(), name: z.string() })),
          }),
        }),
      })
      .parse(recipe.body.result?.structuredContent);
    // The entry is sent without a name; the output shows the registered ingredient name
    expect(recipeResult.recipe.recipe.ingredients).toEqual([
      expect.objectContaining({ label: null, name: "MCP test rice" }),
    ]);
    const storedRecipe = sqlite
      .prepare("SELECT recipe_json FROM dishes WHERE id = ?")
      .get(recipeResult.recipe.id) as { recipe_json: string };
    expect(storedRecipe.recipe_json).not.toContain('"name"');
    const meal = await callTool(
      env,
      TEST_MCP_TOKEN,
      "record_meal",
      {
        eatenAt: "2026-11-09T12:00:00.000Z",
        sourceType: "self_cooked",
        title: "MCP test meal",
        items: [{ dishId: recipeResult.recipe.id, name: "MCP test rice bowl", servingsFactor: 1 }],
      },
      3,
    );
    expect(meal.response.status).toBe(200);
    expect(meal.body.error).toBeUndefined();

    const marker = "mcp-private-payload-marker";
    const failed = await callTool(
      env,
      TEST_MCP_TOKEN,
      "create_ingredient",
      { ...ingredientInput, name: "", privateMarker: marker },
      4,
    );
    expect(failed.body.result?.isError).toBe(true);

    const batch = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "list_ingredients", arguments: {} },
          },
          {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "list_recipes", arguments: {} },
          },
        ]),
      }),
      env,
    );
    expect(batch.status).toBe(200);
    expect(Array.isArray(await batch.json())).toBe(true);

    const createdOn = new Date();
    for (const toolName of [
      "create_ingredient",
      "create_ingredient",
      "create_recipe",
      "record_meal",
      "list_ingredients",
      "list_recipes",
    ] as const)
      await tokens.recordToolCall(issued.id, toolName, createdOn);
    const persisted = sqlite.prepare("SELECT * FROM mcp_api_tokens WHERE id = ?").get(issued.id);
    expect(JSON.stringify(persisted)).not.toContain(marker);

    // Preview environment guard test: disabled when MCP_MANAGEMENT_ENABLED is "false"
    const previewEnv = { ...env, MCP_MANAGEMENT_ENABLED: "false" };
    const previewGetTokens = await api.fetch(
      new Request("http://localhost/api/mcp/tokens"),
      previewEnv,
    );
    expect(previewGetTokens.status).toBe(503);
    expect(previewGetTokens.headers.get("Cache-Control")).toBe("no-store");
    expect(await previewGetTokens.json()).toEqual({
      error: "MCP management is disabled in preview",
    });

    const previewPostTokens = await api.fetch(
      new Request("http://localhost/api/mcp/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Preview token", allowedTools: ["list_ingredients"] }),
      }),
      previewEnv,
    );
    expect(previewPostTokens.status).toBe(503);

    const previewDeleteTokens = await api.fetch(
      new Request(`http://localhost/api/mcp/tokens/${issued.id}`, { method: "DELETE" }),
      previewEnv,
    );
    expect(previewDeleteTokens.status).toBe(503);

    const previewGetUsage = await api.fetch(
      new Request("http://localhost/api/mcp/usage"),
      previewEnv,
    );
    expect(previewGetUsage.status).toBe(503);

    // Normal access (protected by Cloudflare Access at edge, direct access internally)
    const issueResponse = await api.fetch(
      new Request("http://localhost/api/mcp/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Managed client",
          allowedTools: ["list_ingredients"],
        }),
      }),
      env,
    );
    expect(issueResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(issueResponse.status).toBe(201);
    const managedToken = (await issueResponse.json()) as { id: string; secret: string };
    expect(managedToken.secret).toMatch(/^cho_mcp_[0-9a-f]{64}$/);
    const newOwner = sqlite
      .prepare("SELECT owner_subject FROM mcp_api_tokens WHERE id = ?")
      .get(managedToken.id) as { owner_subject: string };
    expect(newOwner.owner_subject).toBe("cho-management-operator");

    sqlite
      .prepare("UPDATE mcp_api_tokens SET owner_subject = ? WHERE id = ?")
      .run("legacy-owner-from-access", issued.id);
    const listResponse = await api.fetch(new Request("http://localhost/api/mcp/tokens"), env);
    expect(listResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(listResponse.status).toBe(200);
    const listedTokens = await listResponse.json();
    expect(listedTokens).toMatchObject({
      tokens: expect.arrayContaining([
        expect.objectContaining({ id: issued.id, name: "Integration test client" }),
      ]),
    });
    expect(JSON.stringify(listedTokens)).not.toContain("secretHash");
    expect(JSON.stringify(listedTokens)).not.toContain("ownerSubject");
    expect(JSON.stringify(listedTokens)).not.toContain(issued.secret);
    expect(JSON.stringify(listedTokens)).not.toContain(managedToken.secret);

    const todayUtc = new Date().toISOString().slice(0, 10);
    const usageResponse = await api.fetch(
      new Request(
        `http://localhost/api/mcp/usage?tokenId=${issued.id}&from=${todayUtc}&to=${todayUtc}`,
      ),
      env,
    );
    expect(usageResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(usageResponse.status).toBe(200);
    const usageBody = (await usageResponse.json()) as {
      usage: unknown[];
      summary: { periodDays: number; totalCalls: number; activeTokens: number };
    };
    expect(usageBody).toMatchObject({
      usage: [
        expect.objectContaining({
          tokenId: issued.id,
          totalCalls: 6,
          tools: expect.arrayContaining([
            expect.objectContaining({ toolName: "create_ingredient", totalCalls: 2 }),
          ]),
        }),
      ],
      summary: expect.objectContaining({
        periodDays: 30,
        totalCalls: 6,
        activeTokens: 2,
      }),
    });
    expect(JSON.stringify(usageBody)).not.toContain(issued.secret);

    const revoked = await api.fetch(
      new Request(`http://localhost/api/mcp/tokens/${issued.id}`, {
        method: "DELETE",
      }),
      env,
    );
    expect(revoked.headers.get("Cache-Control")).toBe("no-store");
    expect(revoked.status).toBe(204);
    const repeatedRevoke = await api.fetch(
      new Request(`http://localhost/api/mcp/tokens/${issued.id}`, {
        method: "DELETE",
      }),
      env,
    );
    expect(repeatedRevoke.headers.get("Cache-Control")).toBe("no-store");
    expect(repeatedRevoke.status).toBe(204);

    const nonExistentRevoke = await api.fetch(
      new Request("http://localhost/api/mcp/tokens/non-existent-id", {
        method: "DELETE",
      }),
      env,
    );
    expect(nonExistentRevoke.headers.get("Cache-Control")).toBe("no-store");
    expect(nonExistentRevoke.status).toBe(404);
    const preservedOwner = sqlite
      .prepare("SELECT owner_subject FROM mcp_api_tokens WHERE id = ?")
      .get(issued.id) as { owner_subject: string };
    expect(preservedOwner.owner_subject).toBe("legacy-owner-from-access");
    const revokedCall = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${issued.secret}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_ingredients", arguments: {} },
        }),
      }),
      env,
    );
    expect(revokedCall.status).toBe(401);
  } finally {
    sqlite.close();
  }
});

test("MCP hides and rejects write tools when the token lacks mcp:write", async () => {
  const { sqlite, binding } = database();
  const env = {
    DB: binding,
    IMAGES_BUCKET: {} as R2Bucket,
    AUTH_SERVER: testAuthServer,
  } as ApiBindings;
  try {
    const response = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_READ_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
      env,
    );
    expect(response.status).toBe(200);
    const list = rpcResponseSchema.parse(await response.json());
    const result = z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(list.result);
    expect(result.tools.map((tool) => tool.name)).toEqual([...readOnlyMcpToolNames]);
    const lowerCaseBearer = await callTool(
      env,
      TEST_MCP_READ_TOKEN,
      "list_ingredients",
      {},
      3,
      "bearer",
    );
    expect(lowerCaseBearer.response.status).toBe(200);
    expect(lowerCaseBearer.body.error).toBeUndefined();
    const browserOrigin = "https://cho.example";
    const browserEnv = { ...env, MCP_ALLOWED_ORIGINS: browserOrigin };
    const preflight = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "OPTIONS",
        headers: {
          Origin: browserOrigin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers":
            "Authorization,Content-Type,Accept,MCP-Protocol-Version",
        },
      }),
      browserEnv,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("POST,GET,OPTIONS");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe(
      "Authorization,Content-Type,Accept,MCP-Protocol-Version",
    );
    expect(preflight.headers.get("Access-Control-Max-Age")).toBe("600");
    expect(preflight.headers.get("Vary")).toBe("Origin, Access-Control-Request-Headers");
    expect(preflight.headers.get("Access-Control-Expose-Headers")).toBe(
      "WWW-Authenticate,MCP-Protocol-Version,MCP-Session-Id",
    );

    const browserPost = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_READ_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Origin: browserOrigin,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
      }),
      browserEnv,
    );
    expect(browserPost.status).toBe(200);
    expect(browserPost.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(browserPost.headers.get("Access-Control-Expose-Headers")).toBe(
      "WWW-Authenticate,MCP-Protocol-Version,MCP-Session-Id",
    );

    const getResponse = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "GET",
        headers: { Origin: browserOrigin },
      }),
      browserEnv,
    );
    expect(getResponse.status).toBe(405);
    expect(getResponse.headers.get("Allow")).toBe("POST, OPTIONS");

    const rejectedOptions = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "OPTIONS",
        headers: {
          Origin: "https://untrusted.example",
          "Access-Control-Request-Method": "POST",
        },
      }),
      browserEnv,
    );
    expect(rejectedOptions.status).toBe(403);

    const rejectedOrigin = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_READ_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Origin: "https://untrusted.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
      { ...env, MCP_ALLOWED_ORIGINS: "https://cho.example" },
    );
    expect(rejectedOrigin.status).toBe(403);

    const denied = await callTool(env, TEST_MCP_READ_TOKEN, "create_ingredient", ingredientInput);
    expect(denied.body.result?.isError).toBe(true);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM ingredients").get()).toMatchObject({
      count: 0,
    });
  } finally {
    sqlite.close();
  }
});

test("MCP returns HTTP 4xx for unsupported protocol version and transport validation errors, and negotiates initialize fallback", async () => {
  const { sqlite, binding } = database();
  const browserOrigin = "https://cho.example";
  const browserEnv = {
    DB: binding,
    IMAGES_BUCKET: {} as R2Bucket,
    MCP_ALLOWED_ORIGINS: browserOrigin,
    AUTH_SERVER: testAuthServer,
  } as ApiBindings;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const discoverResponse = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          Origin: browserOrigin,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: {},
        }),
      }),
      browserEnv,
    );
    expect(discoverResponse.status).toBe(400);
    expect(discoverResponse.headers.get("Content-Type")).toContain("application/json");
    expect(discoverResponse.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(discoverResponse.headers.get("Access-Control-Expose-Headers")).toBe(
      "WWW-Authenticate,MCP-Protocol-Version,MCP-Session-Id",
    );
    expect(await discoverResponse.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32000,
        message: expect.stringContaining("Unsupported protocol version"),
      },
    });

    const initResponse = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: {
            protocolVersion: "2026-07-28",
            capabilities: {},
            clientInfo: { name: "Cloudflare-MCP-Portal", version: "1.0.0" },
          },
        }),
      }),
      browserEnv,
    );
    expect(initResponse.status).toBe(200);
    expect(await initResponse.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: expect.objectContaining({ protocolVersion: "2025-11-25" }),
    });

    const wrongContentType = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_TOKEN}`,
          "Content-Type": "text/plain",
          Accept: "application/json, text/event-stream",
        },
        body: "{}",
      }),
      browserEnv,
    );
    expect(wrongContentType.status).toBe(415);
    expect(await wrongContentType.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32000,
        message: expect.stringContaining("Unsupported Media Type"),
      },
    });

    const wrongAccept = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "text/html",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      }),
      browserEnv,
    );
    expect(wrongAccept.status).toBe(406);
    expect(await wrongAccept.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32000,
        message: expect.stringContaining("Not Acceptable"),
      },
    });

    const malformedJson = await api.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_MCP_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: "{invalid-json",
      }),
      browserEnv,
    );
    expect(malformedJson.status).toBe(400);
    expect(await malformedJson.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32700,
        message: "Parse error",
      },
    });

    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
    sqlite.close();
  }
});

test("API onError still returns HTTP 500 for unexpected non-HTTPException errors", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const brokenEnv = {
    DB: {
      prepare() {
        throw new Error("D1 unavailable");
      },
    } as unknown as D1Database,
    IMAGES_BUCKET: {} as R2Bucket,
  } as ApiBindings;
  try {
    const response = await api.fetch(new Request("http://localhost/api/mcp/usage"), brokenEnv);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
    expect(errorSpy).toHaveBeenCalledWith("API request failed", expect.any(Error));
  } finally {
    errorSpy.mockRestore();
  }
});

function listTools(authorization: string | undefined, env: Partial<ApiBindings>) {
  return api.fetch(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        ...(authorization ? { Authorization: authorization } : {}),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    env as ApiBindings,
  );
}

test("MCP rejects missing, unknown, expired, foreign, and under-scoped access tokens", async () => {
  const metadata =
    'resource_metadata="https://cho.nikomaru.dev/.well-known/oauth-protected-resource/api/mcp", scope="mcp:read mcp:write"';
  const missing = await listTools(undefined, { AUTH_SERVER: testAuthServer });
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toBe(`Bearer ${metadata}`);
  expect(missing.headers.get("Cache-Control")).toBe("no-store");

  const valid = {
    audience: MCP_RESOURCE_URL,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    scope: ["mcp:read"],
  };
  const respond = (value: typeof valid | null) => ({
    AUTH_SERVER: { validateToken: () => Promise.resolve(value) },
  });
  for (const value of [
    null,
    { ...valid, audience: "https://inventia.nikomaru.dev/api/mcp" },
    { ...valid, expiresAt: Math.floor(Date.now() / 1000) - 1 },
  ]) {
    const rejected = await listTools("Bearer token", respond(value));
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("WWW-Authenticate")).toBe(
      `Bearer error="invalid_token", ${metadata}`,
    );
  }

  const underScoped = await listTools("Bearer token", respond({ ...valid, scope: ["mcp:write"] }));
  expect(underScoped.status).toBe(403);
  expect(underScoped.headers.get("WWW-Authenticate")).toBe(
    `Bearer error="insufficient_scope", ${metadata}`,
  );
});

test("MCP fails closed when the authorization server is missing or unreachable", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect((await listTools("Bearer token", {})).status).toBe(503);
    const unreachable = { validateToken: () => Promise.reject(new Error("unreachable")) };
    expect((await listTools("Bearer token", { AUTH_SERVER: unreachable })).status).toBe(503);
  } finally {
    errorSpy.mockRestore();
  }
});

test("protected resource metadata is served at both well-known paths only", async () => {
  const base = "https://cho.nikomaru.dev/.well-known/oauth-protected-resource";
  for (const url of [base, `${base}/api/mcp`]) {
    const response = protectedResourceMetadata(new Request(url));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      resource: MCP_RESOURCE_URL,
      authorization_servers: ["https://mcp-auth.nikomaru.dev"],
      scopes_supported: ["mcp:read", "mcp:write"],
      bearer_methods_supported: ["header"],
      resource_name: "Cho MCP",
    });
    expect(protectedResourceMetadata(new Request(url, { method: "OPTIONS" }))?.status).toBe(204);
    expect(protectedResourceMetadata(new Request(url, { method: "POST" }))?.status).toBe(405);
  }
  expect(protectedResourceMetadata(new Request(`${base}/other`))).toBeNull();
  expect(protectedResourceMetadata(new Request("https://cho.nikomaru.dev/"))).toBeNull();
});

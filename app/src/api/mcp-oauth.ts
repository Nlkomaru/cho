import type { MiddlewareHandler } from "hono";

import type { ApiBindings } from "./index";

export const MCP_RESOURCE_URL = "https://cho.nikomaru.dev/api/mcp";
export const MCP_READ_SCOPE = "mcp:read";
export const MCP_WRITE_SCOPE = "mcp:write";

const METADATA_PATH = "/.well-known/oauth-protected-resource";
const METADATA_URL = `https://cho.nikomaru.dev${METADATA_PATH}/api/mcp`;
const REQUESTED_SCOPE = `${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`;

type ValidatedAccessToken = {
  audience: string;
  /** Unix time in seconds. */
  expiresAt: number;
  scope: string[];
};

/** RPC surface of the shared `mcp-auth` Worker. */
export type McpAuthServer = {
  validateToken(resource: string, token: string): Promise<ValidatedAccessToken | null>;
};

export type McpOAuthEnvironment = {
  Bindings: ApiBindings;
  Variables: { mcpScopes: string[] };
};

/** RFC 9728 metadata. Returns null for any other path so the caller can continue routing. */
export function protectedResourceMetadata(request: Request): Response | null {
  const { pathname } = new URL(request.url);
  if (pathname !== METADATA_PATH && pathname !== `${METADATA_PATH}/api/mcp`) return null;
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "MCP-Protocol-Version",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, OPTIONS" } });
  return Response.json(
    {
      resource: MCP_RESOURCE_URL,
      authorization_servers: ["https://mcp-auth.nikomaru.dev"],
      scopes_supported: [MCP_READ_SCOPE, MCP_WRITE_SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Cho MCP",
    },
    { headers: { ...headers, "Cache-Control": "public, max-age=300" } },
  );
}

function challenge(error?: "invalid_token" | "insufficient_scope"): string {
  return `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${METADATA_URL}", scope="${REQUESTED_SCOPE}"`;
}

/** Accepts only access tokens that the shared `mcp-auth` Worker issued for this endpoint. */
export const mcpOAuth: MiddlewareHandler<McpOAuthEnvironment> = async (context, next) => {
  context.header("Cache-Control", "no-store");
  const token = context.req.header("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) {
    context.header("WWW-Authenticate", challenge());
    return context.json({ error: "Unauthorized" }, 401);
  }

  let validated: ValidatedAccessToken | null;
  try {
    if (!context.env.AUTH_SERVER) throw new Error("AUTH_SERVER binding is not configured");
    validated = await context.env.AUTH_SERVER.validateToken(MCP_RESOURCE_URL, token);
  } catch (error) {
    console.error("MCP access token validation failed", error);
    return context.json({ error: "Authorization service unavailable" }, 503);
  }
  if (
    !validated ||
    validated.audience !== MCP_RESOURCE_URL ||
    !(validated.expiresAt * 1000 > Date.now())
  ) {
    context.header("WWW-Authenticate", challenge("invalid_token"));
    return context.json({ error: "Unauthorized" }, 401);
  }
  if (!validated.scope.includes(MCP_READ_SCOPE)) {
    context.header("WWW-Authenticate", challenge("insufficient_scope"));
    return context.json({ error: "Insufficient scope" }, 403);
  }
  context.set("mcpScopes", validated.scope);
  await next();
};

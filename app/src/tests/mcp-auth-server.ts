import { MCP_RESOURCE_URL, type McpAuthServer } from "../api/mcp-oauth";

export const TEST_MCP_TOKEN = "test-oauth-read-write";
export const TEST_MCP_READ_TOKEN = "test-oauth-read";

const scopes: Record<string, string[]> = {
  [TEST_MCP_TOKEN]: ["mcp:read", "mcp:write"],
  [TEST_MCP_READ_TOKEN]: ["mcp:read"],
};

/** Stands in for the shared `mcp-auth` Worker behind the AUTH_SERVER service binding. */
export const testAuthServer: McpAuthServer = {
  async validateToken(resource, token) {
    const scope = scopes[token];
    if (!scope || resource !== MCP_RESOURCE_URL) return null;
    return { audience: resource, expiresAt: Math.floor(Date.now() / 1000) + 3600, scope };
  },
};

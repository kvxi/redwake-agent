import { describe, expect, test } from "bun:test";
import { CredentialManager } from "../source/auth/credential-manager.ts";
import { OpenAICodexOAuth } from "../source/auth/openai-codex-oauth.ts";
import { AuthStore } from "../source/auth/store.ts";

describe("Codex credential refresh", () => {
  test("does not refresh twice when a 401 used an already replaced access token", async () => {
    const store = new AuthStore(":memory:");
    let refreshes = 0;
    const oauth = new OpenAICodexOAuth({
      fetch: (async () => {
        refreshes++;
        return Response.json({
          access_token: `x.${Buffer.from(JSON.stringify({ exp: 2000 })).toString("base64url")}.x`,
          id_token: `x.${Buffer.from(JSON.stringify({ chatgpt_account_id: "workspace" })).toString("base64url")}.x`,
          refresh_token: "rotated",
        });
      }) as unknown as typeof fetch,
    });
    const manager = new CredentialManager(store, oauth, () => 1_000_000);
    try {
      store.upsertCredential({
        provider: "openai-codex", accountId: "workspace", accessToken: "old",
        refreshToken: "initial", expiresAt: 2_000_000, createdAt: 1, updatedAt: 1,
      });
      await manager.refresh("workspace", true, "old");
      await manager.refresh("workspace", true, "old");
      expect(refreshes).toBe(1);
      expect(store.getCredential("workspace")?.refreshToken).toBe("rotated");
    } finally {
      store.close();
    }
  });
});

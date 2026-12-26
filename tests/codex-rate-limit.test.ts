import { describe, expect, test } from "bun:test";
import { AuthStore } from "../source/auth/store.ts";
import { CredentialManager, NoUsableCodexCredentialError } from "../source/auth/credential-manager.ts";
import { CodexHttpError, CodexTransport } from "../source/codex/transport.ts";
import type { CodexRequest } from "../source/codex/wire.ts";

const request: CodexRequest = {
  model: "model", instructions: "instructions", input: [], tools: [], tool_choice: "auto",
  parallel_tool_calls: true, store: false, stream: true, include: ["reasoning.encrypted_content"],
};

function credentials(store: AuthStore): CredentialManager {
  store.upsertCredential({ provider: "openai-codex", accountId: "workspace", accessToken: "test-token",
    refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000, createdAt: 1, updatedAt: 1 });
  return new CredentialManager(store);
}

describe("Codex rate limiting", () => {
  test("retains backend 429 detail without a second request when the only account is blocked", async () => {
    const store = new AuthStore(":memory:");
    try {
      const manager = credentials(store);
      let calls = 0;
      const transport = new CodexTransport({
        credentials: manager, installationId: "test", sessionId: "test",
        fetch: (async () => {
          calls++;
          return Response.json({ error: { message: "Usage limit reached" } },
            { status: 429, headers: { "retry-after": "120", "x-request-id": "req_example" } });
        }) as unknown as typeof fetch,
      });
      try {
        await transport.createResponse(request);
        throw new Error("Expected 429");
      } catch (error) {
        expect(error).toBeInstanceOf(CodexHttpError);
        expect((error as CodexHttpError).status).toBe(429);
        expect((error as Error).message).toContain("Usage limit reached; request ID: req_example");
      }
      expect(calls).toBe(1);
      expect(store.quota("workspace")?.blockedUntil).toBeGreaterThan(Date.now() + 100_000);
      await expect(manager.lease()).rejects.toThrow("Retry after");
      store.putQuota({ provider: "openai-codex", accountId: "workspace", observedAt: Date.now(), blockedUntil: Date.now() - 1 });
      expect((await manager.lease()).accountId).toBe("workspace");
    } finally {
      store.close();
    }
  });

  test("distinguishes missing or disabled credentials from a temporary quota block", async () => {
    const store = new AuthStore(":memory:");
    try {
      const manager = new CredentialManager(store);
      await expect(manager.lease()).rejects.toBeInstanceOf(NoUsableCodexCredentialError);
      await expect(manager.lease()).rejects.toThrow("Run /login openai-codex");
      credentials(store);
      store.disable("workspace", "invalid_grant");
      await expect(manager.lease()).rejects.toThrow("Run /login openai-codex");
    } finally {
      store.close();
    }
  });
});

// #23672: a Go-plan command-code request must reach the CLI endpoint with the
// official CLI identity instead of failing 403 and parking the only account for
// 24h. The executor falls back to /v1/generate on the primary 403; when that
// fallback succeeds the chat pipeline returns 200 and the connection stays
// active, so routing does not record a project-route error or a cooldown.
import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const h = await createChatPipelineHarness("cc-go-plan-fallback");
const providersDb = await import("../../src/lib/db/providers.ts");
const { getCircuitBreaker } = await import("../../src/shared/utils/circuitBreaker.ts");

const MODEL = "command-code/deepseek/deepseek-v4.1-flash";
const GO_PLAN_403 =
  "This method is not allowed. The $1 Go plan can only be used in the Command Code harness: the Command Code CLI, the desktop app and the VS Code extension.";

type CapturedCall = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

let calls: CapturedCall[] = [];

function mockUpstream() {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({
      url,
      headers: (init.headers || {}) as Record<string, string>,
      body: JSON.parse(String(init.body || "{}")) as Record<string, unknown>,
    });

    if (url.includes("/provider/v1/chat/completions")) {
      return new Response(JSON.stringify({ error: { message: GO_PLAN_403 } }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("/v1/generate")) {
      const cliSse =
        'data: {"type":"text-delta","text":"PONG"}\n\n' +
        'data: {"type":"finish","finishReason":"stop","usage":{"inputTokens":5,"outputTokens":2,"totalTokens":7}}\n\n';
      return new Response(cliSse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    return new Response("Not found", { status: 404 });
  };
}

function chatRequest() {
  return h.buildRequest({
    body: {
      model: MODEL,
      stream: false,
      messages: [{ role: "user", content: "ping" }],
    },
  });
}

async function connectionState(id: string) {
  const row = (await providersDb.getProviderConnectionById(id)) as {
    rateLimitedUntil?: string | number | null;
    lastErrorType?: string | null;
    errorCode?: number | null;
    testStatus?: string;
    isActive?: boolean;
  } | null;
  return {
    rateLimitedUntil: row?.rateLimitedUntil ?? null,
    lastErrorType: row?.lastErrorType ?? null,
    errorCode: row?.errorCode ?? null,
    testStatus: row?.testStatus,
    isActive: row?.isActive,
  };
}

test.beforeEach(async () => {
  await h.resetStorage();
  calls = [];
  h.BaseExecutor.RETRY_CONFIG.delayMs = 0;
});

test.after(() => h.cleanup());

test("a Go-plan 403 rescued by /v1/generate succeeds and leaves the connection un-parked", async () => {
  const connection = await h.seedConnection("command-code", { apiKey: "cc_go_plan_key" });
  mockUpstream();

  const res = await h.handleChat(chatRequest());
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.match(text, /PONG/);

  assert.equal(calls.length, 2, "probed /provider/v1 first, then fell back to /v1/generate");
  assert.ok(calls[0].url.includes("/provider/v1/chat/completions"));
  assert.ok(calls[1].url.includes("/v1/generate"));
  assert.equal(calls[1].headers["User-Agent"], "cli");
  assert.equal(calls[1].headers["x-cli-environment"], "production");

  const state = await connectionState(String(connection.id));
  assert.deepEqual(state, {
    rateLimitedUntil: null,
    lastErrorType: null,
    errorCode: null,
    testStatus: "active",
    isActive: true,
  });
  assert.equal(
    getCircuitBreaker("command-code").getStatus().failureCount,
    0,
    "a served fallback must not count against the provider breaker"
  );
});

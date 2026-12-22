import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import test from "node:test";
import {
  RESILIENCE_SCENARIOS,
  runResilienceScenario,
  startFaultInjectingServer,
} from "../evaluation/run-llm-resilience-eval.mjs";
import { createChatClient, parseRetryAfterMs } from "../rag/openai-client.js";
import { completeTextWithMetadata, computeRetryDelayMs, embedTexts } from "../rag/openai.js";

const withEnv = (t, values) => {
  const original = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

const scenario = (id) => RESILIENCE_SCENARIOS.find((candidate) => candidate.id === id);

const headers = (entries) => new Headers(entries);

test("Retry-After is read from retry-after-ms, then seconds, then an HTTP date", () => {
  const now = Date.parse("2026-09-25T00:00:00Z");

  // A missing retry-after-ms must not read as 0 ("retry now") and mask the
  // seconds header; that bug made a coarse Retry-After: 1 look like no wait.

  assert.equal(parseRetryAfterMs(headers({ "retry-after-ms": "340", "retry-after": "5" }), now), 340);
  assert.equal(parseRetryAfterMs(headers({ "retry-after": "2" }), now), 2000);
  assert.equal(parseRetryAfterMs(headers({ "retry-after": "Fri, 25 Sep 2026 00:00:03 GMT" }), now), 3000);
  assert.equal(parseRetryAfterMs(headers({}), now), null);
  assert.equal(parseRetryAfterMs(headers({ "retry-after": "soon" }), now), null);
});

test("backoff keeps half of each window and never shortens a Retry-After", () => {
  const low = () => 0;
  const high = () => 0.999;

  assert.equal(computeRetryDelayMs({ attempt: 0, random: low }), 250);
  assert.ok(computeRetryDelayMs({ attempt: 0, random: high }) < 500);
  assert.equal(computeRetryDelayMs({ attempt: 10, random: low }), 2000);
  // The server's wait is a floor, spread over up to half its length again.
  assert.equal(computeRetryDelayMs({ attempt: 0, random: low, retryAfterMs: 1000 }), 1000);
  assert.ok(computeRetryDelayMs({ attempt: 0, random: high, retryAfterMs: 1000 }) < 1500);
});

test("a request that never answers times out as a retriable error", async (t) => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  withEnv(t, {
    OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    RAG_LLM_REQUEST_TIMEOUT_MS: "50",
  });

  await assert.rejects(
    createChatClient({ apiKey: "test", model: "m" }).invoke("hi"),
    (error) => error.code === "ETIMEDOUT" && /timed out after 50 ms/.test(error.message)
  );
});

test("a hung call keeps its retries inside the retry budget and is not sent again once it is spent", async (t) => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  withEnv(t, {
    OPENAI_API_KEY: "test",
    OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    OPENAI_CHAT_FALLBACK_MODEL: "",
    OPENAI_CHAT_MODEL: "resilience-hung",
    // Off: the fifth timeout in a row would open the circuit, and this is about the retries.
    RAG_LLM_CIRCUIT_FAILURE_THRESHOLD: "0",
    RAG_LLM_REQUEST_TIMEOUT_MS: "50",
  });
  const now = Date.now;
  let skewMs = 0;
  t.mock.method(Date, "now", () => now() + skewMs);
  // How often one hung call is sent, when its first try takes `firstTryMs` longer on the clock.
  const countTries = async (firstTryMs) => {
    let tries = 0;

    await assert.rejects(
      completeTextWithMetadata("ping", {
        onAttemptStart: () => {
          tries += 1;
          if (tries === 1) skewMs += firstTryMs;
        },
      }),
      (error) => error.code === "ETIMEDOUT"
    );

    return tries;
  };

  // Four 50 ms timeouts and their backoffs fit the 60 s budget: every try is sent.
  assert.equal(await countTries(0), 4);
  // The first try alone outlasts the budget, as it does at the default 120 s timeout: no second try.
  assert.equal(await countTries(60_000), 1);
});

const withFaultServer = async (t, { fallback = "resilience-fallback" } = {}) => {
  const server = await startFaultInjectingServer();
  t.after(() => server.close());
  withEnv(t, {
    OPENAI_API_KEY: "test",
    OPENAI_BASE_URL: server.baseUrl,
    OPENAI_CHAT_FALLBACK_MODEL: fallback,
    OPENAI_CHAT_MODEL: "resilience-primary",
    RAG_LLM_REQUEST_TIMEOUT_MS: "2000",
  });
  return server;
};

test("a down primary model fails over and the route names the model that answered", async (t) => {
  const server = await withFaultServer(t);
  server.setScenario(scenario("primary_model_down"), 1);

  const completion = await completeTextWithMetadata("ping");

  assert.equal(completion.text, "pong");
  assert.equal(completion.modelRoute.modelId, "openai.chat.fallback");
  assert.equal(completion.modelRoute.status, "failover");
  // Four tries on the primary (one plus three retries), then the fallback.
  assert.deepEqual(server.stats().byModel, { "resilience-fallback": 1, "resilience-primary": 4 });
});

test("without a fallback model a down primary still fails after its retries", async (t) => {
  const server = await withFaultServer(t, { fallback: "" });
  server.setScenario(scenario("primary_model_down"), 1);

  await assert.rejects(completeTextWithMetadata("ping"), /Chat completion failed\. The model resilience-primary is overloaded/);
  assert.deepEqual(server.stats().byModel, { "resilience-primary": 4 });
});

test("a client error never fails over: it would fail the same way on any model", async (t) => {
  const bodies = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      bodies.push(JSON.parse(body).model);
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Invalid schema." } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  withEnv(t, {
    OPENAI_API_KEY: "test",
    OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    OPENAI_CHAT_FALLBACK_MODEL: "resilience-fallback",
    OPENAI_CHAT_MODEL: "resilience-primary",
  });

  await assert.rejects(completeTextWithMetadata("ping"), /Invalid schema/);
  assert.deepEqual(bodies, ["resilience-primary"]);
});

test("a failed embedding batch is sent again on its own, not with the batches before it", async (t) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const { input } = JSON.parse(body);

      requests.push(input.length);

      if (requests.length === 3) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "busy" } }));
        return;
      }

      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ data: input.map((text, index) => ({ embedding: [Number(text.match(/\d+$/)[0])], index })) })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  withEnv(t, {
    OPENAI_API_KEY: "test",
    OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    OPENAI_EMBEDDING_MODEL: "resilience-embedding",
  });
  const texts = Array.from({ length: 1100 }, (_, index) => `chunk ${index}`);

  const vectors = await embedTexts(texts);

  // Batches of 512: the third one failed once and only it was sent again.
  assert.deepEqual(requests, [512, 512, 76, 76]);
  assert.deepEqual(
    vectors.map(([value]) => value),
    texts.map((_, index) => index)
  );
});

test("an empty completion is retried once, then returned as empty text as before", async (t) => {
  const server = await withFaultServer(t, { fallback: "" });
  server.setScenario({ faults: { emptyRate: 1 } }, 1);

  const completion = await completeTextWithMetadata("ping");

  assert.equal(completion.text, "");
  assert.equal(server.stats().requests, 2);
});

test("the resilience eval measures a scenario end to end", async (t) => {
  const server = await withFaultServer(t);

  const result = await runResilienceScenario({
    calls: 4,
    complete: (prompt) => completeTextWithMetadata(prompt),
    concurrency: 2,
    scenario: scenario("flaky_5xx"),
    server,
    sloMs: 10000,
  });

  assert.equal(result.id, "flaky_5xx");
  assert.equal(result.calls, 4);
  assert.equal(result.successRate, 1);
  assert.ok(result.requestsPerCall >= 1);
  assert.ok(Number.isFinite(result.latencyMs.p95));
});

test("once a down primary opens its circuit, later calls go straight to the fallback", async (t) => {
  const server = await withFaultServer(t);
  server.setScenario(scenario("primary_model_down"), 1);

  for (let index = 0; index < 3; index += 1) {
    const completion = await completeTextWithMetadata("ping");
    assert.equal(completion.modelRoute.status, "failover");
  }

  // The first call spends its four tries (4 failures); the fifth failure, on
  // the second call's first try, opens the circuit. The second call's retry
  // and the whole third call send the primary nothing.
  assert.deepEqual(server.stats().byModel, { "resilience-fallback": 3, "resilience-primary": 5 });
});

// The delays of the timers a call schedules (a retry backoff is one). Only timers
// set in the call's own async context count, not those other work in the process
// sets meanwhile, such as the keep-alive sockets of earlier requests.
const recordTimerDelays = async (call) => {
  const insideCall = new AsyncLocalStorage();
  const originalSetTimeout = globalThis.setTimeout;
  const delays = [];

  globalThis.setTimeout = (callback, delay, ...args) => {
    if (insideCall.getStore()) delays.push(delay);
    return originalSetTimeout(callback, delay, ...args);
  };

  try {
    await insideCall.run(true, call);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  return delays;
};

// Each backoff lies in [half its window, its window), whatever the jitter.
const isBackoffDelay = (delay, attempt) =>
  delay >= computeRetryDelayMs({ attempt, random: () => 0 }) &&
  delay < computeRetryDelayMs({ attempt, random: () => 1 });

test("without a fallback, an open circuit fails fast instead of retrying a dead model", async (t) => {
  const server = await withFaultServer(t, { fallback: "" });
  server.setScenario(scenario("primary_model_down"), 1);

  // A call that does retry shows the recorder sees a backoff: one timer in each
  // of its three backoff windows.
  const retryingDelays = await recordTimerDelays(() =>
    assert.rejects(completeTextWithMetadata("ping"), /overloaded/)
  );
  assert.ok(
    [0, 1, 2].every((attempt) => retryingDelays.some((delay) => isBackoffDelay(delay, attempt))),
    `the recorder sees each backoff (timers: ${retryingDelays.join(", ")})`
  );
  await assert.rejects(completeTextWithMetadata("ping"), /Circuit open/);
  const requestsBefore = server.stats().requests;

  // No backoff is shown by the timers the call set, not by its wall-clock time,
  // which a GC or scheduling pause on a shared CI runner can push past any bound.
  const openDelays = await recordTimerDelays(() =>
    assert.rejects(
      completeTextWithMetadata("ping"),
      (error) => error.code === "CIRCUIT_OPEN" && error.status === 503
    )
  );

  assert.equal(server.stats().requests, requestsBefore, "nothing sent while open");
  assert.deepEqual(
    openDelays.filter((delay) => delay >= computeRetryDelayMs({ attempt: 0, random: () => 0 })),
    [],
    "no backoff while open"
  );
});

test("the concurrency cap bounds the queue a saturated server sees", async (t) => {
  const server = await withFaultServer(t, { fallback: "" });
  withEnv(t, { RAG_LLM_MAX_CONCURRENCY: "3" });
  server.setScenario({ faults: { capacity: 1, serviceMs: 30 } }, 1);

  const completions = await Promise.all(
    Array.from({ length: 10 }, () => completeTextWithMetadata("ping"))
  );

  assert.ok(completions.every((completion) => completion.text === "pong"));
  assert.equal(server.stats().requests, 10);
  assert.equal(server.stats().peakPending, 3);
});

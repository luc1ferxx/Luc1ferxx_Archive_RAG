import assert from "node:assert/strict";
import test from "node:test";
import { runAgentRag } from "../rag/agent.js";
import { getClaimJudgeMode } from "../rag/config.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { runWithDatabaseTenant } from "../rag/postgres-tenant.js";
import {
  buildClaimJudgeResponseFormat,
  claimNumbersAppearInEvidence,
  judgeClaimSupport,
  resetClaimJudgeCache,
} from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport } from "../rag/self-check/evaluate.js";
import {
  buildScopedRagService,
  createEvalTelemetry,
} from "../evaluation/agent-eval-harness.js";
import {
  DEFAULT_ACCESS_SCOPE,
  sameTrajectoryScope as sameScope,
} from "../evaluation/trajectory/checks.js";

const withJudge = (t, mode = "llm") => {
  const previous = process.env.RAG_CLAIM_JUDGE;
  process.env.RAG_CLAIM_JUDGE = mode;
  resetClaimJudgeCache();
  t.after(() => {
    if (previous === undefined) delete process.env.RAG_CLAIM_JUDGE;
    else process.env.RAG_CLAIM_JUDGE = previous;
    resetClaimJudgeCache();
  });
};

const CITATION = {
  docId: "vendor-a",
  evidenceText:
    "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim.",
  excerpt: "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months",
  fileName: "vendor-a.pdf",
  pageNumber: 2,
};
const PARAPHRASE = "Vendor A's liability is capped at the fees from the previous twelve months.";

const lexical = (claims, citations = [CITATION]) =>
  evaluateClaimSupport({
    answerText: claims.map((claim) => `${claim} [Source 1]`).join("\n"),
    citations,
  });

// A judge stand-in that answers every claim it is asked about. It writes a
// reason nobody asked for, as an endpoint without strict schemas may.
const judgeSaying = (supported, calls = []) => async (prompt, options) => {
  calls.push({ options, prompt });
  const claims = [...prompt.matchAll(/^Claim (\d+) /gm)].map((match) => Number(match[1]));
  return {
    modelRoute: { modelId: "judge-model" },
    text: JSON.stringify({
      verdicts: claims.map((claim) => ({ claim, reason: "stated in source 1", supported })),
    }),
  };
};

test("with the judge off, the lexical verdict is returned untouched", async (t) => {
  withJudge(t, "off");
  const calls = [];
  const claimSupport = lexical([PARAPHRASE]);

  const judged = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport,
    complete: judgeSaying(true, calls),
  });

  assert.equal(judged, claimSupport);
  assert.equal(calls.length, 0);
});

test("a paraphrase the lexical check rejects is upgraded when the judge supports it", async (t) => {
  withJudge(t);
  const claimSupport = lexical([PARAPHRASE]);
  assert.equal(claimSupport.claims[0].supported, false, "precondition: lexical rejects it");

  const judged = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport,
    complete: judgeSaying(true),
  });
  const [claim] = judged.claims;

  assert.equal(claim.supported, true);
  assert.deepEqual(claim.supportedSourceRanks, [1]);
  assert.deepEqual(claim.supportedCitedDocIds, ["vendor-a"]);
  assert.deepEqual(claim.missingAnchors, []);
  assert.ok(claim.lexicalMissingAnchors.length > 0, "the lexical reason is kept for the trace");
  assert.equal(judged.supportedClaimCount, claimSupport.supportedClaimCount + 1);
  assert.equal(judged.unsupportedClaimCount, claimSupport.unsupportedClaimCount - 1);
  assert.equal(judged.judge.upgradedClaimCount, 1);
  assert.equal(judged.judge.modelId, "judge-model");
});

test("a number the evidence does not contain is never sent to the judge", async (t) => {
  withJudge(t);
  const calls = [];

  const judged = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical(["Vendor A's liability is capped at the fees from the previous six months."]),
    complete: judgeSaying(true, calls),
  });

  assert.equal(calls.length, 0);
  assert.equal(judged.claims[0].supported, false);
  assert.equal(judged.judge.numberGuardRejectedCount, 1);
  // The guard reads numbers as the lexical check does.
  assert.equal(claimNumbersAppearInEvidence("twelve months", CITATION.evidenceText), true);
  assert.equal(claimNumbersAppearInEvidence("12.5 months", CITATION.evidenceText), false);

  // "One year" is the twelve months of the source.
  const converted = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical(["Vendor A's liability is capped at the fees from the previous one year."]),
    complete: judgeSaying(true, calls),
  });

  assert.equal(calls.length, 1);
  assert.equal(converted.claims[0].supported, true);

  // The number in the name of the document is none of the claim. A year is, also one that is a file name.
  for (const [fileName, claim, asked] of [
    ["contract-2024.pdf", `According to contract-2024.pdf, ${PARAPHRASE}`, 1],
    ["contract-2024.pdf", `According to Contract-2024, ${PARAPHRASE}`, 1],
    ["contract-2024.pdf", PARAPHRASE.replace("Vendor A's", "Vendor A's 2024"), 0],
    ["2024.pdf", `According to 2024.pdf, ${PARAPHRASE}`, 1],
    ["2024.pdf", PARAPHRASE.replace("Vendor A's", "Vendor A's 2024"), 0],
  ]) {
    calls.length = 0;
    resetClaimJudgeCache();
    const citations = [{ ...CITATION, fileName }];

    await judgeClaimSupport({ citations, claimSupport: lexical([claim], citations), complete: judgeSaying(true, calls) });
    assert.equal(calls.length, asked, claim);
  }
});

test("without the reply format no verdict can be read, so the judge is off", (t) => {
  withJudge(t);
  assert.equal(getClaimJudgeMode(), "llm");

  process.env.RAG_STRUCTURED_OUTPUT_ENABLED = "false";
  t.after(() => delete process.env.RAG_STRUCTURED_OUTPUT_ENABLED);
  assert.equal(getClaimJudgeMode(), "off");
});

test("the judge reads a passage to its end, also a long one", async (t) => {
  withJudge(t);
  t.after(() => delete process.env.RAG_CHUNK_SIZE);

  // 130 sentences make 2,990 characters. A passage is longer than the chunk size only where that was larger at ingest.
  for (const [chunkSize, sentences, isWhole] of [["4000", 130, true], ["200", 50, true], ["200", 130, false]]) {
    const calls = [];

    process.env.RAG_CHUNK_SIZE = chunkSize;
    resetClaimJudgeCache();
    await judgeClaimSupport({
      citations: [{ ...CITATION, evidenceText: `${"The parties met again. ".repeat(sentences)}${CITATION.evidenceText}` }],
      claimSupport: lexical([PARAPHRASE]),
      complete: judgeSaying(true, calls),
    });

    assert.equal(calls[0]?.prompt.includes(CITATION.evidenceText) ?? false, isWhole, `${chunkSize}, ${sentences}`);
  }
});

test("a claim with an unsound citation stays rejected whatever the judge would say", async (t) => {
  withJudge(t);
  const calls = [];
  const claimSupport = evaluateClaimSupport({
    answerText: `${PARAPHRASE} [Source 4]`,
    citations: [CITATION],
  });
  assert.deepEqual(claimSupport.claims[0].missingSourceRanks, [4]);

  const judged = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport,
    complete: judgeSaying(true, calls),
  });

  assert.equal(calls.length, 0);
  assert.equal(judged.claims[0].supported, false);
});

test("the judge can only confirm a rejection, and a failure keeps the lexical verdict under a code", async (t) => {
  withJudge(t);
  const warn = t.mock.method(console, "warn", () => {});
  const rejected = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical([PARAPHRASE]),
    complete: judgeSaying(false),
  });
  assert.equal(rejected.claims[0].supported, false);
  assert.equal(rejected.claims[0].judge.supported, false);

  resetClaimJudgeCache();
  const failed = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical([PARAPHRASE]),
    complete: async () => {
      throw Object.assign(new Error("model down: the upstream quoted Vendor A's twelve months"), {
        code: "UPSTREAM_DOWN",
      });
    },
  });
  assert.equal(failed.claims[0].supported, false);
  assert.equal(failed.judge.status, "failed");
  assert.equal(failed.judge.error, "call_failed");

  resetClaimJudgeCache();
  const unparseable = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical([PARAPHRASE]),
    complete: async () => ({ text: "Sure, Vendor A's twelve months look supported to me! ".repeat(20) }),
  });
  assert.equal(unparseable.claims[0].supported, false, "no verdict is not a yes");
  assert.equal(unparseable.judge.status, "failed", "a reply without a verdict is a failed call");
  assert.equal(unparseable.judge.error, "no_verdict");

  // /chat returns the summary in its trace and the log is the operator's, so
  // neither may hold the reply (which can quote the documents) or the upstream message.
  const logged = warn.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(logged, /\[claim-judge\] The judge failed \(Error UPSTREAM_DOWN\)/);
  assert.match(logged, /\[claim-judge\] The judge failed \(Error no_verdict\)/);
  for (const text of [JSON.stringify([failed.judge, unparseable.judge]), logged]) {
    assert.doesNotMatch(text, /Vendor A|twelve|model down|Sure/);
  }

  // A failure warns once per process; resetClaimJudgeCache re-arms it, so a
  // test's warnings do not depend on the tests before it.
  resetClaimJudgeCache();
  await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical([PARAPHRASE]),
    complete: async () => ({ text: "no verdict here" }),
  });
  assert.equal(warn.mock.calls.filter((call) => /no_verdict/.test(call.arguments.join(" "))).length, 2);
});

test("claims a reply leaves without a verdict keep the lexical verdict and are counted", async (t) => {
  withJudge(t);
  const claimSupport = lexical([PARAPHRASE, "Vendor A's liability is limited to twelve months of fees."]);
  assert.deepEqual(claimSupport.claims.map((claim) => claim.supported), [false, false], "precondition");

  const judged = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport,
    complete: async () => ({
      // A verdict that names no claim counts for none, not for the first one.
      text: JSON.stringify({ verdicts: [{ claim: null, supported: true }, { claim: 1, supported: true }] }),
    }),
  });

  assert.deepEqual(judged.claims.map((claim) => claim.supported), [false, true]);
  assert.equal(judged.claims[0].judge, undefined);
  assert.equal(judged.judge.status, "judged");
  assert.equal(judged.judge.missingVerdictCount, 1);
});

test("a claim the lexical check already supports is never re-judged", async (t) => {
  withJudge(t);
  const calls = [];

  const judged = await judgeClaimSupport({
    citations: [CITATION],
    claimSupport: lexical([
      "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim.",
    ]),
    complete: judgeSaying(false, calls),
  });

  assert.equal(calls.length, 0);
  assert.equal(judged.claims[0].supported, true);
});

test("the same claim and evidence are judged once", async (t) => {
  withJudge(t);
  const calls = [];

  await judgeClaimSupport({ citations: [CITATION], claimSupport: lexical([PARAPHRASE]), complete: judgeSaying(true, calls) });
  const again = await judgeClaimSupport({ citations: [CITATION], claimSupport: lexical([PARAPHRASE]), complete: judgeSaying(true, calls) });

  assert.equal(calls.length, 1);
  assert.equal(again.claims[0].supported, true);
  assert.equal(again.judge.cachedClaimCount, 1);

  // Also where the answer of two steps gives the passage another number.
  const citations = [{ ...CITATION, docId: "other", evidenceText: "The goods are blue." }, CITATION];
  const renumbered = await judgeClaimSupport({
    citations,
    claimSupport: evaluateClaimSupport({ answerText: `${PARAPHRASE} [Source 2]`, citations }),
    complete: judgeSaying(false, calls),
  });

  assert.deepEqual([calls.length, renumbered.claims[0].supportedSourceRanks], [1, [2]]);
});

const ALICE = { userId: "alice", workspaceId: "acme" };
const BOB = { userId: "bob", workspaceId: "globex" };

const judgeAs = (tenant, options) =>
  tenant
    ? runWithDatabaseTenant(tenant, () => judgeClaimSupport(options))
    : judgeClaimSupport(options);

test("verdicts are cached per tenant: another tenant's identical claim is judged again", async (t) => {
  withJudge(t);
  const calls = [];
  const judgeOnce = (tenant, extra = {}) =>
    judgeAs(tenant, {
      citations: [CITATION],
      claimSupport: lexical([PARAPHRASE]),
      complete: judgeSaying(true, calls),
      ...extra,
    });

  await judgeOnce(ALICE);
  const aliceAgain = await judgeOnce(ALICE);
  assert.equal(calls.length, 1, "the same tenant reuses its verdict");
  assert.equal(aliceAgain.judge.cachedClaimCount, 1);

  const bob = await judgeOnce(BOB);
  assert.equal(calls.length, 2, "another tenant never reuses it");
  assert.equal(bob.judge.cachedClaimCount, 0);
  assert.equal(bob.claims[0].supported, true);

  // The same user in another workspace is another tenant.
  await judgeOnce({ userId: "alice", workspaceId: "globex" });
  assert.equal(calls.length, 3);

  // A call with no tenant (auth off, an evaluation runner) has its own
  // partition, shared by every unscoped call.
  await judgeOnce(null);
  await judgeOnce(null);
  assert.equal(calls.length, 4);

  // The access scope a caller passes names the tenant when no database tenant
  // is bound, and wins over a bound one.
  const explicit = await judgeOnce(null, { accessScope: ALICE });
  assert.equal(calls.length, 4);
  assert.equal(explicit.judge.cachedClaimCount, 1);
  await judgeOnce(BOB, { accessScope: ALICE });
  assert.equal(calls.length, 4, "the explicit scope (alice) decided the partition");
});

test("a verdict belongs to the chat model that produced it, in process too", async (t) => {
  withJudge(t);
  const previousModel = process.env.OPENAI_CHAT_MODEL;
  t.after(() => {
    if (previousModel === undefined) delete process.env.OPENAI_CHAT_MODEL;
    else process.env.OPENAI_CHAT_MODEL = previousModel;
  });
  const calls = [];
  const judgeOnce = () =>
    judgeClaimSupport({
      citations: [CITATION],
      claimSupport: lexical([PARAPHRASE]),
      complete: judgeSaying(true, calls),
    });

  process.env.OPENAI_CHAT_MODEL = "judge-model-a";
  await judgeOnce();
  await judgeOnce();
  assert.equal(calls.length, 1);

  process.env.OPENAI_CHAT_MODEL = "judge-model-b";
  await judgeOnce();
  assert.equal(calls.length, 2);
});

// The RAG_SHARED_STATE=redis client, reduced to the two calls the judge makes.
const createFakeSharedRedis = () => {
  const values = new Map();

  return {
    values,
    async mget(keys) {
      return keys.map((key) => values.get(key) ?? null);
    },
    pipeline() {
      const writes = [];

      return {
        set(key, value, unit, ttl) {
          writes.push({ key, ttl, unit, value });
          return this;
        },
        async exec() {
          for (const { key, value } of writes) values.set(key, value);
          return writes.map(() => [null, "OK"]);
        },
      };
    },
  };
};

test("shared verdicts hold the verdict alone and stay within their tenant", async (t) => {
  withJudge(t);
  const calls = [];
  const sharedRedis = createFakeSharedRedis();
  const judgeOnce = (tenant) =>
    judgeAs(tenant, {
      citations: [CITATION],
      claimSupport: lexical([PARAPHRASE]),
      complete: judgeSaying(true, calls),
      sharedRedis,
    });

  const first = await judgeOnce(ALICE);
  assert.deepEqual(first.claims[0].judge, { supported: true }, "the trace holds the verdict alone");
  assert.equal(sharedRedis.values.size, 1);

  const [[key, value]] = [...sharedRedis.values.entries()];
  assert.equal(value, JSON.stringify({ supported: true }), "no claim, evidence or other model text");
  for (const secret of ["alice", "acme", "Vendor A", "liability", "stated in source 1"]) {
    assert.ok(!key.includes(secret), `the key does not carry "${secret}"`);
    assert.ok(!value.includes(secret), `the value does not carry "${secret}"`);
  }

  // Another instance of the same tenant: empty local cache, same Redis.
  resetClaimJudgeCache();
  const reused = await judgeOnce(ALICE);
  assert.equal(calls.length, 1, "the shared verdict was reused");
  assert.equal(reused.judge.cachedClaimCount, 1);
  assert.equal(reused.claims[0].supported, true);

  // Another tenant on that instance asks the model and writes its own key.
  resetClaimJudgeCache();
  const bob = await judgeOnce(BOB);
  assert.equal(calls.length, 2, "another tenant never reads alice's verdict");
  assert.equal(bob.judge.cachedClaimCount, 0);
  assert.equal(sharedRedis.values.size, 2);
  assert.ok(
    [...sharedRedis.values.values()].every((stored) => stored === JSON.stringify({ supported: true }))
  );

  // A stored value with more than a verdict (an older writer, a forged entry)
  // is read as the verdict alone.
  sharedRedis.values.set(
    key,
    JSON.stringify({ reason: "Vendor A's liability is twelve months of fees", supported: true })
  );
  resetClaimJudgeCache();
  const sanitized = await judgeOnce(ALICE);
  assert.equal(calls.length, 2);
  assert.deepEqual(sanitized.claims[0].judge, { supported: true });

  sharedRedis.values.set(key, JSON.stringify({ supported: "yes" }));
  resetClaimJudgeCache();
  await judgeOnce(ALICE);
  assert.equal(calls.length, 3, "a value without a boolean verdict is a miss");
});

test("the judge output is constrained to the claims it was asked about", () => {
  const format = buildClaimJudgeResponseFormat([0, 2]);
  const verdict = format.json_schema.schema.properties.verdicts;

  assert.equal(format.json_schema.strict, true);
  assert.deepEqual(verdict.items.properties.claim.enum, [0, 2]);
  assert.equal(verdict.maxItems, 2);
  // Every claim asked about needs a verdict: an empty or partial array is not a reply.
  assert.equal(verdict.minItems, 2);
  // The verdict alone: a reason next to it could say the opposite, and did.
  assert.deepEqual(Object.keys(verdict.items.properties), ["claim", "supported"]);
});

test("with the judge on, a correct paraphrase is answered instead of sent back for clarification", async (t) => {
  const answer = `${PARAPHRASE} [Source 1]`;
  configureOpenAIProvider({
    completeText: async (input) =>
      input.startsWith("You check claims")
        ? JSON.stringify({ verdicts: [{ claim: 0, supported: true }] })
        : answer,
  });
  t.after(() => resetOpenAIProvider());

  const ragService = buildScopedRagService({
    chat: async ({ question }) => ({
      abstained: false,
      citations: [{ ...CITATION, evidenceText: undefined, excerpt: CITATION.evidenceText, rank: 1 }],
      memoryApplied: false,
      resolvedQuery: question,
      text: answer,
    }),
    documents: [{ docId: "vendor-a", fileName: "vendor-a.pdf" }],
    sameScope,
    telemetry: createEvalTelemetry(),
  });
  const ask = () =>
    runAgentRag({
      accessScope: DEFAULT_ACCESS_SCOPE,
      docIds: ["vendor-a"],
      question: "What is the limitation of liability?",
      ragService,
      sessionId: "judge-session",
      userId: DEFAULT_ACCESS_SCOPE.userId,
      webChatService: async () => ({ text: "" }),
    });

  withJudge(t, "off");
  const lexicalOnly = await ask();
  assert.equal(lexicalOnly.body.agentMode, "clarification");

  withJudge(t, "llm");
  const judged = await ask();
  assert.equal(judged.body.agentMode, "document");
  assert.match(judged.body.agentAnswer, /capped at the fees from the previous twelve months/);
  const selfCheck = judged.body.agentTrace.find((step) => step.type === "self_check");
  assert.equal(selfCheck.detail.claimSupport.judge.upgradedClaimCount, 1);
});

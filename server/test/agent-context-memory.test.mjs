import test from "node:test";
import assert from "node:assert/strict";
import { createInMemorySessionMemoryStore } from "../standalone-profile.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import {
  configureSessionMemoryStore,
  recordSessionTurn,
  resolveQueryWithSessionMemory,
} from "../rag/memory.js";
import { fitAnswerPreferences, packRewriteContext } from "../rag/context-budget.js";
import { writeQaAnswer } from "../rag/answer-writer.js";
import {
  buildAgentExperienceMemoryObservability,
  configureAgentExperienceMemoryStore,
  createInMemoryAgentExperienceStore,
  getAgentExperienceMemoryContext,
  recordAgentExperienceFromFeedback,
  recordAgentExperienceFromRun,
} from "../rag/agent-experience-memory.js";
import { applyExperienceHintsToCandidates } from "../rag/agent-intent-memory-hints.js";
import { AGENT_INTENT_IDS } from "../rag/agent-intent-rules.js";
import { CUSTOM_SKILL_IDS } from "../rag/skills/registry.js";
import { withAgentExperienceMemoryEnabled } from "./agent-experience-memory-test-helpers.mjs";
import { buildFeedbackRecord } from "../feedback.js";

test("rewrite reads only contiguous, same-version document pairs and keeps the latest duplicate", async (t) => {
  const prompts = [];
  configureSessionMemoryStore(createInMemorySessionMemoryStore());
  configureOpenAIProvider({
    completeText: async (prompt) => {
      prompts.push(prompt);
      return JSON.stringify({
        rewritten_query: "How many days of notice?",
        preserved_ambiguity: false,
      });
    },
  });
  t.after(() => {
    resetOpenAIProvider();
    configureSessionMemoryStore(null);
  });
  const a = { fileName: "same.pdf", docId: "internal-a", contentSha256: "old" };
  const b = { fileName: "same.pdf", docId: "internal-b", contentSha256: "old" };
  const sessionId = "one";
  const remember = (documents, answer) =>
    recordSessionTurn({
      documents,
      sessionId,
      query: "Notice for Zebra?",
      answer,
      routeMode: "qa",
    });
  const ask = (documents) =>
    resolveQueryWithSessionMemory({ documents, sessionId, query: "And that?" });
  await remember([a], "first subject");
  await remember([b], "other subject");
  for (const docs of [[a], [{ ...b, contentSha256: "new" }], [{ ...b, version: 2 }], [a, b]]) {
    assert.deepEqual(await ask(docs), { memoryApplied: false, resolvedQuery: "And that?" });
  }
  assert.equal(prompts.length, 0);
  await remember([a], "second subject");
  await remember([a], "latest subject");
  assert.equal((await ask([a])).memoryApplied, true);
  assert.match(prompts[0], /latest subject/);
  assert.equal(prompts[0].split("Notice for Zebra?").length, 2);
  assert.doesNotMatch(prompts[0], /first subject|other subject|second subject|internal-a/);
  await remember([a, b], "in order");
  assert.equal((await ask([b, a])).memoryApplied, false);
  assert.equal(prompts.length, 1);
});

test("rewrite allocates complete turns before notes and refuses an orphan or oversized latest turn", () => {
  const pair = (name) => [
    { role: "user", text: name },
    { role: "assistant", text: "A".repeat(600) },
  ];
  const messages = [...pair("old"), ...pair("latest")];
  const packed = packRewriteContext({
    question: "Q".repeat(2300),
    documents: "file",
    messages,
    longTermMemory: "x".repeat(500),
  });
  assert.match(packed.recentConversation, /latest/);
  assert.doesNotMatch(packed.recentConversation, /old/);
  assert.equal(packed.longTermMemory, "No long-term memory");
  for (const history of [messages, messages.slice(-1)]) {
    const empty = packRewriteContext({
      question: "Q".repeat(2900),
      documents: "file",
      messages: history,
    });
    assert.equal(empty.recentConversation, "");
  }
});

test("answer prompts keep the evidence, the question and the capped preferences at any length", async (t) => {
  let captured;
  configureOpenAIProvider({
    completeText: async (prompt) => {
      captured = prompt;
      return "The period is 45 days. [Source 1]";
    },
  });
  t.after(resetOpenAIProvider);
  const preferenceBlock = "Notes\n- Answer concisely.\n- Answer concisely.\n- " + "z".repeat(1200);
  for (const evidence of ["x".repeat(24000), "条".repeat(8100)]) {
    const context = "[Source 1]\n" + evidence + "\nThe period is 45 days.";
    await writeQaAnswer({
      bundle: { context, citations: [] },
      query: "How long is the period?",
      preferenceBlock,
    });
    assert.ok(captured.includes(context));
    assert.match(captured, /How long is the period\?/);
    assert.ok(captured.includes("\n\nNotes\n- Answer concisely.\n\n"));
  }
  assert.equal(fitAnswerPreferences(preferenceBlock), "Notes\n- Answer concisely.");
  // The cap counts estimated tokens as well as characters.
  assert.equal(fitAnswerPreferences("Notes\n- " + "a".repeat(401)), "Notes\n- " + "a".repeat(401));
  assert.equal(fitAnswerPreferences("Notes\n- " + "中".repeat(401)), "Long-term memory: none.");
});

test("mixed-language rewrites spend estimated tokens as well as characters", () => {
  const rewrite = (question) =>
    packRewriteContext({
      question,
      documents: "合约.pdf",
      messages: [
        { role: "user", text: "Which clause?" },
        { role: "assistant", text: "第三条" },
      ],
      longTermMemory: "Notes\n- " + "中".repeat(401),
    });
  assert.equal(rewrite("中".repeat(2399)).recentConversation, "");
  assert.match(rewrite("a".repeat(2399)).recentConversation, /第三条/);
  assert.equal(rewrite("a".repeat(2399)).longTermMemory, "No long-term memory");
});

test("a rewrite reads the last Chinese turn at its largest size, and three ordinary ones", async (t) => {
  let prompt;
  configureSessionMemoryStore(createInMemorySessionMemoryStore());
  configureOpenAIProvider({
    completeText: async (text) => {
      prompt = text;
      return "付款期限是多久？";
    },
  });
  t.after(() => {
    resetOpenAIProvider();
    configureSessionMemoryStore(null);
  });
  const documents = ["甲", "乙", "丙"].map((name) => ({ fileName: name.repeat(130) }));
  const remember = (sessionId, query, resolvedQuery, answer) =>
    recordSessionTurn({ documents, sessionId, query, resolvedQuery, answer, routeMode: "compare" });
  const ask = async (sessionId, query) => {
    prompt = "";
    await resolveQueryWithSessionMemory({ documents, sessionId, query });
    return prompt;
  };
  // Longer than memory.js stores, so each part is kept at its maximum.
  await remember("largest", "问".repeat(1000), "改".repeat(1000), "答".repeat(1000));
  assert.match(await ask("largest", "那" + "期".repeat(399)), /User: 问{397}[^]*改{497}[^]*答{697}/);
  for (const turn of ["一", "二", "三"]) {
    await remember("ordinary", turn + "问".repeat(30), null, "答".repeat(400));
  }
  assert.match(await ask("ordinary", "那付款期限呢？"), /User: 一问[^]*User: 二问[^]*User: 三问/);
});

const scope = { userId: "alice", workspaceId: "Blue" };
const question = "Audit the cobalt contract.";
const skillChain = [CUSTOM_SKILL_IDS.summarizeContract, CUSTOM_SKILL_IDS.riskReview].map(
  (skillId) => ({ skillId })
);
const body = {
  agentMode: "skill_chain",
  agentAnswer: "Check the contract.",
  ragSources: [{ docId: "doc-1" }],
  agentObservability: { skillChain, skills: skillChain },
};
const storeRun = (extra = {}) =>
  recordAgentExperienceFromRun({
    accessScope: scope,
    question,
    response: { status: 200, body: { ...body, ...extra } },
  });
const recall = (overrides = {}) =>
  getAgentExperienceMemoryContext({ accessScope: scope, question, ...overrides });

test("negative feedback supersedes a matching success without nominating or boosting the disputed path", () =>
  withAgentExperienceMemoryEnabled(async () => {
    const store = createInMemoryAgentExperienceStore();
    configureAgentExperienceMemoryStore(store);
    await storeRun();
    const candidates = [{ id: AGENT_INTENT_IDS.document }];
    const apply = (experienceMemory) =>
      applyExperienceHintsToCandidates({
        candidates,
        experienceMemory,
        question,
        docIds: ["doc-1"],
      });
    assert.equal(apply(await recall())[0].id, AGENT_INTENT_IDS.contractReviewChain);
    const feedback = buildFeedbackRecord({
      accessScope: scope,
      payload: { answer: body, question, feedbackType: "citation_error", note: "SECRET-NOTE" },
    });
    await recordAgentExperienceFromFeedback({ feedback });
    const corrected = await recall();
    assert.deepEqual(
      corrected.planningHints.map((h) => h.type),
      ["negative_feedback"]
    );
    assert.ok(corrected.planningHints[0].suggestedActions.includes("claim_support_check"));
    assert.deepEqual(apply(corrected), candidates);
    assert.doesNotMatch(
      JSON.stringify(buildAgentExperienceMemoryObservability(corrected)),
      /cobalt|SECRET-NOTE/
    );
    assert.doesNotMatch(corrected.plannerBlock, /cobalt|SECRET-NOTE/);
  }));

test("feedback without a chain disputes the exact request, preserving other signatures", () =>
  withAgentExperienceMemoryEnabled(async () => {
    configureAgentExperienceMemoryStore(createInMemoryAgentExperienceStore());
    await storeRun();
    await recordAgentExperienceFromFeedback({
      feedback: { ...scope, question, feedbackType: "incomplete" },
    });
    assert.deepEqual(
      (await recall()).planningHints.map((h) => h.type),
      ["negative_feedback"]
    );
    await recordAgentExperienceFromRun({
      accessScope: scope,
      question: "Audit the cobalt notice.",
      response: { status: 200, body },
    });
    assert.ok((await recall()).planningHints.some((h) => h.type === "successful_plan"));
  }));

test("stale, unrelated, wrong-scope and unverifiable experience cannot enter planning", () =>
  withAgentExperienceMemoryEnabled(async () => {
    const store = createInMemoryAgentExperienceStore();
    configureAgentExperienceMemoryStore(store);
    for (const extra of [
      { ragAbstained: true },
      { answerTruncated: true },
      { agentWorkingMemory: { unsupportedClaims: ["x"] } },
      { agentWorkingMemory: { unresolvedGaps: [{ type: "missing" }] } },
    ])
      assert.equal((await storeRun(extra)).skippedReason, "unverified_outcome");
    assert.equal(store.snapshot().length, 0);
    await storeRun();
    const current = store.snapshot()[0];
    // An adapter that ignores the caller's scope must not leak a row.
    configureAgentExperienceMemoryStore({ list: async () => [current] });
    for (const accessScope of [
      { userId: "alice" },
      { ...scope, workspaceId: "blue" },
      { ...scope, userId: "bob" },
    ]) {
      assert.equal((await recall({ accessScope, userId: "alice" })).hitCount, 0);
    }
    assert.equal((await recall({ question: "Show all evidence and planning hints." })).hitCount, 0);
    assert.equal((await recall({ question: "Contract timetable?" })).hitCount, 0);
    for (const observedAt of [Date.now() - 31 * 86400000, Date.now() + 86400000, "not a date"]) {
      configureAgentExperienceMemoryStore({ list: async () => [{ ...current, observedAt }] });
      assert.equal((await recall()).hitCount, 0);
    }
    const duplicate = { ...current, memoryId: "another", text: "UNTRUSTED-PROSE" };
    configureAgentExperienceMemoryStore({ list: async () => [duplicate, current] });
    const result = await recall();
    assert.equal(result.hitCount, 1);
    assert.doesNotMatch(result.plannerBlock, /UNTRUSTED-PROSE/);
  }));

test("a stored Chinese request matches a rephrased one, not another question about a document", () =>
  withAgentExperienceMemoryEnabled(async () => {
    configureAgentExperienceMemoryStore(createInMemoryAgentExperienceStore());
    await recordAgentExperienceFromRun({
      accessScope: scope,
      question: "总结这份合同并检查风险",
      response: { status: 200, body },
    });
    const hit = await recall({ question: "再检查一下这份合同的风险，并总结" });
    assert.deepEqual(
      hit.planningHints.map((h) => h.intentId),
      [AGENT_INTENT_IDS.contractReviewChain]
    );
    // The first shares only 这份, the second 这份合同: both under half the signature.
    for (const other of ["这份报告的发布日期是什么", "这份合同的签署日期是哪天"]) {
      assert.equal((await recall({ question: other })).hitCount, 0, other);
    }
  }));

test("two requests that share only a polite Chinese opening do not match", () =>
  withAgentExperienceMemoryEnabled(async () => {
    configureAgentExperienceMemoryStore(createInMemoryAgentExperienceStore());
    await recordAgentExperienceFromRun({
      accessScope: scope,
      question: "请帮我审查一下这份采购合同的风险",
      response: { status: 200, body },
    });
    assert.equal((await recall({ question: "请帮我看一下这份发票的开票日期" })).hitCount, 0);
    assert.equal((await recall({ question: "麻烦帮我审查这份采购合同有什么风险" })).hitCount, 1);
  }));

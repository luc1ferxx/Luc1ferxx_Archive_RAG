import assert from "node:assert/strict";
import test from "node:test";
import { runAgentRag } from "../rag/agent.js";
import { runWithAgentEventSink } from "../rag/agent-event-stream.js";
import { createAgentRunStepExecutor } from "../rag/agent-run-step-executor.js";
import { createDocumentRagStepExecutor } from "../rag/agent-run-step-handlers/document-steps.js";
import { createAgentRunService, createInMemoryAgentRunStore } from "../rag/agent-runs.js";
import { evaluateClaimSupport } from "../rag/agent-self-check.js";
import { createAnswerDraftReleaser, runWithAnswerDraftChannel } from "../rag/answer-drafts.js";
import { createDefaultCapabilityRegistry } from "../rag/capabilities/index.js";
import { judgeClaimSupport } from "../rag/self-check/claim-judge.js";

const accessScope = { userId: "alice", workspaceId: "workspace-a" };
const question = "How many days of annual leave are allowed in the policy?";
const webQuestion = "How many days of annual leave are allowed in the latest policy?";
const citation = {
  docId: "policy",
  excerpt: "Employees receive 12 days of annual leave.",
  fileName: "leave.pdf",
  pageNumber: 1,
  rank: 1,
};
const verified = {
  abstained: false,
  citations: [citation],
  text: "Employees receive 12 days of annual leave [Source 1].",
};
const unverified = { ...verified, text: verified.text.replace("12", "99") };

const runQuestion = async (prompt, replies) => {
  const agentRunService = createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore(),
  });
  const searches = [];
  const events = [];
  const ragService = {
    listDocuments: () => [citation],
    chat: async (_docs, _question, options) => {
      searches.push(options.retrievalPlan);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  const { body } = await runWithAgentEventSink((event) => events.push(event), () =>
    runAgentRag({
      accessScope,
      agentRunService,
      docIds: [citation.docId],
      question: prompt,
      ragService,
      sessionId: "session-1",
      userId: accessScope.userId,
      webChatService: async () => assert.fail("Web search requires approval"),
    })
  );
  const executor = createAgentRunStepExecutor({
    agentRunService,
    capabilityRegistry: createDefaultCapabilityRegistry({
      webChatService: async () => ({ text: "Web search completed." }),
    }),
    executeDocumentRagStep: createDocumentRagStepExecutor({ ragService }),
  });
  const run = await agentRunService.getRun({ accessScope, runId: body.agentRunId });
  return { body, events, executor, run, searches };
};

const assertWithheld = (value) =>
  assert.doesNotMatch(JSON.stringify(value), /99 days|"99"/);

for (const prompt of [question, webQuestion]) {
  test(`a rejected answer stays out of the response, events and run for: ${prompt}`, async () => {
    const { body, events, executor, run, searches } = await runQuestion(prompt, [
      unverified,
      unverified,
    ]);
    assert.deepEqual(
      body.agentTrace.filter((step) => step.type === "self_check").map((step) => step.status),
      ["failed", "failed"]
    );
    // The retrieval itself can still use the unsupported claim to find evidence.
    assert.match(JSON.stringify(searches[1]), /99 days/);
    assert.equal(body.ragAbstained, true);
    assert.deepEqual(body.ragSources, []);
    assertWithheld({ body, events, run });
    if (prompt === webQuestion) {
      const [gate] = body.approvalGates;
      const denied = await executor.applyApprovalAction({
        accessScope,
        action: "deny",
        gateId: gate.id,
        payload: { approvalObjectHash: gate.approvalObjectHash },
        runId: run.runId,
      });
      assert.equal(denied.run.result.approvalDenied, true);
      assertWithheld(denied);
    }
  });
}

test("web approval keeps a verified document answer", async () => {
  // "latest" alone no longer asks to approve a Web search once the documents have answered.
  assert.equal((await runQuestion(webQuestion, [verified])).body.approvalGates, undefined);

  const { body } = await runQuestion(`${webQuestion} Search the web as well.`, [verified]);
  assert.equal(body.approvalGates.length, 1);
  assert.equal(body.ragAbstained, false);
  assert.equal(body.ragAnswer, verified.text);
  assert.equal(body.ragSources.length, 1);
});

test("approving web search never restores a discarded document answer", async () => {
  const { body, executor, run } = await runQuestion(webQuestion, [unverified, unverified]);
  const [gate] = body.approvalGates;
  const approved = await executor.applyApprovalAction({
    accessScope,
    action: "approve",
    gateId: gate.id,
    payload: { approvalObjectHash: gate.approvalObjectHash },
    runId: run.runId,
  });
  assert.equal(approved.response.agentAnswer, "Web search completed.");
  assertWithheld(approved);
});

test("a verified follow-up beats a rejected answer with more citations", async () => {
  const citations = Array.from({ length: 4 }, (_, i) => ({ ...citation, rank: i + 1 }));
  const { body, run } = await runQuestion(webQuestion, [{ ...unverified, citations }, verified]);
  assert.equal(body.ragAnswer, verified.text);
  assertWithheld({ body, run });
});

test("a failed lookup on follow-up must not release the failed primary answer", async () => {
  const { body, run } = await runQuestion(webQuestion, [unverified, new Error("lookup failed")]);
  assert.equal(body.ragAbstained, true);
  assertWithheld({ body, run });
});

for (const stepId of ["document_rag:primary", "follow_up_retrieval:1"]) {
  test(`manual retry of ${stepId} checks the answer before persisting it`, async () => {
    const replies = stepId === "document_rag:primary"
      ? [verified, unverified]
      : [{ ...verified, citations: [] }, verified, unverified];
    const { executor, run } = await runQuestion(question, replies);
    const retried = await executor.retryStep({ accessScope, runId: run.runId, stepId });
    assert.equal(retried.response.ragAbstained, true);
    assert.deepEqual(retried.response.ragSources, []);
    assertWithheld(retried);
  });
}

test("a source label alone cannot verify a bare verdict or release its draft", async () => {
  for (const [answerText, excerpt] of [
    ["Yes [Source 1].", citation.excerpt],
    ["No [Source 1].", "Employees do not receive extra days of annual leave."],
    ["It is [Source 1].", citation.excerpt],
    ["是的 [来源 1]。", "这是员工的年假政策。"],
    ["没有 [来源 1]。", "员工没有额外年假。"],
  ]) {
    const citations = [{ ...citation, excerpt }];
    const support = evaluateClaimSupport({ answerText, citations });
    assert.equal(support.unsupportedClaimCount, 1, answerText);
    assert.deepEqual(support.claims[0].verifiedSourceRanks, []);
    let judgeCalls = 0;
    await judgeClaimSupport({
      citations,
      claimSupport: support,
      complete: async () => { judgeCalls += 1; },
    });
    assert.equal(judgeCalls, 0, answerText);
    const events = [];
    await runWithAgentEventSink((event) => events.push(event), () =>
      runWithAnswerDraftChannel(() => {
        const releaser = createAnswerDraftReleaser({ citations });
        releaser.finish(answerText);
      })
    );
    assert.deepEqual(events, []);
  }
});

// Listed in the README: the check compares words and does not know what was
// asked. A stricter rule refuses correct short answers too and has not been
// measured, so a change here needs that measurement.
test("known gap: a verdict with a modal word passes on any cited sentence that has the word", () => {
  for (const [answerText, excerpt, unsupportedClaimCount] of [
    ["Yes, it is required [Source 1].", "Visitors are required to sign in at reception.", 0],
    ["Yes, it is allowed [Source 1].", "Visitors are required to sign in at reception.", 1],
    ["需要 [来源 1]。", "访客需要在前台登记。", 0],
  ]) {
    const support = evaluateClaimSupport({ answerText, citations: [{ ...citation, excerpt }] });
    assert.equal(support.unsupportedClaimCount, unsupportedClaimCount, answerText);
  }
});

// The verdict used to fail the check: a second lookup, then a refusal.
test("a verdict before a supported fact is answered from one lookup, without the verdict", async () => {
  const reply = { ...verified, text: `Yes. ${verified.text}` };
  const { body, searches } = await runQuestion(question, [reply, reply]);
  assert.equal(searches.length, 1);
  assert.equal(body.agentMode, "document");
  assert.equal(body.ragAbstained, false);
  assert.match(body.agentAnswer, /^Employees receive 12 days of annual leave/);
});

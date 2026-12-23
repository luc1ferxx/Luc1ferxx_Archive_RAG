import assert from "node:assert/strict";
import test from "node:test";
import { runAgentRag } from "../rag/agent.js";
import { createAgentRunService } from "../rag/agent-runs.js";
import { buildAgentRunRecoveryState } from "../rag/agent-run-recovery-actions.js";
import { createAgentRunStepExecutor } from "../rag/agent-run-step-executor.js";
import { DOCCOMPARE_FIXTURES } from "../evaluation/build-doccompare-fixtures.mjs";

const accessScope = { workspaceId: "compound", userId: "user" };
const docs = [DOCCOMPARE_FIXTURES.vendorA, { ...DOCCOMPARE_FIXTURES.vendorB, version: 2 }];
const ids = docs.map(d => d.docId);
const request = "帮我比较这两份供应商合同的责任上限、付款条件和解约通知期，找出风险。如果解约通知期相差超过 30 天，就生成一条法务复核待办，创建前先让我确认。";
const contexts = docs.map(({ docId, fileName, pages }, i) => ({
  docId, fileName, pageNumber: 2, rank: i + 1,
  text: pages[1].join(" ") + " Payment is due within 45 days.",
}));
const run = async (options = {}, read = () => contexts) => {
  const calls = [];
  const agentRunService = createAgentRunService();
  const response = await runAgentRag({
    agentRunService, docIds: ids, accessScope, question: request, replanAdapter: {},
    ragService: {
      getDocument: (id, scope) => scope?.workspaceId === "compound" && docs.some(d => d.docId === id) &&
        { ...docs.find(d => d.docId === id), publicFilePath: `/files/${id}.pdf` },
      chat: async (docIds, question, opts) => {
        calls.push({ docIds, question, opts });
        const rows = read(calls.length, docIds);
        return { text: "Untrusted model output 1000 days", abstained: !rows.length,
          citations: rows.map(({ text, ...row }) => ({ ...row, excerpt: text })), retrievedContexts: rows };
      },
    },
    ...options,
  });
  const runId = response.body.agentRunId;
  const stored = await agentRunService.getRun({ accessScope, runId });
  return { agentRunService, runId, calls, stored, ...response.body, plan: response.body.agentTaskPlan };
};

test("bind a verified comparison and risk review to one pending approval, with no implicit write", async () => {
  const never = () => assert.fail("must not drop a dependent goal");
  const result = await run({ intentPlannerAdapter: { selectIntentPlan: never }, executionPlannerAdapter: { createExecutionPlan: never } });
  const { plan, calls, stored, approvalGates } = result;
  assert.equal(calls.length, 1);
  // The one read is the only retrieval step: no planned queries are listed that nothing ran.
  assert.deepEqual(stored.steps.filter(step => /query_planner|contract_evidence/.test(step.type)).map(step => step.type), ["contract_evidence"]);
  assert.equal(calls[0].opts.retrievalPlan, undefined);
  assert.equal(calls[0].opts.memoryWrites, false);
  assert.deepEqual(calls[0].opts.accessScope, accessScope);
  assert.deepEqual(plan.goals.map(g => g.status), ["completed", "completed", "waiting_for_user"]);
  assert.deepEqual(plan.goals.at(-1).dependsOn, ["compare", "risk"]);
  assert.deepEqual(plan.condition, { field: "notice_days", operator: "gt", threshold: 30, actual: 60, met: true });
  assert.equal(plan.evidence.length, 6);
  assert.ok(plan.evidence.every(c => c.status === "verified" && result.ragSources[c.sourceRank - 1]?.docId === c.docId));
  // The preview opens the cited page only for a source that names its file, and the version of a replaced one.
  assert.ok(result.ragSources.every(s => s.filePath ===
    (s.docId === ids[1] ? `documents/${ids[1]}/file?version=2` : `/files/${s.docId}.pdf`)));
  assert.equal(approvalGates.length, 1);
  assert.equal(approvalGates[0].capabilityId, "task.create");
  assert.ok(approvalGates[0].approvalObjectHash);
  assert.equal(stored.status, "waiting_for_user");
  assert.deepEqual(stored.result.agentTaskPlan, plan);
  assert.match(result.agentAnswer, /60/);
  assert.doesNotMatch(JSON.stringify(result), /Untrusted model output/);
});

test("a strict threshold is not met at equality, the comparison is still returned", async () => {
  const { plan, approvalGates, stored, agentMode } = await run({ question: request.replace("30 天", "60 天") });
  assert.equal(agentMode, "contract_rules");
  assert.equal(plan.condition.met, false);
  assert.equal(plan.goals.at(-1).status, "skipped");
  assert.equal(stored.status, "completed");
  assert.equal(approvalGates?.length ?? 0, 0);
});

test("recover only the missing cell with a new query, preserve previous evidence, respect explicit caps", async () => {
  const read = n => n === 1 ? [contexts[0], { ...contexts[1], text: docs[1].pages[1].join(" ") }]
    : [{ ...contexts[1], text: "Payment is due within 45 days." }];
  const { calls, plan } = await run({}, read);
  assert.deepEqual(calls[1].docIds, [ids[1]]);
  assert.notEqual(calls[1].question, calls[0].question);
  assert.equal(plan.replans[0].status, "resolved");
  assert.equal(plan.replans[0].field, "payment_days");
  assert.equal(plan.evidence.find(c => c.docId === ids[1] && c.field === "notice_days").value, 90);
  assert.equal(plan.status, "waiting_for_user");
  for (const opts of [{ agentBudget: { maxDocumentRagCalls: 1 } }, { replanAdapter: null }]) {
    const blocked = await run(opts, read);
    assert.equal(blocked.calls.length, 1);
    assert.equal(blocked.plan.goals.at(-1).status, "blocked");
    assert.equal(blocked.approvalGates?.length ?? 0, 0);
  }
});

test("conflicting evidence, unknown conditions, duplicate docs or out-of-scope rows cannot open an approval", async () => {
  const conflict = await run({}, () => [...contexts, { ...contexts[0], text: "Termination notice period: 15 days." }]);
  assert.ok(conflict.plan.evidence.some(c => c.status === "conflict"));
  assert.equal(conflict.plan.condition.met, null);
  assert.equal(conflict.approvalGates?.length ?? 0, 0);
  // The answer cites both quotes, and a quote of a conflict is not a verified value.
  const [notice] = conflict.plan.evidence.filter(c => c.status === "conflict");
  assert.deepEqual(notice.conflictRanks.map(rank => conflict.ragSources[rank - 1].excerpt),
    ["terminate this agreement on thirty (30) days written notice", "Termination notice period: 15 days"]);
  assert.match(conflict.agentAnswer, /^解约通知期 — vendor-a\.pdf 原文存在冲突 \[Source 1\] \[Source 2\]，vendor-b\.pdf 90 天 \[Source 5\]。\n/);
  assert.equal(conflict.ragEvidenceSummary.verifiedCount, 5);
  assert.equal(conflict.ragSources.length, 7);
  assert.equal(conflict.ragAbstained, false);
  // An answer with no verified value is an abstention, whatever quotes it cites.
  const none = await run({ question: "比较两份合同的解约通知期" },
    () => contexts.map(context => ({ ...context, text: context.text + " Termination notice period: 15 days." })));
  assert.deepEqual(none.plan.evidence.map(c => c.status), ["conflict", "conflict"]);
  assert.equal(none.ragSources.length, 4);
  assert.equal(none.ragAbstained, true);
  const extra = await run({}, () => [contexts[0], { ...contexts[1], docId: "unselected" }]);
  assert.equal(extra.approvalGates?.length ?? 0, 0);
  assert.doesNotMatch(JSON.stringify(extra.plan), /unselected/);
  for (const opts of [
    { question: request.replace("超过", "不超过") }, { question: request.replace("超过 30 天", "很大") },
    { question: request.replace("就生成", "就不要生成") }, { docIds: [ids[0], ids[0]] }, { docIds: [ids[0]] },
  ]) {
    const b = await run(opts);
    assert.equal(b.approvalGates?.length ?? 0, 0);
    assert.equal(b.clarification.needed, true);
  }
});

test("denial and approval update the persisted goal without repeating earlier reads", async () => {
  for (const action of ["deny", "approve"]) {
    const { agentRunService, runId, approvalGates, calls } = await run();
    const writes = [];
    const executor = createAgentRunStepExecutor({
      agentRunService,
      ragService: { getDocument: (id, scope) => scope?.workspaceId === "compound" && docs.find(d => d.docId === id) },
      capabilityRegistry: { execute: async (capability, payload) => {
        writes.push({ capability, payload });
        return { text: "created" };
      } },
      recordStepReplayTrace: async () => {},
    });
    const gate = approvalGates[0];
    const input = { accessScope, runId, action, gateId: gate.id, payload: { approvalObjectHash: gate.approvalObjectHash } };
    const { run: updated } = await executor.applyApprovalAction(input);
    assert.equal(writes.length, action === "deny" ? 0 : 1);
    assert.equal(calls.length, 1);
    assert.equal(updated.result.agentTaskPlan.goals.at(-1).status, action === "deny" ? "skipped" : "completed");
    if (writes.length) {
      assert.match(writes[0].payload.input.description, /^条件：解约通知期相差超过 30 天。 .*60/);
      assert.ok(writes[0].payload.services.artifactExecution.idempotencyKey);
    }
    await assert.rejects(executor.applyApprovalAction(input));
    assert.equal(writes.length, action === "deny" ? 0 : 1);
  }
});

test("a direct request with sentence punctuation still needs approval", async () => {
  const result = await run({ question: "对比两份合同的解约通知期，再创建一条复核待办。" });
  assert.equal(result.approvalGates?.length, 1);
  assert.equal(result.plan.condition, null);
});

test("do not turn a partially parsed predicate into unconditional task creation", async () => {
  for (const question of [
    request.replace("，就生成", "，且付款期限相差超过 10 天，就生成"),
    "比较两份合同的付款期限，付款期限少于 5 天时创建待办。",
    "比较两份合同的解约通知期，通知期一致时给我生成待办。",
    "比较两份合同的解约通知期，只有风险高才创建待办。",
    "Compare notice periods and create a task only for matching periods.",
  ]) {
    const result = await run({ question });
    assert.equal(result.clarification?.needed, true, question);
    assert.equal(result.approvalGates?.length ?? 0, 0, question);
  }
});

test("a condition in other words gets the question, never an unconditional approval", async () => {
  for (const question of [
    "比较两份合同的解约通知期，要是差别很大，再创建一条复核待办。",
    "对比两份合同的解约通知期，假如有出入，再创建一条复核待办。",
    "比较两份合同的解约通知期，万一对不上，再帮我创建一个复核待办。",
    "Compare the termination notice periods, and in case the gap is large, create a review task.",
    "Compare the termination notice periods; should they be far apart, create a review task.",
    "比较两份合同的解约通知期，差三十天以上的话，创建待办",
    "比较两份合同的解约通知期，要是差30天以上，创建待办",
    "Compare the termination notice periods of the two contracts, in case they differ a lot, create a task",
    // The unknown condition repeats a clause, comparison or risk word.
    "比较两份合同的解约通知期，要是通知期差别很大，再创建一条复核待办。",
    "Compare the termination notice periods, and in case the notice periods are far apart, create a review task.",
    "对比两份合同的解约通知期，万一风险很高，再创建一条复核待办。",
    "比较两份合同的付款期限，账期对不上的话，创建待办",
    "对比两份合同的责任上限，责任上限差一倍以上的话，创建待办",
    // 看 alone can state a condition; only 看看 and 看一下 are plain request words.
    "比较两份合同的解约通知期，看风险再创建一条复核待办。",
    // It stands before a recognised condition, which alone must not open the approval.
    "比较两份合同的责任上限和解约通知期，责任上限对不上的话，如果解约通知期相差超过 30 天，就创建待办",
    "Compare the termination notice periods; in case the liability caps differ a lot, if the notice periods differ by more than 30 days, create a review task.",
  ]) {
    const result = await run({ question });
    assert.equal(result.clarification?.reason, "unsupported_task_condition", question);
    assert.equal(result.approvalGates?.length ?? 0, 0, question);
    assert.equal(result.calls.length, 0, question);
  }
});

test("a plain compare-then-create request proceeds, and its card says that no condition applies", async () => {
  for (const question of [
    "对比两份合同的解约通知期，再创建一条复核待办。",
    "Compare the termination notice periods and create a review task.",
    "Compare the termination notice periods, and create a review task.",
    "Compare the termination notice periods and payment terms and create a review task.",
    "比较两份合同的责任上限、付款条件和解约通知期，找出风险，再创建一条复核待办。",
    "比较这两份合同的解约通知期。然后创建一条复核待办。",
    "Compare both agreements' termination notice periods, then create a legal review task.",
    "请分别对比这两家供应商合同的责任上限和付款条款，然后帮我创建一个法务复核待办。",
    "Please compare the liability caps of the two contracts, list the risks, then create a review task.",
    // The confirmation phrase belongs to the action; 并 may introduce it.
    "对比两份合同的解约通知期，再创建一条复核待办，创建前先让我确认。",
    "对比两份合同的解约通知期，再创建一条复核待办。创建前先让我确认。",
    "比较两份合同的解约通知期，并创建一条复核待办。",
    // 合同中的, "these two" and "for both" say no more than 合同的, 这两份 and "of both".
    "比较两份合同中的解约通知期，再创建一条复核待办。",
    "Compare the termination notice periods in these two contracts and create a review task.",
    "Compare the termination notice periods for both vendors and create a review task.",
    // Review verbs, 看看 and 看一下 say no more than 比较.
    "核对两份合同的解约通知期，再创建一条复核待办。",
    "帮我看看这两份合同的解约通知期，然后创建一条复核待办。",
    "看一下两份合同的解约通知期，再创建一条复核待办。",
  ]) {
    const result = await run({ question });
    assert.equal(result.plan?.condition, null, question);
    assert.equal(result.approvalGates?.length, 1, question);
    assert.ok(result.approvalGates[0].inputPreview.description.startsWith("条件：无，按无条件创建。 "), question);
  }
});

test("a recognised condition is still parsed, and the card states it before anything else", async () => {
  for (const [question, condition, line] of [
    ["比较两份合同的责任上限和解约通知期，找出风险。如果解约通知期相差超过 30 天，就生成一条法务复核待办。",
      { field: "notice_days", operator: "gt", threshold: 30, actual: 60, met: true }, "条件：解约通知期相差超过 30 天。 "],
    ["如果两份合同的解约通知期相差超过 30 天，就生成一条法务复核待办，创建前先让我确认。",
      { field: "notice_days", operator: "gt", threshold: 30, actual: 60, met: true }, "条件：解约通知期相差超过 30 天。 "],
    // The confirmation phrase as a sentence of its own.
    ["如果两份合同的解约通知期相差超过 30 天，就生成一条法务复核待办。创建前先让我确认。",
      { field: "notice_days", operator: "gt", threshold: 30, actual: 60, met: true }, "条件：解约通知期相差超过 30 天。 "],
    ["比较两份合同的解约通知期，如果通知期不一致，就创建一条复核待办。",
      { field: "notice_days", operator: "ne", threshold: null, actual: 60, met: true }, "条件：解约通知期不一致。 "],
    ["请审阅两份合同的责任上限和解约通知期。如果解约通知期相差超过 30 天，就生成一条法务复核待办。",
      { field: "notice_days", operator: "gt", threshold: 30, actual: 60, met: true }, "条件：解约通知期相差超过 30 天。 "],
    ["帮我看看这两份合同的解约通知期，如果通知期不一致，就创建一条复核待办。",
      { field: "notice_days", operator: "ne", threshold: null, actual: 60, met: true }, "条件：解约通知期不一致。 "],
    // The sentence before the condition only names the comparison.
    ["Compare the liability caps and termination notice periods of the two contracts. If the notice periods differ by more than 30 days, create a review task.",
      { field: "notice_days", operator: "gt", threshold: 30, actual: 60, met: true }, "条件：解约通知期相差超过 30 天。 "],
  ]) {
    const result = await run({ question });
    assert.deepEqual(result.plan.condition, condition, question);
    assert.ok(result.approvalGates[0].inputPreview.description.startsWith(line), question);
    // The scorer pins the task line: the condition is on the card, not in the answer.
    assert.doesNotMatch(result.plan.goals.at(-1).summary, /条件/);
  }
});

test("an ordinary to-do beside two selected contracts opens the plain to-do approval", async () => {
  const question = "Add a task: buy more paper if the amount is above 100 dollars";
  const result = await run({ question });
  assert.equal(result.plan, undefined);
  assert.equal(result.calls.length, 0);
  assert.equal(result.approvalGates?.length, 1);
  assert.equal(result.approvalGates[0].capabilityId, "task.create");
  assert.equal(result.approvalGates[0].inputPreview.description, question);
});

test("partial goals and an unresolved repair are stored as failed checks, and the evidence panel gets its fields", async () => {
  // Round 3 of the demo: neither contract has a payment clause.
  const pages = contexts.map((context, i) => ({ ...context, text: docs[i].pages[1].join(" ") }));
  const checks = steps => steps.filter(s => ["gap_analysis", "self_check"].includes(s.type)).map(s => [s.label, s.status]);
  const { plan, stored, calls, agentTrace, ragEvidenceSummary, agentWorkingMemory } = await run({}, () => pages);
  assert.deepEqual(plan.goals.map(g => g.status), ["partial", "partial", "blocked"]);
  assert.deepEqual(plan.replans.map(r => r.status), ["unresolved"]);
  const failed = [["Evidence repair", "failed"], ["逐项比较", "failed"], ["核对风险", "failed"]];
  assert.deepEqual(checks(agentTrace), failed);
  assert.deepEqual(checks(stored.steps), failed);
  assert.equal(stored.steps.find(s => s.type === "gap_analysis").summary,
    "2 of 2 requested payment days values are still missing after the focused lookup.");
  // A failed check neither fails the run nor offers a retry.
  assert.equal(stored.status, "completed");
  assert.deepEqual(buildAgentRunRecoveryState({ run: stored }).actions, []);
  assert.deepEqual(ragEvidenceSummary, { verifiedCount: 4, requiredCount: 6, confident: false,
    docCoverage: { selectedDocIds: ids, coveredDocIds: ids } });
  assert.deepEqual(agentWorkingMemory.checkedQueries.map(q => [q.queryId, q.phase, q.primary, q.query]),
    [["contract:read", "primary", true, calls[0].question], ["contract:repair", "follow_up", false, calls[1].question]]);

  // A repair that the budget did not allow is skipped: neither failed nor completed.
  const capped = await run({ agentBudget: { maxDocumentRagCalls: 1 } }, () => pages);
  assert.deepEqual(checks(capped.stored.steps), [["Evidence repair", "skipped"], ["逐项比较", "failed"], ["核对风险", "failed"]]);
  assert.equal(capped.stored.steps.find(s => s.type === "gap_analysis").summary, "No document call was left to look for payment days again.");
  const complete = await run();
  assert.deepEqual(checks(complete.stored.steps), [["逐项比较", "completed"], ["核对风险", "completed"]]);
  assert.equal(complete.ragEvidenceSummary.confident, true);
});

test("a repair that contradicts an older clause invalidates both the value and the approval", async () => {
  const result = await run({}, n => n === 1 ?
    [contexts[0], { ...contexts[1], text: docs[1].pages[1].join(" ") }] :
    [{ ...contexts[1], text: "Termination notice period: 30 days. Payment is due within 45 days." }]);
  assert.equal(result.plan.condition.met, null);
  assert.equal(result.plan.goals.at(-1).status, "blocked");
  assert.equal(result.plan.evidence.find(c => c.field === "notice_days" && c.docId === ids[1]).status, "conflict");
  assert.equal(result.approvalGates?.length ?? 0, 0);
});

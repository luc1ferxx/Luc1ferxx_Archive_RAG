import assert from "node:assert/strict";
import test from "node:test";

import { createAgentBudget } from "../rag/agent-budget.js";
import { runCustomSkillStage } from "../rag/agent-custom-skill-stage.js";
import { createAgentRunStepLifecycle } from "../rag/agent-run-step-lifecycle.js";
import { createAgentSkillTracker } from "../rag/agent-skill-observability.js";
import { runAgentRag } from "../rag/agent.js";
import { createAgentRunService, createInMemoryAgentRunStore } from "../rag/agent-runs.js";
import { AGENT_INTENT_IDS } from "../rag/agent-intent-rules.js";
import { deterministicReplanAdapter } from "../rag/agent-replan-adapter.js";
import { createReplanResult } from "../rag/agent-replanner.js";
import { createExecutionGraph, validateExecutionGraph } from "../rag/agent-execution-graph.js";
import { buildDagPlannerResponseFormat, buildDagPlanningContext } from "../rag/agent-dag-planner-adapter.js";
import { createRiskReviewSkill } from "../rag/skills/custom/risk-review.js";
import { createSkillRegistry } from "../rag/skills/registry.js";

const accessScope = { userId: "private-user", workspaceId: "private-workspace" };
const docIds = ["A", "B"];
const docs = docIds.map(docId => ({ docId, fileName: docId + ".pdf" }));
const read = (nodeId, skillId, prior = null, scope = null) => ({
  nodeId,
  skillId,
  dependsOn: prior ? [prior] : [],
  failurePolicy: "continue",
  inputBindings: {
    question: { source: "request", field: "question" },
    docIds: { source: "request", field: "docIds" },
    ...(prior ? { priorFindings: { source: "node", nodeId: prior, output: "text" } } : {}),
  },
  ...(scope ? { scope: { docIds: scope } } : {}),
});

const initial = [
  read("compare", "compare_documents"),
  read("risk", "risk_review", "compare"),
];
const repair = ({ observation }) => ({
  removeNodeIds: ["risk"],
  addNodes: [
    read("missing", "summarize_contract", null, observation.missingDocIds),
    read("revised", "risk_review", "missing"),
  ],
});

// Run the real outer plan, LangGraph scheduler, Skill contracts, fenced
// lifecycle and finalizer. Only planning and document answers are fixtures.
const execute = async ({
  covered = ["A"], repaired = covered, patch = repair, nodes = initial, maxCustomSkillCalls, refused = false, first = {}, retryError,
} = {}) => {
  const agentRunService = createAgentRunService({ agentRunStore: createInMemoryAgentRunStore() });
  const calls = [];
  const decisions = [];
  const response = await runAgentRag({
    accessScope,
    agentRunService,
    agentBudget: { maxCustomSkillCalls },
    docIds,
    intentPlannerAdapter: {
      id: "fixture_compare_risk",
      selectIntentPlan: () => ({ selectedIntentId: AGENT_INTENT_IDS.compareRiskChain }),
    },
    dagPlannerAdapter: { id: "fixture_dag", createExecutionGraph: () => ({ nodes }) },
    replanAdapter: {
      id: "fixture_replan",
      createPatch(context) {
        decisions.push({ context, callsSoFar: calls.length });
        return patch(context);
      },
    },
    question: "Compare the renewal rules in documents A and B and review risks.",
    ragService: {
      listDocuments: () => docs,
      getDocument: id => docs.find(doc => doc.docId === id),
      chat: async (ids, prompt, { retrievalPlan }) => {
        const comparing = prompt.includes("document comparison");
        const summary = prompt.includes("contract summary");
        const retry = comparing && calls.length > 0;
        const idsToCite = retry ? repaired : comparing ? covered : ids;
        const citations = idsToCite.map(docId => ({
          docId, fileName: docId + ".pdf", pageNumber: 1, excerpt: "private passage. Supplemental evidence. Private finding.",
        }));
        const isRefused = refused && calls.length === 0;
        calls.push({ ids, phase: retrievalPlan?.phase, prompt });
        if (retry && retryError) throw retryError;
        return {
          abstained: isRefused || !citations.length,
          citations,
          text: citations.length && !isRefused
            ? (summary || retry ? "Supplemental evidence" : "Private finding") + citations.map((_, i) => ` [Source ${i + 1}]`).join("")
            : "Insufficient evidence.",
          ...(calls.length === 1 ? first : {}),
        };
      },
    },
    sessionId: "test-dynamic",
    userId: accessScope.userId,
  });
  assert.equal(response.status, 200);
  const stored = await agentRunService.getRun({ accessScope, runId: response.body.agentRunId });
  const record = stored.events.find(event => event.type === "skill_graph_planned").payload;
  return { body: response.body, calls, decisions, record, stored, used: response.body.agentObservability.budget.used.customSkillCalls };
};

test("a checked two-call option reuses the authorized bindings and records the model choice", async () => {
  const { decisions, calls, record, used } = await execute({
    covered: [], repaired: docIds, patch: () => ({ choice: "retry_read" }),
  });
  assert.deepEqual(decisions[0].context.repairOption, {
    choice: "retry_read", calls: 2, skills: ["compare_documents", "risk_review"],
  });
  assert.equal(record.replans[0].choice, "retry_read");
  assert.equal(record.replans[0].decision, "applied");
  assert.equal(used, 3);
  assert.deepEqual(calls.map(c => c.ids), [docIds, docIds, docIds]);
  // The review was waiting and has missed nothing: it searches as it would have.
  assert.deepEqual(calls.map(c => c.phase), ["primary", "follow_up", "primary"]);
  assert.match(calls[2].prompt, /Supplemental evidence/);
});

test("where the rules plan, a comparison without an answer is done again, once, before the review", async () => {
  const patch = deterministicReplanAdapter.createPatch;
  const phases = ({ calls }) => calls.map(call => call.phase);

  // An empty read, and a comparison refused although it had excerpts of both documents.
  for (const first of [{ covered: [] }, { covered: docIds, refused: true }]) {
    const { body, calls, record } = await execute({ ...first, repaired: docIds, patch });
    assert.equal(record.replans[0].decision, "applied");
    assert.deepEqual(record.graph.nodeIds, ["compare", "evidence_retry", "after_retry"]);
    assert.deepEqual(phases({ calls }), ["primary", "follow_up", "primary"]);
    assert.match(calls[2].prompt, /Supplemental evidence/u);
    // The refusal is no part of the answer, so its check finds no gap.
    assert.equal(body.ragAbstained, false);
    assert.match(body.agentAnswer, /^Supplemental evidence[^]*Private finding/u);
    assert.equal(body.agentTrace.find(({ type }) => type === "self_check").status, "completed");
  }

  // Nothing there either: no third search, and the review still runs. The answer says what it does not have.
  const empty = await execute({ covered: [], repaired: [], patch });
  assert.deepEqual(phases(empty), ["primary", "follow_up", "primary"]);
  assert.equal(empty.used, 3);
  assert.match(empty.body.agentAnswer, /^The comparison is missing: Insufficient evidence\.\n\nPrivate finding/u);

  // The caller's own limit leaves no call for it, and half a comparison stays as it is.
  for (const options of [{ covered: [], maxCustomSkillCalls: 2 }, { covered: ["A"] }]) {
    const kept = await execute({ ...options, patch });
    assert.equal(kept.record.replans[0].reasonCode, "replan_no_progress");
    assert.deepEqual(phases(kept), ["primary", "primary"]);
  }
});

test("an error in the repeat does not cancel the review", async () => {
  const { body, calls, record } = await execute({
    covered: docIds,
    nodes: initial.map((node) => ({ ...node, failurePolicy: "fail_fast" })),
    patch: () => ({ choice: "retry_read" }),
    refused: true,
    retryError: Object.assign(new Error("rate limited"), { status: 429 }),
  });
  assert.deepEqual(record.nodeRuns.map(({ status }) => status), ["reused", "failed", "completed"]);
  assert.equal(calls.at(-1).phase, "primary");
  assert.match(body.agentAnswer, /^The comparison is missing: [^]*Private finding/u);
});

test("a comparison with no room for the difference it has seen is not done again", async () => {
  const { body, calls, decisions, record } = await execute({
    covered: docIds,
    first: { abstained: true, citations: [], comparisonAnalysisSummary: { differenceOutsideSources: true }, text: "Select fewer documents." },
    patch: () => ({ choice: "retry_read" }),
  });
  assert.equal(decisions.length, 0);
  assert.equal(record.replans[0].reasonCode, "replan_no_progress");
  assert.deepEqual(calls.map((call) => call.phase), ["primary", "primary"]);
  assert.match(body.agentAnswer, /^The comparison is missing: Select fewer documents\.\n\nPrivate finding/u);
});

test("a missing, declined or tampered option cannot authorize a repair", async () => {
  for (const [maxCustomSkillCalls, proposal, reason] of [
    [2, { choice: "retry_read" }, "replan_invalid_patch"],
    [3, { choice: "decline" }, "replan_no_progress"],
    [3, { choice: "retry_read", addNodes: [] }, "replan_invalid_patch"],
    [3, { choice: "another" }, "replan_invalid_patch"],
  ]) {
    const { decisions, record, used } = await execute({ maxCustomSkillCalls, patch: () => proposal });
    assert.equal(Boolean(decisions[0].context.repairOption), maxCustomSkillCalls === 3);
    assert.equal(record.replans[0].reasonCode, reason);
    assert.equal(used, 2);
  }
});

test("a partial comparison rewires a pending risk review around a scoped read before it spends budget", async () => {
  const { calls, decisions, record, stored, used } = await execute();
  assert.equal(decisions.length, 1);
  const [{ context, callsSoFar }] = decisions;
  assert.equal(callsSoFar, 1);
  assert.deepEqual(context.observation, {
    nodeId: "compare", missingDocIds: ["B"], pendingNodeIds: ["risk"], remainingCustomSkillCalls: 2,
  });
  assert.equal(context.trigger, "unmet_success_criterion");
  assert.doesNotMatch(JSON.stringify(context), /private passage|Private finding|private-user|private-workspace/u);
  assert.deepEqual(calls.map(call => call.ids), [docIds, ["B"], docIds]);
  assert.equal(calls[1].phase, "follow_up");
  assert.match(calls[2].prompt, /Supplemental evidence/u);
  assert.equal(used, 3);
  assert.deepEqual(record.replans[0].beforeNodeIds, ["compare", "risk"]);
  assert.deepEqual(record.graph.nodeIds, ["compare", "missing", "revised"]);
  assert.deepEqual(record.nodeRuns.map(run => run.status), ["reused", "completed", "completed"]);
  assert.deepEqual(stored.steps.filter(step => step.id.startsWith("custom_skill:")).map(step => step.id), [
    "custom_skill:compare", "custom_skill:missing", "custom_skill:revised",
  ]);
});

test("the same plan selects the opposite document from observations or continues without a planner call", async () => {
  const { calls } = await execute({ covered: ["B"] });
  assert.deepEqual(calls.map(call => call.ids), [docIds, ["A"], docIds]);
  const full = await execute({ covered: docIds });
  assert.equal(full.decisions.length, 0);
  assert.equal(full.used, 2);
  assert.deepEqual(full.record.graph.nodeIds, ["compare", "risk"]);
});

test("a full comparison retry feeds the review, and missing citations still report an unresolved criterion", async () => {
  const patch = () => ({
    removeNodeIds: ["risk"],
    addNodes: [read("retry", "compare_documents"), read("new", "risk_review", "retry")],
  });
  const success = await execute({ covered: [], repaired: docIds, patch });
  assert.equal(success.record.replans[0].decision, "applied");
  assert.match(success.calls[2].prompt, /Supplemental evidence/u);
  assert.equal(success.record.replans[1].reasonCode, "replan_not_triggered");

  const partial = await execute({ patch });
  assert.equal(partial.decisions.length, 1);
  assert.equal(partial.record.replans[1].reasonCode, "replan_limit_reached");
  assert.equal(partial.record.replans[1].trigger, "unmet_success_criterion");
});

test("a redundant pending read can be deleted without deleting the risk review goal", async () => {
  const result = await execute({
    covered: [],
    maxCustomSkillCalls: 3,
    nodes: [...initial, read("duplicate", "risk_review", "compare")],
    patch: () => ({ removeNodeIds: ["duplicate"], addNodes: [] }),
  });
  assert.equal(result.decisions[0].context.trigger, "insufficient_evidence");
  assert.equal(result.record.replans[0].decision, "applied");
  assert.deepEqual(result.record.graph.nodeIds, ["compare", "risk"]);
  assert.equal(result.calls[1].phase, "primary");
  assert.equal(result.used, 2);
});

for (const [name, patch, reasonCode, limit] of [
  ["parallel repair leaves stale inputs", () => ({ addNodes: [read("retry", "compare_documents")] }), "replan_stale_binding"],
  ["replacement still consumes stale inputs", () => ({
    removeNodeIds: ["risk"],
    addNodes: [read("retry", "compare_documents"), read("new", "risk_review", "compare")],
  }), "replan_stale_binding"],
  ["repair misses the source", () => ({
    removeNodeIds: ["risk"],
    addNodes: [read("wrong", "summarize_contract", null, ["A"]), read("new", "risk_review", "wrong")],
  }), "replan_stale_binding"],
  ["goal removed", () => ({ removeNodeIds: ["risk"] }), "replan_goal_lost"],
  ["scope shrunk", () => ({ removeNodeIds: ["risk"], addNodes: [read("new", "risk_review", null, ["A"])] }), "replan_goal_lost"],
  ["unrequested document", () => ({ addNodes: [read("unknown", "summarize_contract", null, ["C"])] }), "replan_invalid_patch"],
  ["retired id reused", () => ({ removeNodeIds: ["risk"], addNodes: [read("risk", "risk_review")] }), "replan_invalid_patch"],
  ["budget too small", repair, "replan_budget_exhausted", 2],
  ["planner unavailable", () => { throw new Error("unavailable"); }, "replan_adapter_failed"],
  ["forged policy", () => ({ maxReplans: 8, removeNodeIds: ["risk"] }), "replan_invalid_patch"],
  ["empty patch", () => ({}), "replan_no_progress"],
]) {
  test("a refused mid-graph change runs the original risk review exactly once: " + name, async () => {
    const { record, decisions, calls, used } = await execute({ patch, maxCustomSkillCalls: limit });
    assert.equal(record.replans[0].reasonCode, reasonCode);
    assert.equal(used, 2);
    assert.equal(decisions.length, 1);
    assert.deepEqual(record.graph.nodeIds, ["compare", "risk"]);
    assert.match(calls[1].prompt, /Private finding/u);
    assert.equal(calls[1].phase, "primary");
  });
}

test("a repair cannot introduce a write even if the initial catalog authorized it", async () => {
  const risk = createRiskReviewSkill();
  const publish = { ...risk, id: "publish", effects: "external_write", parallelSafe: false };
  const result = await createReplanResult({
    authorizedDocIds: docIds,
    graph: createExecutionGraph({ nodes: [read("risk", risk.id)] }),
    nodeRuns: [{ nodeId: "risk", skillId: risk.id, status: "completed", result: { abstained: true } }],
    registry: createSkillRegistry([risk, publish]),
    selectedSkills: [risk, publish],
    replanAdapter: {
      createPatch({ capabilities }) {
        assert.deepEqual(capabilities.map(skill => skill.id), [risk.id]);
        return { addNodes: [read("write", publish.id)] };
      },
    },
  });
  assert.equal(result.reasonCode, "replan_invalid_patch");
});


test("a DAG omitting an explicit chain goal falls back to the complete chain", async () => {
  const { record, used } = await execute({ covered: docIds, nodes: [initial[0]] });
  assert.ok(record.planner.fallbackReasonCodes.includes("missing_required_skill"));
  assert.deepEqual(record.graph.nodeIds, ["compare_documents", "risk_review"]);
  assert.equal(used, 2);
});

for (const accepted of [true, false]) {
  test("restarting after a durable " + (accepted ? "revision" : "refusal") + " reuses the comparison and decision", async () => {
    const identity = { accessScope, runId: "replan-resume" };
    const agentRunService = createAgentRunService({ agentRunStore: createInMemoryAgentRunStore() });
    const registry = createSkillRegistry();
    const skills = registry.list().filter(skill => skill.kind === "custom");
    const question = "Compare the renewal rules and review risks.";
    await agentRunService.createRun({ ...identity, goal: question, input: { docIds } });
    const calls = [];
    let planningCalls = 0;
    let stopped = false;
    const run = async () => {
      const budgetState = createAgentBudget({ maxCustomSkillCalls: 3 });
      const tracker = createAgentSkillTracker({ budgetState });
      await runCustomSkillStage({
        accessScope, docIds, budgetState, registry, question, customSkills: skills,
        plan: { mode: "skill_chain" },
        executeObservedSkill: tracker.executeObservedSkill,
        plannerAdapter: { createExecutionGraph: () => ({ nodes: initial }) },
        replanAdapter: {
          createPatch(context) {
            planningCalls += 1;
            return accepted ? repair(context) : {};
          },
        },
        ragService: {
          listDocuments: () => docs,
          chat: async (ids, prompt, { retrievalPlan }) => {
            calls.push([ids, retrievalPlan?.phase]);
            return { text: "Finding", citations: [{ docId: ids[0] }], abstained: false };
          },
        },
        stepLifecycle: createAgentRunStepLifecycle({ ...identity, agentRunService }),
        loadExecutionGraphCheckpoint: () => agentRunService.getExecutionGraphCheckpoint(identity),
        saveExecutionGraphCheckpoint: async (checkpoint, options) => {
          await agentRunService.saveExecutionGraphCheckpoint({ ...identity, checkpoint, ...options });
          if (!stopped && checkpoint.replans?.length) {
            stopped = true;
            throw new Error("process stopped after saving replan");
          }
        },
      });
      return budgetState.used.customSkillCalls;
    };
    await assert.rejects(run(), /process stopped after saving replan/u);
    assert.equal(calls.length, 1);
    assert.equal(await run(), accepted ? 3 : 2);
    assert.equal(planningCalls, 1);
    assert.deepEqual(calls, accepted
      ? [[docIds, undefined], [["B"], "follow_up"], [docIds, undefined]]
      : [[docIds, undefined], [docIds, undefined]]);
  });
}

test("the planner's retrievalPlan binding only offers actual object sources", () => {
  const registry = createSkillRegistry();
  const format = buildDagPlannerResponseFormat(buildDagPlanningContext({
    authorizedDocIds: docIds,
    selectedSkills: initial.map(node => registry.get(node.skillId)),
  }));
  const nodes = format.json_schema.schema.properties.nodes.items.anyOf;
  const review = nodes.find(node => node.properties.skillId.enum.includes("risk_review"));
  const bindings = review.properties.inputBindings.properties.retrievalPlan.anyOf;
  assert.deepEqual(bindings.map(b => b.type === "null" ? null : b.properties.field?.enum), [
    ["retrievalPlan"], null,
  ]);
});

test("an object binding rejects scalar and array references before a graph can spend budget", () => {
  const registry = createSkillRegistry();
  const validate = binding => {
    const nodes = structuredClone(initial);
    nodes[1].inputBindings.retrievalPlan = binding;
    return validateExecutionGraph({ registry, authorizedDocIds: docIds, graph: createExecutionGraph({ nodes }) });
  };
  assert.equal(validate({ source: "request", field: "retrievalPlan" }).ok, true);
  for (const invalid of [
    { source: "request", field: "docIds" },
    { source: "request", field: "question" },
    ...["text", "citations", "abstained"].map(output => ({ source: "node", nodeId: "compare", output })),
  ]) {
    const result = validate(invalid);
    assert.deepEqual(result.errors.map(e => e.code), ["input_type_mismatch"], JSON.stringify(invalid));
  }
});

test("binding a comparison answer as a retrieval plan falls back before the first Skill launch", async () => {
  const nodes = structuredClone(initial);
  nodes[1].inputBindings.retrievalPlan = { source: "node", nodeId: "compare", output: "text" };
  const { calls, record, used, stored } = await execute({ covered: docIds, nodes });
  assert.deepEqual(record.planner.fallbackReasonCodes, ["input_type_mismatch"]);
  assert.deepEqual(record.graph.nodeIds, ["compare_documents", "risk_review"]);
  assert.deepEqual(calls.map(call => call.phase), ["primary", "primary"]);
  assert.equal(used, 2);
  assert.deepEqual(stored.steps.filter(step => step.type === "custom_skill").map(step => step.status),
    ["completed", "completed"]);
});

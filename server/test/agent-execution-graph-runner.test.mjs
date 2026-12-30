// Must stay the first import: it clears the LangSmith tracing variables before
// any @langchain module can read them.
import "./langgraph-support/langsmith-off.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import { createAgentBudget, getBudgetSnapshot } from "../rag/agent-budget.js";
import {
  EXECUTION_GRAPH_FAILURE_POLICIES,
  EXECUTION_GRAPH_REASON_CODES,
  createExecutionGraph,
} from "../rag/agent-execution-graph.js";
import { runExecutionGraphOnLangGraph } from "../rag/langgraph/run-execution-graph.js";
import { createAgentSkillTracker } from "../rag/agent-skill-observability.js";
import {
  CUSTOM_RAG_SKILL_INPUT_SCHEMA,
  CUSTOM_RAG_SKILL_CONTRACT,
  CUSTOM_RAG_SKILL_OUTPUT_SCHEMA,
} from "../rag/skills/custom/custom-skill-contract.js";
import {
  SKILL_EFFECTS,
  SKILL_IDEMPOTENCY,
  SKILL_VALUE_TYPES,
} from "../rag/skills/skill-contract.js";

// The scheduler contract of a guarded execution graph (concurrency,
// exclusivity, layer order, fail_fast, budget, input and output gates,
// checkpoints, recovery fences), on the only scheduler left:
// runExecutionGraphOnLangGraph. These assertions were written for the native
// scheduler that phase 6 of docs/adr/0001-langgraph-runtime.md deleted and
// held unchanged on LangGraph (they ran there through
// test/langgraph-native-runner-suite.test.mjs until then); none was changed
// when the suite moved. The cases of the v3 unified graph (a node that is not
// a custom Skill, a node parked for approval, the document evidence loop)
// left with that graph in phases 10 and 11.

// ---------------------------------------------------------------------------
// Harness
//
// Concurrency here is asserted with barriers and deferred promises, never with
// elapsed milliseconds: a timing assertion would pass on a fast machine and
// flake on a loaded one, and it would not actually prove that two nodes were
// in flight at the same moment.
// ---------------------------------------------------------------------------

/**
 * Resolves once `size` callers have arrived. Lets a test prove that N nodes
 * were genuinely concurrent: if the scheduler serialized them, the first
 * arrival would block forever and the test would time out rather than pass.
 */
const createBarrier = (size) => {
  const arrivals = [];
  const opened = Promise.withResolvers();

  return {
    arrivals,
    arrive: (nodeId) => {
      arrivals.push(nodeId);

      if (arrivals.length >= size) {
        opened.resolve(arrivals);
      }

      return opened.promise;
    },
    opened: opened.promise,
  };
};

const createTracker = (budgetState) =>
  createAgentSkillTracker({ budgetState, selectedSkills: [] });

// Most scheduler fixtures predate the now-required abstained field. Keep
// their success shape explicit while allowing raw malformed outputs in the
// output-contract regressions below.
const createSkill = ({
  budgetKey = "customSkillCalls",
  effects,
  execute,
  id,
  inputSchema,
  label = id,
  outputSchema,
  parallelSafe,
  rawExecute = false,
  version = "1.0.0",
}) => ({
  ...CUSTOM_RAG_SKILL_CONTRACT,
  budgetKey,
  execute: rawExecute
    ? execute
    : async (context) => ({ abstained: false, ...(await execute(context)) }),
  id,
  kind: "custom",
  label,
  match: () => true,
  requiresAccessScope: true,
  version,
  ...(effects === undefined ? {} : { effects }),
  ...(inputSchema === undefined ? {} : { inputSchema }),
  ...(outputSchema === undefined ? {} : { outputSchema }),
  ...(parallelSafe === undefined ? {} : { parallelSafe }),
});

const createRegistry = (skills) => {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));

  return {
    get: (skillId) => byId.get(skillId) ?? null,
    list: () => [...byId.values()],
  };
};

const answering = (text, citations = []) =>
  async () => ({ abstained: false, citations, text });

const requestField = (field) => ({ field, source: "request" });
const nodeOutput = (nodeId, output) => ({ nodeId, output, source: "node" });

const node = ({
  dependsOn = [],
  failurePolicy = EXECUTION_GRAPH_FAILURE_POLICIES.failFast,
  inputBindings,
  nodeId,
  rationale = `Run ${nodeId}.`,
  skillId,
  scope,
  when,
}) => ({
  dependsOn,
  failurePolicy,
  inputBindings: inputBindings ?? {
    docIds: requestField("docIds"),
    question: requestField("question"),
  },
  nodeId,
  rationale,
  skillId,
  ...(scope === undefined ? {} : { scope }),
  ...(when === undefined ? {} : { when }),
});

const runGraph = async ({
  authorizedDocIds = null,
  authorizedSkillIds,
  budgetState = createAgentBudget(),
  completedNodeRuns,
  docIds = ["doc-1", "doc-2"],
  graph,
  maxConcurrency,
  onNodeSettled,
  question = "Compare the two contracts and review the risks.",
  ragService = {},
  registry,
  retrievalPlan = { retrievalQueries: [{ id: "primary", query: "contract risks" }] },
  tracker = createTracker(budgetState),
}) => {
  const budgetTrace = [];
  const trace = [];
  const lifecycle = [];

  const outcome = await runExecutionGraphOnLangGraph({
    accessScope: { userId: "alice", workspaceId: "acme" },
    addBudgetLimitTrace: (step) => budgetTrace.push(step),
    addTraceStep: (step) => trace.push(step),
    authorizedDocIds: authorizedDocIds ?? docIds,
    authorizedSkillIds: authorizedSkillIds ?? registry.list().map((skill) => skill.id),
    budgetState,
    buildSkillTraceDetail: tracker.buildSkillTraceDetail,
    completedNodeRuns,
    docIds,
    executeObservedSkill: tracker.executeObservedSkill,
    graph,
    maxConcurrency,
    onNodeSettled,
    question,
    ragService,
    recordSkillResult: tracker.recordSkillResult,
    recordSkippedSkill: tracker.recordSkippedSkill,
    registry,
    retrievalPlan,
    sessionId: "session-1",
    stepLifecycle: {
      completeStep: async (patch) => lifecycle.push({ verb: "complete", ...patch }),
      failStep: async (patch) => lifecycle.push({ verb: "fail", ...patch }),
      startStep: async (patch) => lifecycle.push({ verb: "start", ...patch }),
    },
    userId: "alice",
  });

  return { budgetState, budgetTrace, lifecycle, outcome, trace, tracker };
};

test("a typed upstream docIds output cannot widen the request scope", async () => {
  const executed = [];
  const source = createSkill({
    execute: async () => ({
      citations: [],
      docIds: ["foreign-doc"],
      text: "Select foreign document",
    }),
    id: "select_documents",
    outputSchema: {
      ...CUSTOM_RAG_SKILL_OUTPUT_SCHEMA,
      docIds: { required: true, type: SKILL_VALUE_TYPES.stringArray },
    },
  });
  const target = createSkill({
    execute: async () => { executed.push("target"); return { citations: [], text: "read" }; },
    id: "read_documents",
  });
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "source", skillId: source.id }),
      node({
        dependsOn: ["source"],
        inputBindings: {
          docIds: nodeOutput("source", "docIds"),
          question: requestField("question"),
        },
        nodeId: "target",
        skillId: target.id,
      }),
    ],
  });

  const { budgetState, outcome } = await runGraph({
    graph,
    registry: createRegistry([source, target]),
  });

  assert.deepEqual(executed, []);
  assert.equal(outcome.nodeRuns[0].status, "completed");
  assert.equal(outcome.nodeRuns[1].status, "failed");
  assert.match(outcome.nodeRuns[1].result.error.message, /authorized request/);
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 1);
});

test("a dynamic empty scoped document list fails before adapter execution or budget", async () => {
  const executed = [];
  const source = createSkill({
    execute: async () => ({ citations: [], docIds: [], text: "No matches" }),
    id: "select_documents",
    outputSchema: {
      ...CUSTOM_RAG_SKILL_OUTPUT_SCHEMA,
      docIds: { required: true, type: SKILL_VALUE_TYPES.stringArray },
    },
  });
  const target = createSkill({
    execute: async () => { executed.push("target"); return { citations: [], text: "read" }; },
    id: "read_documents",
  });
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "source", skillId: source.id }),
      node({
        dependsOn: ["source"],
        inputBindings: {
          docIds: nodeOutput("source", "docIds"),
          question: requestField("question"),
        },
        nodeId: "target",
        skillId: target.id,
      }),
    ],
  });

  const { budgetState, outcome } = await runGraph({
    graph,
    registry: createRegistry([source, target]),
  });

  assert.deepEqual(executed, []);
  assert.equal(outcome.nodeRuns[1].status, "failed");
  assert.match(outcome.nodeRuns[1].result.error.message, /at least one document/);
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 1);
});

// ---------------------------------------------------------------------------
// Scenario D -- an illegal graph is refused as a whole
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph rejects an illegal graph without executing any node", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare_documents");

        return { citations: [], text: "compared" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ nodeId: "shell", skillId: "shell_exec" }),
    ],
  });

  const { budgetState, outcome, trace } = await runGraph({ graph, registry });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "rejected");
  assert.deepEqual(executed, []);
  assert.deepEqual(outcome.results, []);
  assert.deepEqual(trace, []);
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 0);
  assert.equal(
    outcome.errors.some(
      (error) => error.code === EXECUTION_GRAPH_REASON_CODES.unregisteredCapability
    ),
    true
  );
});

test("runExecutionGraphOnLangGraph rejects a cyclic graph without executing the acyclic part", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("risk_review");

        return { citations: [], text: "risk" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ dependsOn: ["second"], nodeId: "first", skillId: "risk_review" }),
      node({ dependsOn: ["first"], nodeId: "second", skillId: "risk_review" }),
    ],
  });

  const { outcome } = await runGraph({ graph, registry });

  assert.equal(outcome.status, "rejected");
  assert.deepEqual(executed, []);
  assert.equal(
    outcome.errors.some(
      (error) => error.code === EXECUTION_GRAPH_REASON_CODES.cycleDetected
    ),
    true
  );
});

// ---------------------------------------------------------------------------
// Scenario A -- parallel fan-out with per-document citation integrity
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph runs independent parallel-safe nodes concurrently", async () => {
  const barrier = createBarrier(3);
  const registry = createRegistry([
    createSkill({
      execute: async ({ docIds }) => {
        await barrier.arrive("compare");

        return { citations: [{ docId: docIds[0] }], text: "compared" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async ({ docIds }) => {
        await barrier.arrive(`risk:${docIds[0]}`);

        return { citations: [{ docId: docIds[0] }], text: `risk for ${docIds[0]}` };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        inputBindings: {
          docIds: requestField("docIds"),
          question: requestField("question"),
        },
        nodeId: "risk_a",
        scope: { docIds: ["doc-1"] },
        skillId: "risk_review",
      }),
      node({
        inputBindings: {
          docIds: requestField("docIds"),
          question: requestField("question"),
        },
        nodeId: "risk_b",
        scope: { docIds: ["doc-2"] },
        skillId: "risk_review",
      }),
    ],
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 3,
    registry,
  });

  assert.equal(outcome.status, "completed");
  assert.equal(barrier.arrivals.length, 3);
  assert.deepEqual(
    outcome.nodeRuns.map((run) => run.nodeId),
    ["compare", "risk_a", "risk_b"]
  );
  assert.equal(
    outcome.nodeRuns.every((run) => run.status === "completed"),
    true
  );
});

test("runExecutionGraphOnLangGraph keeps per-node citations attributed to the node that produced them", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async ({ docIds }) => ({
        citations: docIds.map((docId) => ({ docId, page: 1 })),
        text: `risk for ${docIds.join(",")}`,
      }),
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({
        nodeId: "risk_a",
        scope: { docIds: ["doc-1"] },
        skillId: "risk_review",
      }),
      node({
        nodeId: "risk_b",
        scope: { docIds: ["doc-2"] },
        skillId: "risk_review",
      }),
    ],
  });

  const { outcome } = await runGraph({ graph, maxConcurrency: 2, registry });

  const byNodeId = new Map(outcome.nodeRuns.map((run) => [run.nodeId, run]));

  assert.deepEqual(
    byNodeId.get("risk_a").result.citations.map((citation) => citation.docId),
    ["doc-1"]
  );
  assert.deepEqual(
    byNodeId.get("risk_b").result.citations.map((citation) => citation.docId),
    ["doc-2"]
  );
});

test("runExecutionGraphOnLangGraph narrows docIds to the node scope without widening the request scope", async () => {
  const seenDocIds = [];
  const registry = createRegistry([
    createSkill({
      execute: async ({ docIds }) => {
        seenDocIds.push([...docIds]);

        return { citations: [], text: "ok" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "scoped", scope: { docIds: ["doc-2"] }, skillId: "risk_review" }),
      node({ nodeId: "unscoped", skillId: "risk_review" }),
    ],
  });

  const { outcome } = await runGraph({
    docIds: ["doc-1", "doc-2"],
    graph,
    maxConcurrency: 1,
    registry,
  });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(seenDocIds, [["doc-2"], ["doc-1", "doc-2"]]);
});

test("runExecutionGraphOnLangGraph rejects out-of-scope request docIds even without node scope", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async ({ docIds }) => {
        executed.push([...docIds]);
        return { citations: [], text: "must not run" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  const { budgetState, lifecycle, outcome, trace } = await runGraph({
    authorizedDocIds: ["doc-1"],
    docIds: ["doc-1", "doc-2"],
    graph,
    registry,
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "rejected");
  assert.equal(outcome.errors[0].code, EXECUTION_GRAPH_REASON_CODES.outOfScopeDocument);
  assert.deepEqual(outcome.nodeRuns, []);
  assert.deepEqual(outcome.results, []);
  assert.deepEqual(executed, []);
  assert.deepEqual(lifecycle, []);
  assert.deepEqual(trace, []);
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 0);
});

// ---------------------------------------------------------------------------
// Scenario B -- dependency ordering
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph does not start a dependent node before its dependency resolves", async () => {
  const started = [];
  const compareStarted = Promise.withResolvers();
  const compareGate = Promise.withResolvers();
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        started.push("compare");
        compareStarted.resolve();
        await compareGate.promise;

        return { citations: [{ docId: "doc-1" }], text: "compare output" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        started.push("risk_delta");

        return { citations: [{ docId: "doc-1" }], text: "delta" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_delta",
        skillId: "risk_review",
      }),
    ],
  });

  const pending = runGraph({ graph, maxConcurrency: 4, registry });

  // compare is in flight; give the scheduler every chance to launch the
  // dependent node early before releasing the gate.
  await compareStarted.promise;
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(started, ["compare"]);

  compareGate.resolve();

  const { outcome } = await pending;

  assert.deepEqual(started, ["compare", "risk_delta"]);
  assert.equal(outcome.status, "completed");
});

test("v2 false condition skips without execution or budget and propagates dependencySkipped", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("gate");
        return { citations: [], proceed: false, text: "No follow-up needed." };
      },
      id: "gate",
      outputSchema: { proceed: { type: SKILL_VALUE_TYPES.boolean, required: true } },
    }),
    createSkill({
      execute: async () => {
        executed.push("conditional");
        return { citations: [], text: "conditional" };
      },
      id: "conditional",
    }),
    createSkill({
      execute: async () => {
        executed.push("downstream");
        return { citations: [], text: "downstream" };
      },
      id: "downstream",
    }),
  ]);
  const graph = createExecutionGraph({
    version: "v2",
    nodes: [
      node({ nodeId: "gate", skillId: "gate" }),
      node({
        dependsOn: ["gate"],
        nodeId: "conditional",
        skillId: "conditional",
        when: { nodeId: "gate", output: "proceed", equals: true },
      }),
      node({ dependsOn: ["conditional"], nodeId: "downstream", skillId: "downstream" }),
    ],
  });

  const { budgetState, lifecycle, outcome } = await runGraph({ graph, registry });

  assert.deepEqual(executed, ["gate"]);
  assert.deepEqual(outcome.nodeRuns.map(({ status, reason }) => ({ status, reason })), [
    { status: "completed", reason: null },
    { status: "skipped", reason: "condition_not_met" },
    { status: "skipped", reason: "dependency_skipped" },
  ]);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.ok, true);
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 1);
  assert.deepEqual(lifecycle.filter(({ verb }) => verb === "start").map(({ id }) => id), [
    "custom_skill:gate",
  ]);
});

test("v2 true condition waits for the validated source checkpoint", async () => {
  const executed = [];
  const checkpointEntered = Promise.withResolvers();
  const releaseCheckpoint = Promise.withResolvers();
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("gate");
        return { citations: [], proceed: true, text: "Proceed." };
      },
      id: "gate",
      outputSchema: { proceed: { type: SKILL_VALUE_TYPES.boolean, required: true } },
    }),
    createSkill({
      execute: async () => {
        executed.push("conditional");
        return { citations: [], text: "Done." };
      },
      id: "conditional",
    }),
  ]);
  const graph = createExecutionGraph({
    version: "v2",
    nodes: [
      node({ nodeId: "gate", skillId: "gate" }),
      node({
        dependsOn: ["gate"],
        nodeId: "conditional",
        skillId: "conditional",
        when: { nodeId: "gate", output: "proceed", equals: true },
      }),
    ],
  });
  const pending = runGraph({
    graph,
    registry,
    onNodeSettled: async ({ nodeRun }) => {
      if (nodeRun.nodeId === "gate") {
        checkpointEntered.resolve();
        await releaseCheckpoint.promise;
      }
    },
  });

  await checkpointEntered.promise;
  assert.deepEqual(executed, ["gate"]);
  releaseCheckpoint.resolve();

  const { budgetState, outcome } = await pending;
  assert.deepEqual(executed, ["gate", "conditional"]);
  assert.equal(outcome.status, "completed");
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 2);
});

test("v2 condition can take the false-valued branch", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [], proceed: false, text: "No extra evidence." }),
      id: "gate",
      outputSchema: { proceed: { type: SKILL_VALUE_TYPES.boolean, required: true } },
    }),
    createSkill({
      execute: async () => {
        executed.push("no_follow_up");
        return { citations: [], text: "Answer directly." };
      },
      id: "no_follow_up",
    }),
  ]);
  const graph = createExecutionGraph({
    version: "v2",
    nodes: [
      node({ nodeId: "gate", skillId: "gate" }),
      node({
        dependsOn: ["gate"],
        nodeId: "no_follow_up",
        skillId: "no_follow_up",
        when: { nodeId: "gate", output: "proceed", equals: false },
      }),
    ],
  });

  const { outcome } = await runGraph({ graph, registry });

  assert.deepEqual(executed, ["no_follow_up"]);
  assert.equal(outcome.status, "completed");
});

test("runExecutionGraphOnLangGraph binds an upstream output into a typed input instead of concatenating free text", async () => {
  const contexts = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [], text: "Clause 4 changed." }),
      id: "compare_documents",
    }),
    createSkill({
      execute: async (context) => {
        contexts.push(context);

        return { citations: [], text: "delta" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_delta",
        skillId: "risk_review",
      }),
    ],
  });

  const question = "What changed and what is now risky?";
  const { outcome } = await runGraph({ graph, question, registry });

  assert.equal(outcome.status, "completed");
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].priorFindings, "Clause 4 changed.");
  assert.equal(contexts[0].question, question);
  assert.doesNotMatch(contexts[0].question, /Previous skill outputs/i);
});

// ---------------------------------------------------------------------------
// Scheduling policy
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph never exceeds the configured concurrency", async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const release = Promise.withResolvers();
  const arrivals = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        arrivals.push(inFlight);

        if (arrivals.length >= 2) {
          release.resolve();
        }

        await release.promise;
        inFlight -= 1;

        return { citations: [], text: "ok" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: ["a", "b", "c", "d"].map((nodeId) =>
      node({ nodeId, skillId: "risk_review" })
    ),
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 4 }),
    graph,
    maxConcurrency: 2,
    registry,
  });

  assert.equal(outcome.status, "completed");
  assert.equal(peakInFlight, 2);
  assert.equal(outcome.nodeRuns.length, 4);
});

test("runExecutionGraphOnLangGraph runs a side-effecting node alone", async () => {
  let inFlight = 0;
  const publishInFlightPeers = [];
  const readBarrier = createBarrier(2);
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        inFlight += 1;
        await readBarrier.arrive("read");
        inFlight -= 1;

        return { citations: [], text: "read" };
      },
      id: "risk_review",
    }),
    createSkill({
      effects: SKILL_EFFECTS.externalWrite,
      execute: async () => {
        publishInFlightPeers.push(inFlight);

        return { citations: [], text: "published" };
      },
      id: "publish_report",
      parallelSafe: false,
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "read_a", skillId: "risk_review" }),
      node({ nodeId: "read_b", skillId: "risk_review" }),
      node({ nodeId: "publish", skillId: "publish_report" }),
    ],
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 3,
    registry,
  });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(publishInFlightPeers, [0]);
  assert.equal(readBarrier.arrivals.length, 2);
});

test("runExecutionGraphOnLangGraph returns results in declaration order regardless of completion order", async () => {
  const gates = { first: Promise.withResolvers(), second: Promise.withResolvers() };
  const registry = createRegistry([
    createSkill({
      execute: async ({ priorFindings }) => {
        const gate = priorFindings === "second" ? gates.second : gates.first;

        if (priorFindings === "second") {
          gates.second.resolve();
        }

        await gate.promise;

        return { citations: [], text: priorFindings ?? "first" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "first", skillId: "risk_review" }),
      node({
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: requestField("question"),
          question: requestField("question"),
        },
        nodeId: "second",
        skillId: "risk_review",
      }),
    ],
  });

  const pending = runGraph({
    graph,
    maxConcurrency: 2,
    question: "second",
    registry,
  });

  await gates.second.promise;
  gates.first.resolve();

  const { outcome } = await pending;

  assert.deepEqual(
    outcome.nodeRuns.map((run) => run.nodeId),
    ["first", "second"]
  );
  assert.deepEqual(
    outcome.results.map((result) => result.text),
    ["first", "second"]
  );
});

test("runExecutionGraphOnLangGraph queues nodes in layer order, so a node declared ahead of an earlier layer never starts first", async () => {
  // Declared [summary (after risk), risk, timeline] under a cap of 1 and a
  // budget of two calls. The queue is the validator's layer order (risk,
  // timeline, then summary), so the budget funds both first-layer nodes;
  // a declaration-order queue started summary as soon as risk settled and
  // left timeline unfunded. Node runs keep declaration order.
  const started = [];
  const registry = createRegistry(
    ["risk_review", "extract_timeline", "summarize_contract"].map((id) =>
      createSkill({
        execute: async () => {
          started.push(id);
          return { citations: [], text: `${id} answered.` };
        },
        id,
      })
    )
  );
  const graph = createExecutionGraph({
    nodes: [
      node({ dependsOn: ["risk"], nodeId: "summary", skillId: "summarize_contract" }),
      node({ nodeId: "risk", skillId: "risk_review" }),
      node({ nodeId: "timeline", skillId: "extract_timeline" }),
    ],
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 2 }),
    graph,
    maxConcurrency: 1,
    registry,
  });

  assert.deepEqual(started, ["risk_review", "extract_timeline"]);
  assert.deepEqual(
    outcome.nodeRuns.map(({ nodeId, reason, status }) => [nodeId, status, reason ?? null]),
    [
      ["summary", "skipped", "budget_exhausted"],
      ["risk", "completed", null],
      ["timeline", "completed", null],
    ]
  );
});

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph reserves budget before launch and skips nodes it cannot fund", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async ({ docIds }) => {
        executed.push(docIds.join(","));

        return { citations: [], text: "ok" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "a", scope: { docIds: ["doc-1"] }, skillId: "risk_review" }),
      node({ nodeId: "b", scope: { docIds: ["doc-2"] }, skillId: "risk_review" }),
      node({ nodeId: "c", scope: { docIds: ["doc-1"] }, skillId: "risk_review" }),
    ],
  });
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 2 });

  const { budgetTrace, outcome, tracker } = await runGraph({
    budgetState,
    graph,
    maxConcurrency: 3,
    registry,
  });

  assert.equal(executed.length, 2);
  assert.equal(outcome.status, "partial");
  assert.equal(outcome.ok, false);
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 2);

  const skipped = outcome.nodeRuns.filter((run) => run.status === "skipped");

  assert.deepEqual(
    skipped.map((run) => run.nodeId),
    ["c"]
  );
  assert.equal(skipped[0].reason, "budget_exhausted");
  assert.equal(budgetTrace.length, 1);
  assert.equal(
    tracker.getSkillRuns().some((run) => run.status === "skipped"),
    true
  );
});

test("runExecutionGraphOnLangGraph does not strand a reservation when a node is never launched", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        throw new Error("upstream failed");
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => ({ citations: [], text: "never" }),
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_delta",
        skillId: "risk_review",
      }),
    ],
  });
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 2 });

  await runGraph({ budgetState, graph, registry });

  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 1);
});

// ---------------------------------------------------------------------------
// Failure policy
// ---------------------------------------------------------------------------

// A failed dependency that feeds only optional inputs does not block its
// dependant (the user's decision of 2026-11-16, ADR 0001 phase 12): the
// dependant runs with those inputs unset. Until then risk_delta was skipped
// with dependency_failed.
test("runExecutionGraphOnLangGraph runs a dependent whose failed dependency fed only an optional input, without that input", async () => {
  const executed = [];
  const priorFindingsSeen = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");
        throw new Error("retrieval unavailable");
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async (context) => {
        executed.push("risk");
        priorFindingsSeen.push(context.priorFindings);

        return { citations: [], text: "risk" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        nodeId: "compare",
        skillId: "compare_documents",
      }),
      node({
        dependsOn: ["compare"],
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_delta",
        skillId: "risk_review",
      }),
      node({
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        nodeId: "risk_independent",
        skillId: "risk_review",
      }),
    ],
  });

  const { lifecycle, outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 3,
    registry,
  });

  const byNodeId = new Map(outcome.nodeRuns.map((run) => [run.nodeId, run]));
  const startedInput = new Map(
    lifecycle.filter((entry) => entry.verb === "start").map((entry) => [entry.id, entry.input])
  );

  assert.equal(outcome.status, "partial");
  assert.equal(outcome.ok, false);
  assert.equal(byNodeId.get("compare").status, "failed");
  assert.equal(byNodeId.get("risk_delta").status, "completed");
  assert.equal(byNodeId.get("risk_independent").status, "completed");
  assert.deepEqual(executed.sort(), ["compare", "risk", "risk"]);
  assert.deepEqual(priorFindingsSeen, [undefined, undefined]);
  assert.equal(Object.hasOwn(startedInput.get("custom_skill:risk_delta"), "priorFindings"), false);
});

// What a failed dependency still blocks: a required input bound from it and an
// edge that carries no binding (ordering only).
test("runExecutionGraphOnLangGraph still skips a dependent that needs the failed node: required input, ordering-only edge", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");
        throw new Error("retrieval unavailable");
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "risk" };
      },
      id: "risk_review",
    }),
    createSkill({
      execute: async () => {
        executed.push("review");

        return { citations: [], text: "review" };
      },
      id: "review_findings",
      inputSchema: {
        ...CUSTOM_RAG_SKILL_INPUT_SCHEMA,
        findings: { required: true, type: SKILL_VALUE_TYPES.string },
      },
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        nodeId: "compare",
        skillId: "compare_documents",
      }),
      node({
        dependsOn: ["compare"],
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        inputBindings: {
          docIds: requestField("docIds"),
          findings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_required",
        skillId: "review_findings",
      }),
      node({
        dependsOn: ["compare"],
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        nodeId: "risk_ordered",
        skillId: "risk_review",
      }),
    ],
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 3,
    registry,
  });

  const byNodeId = new Map(outcome.nodeRuns.map((run) => [run.nodeId, run]));

  assert.equal(byNodeId.get("compare").status, "failed");
  for (const nodeId of ["risk_required", "risk_ordered"]) {
    assert.equal(byNodeId.get(nodeId).status, "skipped", nodeId);
    assert.equal(byNodeId.get(nodeId).reason, "dependency_failed", nodeId);
  }
  assert.deepEqual(executed, ["compare"]);
});

test("runExecutionGraphOnLangGraph fail_fast stops nodes that have not started yet", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");
        throw new Error("retrieval unavailable");
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "risk" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_delta",
        skillId: "risk_review",
      }),
      node({ dependsOn: ["risk_delta"], nodeId: "risk_tail", skillId: "risk_review" }),
    ],
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 1,
    registry,
  });

  const byNodeId = new Map(outcome.nodeRuns.map((run) => [run.nodeId, run]));

  assert.deepEqual(executed, ["compare"]);
  assert.equal(outcome.status, "partial");
  assert.equal(byNodeId.get("risk_delta").status, "skipped");
  assert.equal(byNodeId.get("risk_tail").status, "skipped");
});

// ---------------------------------------------------------------------------
// Scenario C -- minimal graphs stay minimal
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph runs exactly one node for a single-node graph", async () => {
  let calls = 0;
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        calls += 1;

        return { citations: [{ docId: "doc-1" }], text: "answer" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "risk_review", skillId: "risk_review" })],
  });

  const { outcome, trace } = await runGraph({
    docIds: ["doc-1"],
    graph,
    registry,
  });

  assert.equal(calls, 1);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.nodeRuns.length, 1);
  assert.equal(trace.length, 1);
});

// ---------------------------------------------------------------------------
// Scenario F -- recovery
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph reuses completed node runs instead of re-executing them", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "fresh compare" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async ({ priorFindings }) => {
        executed.push(`risk:${priorFindings}`);

        return { citations: [], text: "risk" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk_delta",
        skillId: "risk_review",
      }),
    ],
  });
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 2 });

  const { outcome } = await runGraph({
    budgetState,
    completedNodeRuns: [
      {
        nodeId: "compare",
        result: {
          abstained: false,
          citations: [{ docId: "doc-1" }],
          label: "compare_documents",
          ok: true,
          skillId: "compare_documents",
          skillVersion: "1.0.0",
          text: "recovered compare",
        },
        skillId: "compare_documents",
        status: "completed",
      },
    ],
    graph,
    registry,
  });

  const byNodeId = new Map(outcome.nodeRuns.map((run) => [run.nodeId, run]));

  assert.deepEqual(executed, ["risk:recovered compare"]);
  assert.equal(byNodeId.get("compare").status, "reused");
  assert.equal(byNodeId.get("risk_delta").status, "completed");
  // The reused node must not be charged to the budget a second time.
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 1);
});

/**
 * A node that a previous replan already reused is still finished work. Carrying
 * only `completed` forward would mean the second replan re-ran what the first
 * one correctly skipped -- wasted budget for a read, a repeated write for
 * anything else.
 */
test("runExecutionGraphOnLangGraph reuses a node run a previous replan had already reused", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "fresh compare" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 1 });

  const { outcome } = await runGraph({
    budgetState,
    completedNodeRuns: [
      {
        nodeId: "compare",
        result: {
          abstained: false,
          citations: [],
          ok: true,
          skillId: "compare_documents",
          skillVersion: "1.0.0",
          text: "recovered compare",
        },
        skillId: "compare_documents",
        status: "reused",
      },
    ],
    graph,
    registry,
  });

  assert.deepEqual(executed, []);
  assert.equal(outcome.nodeRuns[0].status, "reused");
  assert.equal(outcome.nodeRuns[0].result.text, "recovered compare");
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 0);
});

test("runExecutionGraphOnLangGraph refuses a completed node run whose skill no longer matches the node", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "fresh compare" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  await assert.rejects(runGraph({
    completedNodeRuns: [
      {
        nodeId: "compare",
        result: { ok: true, skillId: "risk_review", text: "wrong skill" },
        skillId: "risk_review",
        status: "completed",
      },
    ],
    graph,
    registry,
  }), { code: "AGENT_GRAPH_CHECKPOINT_REQUIRES_RECOVERY" });

  assert.deepEqual(executed, []);
});

// ---------------------------------------------------------------------------
// Persistence / observability contracts
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph keeps the replay-safe custom_skill step contract", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [{ docId: "doc-1" }], text: "ok" }),
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "risk_a", skillId: "risk_review" })],
  });

  const { lifecycle, trace } = await runGraph({ graph, registry });

  const startPatch = lifecycle.find((entry) => entry.verb === "start");

  assert.equal(startPatch.type, "custom_skill");
  assert.equal(startPatch.id, "custom_skill:risk_a");
  assert.equal(startPatch.input.skillId, "risk_review");
  assert.equal(startPatch.input.question, "Compare the two contracts and review the risks.");
  assert.deepEqual(startPatch.input.docIds, ["doc-1", "doc-2"]);
  assert.equal(trace[0].type, "custom_skill");
  assert.equal(trace[0].id, "custom_skill:risk_a");
  assert.equal(trace[0].detail.nodeId, "risk_a");
  assert.deepEqual(trace[0].detail.dependsOn, []);
});

test("runExecutionGraphOnLangGraph records the node rationale and graph version on each trace step", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [], text: "ok" }),
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({
        nodeId: "risk_a",
        rationale: "Surface risks in the newer agreement.",
        skillId: "risk_review",
      }),
    ],
  });

  const { trace } = await runGraph({ graph, registry });

  assert.equal(trace[0].detail.rationale, "Surface risks in the newer agreement.");
  assert.equal(trace[0].detail.graphVersion, graph.version);
});

test("runExecutionGraphOnLangGraph does not mutate the graph it is given", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [], text: "ok" }),
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "a", skillId: "risk_review" }),
      node({ dependsOn: ["a"], nodeId: "b", skillId: "risk_review" }),
    ],
  });
  const snapshot = JSON.stringify(graph);

  await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 2 }),
    graph,
    registry,
  });

  assert.equal(JSON.stringify(graph), snapshot);
});

test("runExecutionGraphOnLangGraph reports node idempotency so the recovery layer can reason about replay", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [], text: "ok" }),
      id: "risk_review",
    }),
    createSkill({
      effects: SKILL_EFFECTS.externalWrite,
      execute: async () => ({ citations: [], text: "published" }),
      id: "publish_report",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "risk_a", skillId: "risk_review" }),
      node({ dependsOn: ["risk_a"], nodeId: "publish", skillId: "publish_report" }),
    ],
  });

  const { outcome } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 2 }),
    graph,
    registry,
  });

  const byNodeId = new Map(outcome.nodeRuns.map((run) => [run.nodeId, run]));

  assert.equal(byNodeId.get("risk_a").idempotency, SKILL_IDEMPOTENCY.readOnlyRag);
  assert.equal(byNodeId.get("risk_a").effects, SKILL_EFFECTS.readOnly);
  assert.equal(byNodeId.get("publish").effects, SKILL_EFFECTS.externalWrite);
  assert.equal(byNodeId.get("publish").parallelSafe, false);
});

/**
 * The node run carries the contract for the trace, but the recovery layer never
 * sees a node run -- it sees a persisted step. A graph node is stored under the
 * same custom_skill step type as an ordinary RAG read, so unless the contract
 * travels with the step input there is nothing in the record that would stop
 * auto recovery from re-running a skill that writes.
 */
test("runExecutionGraphOnLangGraph persists each node's replay contract with the step input", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ citations: [], text: "ok" }),
      id: "risk_review",
    }),
    {
      // Declared by the skill rather than inherited from the read-only RAG
      // contract the harness builds on: a skill that writes has no standing to
      // call itself replay-safe, and the persisted record has to carry what the
      // skill actually said.
      ...createSkill({
        effects: SKILL_EFFECTS.externalWrite,
        execute: async () => ({ citations: [], text: "published" }),
        id: "publish_report",
      }),
      idempotency: SKILL_IDEMPOTENCY.adapterDefined,
      replaySafe: false,
    },
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "risk_a", skillId: "risk_review" }),
      node({ dependsOn: ["risk_a"], nodeId: "publish", skillId: "publish_report" }),
    ],
  });

  const { lifecycle } = await runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 2 }),
    graph,
    registry,
  });

  const startedInput = new Map(
    lifecycle
      .filter((entry) => entry.verb === "start")
      .map((entry) => [entry.id, entry.input])
  );

  assert.deepEqual(
    {
      effects: startedInput.get("custom_skill:risk_a").effects,
      idempotency: startedInput.get("custom_skill:risk_a").idempotency,
      replaySafe: startedInput.get("custom_skill:risk_a").replaySafe,
    },
    {
      effects: SKILL_EFFECTS.readOnly,
      idempotency: SKILL_IDEMPOTENCY.readOnlyRag,
      replaySafe: true,
    }
  );
  assert.deepEqual(
    {
      effects: startedInput.get("custom_skill:publish").effects,
      idempotency: startedInput.get("custom_skill:publish").idempotency,
      replaySafe: startedInput.get("custom_skill:publish").replaySafe,
    },
    {
      effects: SKILL_EFFECTS.externalWrite,
      idempotency: SKILL_IDEMPOTENCY.adapterDefined,
      replaySafe: false,
    }
  );
});

// ---------------------------------------------------------------------------
// Scenario F -- a retry must run on the input the node was originally given
// ---------------------------------------------------------------------------

test("runExecutionGraphOnLangGraph persists the upstream-bound input with the step so a replay sees the same data", async () => {
  const registry = createRegistry([
    createSkill({
      execute: answering("Compare found a renewal clause.", [{ docId: "doc-1", page: 2 }]),
      id: "compare_documents",
    }),
    createSkill({
      execute: answering("Risk reviewed.", [{ docId: "doc-1", page: 3 }]),
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk",
        skillId: "risk_review",
      }),
    ],
  });

  const { lifecycle } = await runGraph({ graph, registry });
  const startedInput = new Map(
    lifecycle
      .filter((entry) => entry.verb === "start")
      .map((entry) => [entry.id, entry.input])
  );

  // The recovery handler is handed the stored step and nothing else. If the
  // upstream text lived only in memory, a retried risk node would run without
  // it and quietly answer a different question than the one that was traced.
  assert.equal(
    startedInput.get("custom_skill:risk").priorFindings,
    "Compare found a renewal clause."
  );
  assert.equal(
    Object.hasOwn(startedInput.get("custom_skill:compare"), "priorFindings"),
    false
  );
});

// The dependant binds the malformed node's text only as optional priorFindings,
// so it still runs (ADR 0001 phase 12), on the request alone: the malformed
// output never reaches it.
test("runExecutionGraphOnLangGraph fails malformed success before a dependent can consume it", async () => {
  const executed = [];
  const priorFindingsSeen = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        // Registry normalization would turn missing text into an empty string.
        return { abstained: false, citations: [] };
      },
      id: "compare_documents",
      rawExecute: true,
    }),
    createSkill({
      execute: async (context) => {
        executed.push("risk");
        priorFindingsSeen.push(context.priorFindings);

        return { citations: [], text: "risk on the request alone" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({
        failurePolicy: EXECUTION_GRAPH_FAILURE_POLICIES.continue,
        nodeId: "compare",
        skillId: "compare_documents",
      }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          docIds: requestField("docIds"),
          priorFindings: nodeOutput("compare", "text"),
          question: requestField("question"),
        },
        nodeId: "risk",
        skillId: "risk_review",
      }),
    ],
  });

  const { lifecycle, outcome, trace, tracker } = await runGraph({ graph, registry });

  assert.deepEqual(executed, ["compare", "risk"]);
  assert.deepEqual(priorFindingsSeen, [undefined]);
  assert.equal(outcome.status, "partial");
  assert.equal(outcome.nodeRuns[0].status, "failed");
  assert.equal(outcome.nodeRuns[0].result.error.name, "SkillOutputContractError");
  assert.equal(outcome.nodeRuns[1].status, "completed");
  assert.deepEqual(lifecycle.map((entry) => entry.verb), ["start", "fail", "start", "complete"]);
  assert.equal(trace[0].status, "failed");
  assert.equal(tracker.getSkillObservations()[0].status, "failed");
});

test("runExecutionGraphOnLangGraph rejects a wrong output type without forwarding citations", async () => {
  const registry = createRegistry([
    createSkill({
      execute: async () => ({ abstained: false, citations: "doc-1", text: "bad" }),
      id: "compare_documents",
      rawExecute: true,
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  const { outcome } = await runGraph({ graph, registry });

  assert.equal(outcome.nodeRuns[0].status, "failed");
  assert.match(outcome.nodeRuns[0].result.error.message, /citations must be citation\[\]/);
  assert.deepEqual(outcome.nodeRuns[0].result.citations, []);
});

test("runExecutionGraphOnLangGraph applies fail_fast when a skill returns malformed output", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { abstained: false, citations: [], text: undefined };
      },
      id: "compare_documents",
      rawExecute: true,
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "should not run" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ nodeId: "risk", skillId: "risk_review" }),
    ],
  });

  const { outcome } = await runGraph({ graph, maxConcurrency: 1, registry });

  assert.deepEqual(executed, ["compare"]);
  assert.equal(outcome.nodeRuns[0].status, "failed");
  assert.equal(outcome.nodeRuns[1].status, "skipped");
  assert.equal(outcome.nodeRuns[1].reason, "aborted_after_failure");
});

test("runExecutionGraphOnLangGraph rejects a concrete request input with the wrong type before calling the skill", async () => {
  let executions = 0;
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 1 });
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executions += 1;

        return { citations: [], text: "should not run" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  const { lifecycle, outcome, tracker } = await runGraph({
    budgetState,
    graph,
    question: 42,
    registry,
  });

  assert.equal(executions, 0);
  assert.equal(outcome.nodeRuns[0].status, "failed");
  assert.equal(outcome.nodeRuns[0].result.error.name, "SkillInputContractError");
  assert.deepEqual(lifecycle.map((entry) => entry.verb), ["start", "fail"]);
  assert.equal(tracker.getSkillObservations()[0].status, "failed");
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 0);
});

test("runExecutionGraphOnLangGraph blocks invalid resolved input even when an observer ignores validation hooks", async () => {
  let observerCalls = 0;
  let executions = 0;
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 1 });
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executions += 1;
        return { citations: [], text: "must not run" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  const outcome = await runExecutionGraphOnLangGraph({
    accessScope: { userId: "alice", workspaceId: "acme" },
    authorizedDocIds: ["doc-1"],
    budgetState,
    docIds: ["doc-1"],
    executeObservedSkill: async (skill, context) => {
      observerCalls += 1;
      return { ok: true, ...(await skill.execute(context)) };
    },
    graph,
    question: 42,
    registry,
    stepLifecycle: {
      runStep: async ({ execute }) => execute(),
    },
  });

  assert.equal(observerCalls, 0);
  assert.equal(executions, 0);
  assert.equal(outcome.nodeRuns[0].result.error.name, "SkillInputContractError");
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 0);
});

test("runExecutionGraphOnLangGraph still supplies runtime identity to the Skill context", async () => {
  let observedIdentity = null;
  const registry = createRegistry([
    createSkill({
      execute: async ({ sessionId, userId }) => {
        observedIdentity = { sessionId, userId };
        return { citations: [], text: "done" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  const { outcome } = await runGraph({ graph, registry });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(observedIdentity, { sessionId: "session-1", userId: "alice" });
});

test("runExecutionGraphOnLangGraph treats a null optional retrieval plan as absent", async () => {
  const observed = [];
  const registry = createRegistry([
    createSkill({
      execute: async ({ retrievalPlan }) => {
        observed.push(retrievalPlan);

        return { citations: [], text: "without a retrieval plan" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({
        inputBindings: {
          docIds: requestField("docIds"),
          question: requestField("question"),
          retrievalPlan: requestField("retrievalPlan"),
        },
        nodeId: "compare",
        skillId: "compare_documents",
      }),
    ],
  });

  const { outcome } = await runGraph({ graph, registry, retrievalPlan: null });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(observed, [null]);
});

test("runExecutionGraphOnLangGraph fails a required input absent from an optional upstream output", async () => {
  const executed = [];
  const budgetState = createAgentBudget({ maxCustomSkillCalls: 2 });
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "comparison" };
      },
      id: "compare_documents",
      outputSchema: {
        ...CUSTOM_RAG_SKILL_OUTPUT_SCHEMA,
        delta: { required: false, type: SKILL_VALUE_TYPES.string },
      },
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "should not run" };
      },
      id: "risk_review",
      inputSchema: {
        ...CUSTOM_RAG_SKILL_INPUT_SCHEMA,
        delta: { required: true, type: SKILL_VALUE_TYPES.string },
      },
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          delta: nodeOutput("compare", "delta"),
          docIds: requestField("docIds"),
          question: requestField("question"),
        },
        nodeId: "risk",
        skillId: "risk_review",
      }),
    ],
  });

  const { outcome } = await runGraph({ budgetState, graph, registry });

  assert.deepEqual(executed, ["compare"]);
  assert.equal(outcome.nodeRuns[0].status, "completed");
  assert.equal(outcome.nodeRuns[1].status, "failed");
  assert.equal(outcome.nodeRuns[1].result.error.name, "SkillInputContractError");
  assert.equal(getBudgetSnapshot(budgetState).used.customSkillCalls, 1);
});

test("runExecutionGraphOnLangGraph refuses a malformed completed output without repeating effects", async () => {
  let executions = 0;
  const registry = createRegistry([
    createSkill({
      effects: SKILL_EFFECTS.externalWrite,
      execute: async () => {
        executions += 1;

        return { citations: [], text: "fresh" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  await assert.rejects(runGraph({
    completedNodeRuns: [
      {
        nodeId: "compare",
        result: {
          abstained: false,
          ok: true,
          skillId: "compare_documents",
          skillVersion: "1.0.0",
          text: "checkpoint missing citations",
        },
        status: "completed",
      },
    ],
    graph,
    registry,
  }), { code: "AGENT_GRAPH_CHECKPOINT_REQUIRES_RECOVERY" });

  assert.equal(executions, 0);
});

test("runExecutionGraphOnLangGraph refuses a completed output whose typed envelope disagrees with the saved result", async () => {
  let executions = 0;
  const registry = createRegistry([
    createSkill({
      effects: SKILL_EFFECTS.workspaceWrite,
      execute: async () => {
        executions += 1;
        return { citations: [], text: "fresh" };
      },
      id: "compare_documents",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [node({ nodeId: "compare", skillId: "compare_documents" })],
  });

  await assert.rejects(runGraph({
    completedNodeRuns: [{
      nodeId: "compare",
      result: {
        abstained: false,
        citations: [],
        graphOutput: { abstained: false, citations: [], text: "different evidence" },
        ok: true,
        skillId: "compare_documents",
        skillVersion: "1.0.0",
        text: "saved answer",
      },
      skillId: "compare_documents",
      status: "completed",
    }],
    graph,
    registry,
  }), { code: "AGENT_GRAPH_CHECKPOINT_REQUIRES_RECOVERY" });
  assert.equal(executions, 0);
});

test("runExecutionGraphOnLangGraph forwards only validated declared structured outputs", async () => {
  const observed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => ({
        abstained: false,
        citations: [],
        text: "comparison",
        value: { differences: { clause: "renewal" }, undeclared: "discard me" },
      }),
      id: "compare_documents",
      outputSchema: {
        ...CUSTOM_RAG_SKILL_OUTPUT_SCHEMA,
        differences: { required: true, type: SKILL_VALUE_TYPES.object },
      },
      rawExecute: true,
    }),
    createSkill({
      execute: async ({ differences }) => {
        observed.push(differences);

        return { citations: [], text: "reviewed" };
      },
      id: "risk_review",
      inputSchema: {
        ...CUSTOM_RAG_SKILL_INPUT_SCHEMA,
        differences: { required: true, type: SKILL_VALUE_TYPES.object },
      },
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({
        dependsOn: ["compare"],
        inputBindings: {
          differences: nodeOutput("compare", "differences"),
          docIds: requestField("docIds"),
          question: requestField("question"),
        },
        nodeId: "risk",
        skillId: "risk_review",
      }),
    ],
  });

  const { lifecycle, outcome } = await runGraph({ graph, registry });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(observed, [{ clause: "renewal" }]);
  assert.deepEqual(outcome.nodeRuns[0].result.graphOutput, {
    abstained: false,
    citations: [],
    differences: { clause: "renewal" },
    text: "comparison",
  });
  assert.deepEqual(
    lifecycle.find((entry) => entry.id === "custom_skill:risk" && entry.verb === "start")
      .input.boundInputs.differences,
    { clause: "renewal" }
  );
  assert.equal(Object.hasOwn(outcome.nodeRuns[0].result.graphOutput, "undeclared"), false);
});

test("runExecutionGraphOnLangGraph awaits checkpoint before launching a dependent node", async () => {
  const checkpointEntered = Promise.withResolvers();
  const releaseCheckpoint = Promise.withResolvers();
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "comparison" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "review" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ dependsOn: ["compare"], nodeId: "risk", skillId: "risk_review" }),
    ],
  });
  const pending = runGraph({
    graph,
    onNodeSettled: async ({ nodeRun }) => {
      if (nodeRun.nodeId === "compare") {
        checkpointEntered.resolve();
        await releaseCheckpoint.promise;
      }
    },
    registry,
  });

  await checkpointEntered.promise;
  assert.deepEqual(executed, ["compare"]);
  releaseCheckpoint.resolve();
  const { outcome } = await pending;
  assert.equal(outcome.status, "completed");
  assert.deepEqual(executed, ["compare", "risk"]);
});

test("a parallel sibling cannot wake dependents while their checkpoint is pending", async () => {
  const checkpointEntered = Promise.withResolvers();
  const releaseCheckpoint = Promise.withResolvers();
  const siblingSettled = Promise.withResolvers();
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "comparison" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("summary");

        return { citations: [], text: "summary" };
      },
      id: "summarize_contract",
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "review" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ nodeId: "summary", skillId: "summarize_contract" }),
      node({ dependsOn: ["compare"], nodeId: "risk", skillId: "risk_review" }),
    ],
  });
  const pending = runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 2,
    onNodeSettled: async ({ nodeRun }) => {
      if (nodeRun.nodeId === "compare") {
        checkpointEntered.resolve();
        await releaseCheckpoint.promise;
      } else if (nodeRun.nodeId === "summary") {
        siblingSettled.resolve();
      }
    },
    registry,
  });

  await Promise.all([checkpointEntered.promise, siblingSettled.promise]);
  // Let the scheduling loop react to the sibling's completion. This checks a
  // state transition, not an elapsed-time or throughput threshold.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(executed, ["compare", "summary"]);
  releaseCheckpoint.resolve();
  const { outcome } = await pending;
  assert.equal(outcome.status, "completed");
  assert.deepEqual(executed, ["compare", "summary", "risk"]);
});

test("runExecutionGraphOnLangGraph stops before dependents when checkpoint persistence fails", async () => {
  const executed = [];
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");

        return { citations: [], text: "comparison" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("risk");

        return { citations: [], text: "review" };
      },
      id: "risk_review",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ dependsOn: ["compare"], nodeId: "risk", skillId: "risk_review" }),
    ],
  });

  await assert.rejects(
    runGraph({
      graph,
      onNodeSettled: async () => {
        throw new Error("checkpoint unavailable");
      },
      registry,
    }),
    /checkpoint unavailable/
  );
  assert.deepEqual(executed, ["compare"]);
});

test("a sibling checkpoint success cannot hide a same-turn checkpoint failure", async () => {
  const bothSettling = Promise.withResolvers();
  const releaseSuccessfulCheckpoint = Promise.withResolvers();
  const failOtherCheckpoint = Promise.withResolvers();
  const executed = [];
  let settlingCount = 0;
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");
        return { citations: [], text: "comparison" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("summary");
        return { citations: [], text: "summary" };
      },
      id: "summarize_contract",
    }),
    createSkill({
      effects: SKILL_EFFECTS.workspaceWrite,
      execute: async () => {
        executed.push("write");
        return { citations: [], text: "written" };
      },
      id: "publish_report",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ nodeId: "summary", skillId: "summarize_contract" }),
      node({ nodeId: "write", skillId: "publish_report" }),
    ],
  });
  const pending = runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 2,
    onNodeSettled: async ({ nodeRun }) => {
      settlingCount += 1;

      if (settlingCount === 2) {
        bothSettling.resolve();
      }

      if (nodeRun.nodeId === "compare") {
        await failOtherCheckpoint.promise;
      } else if (nodeRun.nodeId === "summary") {
        await releaseSuccessfulCheckpoint.promise;
      }
    },
    registry,
  });

  await bothSettling.promise;
  assert.deepEqual(executed, ["compare", "summary"]);
  // These resolutions occur in one turn. Promise.race may observe the success
  // first, but the failure must still remain visible before scheduling write.
  releaseSuccessfulCheckpoint.resolve();
  failOtherCheckpoint.reject(new Error("compare checkpoint failed"));

  await assert.rejects(pending, /compare checkpoint failed/);
  assert.deepEqual(executed, ["compare", "summary"]);
});

test("checkpoint failure drains already-running siblings before rejecting", async () => {
  const bothSettling = Promise.withResolvers();
  const failCheckpoint = Promise.withResolvers();
  const releaseSibling = Promise.withResolvers();
  const executed = [];
  let settlingCount = 0;
  const registry = createRegistry([
    createSkill({
      execute: async () => {
        executed.push("compare");
        return { citations: [], text: "comparison" };
      },
      id: "compare_documents",
    }),
    createSkill({
      execute: async () => {
        executed.push("summary");
        return { citations: [], text: "summary" };
      },
      id: "summarize_contract",
    }),
    createSkill({
      effects: SKILL_EFFECTS.workspaceWrite,
      execute: async () => {
        executed.push("write");
        return { citations: [], text: "written" };
      },
      id: "publish_report",
    }),
  ]);
  const graph = createExecutionGraph({
    nodes: [
      node({ nodeId: "compare", skillId: "compare_documents" }),
      node({ nodeId: "summary", skillId: "summarize_contract" }),
      node({ nodeId: "write", skillId: "publish_report" }),
    ],
  });
  const pending = runGraph({
    budgetState: createAgentBudget({ maxCustomSkillCalls: 3 }),
    graph,
    maxConcurrency: 2,
    onNodeSettled: async ({ nodeRun }) => {
      settlingCount += 1;

      if (settlingCount === 2) {
        bothSettling.resolve();
      }

      if (nodeRun.nodeId === "compare") {
        await failCheckpoint.promise;
      } else if (nodeRun.nodeId === "summary") {
        await releaseSibling.promise;
      }
    },
    registry,
  });

  await bothSettling.promise;
  let finished = false;
  pending.finally(() => { finished = true; }).catch(() => {});
  failCheckpoint.reject(new Error("compare checkpoint failed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false, "the in-flight sibling must settle before rejection");
  assert.deepEqual(executed, ["compare", "summary"]);

  releaseSibling.resolve();
  await assert.rejects(pending, /compare checkpoint failed/);
  assert.equal(finished, true);
  assert.deepEqual(executed, ["compare", "summary"]);
});

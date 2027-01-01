import test from "node:test";
import assert from "node:assert/strict";
import { createAgentBudget } from "../rag/agent-budget.js";
import {
  AGENT_EXECUTION_STEP_IDS,
  createAgentExecutionPlanResult,
  createDeterministicAgentExecutionPlan,
  createValidatedAgentExecutionPlan,
  deterministicPlannerAdapter,
  validateAgentExecutionPlan,
} from "../rag/agent-execution-plan.js";
import {
  runAgentExecutionPlan,
  warmAgentExecutionPlanRuntime,
} from "../rag/agent-execution-plan-runner.js";
import { deterministicDagPlannerAdapter } from "../rag/agent-dag-planner-adapter.js";
import { REPLAN_DECISIONS, REPLAN_REASON_CODES } from "../rag/agent-replanner.js";
import { createAgentSkillTracker } from "../rag/agent-skill-observability.js";
import { createCircuitOpenError } from "../rag/model-call-guard.js";
import { AGENT_SKILL_IDS } from "../rag/skills/registry.js";

const createSkill = ({
  budgetKey = null,
  createPlan,
  execute,
  id,
  kind = "built_in",
  label,
}) => ({
  id,
  version: "1.0.0",
  label,
  budgetKey,
  kind,
  requiresAccessScope: true,
  match: () => true,
  ...(createPlan ? { createPlan } : {}),
  execute,
});

const createRunnerHarness = ({
  agentBudget,
  callOrder = [],
  docIds = ["doc-1"],
  executionLoop = {
    followUpsRun: 0,
    maxFollowUps: 1,
    stoppedReason: null,
  },
  plan = {
    mode: "document",
    wantsWeb: true,
  },
  selectedSkills,
} = {}) => {
  const budgetState = createAgentBudget(agentBudget);
  const trace = [];
  const recordedClarifications = [];
  const tracker = createAgentSkillTracker({
    budgetState,
    selectedSkills,
  });
  const accessScope = {
    userId: "alice",
    workspaceId: "workspace-a",
  };
  const ragService = {
    listDocuments: () => [
      {
        docId: "doc-1",
        fileName: "policy.pdf",
      },
    ],
  };
  const registry = {
    get: (skillId) =>
      selectedSkills.find((skill) => skill.id === skillId) ?? null,
  };

  return {
    args: {
      accessScope,
      addBudgetLimitTrace: (step) => trace.push({
        type: "budget_limit",
        ...step,
      }),
      addTraceStep: (step) => trace.push(step),
      budgetState,
      buildSkillTraceDetail: tracker.buildSkillTraceDetail,
      docIds,
      executeObservedSkill: tracker.executeObservedSkill,
      executionLoop,
      getSelectedSkill: (skillId) =>
        selectedSkills.find((skill) => skill.id === skillId) ?? null,
      plan,
      question: "What does remote work require?",
      ragService,
      recordExecutionGaps: () => [],
      recordSkippedSkill: tracker.recordSkippedSkill,
      recordSkillResult: tracker.recordSkillResult,
      recordWorkingMemoryClaimSupport: () => {},
      recordWorkingMemoryGaps: () => {},
      registry,
      resolveWorkingMemoryGaps: () => {},
      retrievalPlan: {
        retrievalQueries: [
          {
            id: "primary",
            query: "remote work approval",
          },
        ],
      },
      returnClarification: async (clarification) => {
        recordedClarifications.push(clarification);

        return {
          status: 200,
          body: {
            clarification,
          },
        };
      },
      selectedSkills,
      sessionId: "session-1",
      userId: "alice",
      webChatService: async () => {
        callOrder.push(AGENT_SKILL_IDS.webSearch);

        return {
          text: "Web answer.",
          citations: [],
        };
      },
    },
    recordedClarifications,
    trace,
    tracker,
  };
};

const createDefaultSelectedSkills = (callOrder) => [
  createSkill({
    budgetKey: "researchQuestions",
    createPlan: () => ({
      questions: [
        {
          id: "research-1",
          question: "What evidence supports remote work requirements?",
        },
      ],
    }),
    execute: async () => {
      callOrder.push(AGENT_SKILL_IDS.researchBrief);

      return {
        text: "Research brief.",
        findings: [],
        questions: [],
      };
    },
    id: AGENT_SKILL_IDS.researchBrief,
    label: "Research Brief",
  }),
  createSkill({
    execute: async () => {
      callOrder.push(AGENT_SKILL_IDS.inventory);

      return {
        text: "Inventory answer.",
        value: {
          text: "Inventory answer.",
          documents: [
            {
              docId: "doc-1",
              fileName: "policy.pdf",
            },
          ],
        },
      };
    },
    id: AGENT_SKILL_IDS.inventory,
    label: "Workspace Inventory",
  }),
  // Discovery and Web search call gated Capabilities, which never answer
  // inside the outer plan. Here their policies refuse the input: each stage
  // fails, and every stage after it still runs.
  createSkill({
    execute: async () => {
      callOrder.push(AGENT_SKILL_IDS.documentDiscovery);

      throw new Error("Discovery input refused.");
    },
    id: AGENT_SKILL_IDS.documentDiscovery,
    label: "Document Discovery",
  }),
  createSkill({
    budgetKey: "customSkillCalls",
    execute: async () => {
      callOrder.push("custom_review");

      return {
        text: "Custom review. [Source 1]",
        citations: [
          {
            docId: "doc-1",
            excerpt: "Custom review.",
          },
        ],
      };
    },
    id: "custom_review",
    kind: "custom",
    label: "Custom Review",
  }),
  createSkill({
    budgetKey: "documentRagCalls",
    execute: async () => {
      callOrder.push(AGENT_SKILL_IDS.documentRag);

      return {
        text: "Remote work requires manager approval. [Source 1]",
        citations: [
          {
            docId: "doc-1",
            fileName: "policy.pdf",
            pageNumber: 2,
            excerpt: "Remote work requires manager approval.",
          },
        ],
        abstained: false,
      };
    },
    id: AGENT_SKILL_IDS.documentRag,
    label: "Document RAG",
  }),
  createSkill({
    budgetKey: "webSearchCalls",
    execute: async () => {
      callOrder.push(AGENT_SKILL_IDS.webSearch);

      throw new Error("Web search input refused.");
    },
    id: AGENT_SKILL_IDS.webSearch,
    label: "Web Search",
  }),
];

const createRegistry = (skills = []) => ({
  get: (skillId) => skills.find((skill) => skill.id === skillId) ?? null,
});

test("deterministic planner adapter emits the guarded default execution order", () => {
  const executionPlan = deterministicPlannerAdapter.createExecutionPlan();

  assert.deepEqual(executionPlan, createDeterministicAgentExecutionPlan());
  assert.deepEqual(
    executionPlan.map((step) => step.id),
    [
      AGENT_EXECUTION_STEP_IDS.arxivImport,
      AGENT_EXECUTION_STEP_IDS.workspaceAction,
      AGENT_EXECUTION_STEP_IDS.researchBrief,
      AGENT_EXECUTION_STEP_IDS.inventory,
      AGENT_EXECUTION_STEP_IDS.documentDiscovery,
      AGENT_EXECUTION_STEP_IDS.customSkills,
      AGENT_EXECUTION_STEP_IDS.documentRag,
      AGENT_EXECUTION_STEP_IDS.webSearch,
    ]
  );
});

test("deterministic planner omits custom analysis for ordinary document questions", () => {
  const documentSkill = createSkill({
    id: AGENT_SKILL_IDS.documentRag,
    label: "Document RAG",
  });
  const executionPlan = deterministicPlannerAdapter.createExecutionPlan({
    selectedSkills: [documentSkill],
  });

  assert.equal(
    executionPlan.some((step) => step.id === AGENT_EXECUTION_STEP_IDS.customSkills),
    false
  );
  assert.equal(
    executionPlan.some((step) => step.id === AGENT_EXECUTION_STEP_IDS.documentRag),
    true
  );
});

test("validated execution planner accepts a safe adapter proposal", async () => {
  const documentSkill = createSkill({
    budgetKey: "documentRagCalls",
    execute: async () => ({}),
    id: AGENT_SKILL_IDS.documentRag,
    label: "Document RAG",
  });
  const proposedAdapter = {
    id: "test-safe",
    createExecutionPlan: async () => [
      {
        condition: "selected_skill",
        id: AGENT_EXECUTION_STEP_IDS.documentRag,
        reason: "Answer from selected documents.",
        skillId: AGENT_SKILL_IDS.documentRag,
      },
    ],
  };

  const executionPlan = await createValidatedAgentExecutionPlan({
    accessScope: {},
    plannerAdapter: proposedAdapter,
    registry: createRegistry([documentSkill]),
    selectedSkills: [documentSkill],
  });

  assert.deepEqual(
    executionPlan.map((step) => step.id),
    [AGENT_EXECUTION_STEP_IDS.documentRag]
  );
  assert.equal(executionPlan[0].reason, "Answer from selected documents.");
});

test("execution planner result reports selected planner metadata", async () => {
  const documentSkill = createSkill({
    budgetKey: "documentRagCalls",
    execute: async () => ({}),
    id: AGENT_SKILL_IDS.documentRag,
    label: "Document RAG",
  });
  const proposedAdapter = {
    id: "llm",
    createExecutionPlan: async () => {
      const plan = [
        {
          condition: "selected_skill",
          id: AGENT_EXECUTION_STEP_IDS.documentRag,
          reason: "Use document evidence first.",
          skillId: AGENT_SKILL_IDS.documentRag,
        },
      ];

      Object.defineProperty(plan, "modelRoute", {
        enumerable: false,
        value: {
          capability: "execution_planner",
          modelId: "openai.chat",
          providerId: "openai",
          routeId: "planner.execution.default",
          status: "selected",
        },
      });

      return plan;
    },
  };

  const result = await createAgentExecutionPlanResult({
    accessScope: {},
    plannerAdapter: proposedAdapter,
    registry: createRegistry([documentSkill]),
    selectedSkills: [documentSkill],
  });

  assert.equal(result.planner.requestedPlannerId, "llm");
  assert.equal(result.planner.selectedPlannerId, "llm");
  assert.equal(result.planner.status, "selected");
  assert.equal(result.planner.fallback, false);
  assert.deepEqual(result.planner.modelRoute, {
    capability: "execution_planner",
    modelId: "openai.chat",
    providerId: "openai",
    routeId: "planner.execution.default",
    status: "selected",
  });
  assert.deepEqual(result.planner.stepIds, [AGENT_EXECUTION_STEP_IDS.documentRag]);
});

test("validated execution planner falls back from unsafe adapter output", async () => {
  const unsafeAdapter = {
    id: "llm",
    createExecutionPlan: async () => [
      {
        id: "shell_tool",
        reason: "Run arbitrary code.",
      },
    ],
  };

  const executionPlan = await createValidatedAgentExecutionPlan({
    accessScope: {},
    plannerAdapter: unsafeAdapter,
    registry: createRegistry([]),
    selectedSkills: [],
  });

  assert.deepEqual(
    executionPlan.map((step) => step.id),
    createDeterministicAgentExecutionPlan().map((step) => step.id)
  );
});

test("execution planner result reports fallback metadata", async () => {
  const unsafeAdapter = {
    id: "llm",
    createExecutionPlan: async () => [
      {
        id: "shell_tool",
        reason: "Run arbitrary code.",
      },
    ],
  };

  const result = await createAgentExecutionPlanResult({
    accessScope: {},
    plannerAdapter: unsafeAdapter,
    registry: createRegistry([]),
    selectedSkills: [],
  });

  assert.equal(result.planner.requestedPlannerId, "llm");
  assert.equal(result.planner.selectedPlannerId, "deterministic");
  assert.equal(result.planner.status, "fallback");
  assert.equal(result.planner.fallback, true);
  assert.match(result.planner.fallbackReason, /unknown execution step shell_tool/);
  assert.deepEqual(
    result.planner.stepIds,
    createDeterministicAgentExecutionPlan().map((step) => step.id)
  );

  // A failed model call is a code: its message names the model endpoint.
  const outage = await createAgentExecutionPlanResult({
    accessScope: {},
    plannerAdapter: {
      id: "llm",
      createExecutionPlan: async () => {
        throw createCircuitOpenError("http://10.0.0.5:11434/v1|qwen2.5:7b");
      },
    },
    registry: createRegistry([]),
    selectedSkills: [],
  });
  assert.equal(outage.planner.status, "fallback");
  assert.equal(outage.planner.fallbackReason, "planner_call_failed");
});

test("execution plan validator rejects unknown or mismatched steps", () => {
  const documentSkill = createSkill({
    budgetKey: "documentRagCalls",
    execute: async () => ({}),
    id: AGENT_SKILL_IDS.documentRag,
    label: "Document RAG",
  });

  assert.throws(
    () =>
      validateAgentExecutionPlan({
        accessScope: {},
        executionPlan: [
          {
            id: "shell_tool",
          },
        ],
        registry: createRegistry([documentSkill]),
        selectedSkills: [documentSkill],
      }),
    /unknown execution step shell_tool/
  );

  assert.throws(
    () =>
      validateAgentExecutionPlan({
        accessScope: {},
        executionPlan: [
          {
            id: AGENT_EXECUTION_STEP_IDS.documentRag,
            skillId: AGENT_SKILL_IDS.webSearch,
          },
        ],
        registry: createRegistry([documentSkill]),
        selectedSkills: [documentSkill],
      }),
    /document_rag must reference document_rag/
  );

  assert.throws(
    () =>
      validateAgentExecutionPlan({
        accessScope: {},
        executionPlan: [
          {
            id: AGENT_EXECUTION_STEP_IDS.customSkills,
            skillId: "unregistered_tool",
          },
        ],
        registry: createRegistry([documentSkill]),
        selectedSkills: [documentSkill],
      }),
    /custom_skills cannot reference an arbitrary skillId/
  );

  assert.throws(
    () =>
      validateAgentExecutionPlan({
        accessScope: {},
        executionPlan: [
          {
            condition: "ignore_budget",
            id: AGENT_EXECUTION_STEP_IDS.documentRag,
            skillId: AGENT_SKILL_IDS.documentRag,
          },
        ],
        registry: createRegistry([documentSkill]),
        selectedSkills: [documentSkill],
      }),
    /document_rag condition must be selected_skill/
  );
});

test("execution plan validator enforces budgets and web fallback ordering", () => {
  const documentSkillWithWrongBudget = createSkill({
    budgetKey: null,
    execute: async () => ({}),
    id: AGENT_SKILL_IDS.documentRag,
    label: "Document RAG",
  });
  const webSkill = createSkill({
    budgetKey: "webSearchCalls",
    execute: async () => ({}),
    id: AGENT_SKILL_IDS.webSearch,
    label: "Web Search",
  });

  assert.throws(
    () =>
      validateAgentExecutionPlan({
        accessScope: {},
        executionPlan: [
          {
            id: AGENT_EXECUTION_STEP_IDS.documentRag,
            skillId: AGENT_SKILL_IDS.documentRag,
          },
        ],
        registry: createRegistry([documentSkillWithWrongBudget]),
        selectedSkills: [documentSkillWithWrongBudget],
      }),
    /document_rag expects budgetKey documentRagCalls/
  );

  assert.throws(
    () =>
      validateAgentExecutionPlan({
        accessScope: {},
        executionPlan: [
          {
            id: AGENT_EXECUTION_STEP_IDS.webSearch,
            skillId: AGENT_SKILL_IDS.webSearch,
          },
        ],
        registry: createRegistry([webSkill]),
        selectedSkills: [],
      }),
    /web_search fallback requires a preceding document_rag/
  );

  assert.doesNotThrow(() =>
    validateAgentExecutionPlan({
      accessScope: {},
      executionPlan: [
        {
          id: AGENT_EXECUTION_STEP_IDS.webSearch,
          skillId: AGENT_SKILL_IDS.webSearch,
        },
      ],
      registry: createRegistry([webSkill]),
      selectedSkills: [webSkill],
    })
  );
});

test("outer plan accepts an authorized custom stage without preselecting every atomic Skill", () => {
  const customSkill = createSkill({
    budgetKey: "customSkillCalls",
    id: "dynamic_custom",
    kind: "custom",
    label: "Dynamic Custom",
  });
  const validated = validateAgentExecutionPlan({
    accessScope: { userId: "alice", workspaceId: "workspace-a" },
    authorizedCustomSkills: [customSkill],
    executionPlan: [{ id: AGENT_EXECUTION_STEP_IDS.customSkills }],
    registry: { get: (skillId) => skillId === customSkill.id ? customSkill : null },
    selectedSkills: [],
  });

  assert.deepEqual(validated.map((step) => step.id), [AGENT_EXECUTION_STEP_IDS.customSkills]);
});

test("execution plan runner preserves the default skill execution order", async () => {
  const callOrder = [];
  const selectedSkills = createDefaultSelectedSkills(callOrder);
  const harness = createRunnerHarness({
    callOrder,
    selectedSkills,
  });

  const result = await runAgentExecutionPlan({ ...harness.args, question: "What does remote work require? Search the web as well." });

  assert.equal(result.response, null);
  assert.deepEqual(callOrder, [
    AGENT_SKILL_IDS.researchBrief,
    AGENT_SKILL_IDS.inventory,
    AGENT_SKILL_IDS.documentDiscovery,
    "custom_review",
    AGENT_SKILL_IDS.documentRag,
    AGENT_SKILL_IDS.webSearch,
  ]);
  assert.equal(result.inventoryAnswer, "Inventory answer.");
  // An error not raised for the client is its fallback text (lib/error-text.js).
  assert.equal(
    result.discoveryAnswer,
    "Document discovery unavailable: Unable to inspect workspace metadata."
  );
  assert.equal(result.customSkillResults[0].skillId, "custom_review");
  assert.equal(result.documentRagSkill.id, AGENT_SKILL_IDS.documentRag);
  assert.equal(result.ragResult.skillId, AGENT_SKILL_IDS.documentRag);
  assert.equal(result.webResult.skillId, AGENT_SKILL_IDS.webSearch);
  assert.equal(result.webResult.ok, false);
  assert.equal(result.shouldRunWeb, true);
  assert.deepEqual(
    harness.trace.map((step) => step.type),
    [
      "research_plan",
      "inventory",
      "document_discovery",
      "custom_skill",
      "document_rag",
      "self_check",
      "web_search",
    ]
  );
});

// The plan runner owns one custom_skills stage and must keep owning exactly
// one. These two tests are about the wiring, not the DAG: the same request, the
// same step type, the same flat results, whoever planned the graph. What the
// graph does inside is covered in agent-custom-skill-stage.test.mjs.
//
// The stage has one executor. The plan runner used to thread a rollout mode
// to it (`off` kept the V1 sequential chain, which recorded no graph); that
// option is gone, and an option of that name selects nothing.
test("without a DAG planner the custom skills stage runs the deterministic graph", async () => {
  const callOrder = [];
  const selectedSkills = createDefaultSelectedSkills(callOrder);
  const harness = createRunnerHarness({
    callOrder,
    selectedSkills,
  });
  const graphRecords = [];

  const result = await runAgentExecutionPlan({
    ...harness.args,
    recordExecutionGraph: (record) => graphRecords.push(record),
    // Ignored: nothing reads it since ADR 0001 phase 8.
    skillGraphMode: "off",
  });

  assert.equal(result.customSkillResults.length, 1);
  assert.equal(result.customSkillResults[0].skillId, "custom_review");
  assert.equal(result.customSkillGraphExecuted, true);
  assert.deepEqual(
    harness.trace.filter((step) => step.type === "custom_skill").map((step) => step.id),
    ["custom_skill:custom_review"]
  );
  assert.equal(
    callOrder.filter((skillId) => skillId === "custom_review").length,
    1
  );
  assert.deepEqual(
    graphRecords.map((record) => ({
      executed: record.executed,
      fallback: record.fallback,
      mode: record.mode,
      nodeIds: record.graph.nodeIds,
      selectedPlannerId: record.planner.selectedPlannerId,
      status: record.status,
    })),
    [
      {
        executed: true,
        fallback: null,
        mode: "guarded",
        nodeIds: ["custom_review"],
        selectedPlannerId: "deterministic_dag",
        status: "completed",
      },
    ]
  );
});

test("a DAG planner reaches the graph through the plan runner without changing the stage contract", async () => {
  const callOrder = [];
  const selectedSkills = createDefaultSelectedSkills(callOrder);
  const customSkills = selectedSkills.filter((skill) => skill.kind === "custom");
  const harness = createRunnerHarness({
    callOrder,
    selectedSkills,
  });
  const graphRecords = [];
  const plannerContexts = [];

  const result = await runAgentExecutionPlan({
    ...harness.args,
    dagPlannerAdapter: {
      createExecutionGraph: (context) => {
        plannerContexts.push(context);

        // Plan from the contracts rather than hand-written bindings, so this
        // test cannot drift out of step with the skill schemas it depends on.
        return deterministicDagPlannerAdapter.createExecutionGraph({
          ...context,
          selectedSkills: customSkills,
        });
      },
      id: "test_dag",
    },
    recordExecutionGraph: (record) => graphRecords.push(record),
    replanAdapter: {
      createPatch: () => {
        throw new Error("A satisfied run must not consult the replanner.");
      },
      id: "test_replan",
    },
  });

  // Unchanged for everything downstream of the stage.
  assert.equal(result.customSkillResults.length, 1);
  assert.equal(result.customSkillResults[0].skillId, "custom_review");
  assert.deepEqual(
    harness.trace.filter((step) => step.type === "custom_skill").map((step) => step.id),
    ["custom_skill:custom_review"]
  );
  assert.equal(
    callOrder.filter((skillId) => skillId === "custom_review").length,
    1
  );

  // Changed only in the additive record beside it.
  assert.equal(graphRecords.length, 1);
  assert.equal(graphRecords[0].executed, true);
  assert.equal(graphRecords[0].fallback, null);
  assert.deepEqual(graphRecords[0].graph.nodeIds, ["custom_review"]);
  assert.equal(graphRecords[0].planner.selectedPlannerId, "test_dag");

  // The replanner was threaded and declined, rather than never being reached.
  assert.equal(graphRecords[0].replans.length, 1);
  assert.equal(graphRecords[0].replans[0].decision, REPLAN_DECISIONS.abstain);
  assert.equal(
    graphRecords[0].replans[0].reasonCode,
    REPLAN_REASON_CODES.notTriggered
  );

  // The planner saw the goal and the authorized documents, and nothing that
  // would tell it whose request this is.
  assert.deepEqual(plannerContexts[0].authorizedDocIds, ["doc-1"]);
  assert.equal(plannerContexts[0].accessScope, undefined);
  assert.ok(!JSON.stringify(plannerContexts[0]).includes("workspace-a"));
});

test("execution plan runner returns clarification before web fallback when document evidence is unresolved", async () => {
  const callOrder = [];
  const selectedSkills = [
    createSkill({
      budgetKey: "documentRagCalls",
      execute: async () => {
        callOrder.push(AGENT_SKILL_IDS.documentRag);

        return {
          text: "Remote work requires manager approval. [Source 1] The satellite stipend is 500 dollars. [Source 1]",
          citations: [
            {
              docId: "doc-1",
              fileName: "policy.pdf",
              pageNumber: 2,
              excerpt: "Remote work requires manager approval.",
            },
          ],
          abstained: false,
        };
      },
      id: AGENT_SKILL_IDS.documentRag,
      label: "Document RAG",
    }),
    createSkill({
      budgetKey: "webSearchCalls",
      execute: async ({ webChatService }) => webChatService(),
      id: AGENT_SKILL_IDS.webSearch,
      label: "Web Search",
    }),
  ];
  const harness = createRunnerHarness({
    callOrder,
    executionLoop: {
      followUpsRun: 0,
      maxFollowUps: 0,
      stoppedReason: null,
    },
    plan: {
      mode: "document",
      wantsWeb: false,
    },
    selectedSkills,
  });

  const result = await runAgentExecutionPlan(harness.args);

  assert.equal(result.response.status, 200);
  assert.equal(
    result.response.body.clarification.reason,
    "document_follow_up_limit_reached"
  );
  assert.deepEqual(callOrder, [AGENT_SKILL_IDS.documentRag]);
  assert.equal(result.webResult, null);
  assert.equal(harness.recordedClarifications.length, 1);
  assert.deepEqual(
    harness.trace.map((step) => step.type),
    ["document_rag", "self_check"]
  );
});

// warmAgentExecutionPlanRuntime: what the processes that host the agent tier
// call once they listen (server.js, rag/agent-service/role-server.js).
const recordingLogger = () => {
  const lines = { log: [], warn: [] };

  return {
    lines,
    logger: {
      error() {},
      log: (line) => lines.log.push(line),
      warn: (line) => lines.warn.push(line),
    },
  };
};

test("the warm-up imports the outer plan's graph module and logs how long it took", async () => {
  const { lines, logger } = recordingLogger();
  const result = await warmAgentExecutionPlanRuntime({ logger });

  assert.equal(result.ok, true);
  assert.equal(Number.isInteger(result.ms) && result.ms >= 0, true);
  assert.deepEqual(lines.warn, []);
  assert.equal(lines.log.length, 1);
  assert.match(lines.log[0], /^\[agent\] LangGraph loaded ahead of the first agent request \(\d+ ms\)\.$/u);

  const graph = await import("../rag/langgraph/execution-plan-graph.js");

  assert.equal(typeof graph.runAgentExecutionPlanOnLangGraph, "function");
});

test("the warm-up only loads: its loader is called once, with nothing", async () => {
  const calls = [];
  const { logger } = recordingLogger();
  const result = await warmAgentExecutionPlanRuntime({
    load: async (...args) => {
      calls.push(args);
      return { runAgentExecutionPlanOnLangGraph: () => {} };
    },
    logger,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [[]]);
});

test("a warm-up whose load rejects logs a warning and still resolves", async () => {
  const { lines, logger } = recordingLogger();
  const failure = new Error("simulated load failure");
  const result = await warmAgentExecutionPlanRuntime({
    load: async () => {
      throw failure;
    },
    logger,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, failure);
  assert.equal(Number.isInteger(result.ms) && result.ms >= 0, true);
  assert.deepEqual(lines.log, []);
  assert.equal(lines.warn.length, 1);
  assert.match(
    lines.warn[0],
    /^\[agent\] Loading LangGraph ahead of the first agent request failed after \d+ ms; the first agent request will load it: simulated load failure$/u
  );
});

test("a warm-up that loads a module without the plan runner is a failed warm-up", async () => {
  const { lines, logger } = recordingLogger();
  const result = await warmAgentExecutionPlanRuntime({ load: async () => ({}), logger });

  assert.equal(result.ok, false);
  assert.deepEqual(lines.log, []);
  assert.equal(lines.warn.length, 1);
  assert.match(lines.warn[0], /does not export runAgentExecutionPlanOnLangGraph$/u);
});

test("a warm-up whose load throws synchronously is handled the same way", async () => {
  const { lines, logger } = recordingLogger();
  const result = await warmAgentExecutionPlanRuntime({
    load: () => {
      throw new Error("synchronous failure");
    },
    logger,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(lines.log, []);
  assert.equal(lines.warn.length, 1);
  assert.match(lines.warn[0], /synchronous failure$/u);
});

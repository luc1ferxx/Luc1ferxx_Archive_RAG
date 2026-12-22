import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachEvaluationEvidence } from "./eval-evidence.js";
import {
  appendCaseCheckTable,
  appendCategoryMetricsTable,
  buildMetricSummary,
  withEnvironmentOverrides,
} from "./agent-eval-harness.js";
import { runAgentRag } from "../rag/agent.js";
import { CUSTOM_SKILL_IDS } from "../rag/skills/registry.js";
import {
  buildRecoveryObservabilityCases,
} from "./recovery-observability-cases.js";
import { buildObservabilityReport } from "./observability-report.js";
import { buildProductionGraphStartupResumeEvents } from "./recovery-graph-startup-resume-eval.js";
import { createAgentRunStepLifecycle } from "../rag/agent-run-step-lifecycle.js";
import { createAgentRunStepExecutor } from "../rag/agent-run-step-executor.js";
import {
  createAgentRunRecoveryActionService,
} from "../rag/agent-run-recovery-actions.js";
import { createAgentRunRecoveryService } from "../rag/agent-run-recovery.js";
import { createDocumentRagStepExecutor } from "../rag/agent-run-step-handlers/index.js";
import { createJobOrchestrator, TASK_ACTIONS } from "../rag/job-orchestrator.js";
import {
  AGENT_RUN_STEP_STATUSES,
} from "../rag/agent-run-steps.js";
import {
  AGENT_RUN_STATUSES,
  createAgentRunService,
  createInMemoryAgentRunStore,
} from "../rag/agent-runs.js";
import {
  createInMemoryTaskStore,
  createTaskService,
  TASK_STATUSES,
} from "../rag/tasks.js";

export { buildRecoveryObservabilityCases };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const resultsDirectory = path.join(__dirname, "results");

const LATEST_RECOVERY_OBSERVABILITY_JSON = "latest-recovery-observability.json";
const LATEST_RECOVERY_OBSERVABILITY_MD = "latest-recovery-observability.md";

export const RECOVERY_OBSERVABILITY_CATEGORY_LABELS = {
  coverage: "Coverage",
  manual_recovery: "Manual recovery",
  primary_lifecycle: "Primary lifecycle",
  replay: "Replay",
  task_recovery: "Task recovery",
  planner: "Planner",
  skill_graph: "Skill graph",
};

const toIsoDate = (date = new Date()) =>
  date instanceof Date ? date.toISOString() : new Date(date).toISOString();

const toRunId = (createdAt) =>
  `recovery-observability-${createdAt.replace(/[:.]/g, "-")}`;

const productionFixtureAccessScope = Object.freeze({
  userId: "recovery-eval-user",
  workspaceId: "recovery-eval-workspace",
});

const productionFixtureNow = () => "2026-06-19T00:00:00.000Z";

const createProductionFixtureRunService = () =>
  createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore({
      now: productionFixtureNow,
    }),
  });

const createProductionFixtureDocumentExecutor = ({
  agentRunService,
  replayEvents,
  text = "The policy requires manager approval.",
} = {}) =>
  createAgentRunStepExecutor({
    agentRunService,
    executeDocumentRagStep: createDocumentRagStepExecutor({
      ragService: {
        chat: async () => ({
          citations: [
            {
              docId: "doc-1",
              title: "Policy",
              excerpt: text,
            },
          ],
          text: `${text} [Source 1]`,
        }),
      },
    }),
    now: productionFixtureNow,
    recordStepReplayTrace: async (event) => replayEvents.push(event),
  });

const createManualRecoveryRun = async ({
  agentRunService,
  runId,
  status = AGENT_RUN_STEP_STATUSES.paused,
  stepId,
} = {}) => {
  await agentRunService.createRun({
    accessScope: productionFixtureAccessScope,
    goal: "Recover a persisted document step.",
    input: {
      docIds: ["doc-1"],
    },
    runId,
  });
  await agentRunService.updateRun({
    accessScope: productionFixtureAccessScope,
    runId,
    patch: {
      result: {
        recovery: {
          mode: "manual",
          reason: "recovery_observability_eval_fixture",
        },
      },
      status: AGENT_RUN_STATUSES.waitingForUser,
      steps: [
        {
          id: stepId,
          input: {
            docIds: ["doc-1"],
            question: "What changed?",
          },
          status,
          type: "document_rag",
        },
      ],
    },
  });
  await agentRunService.appendRunEvent({
    accessScope: productionFixtureAccessScope,
    runId,
    type: "manual_recovery_required",
    payload: {
      reason: "recovery_observability_eval_fixture",
    },
  });
};

const collectRunEvents = async ({ agentRunService, runIds = [] } = {}) => {
  const events = [];

  for (const runId of runIds) {
    const run = await agentRunService.getRun({
      accessScope: productionFixtureAccessScope,
      runId,
    });

    events.push(...(run?.events ?? []));
  }

  return events;
};

const buildProductionLifecycleEvents = async () => {
  const agentRunService = createProductionFixtureRunService();

  await agentRunService.createRun({
    accessScope: productionFixtureAccessScope,
    goal: "Record a completed primary step.",
    runId: "lifecycle-completed",
  });
  const completedLifecycle = createAgentRunStepLifecycle({
    accessScope: productionFixtureAccessScope,
    agentRunService,
    runId: "lifecycle-completed",
  });
  await completedLifecycle.startStep({
    id: "document_rag:primary",
    input: {
      docIds: ["doc-1"],
      question: "What changed?",
    },
    label: "Document RAG",
    type: "document_rag",
  });
  await completedLifecycle.completeStep({
    id: "document_rag:primary",
    output: {
      citationCount: 1,
      text: "Completed primary step.",
    },
  });

  await agentRunService.createRun({
    accessScope: productionFixtureAccessScope,
    goal: "Record a failed primary step.",
    runId: "lifecycle-failed",
  });
  const failedLifecycle = createAgentRunStepLifecycle({
    accessScope: productionFixtureAccessScope,
    agentRunService,
    runId: "lifecycle-failed",
  });
  await failedLifecycle.startStep({
    id: "document_rag:primary",
    input: {
      docIds: ["doc-1"],
      question: "What changed?",
    },
    label: "Document RAG",
    type: "document_rag",
  });
  await failedLifecycle.failStep({
    error: new Error("Primary step failed."),
    id: "document_rag:primary",
  });

  return collectRunEvents({
    agentRunService,
    runIds: ["lifecycle-completed", "lifecycle-failed"],
  });
};

// Startup recovery replays no step on its own. Two interrupted runs that have
// no graph to continue -- a custom Skill step in the shape the deleted V1
// chain stored (no `nodeId`, no checkpoint) and a web search -- must both be
// handed to an operator. The automatic side of startup recovery, continuing an
// interrupted graph, is exercised by buildProductionGraphStartupResumeEvents.
// Assertions fail the eval before any event is returned.
const buildProductionStartupRecoveryEvents = async () => {
  const agentRunService = createProductionFixtureRunService();
  const recoveryEvents = [];

  await agentRunService.createRun({
    accessScope: productionFixtureAccessScope,
    goal: "An interrupted custom Skill step with no graph.",
    input: {
      docIds: ["doc-1"],
    },
    runId: "manual-stored-skill-step",
  });
  await agentRunService.updateRun({
    accessScope: productionFixtureAccessScope,
    runId: "manual-stored-skill-step",
    patch: {
      steps: [
        {
          id: "manual-stored-skill-step:step",
          input: {
            docIds: ["doc-1"],
            question: "What changed?",
            skillId: "recovery_stored_skill",
          },
          status: AGENT_RUN_STEP_STATUSES.running,
          type: "custom_skill",
        },
      ],
    },
  });

  await agentRunService.createRun({
    accessScope: productionFixtureAccessScope,
    goal: "Recover an unsafe web step.",
    runId: "manual-web-search",
  });
  await agentRunService.updateRun({
    accessScope: productionFixtureAccessScope,
    runId: "manual-web-search",
    patch: {
      steps: [
        {
          id: "web_search:primary",
          input: {
            question: "Search the web.",
          },
          status: AGENT_RUN_STEP_STATUSES.running,
          type: "web_search",
        },
      ],
    },
  });

  const recoveryService = createAgentRunRecoveryService({
    agentRunService,
    now: productionFixtureNow,
    recordRecoveryTrace: async (event) => recoveryEvents.push(event),
  });

  const recovery = await recoveryService.recoverOnStartup({
    mode: "auto",
  });
  const runs = await Promise.all(
    ["manual-stored-skill-step", "manual-web-search"].map((runId) =>
      agentRunService.getRun({ accessScope: productionFixtureAccessScope, runId })
    )
  );

  assert.equal(recovery.autoRecoveredCount, 0);
  assert.equal(recovery.failedCount, 0);
  assert.equal(recovery.manualRecoveredCount, 2);
  assert.deepEqual(
    runs.map((run) => [
      run.status,
      run.result.recovery.reason,
      run.steps[0].status,
      run.events.map((event) => event.type),
    ]),
    [
      [
        AGENT_RUN_STATUSES.waitingForUser,
        "graph_node_step",
        AGENT_RUN_STEP_STATUSES.running,
        ["run_created", "manual_recovery_required"],
      ],
      [
        AGENT_RUN_STATUSES.waitingForUser,
        "requires_approval",
        AGENT_RUN_STEP_STATUSES.running,
        ["run_created", "manual_recovery_required"],
      ],
    ]
  );

  return recoveryEvents;
};

const buildProductionManualActionEvents = async () => {
  const agentRunService = createProductionFixtureRunService();
  const recoveryEvents = [];
  const replayEvents = [];
  const agentRunStepExecutor = createProductionFixtureDocumentExecutor({
    agentRunService,
    replayEvents,
  });
  const actionService = createAgentRunRecoveryActionService({
    agentRunService,
    agentRunStepExecutor,
    now: productionFixtureNow,
    recordRecoveryTrace: async (event) => recoveryEvents.push(event),
  });

  await createManualRecoveryRun({
    agentRunService,
    runId: "manual-cancel",
    stepId: "manual-cancel-step",
  });
  await agentRunService.createRun({
    accessScope: productionFixtureAccessScope,
    goal: "Retry a failed document step.",
    input: {
      docIds: ["doc-1"],
    },
    runId: "manual-retry",
  });
  await agentRunService.completeRun({
    accessScope: productionFixtureAccessScope,
    runId: "manual-retry",
    status: AGENT_RUN_STATUSES.failed,
    steps: [
      {
        error: {
          message: "Document step failed.",
        },
        id: "manual-retry-step",
        input: {
          docIds: ["doc-1"],
          question: "What changed?",
        },
        status: AGENT_RUN_STEP_STATUSES.failed,
        type: "document_rag",
      },
    ],
  });

  const retried = await actionService.applyRecoveryAction({
    accessScope: productionFixtureAccessScope,
    action: "retry_failed_step",
    runId: "manual-retry",
  });
  assert.equal(retried.response.ragAbstained, false);
  assert.equal(retried.response.ragSources.length, 1);
  await actionService.applyRecoveryAction({
    accessScope: productionFixtureAccessScope,
    action: "cancel",
    payload: {
      reason: "operator_cancel",
    },
    runId: "manual-cancel",
  });

  return [...recoveryEvents, ...replayEvents];
};

const buildProductionTaskRecoveryEvents = async () => {
  const scheduledWork = [];
  const taskRecoveryEvents = [];
  const taskService = createTaskService({
    taskStore: createInMemoryTaskStore({
      now: productionFixtureNow,
    }),
  });
  const runnerId = "agent_task";

  await taskService.upsertTask({
    accessScope: productionFixtureAccessScope,
    task: {
      id: "task-recoverable",
      runnerId,
      status: TASK_STATUSES.queued,
      type: "agent_task",
    },
  });
  await taskService.upsertTask({
    accessScope: productionFixtureAccessScope,
    task: {
      id: "task-waiting",
      requiredUserAction: "confirm_agent_task",
      runnerId,
      status: TASK_STATUSES.waitingForUser,
      type: "agent_task",
    },
  });

  const orchestrator = createJobOrchestrator({
    recordTaskRecoveryTrace: async (event) => taskRecoveryEvents.push(event),
    runners: {
      [runnerId]: {
        resume: ({ action }) => {
          if (action !== TASK_ACTIONS.confirm) {
            const error = new Error("Unsupported action.");
            error.status = 400;
            throw error;
          }

          return {
            status: TASK_STATUSES.queued,
            summary: "Task queued after approval.",
          };
        },
        run: () => ({
          result: {
            completed: true,
          },
          status: TASK_STATUSES.completed,
          summary: "Task completed after recovery.",
        }),
      },
    },
    schedule: (work) => scheduledWork.push(work),
    taskService,
    now: productionFixtureNow,
  });

  await orchestrator.recoverRunnableTasks();
  await scheduledWork.shift()?.();
  await orchestrator.resumeTask({
    accessScope: productionFixtureAccessScope,
    action: TASK_ACTIONS.confirm,
    runImmediately: false,
    taskId: "task-waiting",
  });

  return taskRecoveryEvents;
};

// A real guarded run through the agent, not a hand-built event: the first risk
// review comes back empty, the runtime applies the one replan the injected
// replanner proposes, and the two nodes that had already settled are reused.
// The skill_graph_planned event that run records is what the recovery report
// counts, so the counters describe what the stage actually did.
const buildProductionSkillGraphEvents = async () => {
  const agentRunService = createProductionFixtureRunService();
  const citation = {
    docId: "doc-1",
    excerpt: "Late notice creates renewal risk.",
    fileName: "policy.pdf",
    pageNumber: 3,
  };
  let chatCalls = 0;
  const ragService = {
    chat: async (docIds, question) => {
      chatCalls += 1;

      if (chatCalls === 2) {
        return { abstained: true, citations: [], resolvedQuery: question, text: "" };
      }

      return {
        abstained: false,
        citations: [citation],
        resolvedQuery: question,
        text: /risk/i.test(question)
          ? "Risk Review\n- Risk: Late notice creates renewal risk. [Source 1]"
          : "Contract Summary\n- Parties: Acme and Beta. [Source 1]",
      };
    },
    getDocument: (docId, accessScope) =>
      docId === "doc-1" &&
      accessScope?.userId === productionFixtureAccessScope.userId &&
      accessScope?.workspaceId === productionFixtureAccessScope.workspaceId
        ? { docId: "doc-1", fileName: "policy.pdf" }
        : null,
    listDocuments: () => [{ docId: "doc-1", fileName: "policy.pdf" }],
  };
  const response = await withEnvironmentOverrides(
    {
      RAG_AGENT_EXPERIENCE_MEMORY_ENABLED: "false",
      RAG_LONG_MEMORY_ENABLED: "false",
    },
    () =>
      runAgentRag({
        accessScope: productionFixtureAccessScope,
        // Exactly one call beyond the two-node plan: enough to fund the retry
        // node the replan adds, not enough to fund anything else.
        agentBudget: { maxCustomSkillCalls: 3 },
        agentRunService,
        docIds: ["doc-1"],
        question: "Review this contract for risks and key terms.",
        ragService,
        replanAdapter: {
          createPatch: () => ({
            addNodes: [
              {
                dependsOn: [CUSTOM_SKILL_IDS.summarizeContract],
                failurePolicy: "continue",
                inputBindings: {
                  docIds: { field: "docIds", source: "request" },
                  priorFindings: {
                    nodeId: CUSTOM_SKILL_IDS.summarizeContract,
                    output: "text",
                    source: "node",
                  },
                  question: { field: "question", source: "request" },
                },
                nodeId: "risk_review_retry",
                rationale: "Retry the risk review with the summary as context.",
                skillId: CUSTOM_SKILL_IDS.riskReview,
              },
            ],
            rationale: "The first risk review found nothing.",
            removeNodeIds: [],
          }),
          id: "recovery_eval_replan",
        },
        sessionId: "recovery-eval-session",
        userId: productionFixtureAccessScope.userId,
        webChatService: async () => ({ text: "web should not run" }),
      })
  );
  const run = await agentRunService.getRun({
    accessScope: productionFixtureAccessScope,
    runId: response?.body?.agentRunId,
  });

  return (run?.events ?? []).filter(
    (event) => event.type === "skill_graph_planned"
  );
};

export const buildRecoveryObservabilityProductionEvents = async () => [
  ...(await buildProductionStartupRecoveryEvents()),
  ...(await buildProductionManualActionEvents()),
  ...(await buildProductionLifecycleEvents()),
  ...(await buildProductionTaskRecoveryEvents()),
  ...(await buildProductionSkillGraphEvents()),
  ...(await buildProductionGraphStartupResumeEvents()),
  {
    traceType: "agent",
    agentMode: "document",
    agentObservability: {
      executionPlanner: {
        fallback: false,
        requestedPlannerId: "deterministic",
        selectedPlannerId: "deterministic",
        status: "selected",
        stepIds: ["document_rag"],
      },
    },
  },
];

export const buildRecoveryObservabilityFixtureEvents = () => [
  {
    traceType: "agent_run_recovery",
    eventType: "startup_recovery_completed",
    recoverableRunCount: 3,
    manualRecoveryCount: 2,
    autoReplayAttemptCount: 1,
    autoReplaySuccessCount: 1,
    autoReplayFailureCount: 0,
  },
  {
    type: "step_started",
    payload: {
      status: "running",
      stepId: "document_rag:primary",
    },
  },
  {
    type: "step_completed",
    payload: {
      status: "completed",
      stepId: "document_rag:primary",
    },
  },
  {
    type: "step_started",
    payload: {
      status: "running",
      stepId: "document_rag:primary",
    },
  },
  {
    type: "step_failed",
    payload: {
      status: "failed",
      stepId: "document_rag:primary",
    },
  },
  {
    traceType: "agent_run_recovery",
    eventType: "manual_recovery_action",
    action: "retry_failed_step",
    status: "completed",
  },
  {
    traceType: "agent_run_recovery",
    eventType: "manual_recovery_action",
    action: "cancel",
    status: "completed",
  },
  {
    traceType: "agent_run_step_replay",
    action: "retry_step",
    status: "completed",
  },
  {
    traceType: "agent_task_recovery",
    eventType: "task_recovery_scheduled",
    scheduledCount: 1,
    taskRefs: [
      {
        runnerId: "agent_task",
        status: "queued",
        taskId: "task-recoverable",
      },
    ],
  },
  {
    traceType: "agent_task_recovery",
    eventType: "task_recovery_run",
    resultStatus: "completed",
    runnerId: "agent_task",
    status: "completed",
    taskId: "task-recoverable",
  },
  {
    traceType: "agent_task_recovery",
    eventType: "task_resume_action",
    action: "confirm",
    resultStatus: "queued",
    runnerId: "agent_task",
    status: "completed",
    taskId: "task-waiting",
  },
  {
    type: "skill_graph_planned",
    payload: {
      executed: true,
      fallback: null,
      mode: "guarded",
      nodeRuns: [
        { nodeId: "summarize_contract", status: "reused" },
        { nodeId: "risk_review", status: "reused" },
        { nodeId: "risk_review_retry", status: "completed" },
      ],
      replans: [
        { decision: "applied" },
        { decision: "abstain", reasonCode: "replan_limit_reached" },
      ],
      status: "completed",
    },
  },
  {
    type: "skill_graph_resume_claimed",
    payload: { type: "execution_graph" },
  },
  {
    type: "auto_recovery_completed",
    payload: { status: "completed", type: "execution_graph" },
  },
  // The fixture keeps the report contract testable without running a restart.
  // The production builder emits its counterpart only after real assertions.
  {
    traceType: "agent_graph_resume_eval",
    eventType: "graph_startup_resume_observed",
    sameRunCompleted: true,
    completedNodeNotRerun: true,
    pendingNodeExecutedOnce: true,
    secondClaimCount: 0,
    partialFallbackCount: 0,
  },
  {
    traceType: "agent",
    agentMode: "document",
    agentObservability: {
      executionPlanner: {
        fallback: false,
        requestedPlannerId: "deterministic",
        selectedPlannerId: "deterministic",
        status: "selected",
        stepIds: ["document_rag"],
      },
    },
  },
];

export const buildRecoveryObservabilityEvaluationReport = ({
  createdAt = toIsoDate(),
  events = buildRecoveryObservabilityFixtureEvents(),
  runId = null,
} = {}) => {
  const observability = buildObservabilityReport({
    events,
  });
  const cases = buildRecoveryObservabilityCases({
    recovery: observability.recovery,
  });
  const metrics = buildMetricSummary({
    caseResults: cases,
    categoryLabels: RECOVERY_OBSERVABILITY_CATEGORY_LABELS,
  });
  const status =
    metrics.failedCaseCount > 0 || metrics.failedCheckCount > 0 ? "fail" : "pass";

  return {
    summary: {
      runId: runId ?? toRunId(createdAt),
      createdAt,
      status,
      version: "1.2.0",
      metrics,
    },
    recovery: observability.recovery,
    observability,
    cases,
  };
};

export const formatRecoveryObservabilityReportMarkdown = (report = {}) => {
  const summary = report.summary ?? {};
  const metrics = summary.metrics ?? {};
  const recovery = report.recovery ?? {};
  const lines = [
    "# AgentRAG Recovery Observability Eval",
    "",
    `- Run ID: \`${summary.runId ?? "unknown"}\``,
    `- Created: \`${summary.createdAt ?? "unknown"}\``,
    `- Status: \`${summary.status ?? "unknown"}\``,
    `- Cases: \`${metrics.passedCaseCount ?? 0}/${metrics.caseCount ?? 0}\` passed`,
    `- Checks: \`${metrics.passedCheckCount ?? 0}/${metrics.checkCount ?? 0}\` passed`,
    "",
    "## Recovery Metrics",
    "",
    `- Recoverable runs: \`${recovery.recoverableRunCount ?? 0}\``,
    `- Manual recovery marked: \`${recovery.manualRecoveryCount ?? 0}\``,
    `- Manual recovery actions: \`${recovery.manualRecoveryActionCount ?? 0}\``,
    `- Manual recovery action failures: \`${
      recovery.manualRecoveryActionFailureCount ?? 0
    }\``,
    `- Auto replay attempts: \`${recovery.autoReplayAttemptCount ?? 0}\``,
    `- Auto replay success rate: \`${recovery.autoReplaySuccessRate ?? 0}\``,
    `- Auto replay failures: \`${recovery.autoReplayFailureCount ?? 0}\``,
    `- Step lifecycle events: \`${recovery.stepLifecycleEventCount ?? 0}\``,
    `- Primary step started: \`${recovery.primaryStepStartedCount ?? 0}\``,
    `- Primary step completed: \`${recovery.primaryStepCompletedCount ?? 0}\``,
    `- Primary step failed: \`${recovery.primaryStepFailedCount ?? 0}\``,
    `- Step retry count: \`${recovery.stepRetryCount ?? 0}\``,
    `- Step replay failures: \`${recovery.stepReplayFailureCount ?? 0}\``,
    `- Task recovery scheduled: \`${recovery.taskRecoveryScheduledCount ?? 0}\``,
    `- Task recovery resume actions: \`${
      recovery.taskRecoveryResumeActionCount ?? 0
    }\``,
    `- Task recovery resume failures: \`${
      recovery.taskRecoveryResumeFailureCount ?? 0
    }\``,
    `- Task recovery completed: \`${recovery.taskRecoveryCompletedCount ?? 0}\``,
    `- Planner fallback count: \`${recovery.plannerFallbackCount ?? 0}\``,
    `- Skill graph planned: \`${recovery.skillGraphPlannedCount ?? 0}\``,
    `- Skill graph executed: \`${recovery.skillGraphExecutedCount ?? 0}\``,
    `- Skill graph rejected whole: \`${recovery.skillGraphRejectedCount ?? 0}\``,
    `- Skill graph fallbacks: \`${recovery.skillGraphFallbackCount ?? 0}\``,
    `- Skill graph fallbacks after execution: \`${
      recovery.skillGraphUnsafeFallbackCount ?? 0
    }\``,
    `- Skill graph reused nodes: \`${recovery.skillGraphReusedNodeCount ?? 0}\``,
    `- Skill graph replans applied: \`${
      recovery.skillGraphReplanAppliedCount ?? 0
    }\``,
    `- Skill graph resume claims: \`${recovery.skillGraphResumeClaimCount ?? 0}\``,
    `- Skill graph auto recoveries completed: \`${
      recovery.skillGraphAutoRecoveryCompletedCount ?? 0
    }\``,
    `- Skill graph startup resume probes: \`${
      recovery.skillGraphStartupResumeObservedCount ?? 0
    }\``,
  ];

  appendCategoryMetricsTable({
    categories: metrics.categories ?? {},
    lines,
  });

  lines.push("", "## Cases", "");

  for (const caseResult of report.cases ?? []) {
    lines.push(
      `### ${caseResult.passed ? "PASS" : "FAIL"} ${caseResult.label}`,
      "",
      caseResult.description,
      "",
      `- ID: \`${caseResult.id}\``
    );

    appendCaseCheckTable({
      categoryLabels: RECOVERY_OBSERVABILITY_CATEGORY_LABELS,
      checks: caseResult.checks,
      lines,
    });

    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
};

export const writeRecoveryObservabilityEvaluationReport = async ({
  outputDirectory = resultsDirectory,
  report,
} = {}) => {
  await mkdir(outputDirectory, {
    recursive: true,
  });

  const jsonPath = path.join(outputDirectory, LATEST_RECOVERY_OBSERVABILITY_JSON);
  const markdownPath = path.join(outputDirectory, LATEST_RECOVERY_OBSERVABILITY_MD);
  const writtenReport = report?.evidence
    ? report
    : await attachEvaluationEvidence(report, {
        command: "npm run eval:recovery-observability",
        profile: process.env.EVAL_EVIDENCE_PROFILE ?? "default",
        provider: {
          id: "agent-observability",
          mode: "deterministic",
        },
        reportId: "recovery-observability",
        reportType: "recovery_observability",
      });

  await writeFile(jsonPath, `${JSON.stringify(writtenReport, null, 2)}\n`, "utf8");
  await writeFile(
    markdownPath,
    formatRecoveryObservabilityReportMarkdown(writtenReport),
    "utf8"
  );

  return {
    jsonPath,
    markdownPath,
  };
};

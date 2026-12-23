import assert from "node:assert/strict";
import test from "node:test";

import {
  ADMIN_STATUS_VALUES,
  compactAdminQualityReport,
  createAdminStatusService,
} from "../rag/admin-status.js";
import { AGENT_RUN_STATUSES } from "../rag/agent-runs.js";
import { TASK_STATUSES } from "../rag/tasks.js";

const accessScope = {
  userId: "alice",
  workspaceId: "workspace-a",
};

const createConfig = (overrides = {}) => ({
  getAgentRunRecoveryMode: () => "manual",
  getAgentRunStoreProvider: () => "postgres",
  getHybridFusionMethod: () => "rrf",
  getTaskStoreProvider: () => "postgres",
  getVectorStoreProvider: () => "local",
  isApiAuthEnabled: () => true,
  isHybridRetrievalEnabled: () => true,
  isStartupHealthStrict: () => true,
  ...overrides,
});

test("admin status aggregates compact deployment health quality and runtime counts", async () => {
  const calls = [];
  const service = createAdminStatusService({
    agentRunRecoveryActionService: {
      listRecoveryRuns: async ({ accessScope: scopedAccess }) => {
        calls.push(["recovery", scopedAccess]);

        return {
          runs: [
            {
              recovery: {
                actions: [
                  {
                    type: "retry_failed_step",
                  },
                ],
                required: true,
              },
              result: {
                recovery: {
                  mode: "manual",
                  rawPrompt: "raw prompt should not leak",
                },
              },
              runId: "run-recovery",
              status: AGENT_RUN_STATUSES.waitingForUser,
            },
          ],
        };
      },
    },
    agentRunService: {
      listRuns: async ({ accessScope: scopedAccess, status }) => {
        calls.push(["runs", status, scopedAccess]);

        if (status === AGENT_RUN_STATUSES.failed) {
          return {
            runs: [
              {
                error: {
                  message: "sk-secret-run-error",
                },
                input: {
                  prompt: "private run prompt",
                },
                runId: "run-failed",
                status,
              },
            ],
          };
        }

        if (status === AGENT_RUN_STATUSES.waitingForUser) {
          return {
            runs: [
              {
                runId: "run-waiting",
                status,
              },
            ],
          };
        }

        return {
          runs: [],
        };
      },
    },
    config: createConfig({
      isApiAuthEnabled: () => false,
      isStartupHealthStrict: () => false,
    }),
    healthService: {
      buildHealthReport: async () => ({
        checkedAt: "2026-07-02T00:00:00.000Z",
        checks: {
          apiAuth: {
            message: "Auth disabled with sk-secret-auth",
            status: "disabled",
          },
          openai: {
            chatModel: "gpt-test",
            message: "OPENAI_API_KEY missing sk-secret-openai",
            status: "error",
          },
          taskStore: {
            backend: "postgresql",
            message: "Task table reachable",
            table: "private_task_table",
            status: "ok",
          },
        },
        status: "error",
      }),
    },
    now: () => "2026-07-02T00:00:01.000Z",
    processEnv: {
      NODE_ENV: "production",
    },
    processVersion: "v20.0.0",
    qualityService: {
      readLatestQualityReport: async () => ({
        failedCases: [
          {
            answer: "secret answer should not leak",
            question: "private quality question",
          },
        ],
        status: "fail",
        summary: {
          corpus: {
            cases: 2,
            path: "evaluation/synthetic-corpus-hard.json",
          },
          createdAt: "2026-07-01T00:00:00.000Z",
          metrics: {
            overallPassPercent: 50,
            overallPassRate: 0.5,
            qaPageHitPercent: 40,
          },
          runId: "quality-run",
        },
      }),
    },
    taskService: {
      listTasks: async ({ accessScope: scopedAccess }) => {
        calls.push(["tasks", scopedAccess]);

        return {
          tasks: [
            {
              id: "task-queued",
              payload: {
                secret: "sk-secret-task",
              },
              status: TASK_STATUSES.queued,
            },
            {
              id: "task-failed",
              result: {
                answer: "private task result",
              },
              status: TASK_STATUSES.failed,
            },
            {
              id: "task-waiting",
              status: TASK_STATUSES.waitingForUser,
            },
          ],
        };
      },
    },
    triggerRegistry: {
      listPublic: () => [
        {
          enabled: true,
          id: "trigger-enabled",
        },
        {
          enabled: false,
          id: "trigger-disabled",
        },
      ],
    },
  });

  const status = await service.buildStatus({
    accessScope,
  });
  const serialized = JSON.stringify(status);

  assert.equal(status.status, "error");
  assert.deepEqual(status.deployment, {
    agentRunRecoveryMode: "manual",
    agentRunStoreProvider: "postgres",
    apiAuthEnabled: false,
    environment: "production",
    nodeVersion: "v20.0.0",
    runtime: "node",
    startupHealthStrict: false,
    taskStoreProvider: "postgres",
    vectorStoreProvider: "local",
    retrieval: {
      hybridEnabled: true,
      hybridFusion: "rrf",
    },
  });
  assert.equal(status.health.status, "error");
  assert.equal(status.health.checks.openai.status, "error");
  assert.equal(status.health.checks.openai.message, undefined);
  assert.equal(status.quality.status, "fail");
  assert.equal(status.quality.failedCaseCount, 1);
  assert.equal(status.quality.runId, "quality-run");
  assert.equal(status.tasks.total, 3);
  assert.equal(status.tasks.counts[TASK_STATUSES.failed], 1);
  assert.equal(status.agentRuns.total, 2);
  assert.equal(status.agentRuns.failedCount, 1);
  assert.equal(status.agentRuns.recoveryCount, 1);
  assert.equal(status.agentRuns.manualRecoveryCount, 1);
  assert.equal(status.triggers.enabledCount, 1);
  assert.equal(status.triggers.disabledCount, 1);
  assert.ok(
    status.warnings.some((warning) => warning.id === "api_auth_disabled")
  );
  assert.ok(
    status.warnings.some((warning) => warning.id === "startup_health_not_strict")
  );
  assert.ok(
    status.warnings.some((warning) => warning.id === "health_openai_error")
  );
  assert.ok(status.warnings.some((warning) => warning.id === "quality_fail"));
  assert.ok(status.warnings.some((warning) => warning.id === "tasks_failed"));
  assert.ok(
    status.warnings.some((warning) => warning.id === "agent_runs_failed")
  );
  assert.ok(
    status.warnings.some((warning) => warning.id === "agent_runs_need_recovery")
  );
  assert.doesNotMatch(serialized, /sk-secret/);
  assert.doesNotMatch(serialized, /private run prompt/);
  assert.doesNotMatch(serialized, /private quality question/);
  assert.doesNotMatch(serialized, /secret answer should not leak/);
  assert.doesNotMatch(serialized, /private task result/);
  assert.doesNotMatch(serialized, /private_task_table/);
  assert.deepEqual(calls[0], ["tasks", accessScope]);
});

test("admin status degrades unavailable services without leaking error messages", async () => {
  const service = createAdminStatusService({
    agentRunService: null,
    config: createConfig(),
    healthService: {
      buildHealthReport: async () => {
        throw Object.assign(new Error("health failed with sk-secret-health"), {
          status: 503,
        });
      },
    },
    qualityService: {
      readLatestQualityReport: async () => {
        throw Object.assign(new Error("quality failed with sk-secret-quality"), {
          status: 404,
        });
      },
    },
    taskService: {
      listTasks: async () => {
        throw new Error("task failed with sk-secret-task");
      },
    },
    triggerRegistry: null,
  });

  const status = await service.buildStatus({
    accessScope,
  });
  const serialized = JSON.stringify(status);

  assert.equal(status.status, ADMIN_STATUS_VALUES.warn);
  assert.equal(status.health.status, ADMIN_STATUS_VALUES.unavailable);
  assert.equal(status.health.error.status, 503);
  assert.equal(status.quality.status, ADMIN_STATUS_VALUES.unavailable);
  assert.equal(status.quality.error.status, 404);
  assert.equal(status.tasks.status, ADMIN_STATUS_VALUES.unavailable);
  assert.equal(status.agentRuns.status, ADMIN_STATUS_VALUES.unavailable);
  assert.equal(status.triggers.status, ADMIN_STATUS_VALUES.unavailable);
  assert.ok(
    status.warnings.some((warning) => warning.id === "health_unavailable")
  );
  assert.ok(
    status.warnings.some((warning) => warning.id === "quality_unavailable")
  );
  assert.ok(status.warnings.some((warning) => warning.id === "tasks_unavailable"));
  assert.ok(
    status.warnings.some((warning) => warning.id === "agentRuns_unavailable")
  );
  assert.ok(
    status.warnings.some((warning) => warning.id === "triggers_unavailable")
  );
  assert.doesNotMatch(serialized, /sk-secret/);
});

test("admin status reports ok when dependencies are healthy and no work is blocked", async () => {
  const service = createAdminStatusService({
    agentRunRecoveryActionService: {
      listRecoveryRuns: async () => ({
        runs: [],
      }),
    },
    agentRunService: {
      listRuns: async () => ({
        runs: [],
      }),
    },
    config: createConfig(),
    healthService: {
      buildHealthReport: async () => ({
        checkedAt: "2026-07-02T00:00:00.000Z",
        checks: {
          apiAuth: {
            status: "ok",
          },
          openai: {
            status: "ok",
          },
        },
        status: "ok",
      }),
    },
    qualityService: {
      readLatestQualityReport: async () => ({
        authoritativeForCurrentCommit: true,
        evidenceScope: "current",
        failedCases: [],
        status: "ok",
        summary: {
          metrics: {
            overallPassPercent: 100,
            overallPassRate: 1,
          },
          runId: "quality-ok",
        },
        verification: {
          currentCommitVerified: true,
          scope: "current",
        },
      }),
    },
    taskService: {
      listTasks: async () => ({
        tasks: [],
      }),
    },
    triggerRegistry: {
      listPublic: () => [
        {
          enabled: true,
          id: "research_dossier_manual",
        },
      ],
    },
  });

  const status = await service.buildStatus({
    accessScope,
  });

  assert.equal(status.status, ADMIN_STATUS_VALUES.ok);
  assert.deepEqual(status.warnings, []);
  assert.equal(status.tasks.total, 0);
  assert.equal(status.agentRuns.total, 0);
  assert.equal(status.triggers.enabledCount, 1);
});

test("admin quality compaction treats a missing verification marker as unverified", () => {
  const quality = compactAdminQualityReport({
    authoritativeForCurrentCommit: true,
    failedCases: [],
    status: "ok",
    summary: {
      metrics: {
        overallPassRate: 1,
      },
    },
  });

  assert.equal(quality.authoritativeForCurrentCommit, false);
  assert.equal(quality.evidenceScope, "unverified");
  assert.deepEqual(quality.verification, {
    currentCommitVerified: false,
    scope: "unverified",
  });
});

test("admin quality compaction rejects a root alias that contradicts canonical verification", () => {
  const quality = compactAdminQualityReport({
    authoritativeForCurrentCommit: true,
    evidenceScope: "current",
    failedCases: [],
    status: "ok",
    verification: {
      currentCommitVerified: true,
      scope: "historical",
    },
  });

  assert.equal(quality.authoritativeForCurrentCommit, false);
  assert.equal(quality.evidenceScope, "historical");
  assert.deepEqual(quality.verification, {
    currentCommitVerified: false,
    scope: "historical",
  });
});

test("admin status does not treat a historical quality pass as current health", async () => {
  const service = createAdminStatusService({
    agentRunRecoveryActionService: {
      listRecoveryRuns: async () => ({
        runs: [],
      }),
    },
    agentRunService: {
      listRuns: async () => ({
        runs: [],
      }),
    },
    config: createConfig(),
    healthService: {
      buildHealthReport: async () => ({
        checks: {},
        status: "ok",
      }),
    },
    qualityService: {
      readLatestQualityReport: async () => ({
        authoritativeForCurrentCommit: false,
        evidenceScope: "historical",
        failedCases: [],
        status: "ok",
        summary: {
          metrics: {
            overallPassPercent: 100,
            overallPassRate: 1,
          },
          runId: "old-quality-pass",
        },
      }),
    },
    taskService: {
      listTasks: async () => ({
        tasks: [],
      }),
    },
    triggerRegistry: {
      listPublic: () => [
        {
          enabled: true,
          id: "research_dossier_manual",
        },
      ],
    },
  });

  const status = await service.buildStatus({
    accessScope,
  });

  assert.equal(status.quality.status, "ok");
  assert.equal(status.quality.evidenceScope, "historical");
  assert.equal(status.quality.authoritativeForCurrentCommit, false);
  assert.equal(status.status, ADMIN_STATUS_VALUES.warn);
  assert.ok(
    status.warnings.some((warning) => warning.id === "quality_historical")
  );
});

test("admin status counts tasks and runs beyond the default list page", async () => {
  // Mimic the store contract: results are capped at 200 unless the caller
  // passes limit "all". Failed tasks sit beyond position 200, so a capped
  // read would miss them and wrongly report ok.
  const tasks = Array.from({ length: 250 }, (_, index) => ({
    id: `task-${index}`,
    status: index >= 240 ? TASK_STATUSES.failed : TASK_STATUSES.completed,
  }));
  const failedRuns = Array.from({ length: 230 }, (_, index) => ({
    runId: `run-${index}`,
    status: AGENT_RUN_STATUSES.failed,
  }));
  const applyListCap = (items, limit) =>
    limit === "all" ? items : items.slice(0, 200);
  const runViews = new Set();
  const service = createAdminStatusService({
    agentRunRecoveryActionService: {
      listRecoveryRuns: async () => ({
        runs: [],
      }),
    },
    agentRunService: {
      listRuns: async ({ status, limit, view }) => {
        runViews.add(view);
        return {
          runs: applyListCap(
            status === AGENT_RUN_STATUSES.failed ? failedRuns : [],
            limit
          ),
        };
      },
    },
    config: createConfig(),
    healthService: {
      buildHealthReport: async () => ({
        checks: {},
        status: "ok",
      }),
    },
    qualityService: {
      readLatestQualityReport: async () => ({
        failedCases: [],
        status: "ok",
        summary: {
          metrics: {
            overallPassPercent: 100,
            overallPassRate: 1,
          },
          runId: "quality-ok",
        },
      }),
    },
    taskService: {
      listTasks: async ({ limit }) => ({
        tasks: applyListCap(tasks, limit),
      }),
    },
    triggerRegistry: {
      listPublic: () => [],
    },
  });

  const status = await service.buildStatus({
    accessScope,
  });

  assert.equal(status.tasks.total, 250);
  assert.equal(status.tasks.failedCount, 10);
  assert.equal(status.tasks.status, ADMIN_STATUS_VALUES.warn);
  assert.equal(status.agentRuns.counts[AGENT_RUN_STATUSES.failed], 230);
  // Counting reads no run's steps and results.
  assert.deepEqual([...runViews], ["summary"]);
  assert.ok(status.warnings.some((warning) => warning.id === "tasks_failed"));
});

test("admin status exposes compact LLMOps policy signals", async () => {
  const service = createAdminStatusService({
    agentRunRecoveryActionService: {
      listRecoveryRuns: async () => ({
        runs: [],
      }),
    },
    agentRunService: {
      listRuns: async () => ({
        runs: [],
      }),
    },
    config: createConfig(),
    healthService: {
      buildHealthReport: async () => ({
        checks: {
          openai: {
            status: "ok",
          },
        },
        status: "ok",
      }),
    },
    llmOpsService: {
      readLatestObservabilityReport: async () => ({
        llmops: {
          alertCounts: {
            llmops_budget_exceeded: 1,
            llmops_status_error: 1,
          },
          alertEventCount: 2,
          annotationCounts: {
            llmops_usage_estimated: 1,
          },
          budgetExceededCount: 1,
          budgetExceededRate: 0.5,
          budgetStatusCounts: {
            exceeded: 1,
            ok: 1,
          },
          errorCount: 1,
          errorRate: 0.5,
          estimatedCostUsd: 0.12345678,
          eventCount: 2,
          latencySloBreachRate: 0,
          rawPrompt: "private prompt should not leak",
          secret: "sk-secret-llmops",
          totalTokens: 1234,
        },
      }),
    },
    qualityService: {
      readLatestQualityReport: async () => ({
        failedCases: [],
        status: "ok",
        summary: {
          metrics: {
            overallPassPercent: 100,
            overallPassRate: 1,
          },
        },
      }),
    },
    taskService: {
      listTasks: async () => ({
        tasks: [],
      }),
    },
    triggerRegistry: {
      listPublic: () => [
        {
          enabled: true,
          id: "research_dossier_manual",
        },
      ],
    },
  });

  const status = await service.buildStatus({
    accessScope,
  });
  const serialized = JSON.stringify(status);

  assert.equal(status.status, ADMIN_STATUS_VALUES.error);
  assert.equal(status.llmOps.status, ADMIN_STATUS_VALUES.error);
  assert.equal(status.llmOps.eventCount, 2);
  assert.equal(status.llmOps.errorCount, 1);
  assert.equal(status.llmOps.budgetExceededCount, 1);
  assert.equal(status.llmOps.totalTokens, 1234);
  assert.deepEqual(status.llmOps.alertCounts, {
    llmops_budget_exceeded: 1,
    llmops_status_error: 1,
  });
  assert.ok(status.warnings.some((warning) => warning.id === "llmops_errors"));
  assert.ok(
    status.warnings.some((warning) => warning.id === "llmops_budget_exceeded")
  );
  assert.ok(status.warnings.some((warning) => warning.id === "llmops_alerts"));
  assert.doesNotMatch(serialized, /private prompt/);
  assert.doesNotMatch(serialized, /sk-secret-llmops/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

// This suite uses the real PostgreSQL agent-run store. The first process
// checkpoints a completed write; a separate Node process runs startup
// recovery against those same rows. It skips without an explicitly selected
// integration database, never masquerading as in-memory restart coverage.
const databaseUrl = String(process.env.PGVECTOR_TEST_DATABASE_URL ?? "").trim();
const workerMode = process.env.AGENT_GRAPH_POSTGRES_RESUME_WORKER ?? "";
const execFileAsync = promisify(execFile);
const question = "Compare document A and B for risk.";
const docIds = ["doc-a", "doc-b"];
const sessionId = "graph-postgres-integration-session";
const accessScope = { userId: "graph-integration-user", workspaceId: "graph-integration-workspace" };
const requestBinding = (field) => ({ source: "request", field });
const graphNodes = [
  {
    dependsOn: [],
    failurePolicy: "continue",
    inputBindings: {
      docIds: requestBinding("docIds"),
      question: requestBinding("question"),
    },
    nodeId: "compare",
    skillId: "compare_documents",
  },
  {
    dependsOn: ["compare"],
    failurePolicy: "continue",
    inputBindings: {
      docIds: requestBinding("docIds"),
      priorFindings: { source: "node", nodeId: "compare", output: "text" },
      question: requestBinding("question"),
    },
    nodeId: "risk",
    skillId: "risk_review",
  },
];

// The cross-process cases schedule the graph on LangGraph in every process
// (docs/adr/0001-langgraph-runtime.md): the stage in this process, the
// recovery or claim worker in the child and the in-process resume, over the
// same PostgreSQL rows. Until phase 6 removed the native graph scheduler each
// case also ran under AGENT_RUNTIME=native with the same assertions.
const withLangSmithTracingOff = async (work) => {
  // LangGraph refuses to run while a LangSmith tracing variable is on
  // (rag/langgraph/langsmith-guard.js). The child inherits this environment.
  const { LANGSMITH_TRACING_VARIABLES } = await import("../rag/langgraph/langsmith-guard.js");
  const previous = Object.fromEntries(
    LANGSMITH_TRACING_VARIABLES.map((name) => [name, process.env[name]])
  );

  for (const name of LANGSMITH_TRACING_VARIABLES) {
    delete process.env[name];
  }

  try {
    return await work();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
};

// Each node's status in the latest checkpoint of the run's LangGraph thread,
// read through the production saver from the run row. Only LangGraph writes
// these receipts, so they show which nodes it settled and in which pass.
const readLangGraphReceiptStatuses = async (service, runId) => {
  const { RunStoreCheckpointSaver } = await import("../rag/langgraph/checkpointer.js");
  const saver = new RunStoreCheckpointSaver({ accessScope, agentRunService: service, runId });
  const tuple = await saver.getTuple({
    configurable: { checkpoint_ns: "", thread_id: saver.threadId },
  });

  return Object.fromEntries(
    Object.entries(tuple?.checkpoint?.channel_values?.receipts ?? {}).map(
      ([key, receipt]) => [key, receipt.status]
    )
  );
};

const effectTable = (value) => {
  if (!/^agent_graph_it_effects_[a-f0-9]{32}$/.test(value ?? "")) {
    throw new Error("Invalid integration effect table name.");
  }

  return value;
};

const loadModules = async () => {
  process.env.POSTGRES_DATABASE_URL = databaseUrl;
  const [
    { createAgentBudget },
    { buildExecutionGraphCheckpointOwner, createExecutionGraphCheckpoint },
    { createExecutionGraph },
    { resumeAgentExecutionGraphRun },
    { runCustomSkillStage },
    { createAgentRunStepLifecycle },
    { createAgentRunRecoveryService },
    { createAgentRunService },
    { createAgentSkillTracker },
    { SKILL_CHAIN_MODE },
    { queryPostgres, resetPostgresPool },
    { createPostgresAgentRunStore },
    { CUSTOM_RAG_SKILL_CONTRACT },
    { createSkillRegistry },
    { SKILL_EFFECTS, SKILL_IDEMPOTENCY },
    { getAgentRunEventsPostgresTable, getAgentRunsPostgresTable, getPostgresTenantRole },
  ] = await Promise.all([
    import("../rag/agent-budget.js"),
    import("../rag/agent-execution-graph-checkpoint.js"),
    import("../rag/agent-execution-graph.js"),
    import("../rag/agent.js"),
    import("../rag/agent-custom-skill-stage.js"),
    import("../rag/agent-run-step-lifecycle.js"),
    import("../rag/agent-run-recovery.js"),
    import("../rag/agent-runs.js"),
    import("../rag/agent-skill-observability.js"),
    import("../rag/agent-planner.js"),
    import("../rag/postgres.js"),
    import("../rag/postgres-agent-run-store.js"),
    import("../rag/skills/custom/custom-skill-contract.js"),
    import("../rag/skills/registry.js"),
    import("../rag/skills/skill-contract.js"),
    import("../rag/config.js"),
  ]);

  return {
    createAgentBudget,
    buildExecutionGraphCheckpointOwner,
    createExecutionGraphCheckpoint,
    createExecutionGraph,
    resumeAgentExecutionGraphRun,
    runCustomSkillStage,
    createAgentRunStepLifecycle,
    createAgentRunRecoveryService,
    createAgentRunService,
    createAgentSkillTracker,
    SKILL_CHAIN_MODE,
    queryPostgres,
    resetPostgresPool,
    createPostgresAgentRunStore,
    CUSTOM_RAG_SKILL_CONTRACT,
    createSkillRegistry,
    SKILL_EFFECTS,
    SKILL_IDEMPOTENCY,
    getAgentRunEventsPostgresTable,
    getAgentRunsPostgresTable,
    getPostgresTenantRole,
  };
};

// Recovery replays a run acting for the run's own tenant, so a Skill's write
// lands under the row-level-security tenant role. Like any application table,
// the fixture's effect table needs a grant to that role (migration 013 grants
// the real ones).
const createEffectTable = async (modules, tableName) => {
  await modules.queryPostgres(
    `CREATE TABLE ${tableName} (id BIGSERIAL PRIMARY KEY, run_id TEXT NOT NULL, skill_id TEXT NOT NULL, observed_receipts TEXT)`
  );
  await modules.queryPostgres(
    `GRANT SELECT, INSERT ON ${tableName} TO ${modules.getPostgresTenantRole()}`
  );
  await modules.queryPostgres(
    `GRANT USAGE ON SEQUENCE ${tableName}_id_seq TO ${modules.getPostgresTenantRole()}`
  );
};

const createSkills = (modules, tableName, runId) => {
  const createSkill = (id, effects) => ({
    ...modules.CUSTOM_RAG_SKILL_CONTRACT,
    budgetKey: "customSkillCalls",
    effects,
    execute: async ({ docIds: scopedDocIds }) => {
      // What the run's LangGraph thread holds while this Skill runs, in
      // whichever process runs it. The save that settles
      // the graph drops the thread (phase 4), so a finished run no longer
      // shows what the last invocation ran; this does.
      const observedReceipts = await readLangGraphReceiptStatuses(newRunService(modules), runId);
      await modules.queryPostgres(
        `INSERT INTO ${tableName} (run_id, skill_id, observed_receipts) VALUES ($1, $2, $3)`,
        [runId, id, JSON.stringify(observedReceipts)]
      );
      return {
        abstained: false,
        citations: [{ docId: scopedDocIds[0], page: 1 }],
        text: `${id} result`,
      };
    },
    id,
    idempotency: effects === modules.SKILL_EFFECTS.readOnly
      ? modules.SKILL_IDEMPOTENCY.readOnlyRag
      : modules.SKILL_IDEMPOTENCY.nondeterministic,
    kind: "custom",
    label: id,
    match: () => true,
    parallelSafe: effects === modules.SKILL_EFFECTS.readOnly,
    replaySafe: effects === modules.SKILL_EFFECTS.readOnly,
    requiresAccessScope: true,
    retryable: effects === modules.SKILL_EFFECTS.readOnly,
    version: "1.0.0",
  });

  return [
    createSkill("compare_documents", modules.SKILL_EFFECTS.workspaceWrite),
    createSkill("risk_review", modules.SKILL_EFFECTS.readOnly),
  ];
};

const newRunService = (modules) => modules.createAgentRunService({
  agentRunStore: modules.createPostgresAgentRunStore(),
});

// These wrappers only pause immediately before the real PostgreSQL CAS. Each
// contender has its own service/store instance and delegates every write to
// the production store; no fake SQL or timing-dependent sleeps are involved.
const newBarrierRunService = (modules, eventType) => {
  const store = modules.createPostgresAgentRunStore();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let paused = false;
  const service = modules.createAgentRunService({
    agentRunStore: {
      ...store,
      async updateWithEvent(args) {
        if (!paused && args.event?.type === eventType) {
          paused = true;
          entered.resolve();
          await release.promise;
        }

        return store.updateWithEvent(args);
      },
    },
  });

  return {
    entered: entered.promise,
    release: () => release.resolve(),
    service,
  };
};

const createRaceRun = async (modules, runId) => {
  const service = newRunService(modules);
  await service.initialize();
  await service.createRun({
    accessScope,
    goal: question,
    input: { docIds, sessionId, userId: accessScope.userId },
    plan: { mode: modules.SKILL_CHAIN_MODE },
    runId,
  });
  await service.appendRunEvent({
    accessScope,
    runId,
    type: "execution_planned",
    payload: { planner: { stepIds: ["custom_skills"] } },
  });
  const checkpoint = modules.createExecutionGraphCheckpoint({
    graph: modules.createExecutionGraph({ nodes: graphNodes }),
    owner: modules.buildExecutionGraphCheckpointOwner({
      accessScope,
      budgetState: modules.createAgentBudget({ maxCustomSkillCalls: 3 }),
      docIds,
      plan: { mode: modules.SKILL_CHAIN_MODE },
      question,
      selectedSkills: [
        { id: "compare_documents", version: "1.0.0" },
        { id: "risk_review", version: "1.0.0" },
      ],
      sessionId,
      userId: accessScope.userId,
    }),
  });
  await service.saveExecutionGraphCheckpoint({ accessScope, checkpoint, runId });
  return { checkpoint, service };
};

const deleteIntegrationRun = async (modules, runId) => {
  const runsTable = modules.getAgentRunsPostgresTable();
  const eventsTable = modules.getAgentRunEventsPostgresTable();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(runsTable) ||
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(eventsTable)) {
    throw new Error("Invalid configured agent-run integration table name.");
  }
  const values = [accessScope.userId, accessScope.workspaceId, runId];
  await modules.queryPostgres(
    `DELETE FROM ${eventsTable} WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
    values
  );
  await modules.queryPostgres(
    `DELETE FROM ${runsTable} WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
    values
  );
};

// The thread receipts each run of `skillId` saw, in execution order.
const receiptsSeenBy = async (modules, tableName, runId, skillId) => {
  const result = await modules.queryPostgres(
    `SELECT observed_receipts FROM ${tableName} WHERE run_id = $1 AND skill_id = $2 ORDER BY id`,
    [runId, skillId]
  );
  return result.rows.map((row) => JSON.parse(row.observed_receipts));
};

// Whether the run row carries the LangGraph record key, and its value: a
// settled run keeps the null tombstone of the drop.
const readStoredLangGraphRecord = async (modules, runId) => {
  const { LANGGRAPH_CHECKPOINT_RESULT_KEY } = await import("../rag/langgraph/checkpointer.js");
  const row = await modules.createPostgresAgentRunStore().get({ accessScope, runId });

  return {
    hasKey: Object.hasOwn(row?.result ?? {}, LANGGRAPH_CHECKPOINT_RESULT_KEY),
    record: row?.result?.[LANGGRAPH_CHECKPOINT_RESULT_KEY] ?? null,
  };
};

const countEffects = async (modules, tableName, runId) => {
  const result = await modules.queryPostgres(
    `SELECT skill_id, COUNT(*)::integer AS calls FROM ${tableName} WHERE run_id = $1 GROUP BY skill_id ORDER BY skill_id`,
    [runId]
  );
  return Object.fromEntries(result.rows.map((row) => [row.skill_id, row.calls]));
};

const runRecoveryWorker = async () => {
  if (!databaseUrl) {
    throw new Error("Recovery worker requires PGVECTOR_TEST_DATABASE_URL.");
  }

  const tableName = effectTable(process.env.AGENT_GRAPH_POSTGRES_EFFECT_TABLE);
  const runId = process.env.AGENT_GRAPH_POSTGRES_RUN_ID;
  if (!/^graph-postgres-it-[a-f0-9]{32}$/.test(runId ?? "")) {
    throw new Error("Invalid integration run ID.");
  }

  const modules = await loadModules();
  try {
    const service = modules.createAgentRunService({
      agentRunStore: modules.createPostgresAgentRunStore(),
      executionLeases: true,
    });
    const registry = modules.createSkillRegistry(createSkills(modules, tableName, runId));
    // Startup recovery scans every tenant. Other integration suites share this
    // disposable database and may run concurrently, so the worker only sees
    // this suite's run; the recovery path itself is unchanged.
    const scopedService = new Proxy(service, {
      get(target, property) {
        if (property === "listRecoverableRuns") {
          return async (args) => {
            const listed = await target.listRecoverableRuns(args);
            return {
              ...listed,
              runs: (listed?.runs ?? []).filter((run) => run.runId === runId),
            };
          };
        }
        const value = target[property];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const recovery = modules.createAgentRunRecoveryService({
      agentRunService: scopedService,
      recordRecoveryTrace: async () => {},
      resumeExecutionGraph: (args) => modules.resumeAgentExecutionGraphRun({
        ...args,
        agentRunService: service,
        ragService: {
          getDocument: (docId, scope) =>
            docIds.includes(docId) &&
            scope?.userId === accessScope.userId &&
            scope?.workspaceId === accessScope.workspaceId
              ? { docId }
              : null,
        },
        skillRegistry: registry,
      }),
    });
    const outcome = await recovery.recoverOnStartup({ mode: "auto" });
    assert.equal(outcome.autoRecoveredCount, 1);
    assert.equal(outcome.manualRecoveredCount, 0);
    assert.equal(outcome.failedCount, 0);
    process.stdout.write("GRAPH_POSTGRES_RESUME_COMPLETE\n");
  } finally {
    await modules.resetPostgresPool();
  }
};

const runClaimWorker = async () => {
  if (!databaseUrl) {
    throw new Error("Claim worker requires PGVECTOR_TEST_DATABASE_URL.");
  }

  const runId = process.env.AGENT_GRAPH_POSTGRES_RUN_ID;
  if (!/^graph-postgres-it-[a-f0-9]{32}$/.test(runId ?? "")) {
    throw new Error("Invalid integration run ID.");
  }

  const modules = await loadModules();
  try {
    const service = newRunService(modules);
    const loaded = await service.getExecutionGraphCheckpoint({ accessScope, runId });
    assert.ok(loaded?.checkpoint);
    const claim = await service.claimExecutionGraphResume({
      accessScope,
      checkpointDigest: loaded.checkpoint.digest,
      runId,
    });
    assert.equal(claim.claimed, true);
    process.stdout.write("GRAPH_POSTGRES_CLAIMED\n");
  } finally {
    await modules.resetPostgresPool();
  }
};

if (workerMode === "1") {
  await runRecoveryWorker();
} else if (workerMode === "claim") {
  await runClaimWorker();
} else if (!databaseUrl) {
  test("PostgreSQL guarded graph process-restart integration", {
    skip: "PGVECTOR_TEST_DATABASE_URL is not set; use server/scripts/run-pgvector-integration.sh",
  }, () => {});
} else {
  test("PostgreSQL execution lease fences expired CAS, snapshots and events across independent services", {
    timeout: 120_000,
  }, async () => {
    const modules = await loadModules();
    const { runWithDatabaseTenant } = await import("../rag/postgres-tenant.js");
    const runId = `graph-postgres-it-${randomUUID().replaceAll("-", "")}`;
    const target = { accessScope, runId };
    const firstStore = modules.createPostgresAgentRunStore();
    const otherStore = modules.createPostgresAgentRunStore();
    const first = modules.createAgentRunService({ agentRunStore: firstStore, executionLeases: true });
    const second = modules.createAgentRunService({ agentRunStore: otherStore, executionLeases: true });
    const fenced = { code: "AGENT_RUN_LEASE_LOST", status: 409 };
    // Force the database deadline into the past. No wall-clock sleep,
    // no different host clock and no change to the business revision.
    const expireLease = () => modules.queryPostgres(
      `UPDATE ${modules.getAgentRunsPostgresTable()}
       SET lease_expires_at = clock_timestamp() - interval '1 minute'
       WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
      [accessScope.userId, accessScope.workspaceId, runId]
    );
    const unleased = { ...target, event: { type: "unleased_event" } };
    const snapshot = {
      gateId: "gate", capabilityId: "test", capabilityVersion: "1", approvalObjectHash: "hash",
      snapshotVersion: 1, executionInput: { query: "hello" },
    };
    try {
      await Promise.all([first.initialize(), second.initialize()]);
      await runWithDatabaseTenant(accessScope, async () => {
        await assert.rejects(first.withRunLease({ create: true }, async () => {
          await first.createRun({ ...target, goal: "original" });
          assert.equal((await firstStore.get(target)).revision, 0);
          assert.equal(await second.withRunLease(target, assert.fail).catch((error) => error.code), "AGENT_RUN_LEASE_BUSY");
          await first.appendRunEvent({ ...target, type: "owned_event" });
          await first.updateRun({ ...target, patch: { goal: "current" } });
          await assert.rejects(second.appendRunEvent({ ...target, type: "foreign_event" }), fenced);
          await expireLease();
          await assert.rejects(first.updateRun({ ...target, patch: { goal: "too late" } }), fenced);
          await assert.rejects(otherStore.appendEvent(unleased), fenced);
          const expired = await second.listRecoverableRuns({ expiredOnly: true });
          assert.ok(expired.runs.some((run) => run.runId === runId));
          const attempts = await Promise.all([firstStore, otherStore].map((store) =>
            store.acquireLease({ ...target, recovery: true, expiredOnly: true, ttlMs: 30_000 })
          ));
          assert.equal(attempts.filter(Boolean).length, 1);
          const lease = attempts.find(Boolean);
          assert.equal(lease.epoch, 2);
          assert.equal(await otherStore.renewLease({ ...target, lease }), true);
          assert.equal((await otherStore.get(target)).revision, 1);
          await assert.rejects(first.appendRunEvent({ ...target, type: "late" }), fenced);
          const write = { ...target, expectedRevision: 1, event: { type: "snapshot" }, approvalSnapshots: [snapshot] };
          await assert.rejects(firstStore.updateWithEvent(write), fenced);
          assert.equal(await firstStore.getApprovalSnapshot({ ...target, gateId: "gate" }), null);
          await otherStore.updateWithEvent({ ...write, lease });
          assert.equal(await otherStore.releaseLease({ ...target, lease }), true);
          await assert.rejects(first.completeRun(target), fenced);
        }), fenced);
        const run = await second.getRun(target);
        assert.equal(run.goal, "current");
        assert.deepEqual(run.events.map((event) => event.type), ["run_created", "owned_event", "snapshot"]);
        assert.equal(run.lease_owner, undefined);
        await second.withRunLease(target, () => second.completeRun(target));

        // A process that died between its final write and the release leaves a
        // lease on the finished run: it blocks a write without a token until
        // it expires.
        assert.ok(await otherStore.acquireLease({ ...target, ttlMs: 30_000 }));
        await assert.rejects(firstStore.appendEvent(unleased), fenced);
        await expireLease();
        const { revision } = await firstStore.get(target);
        await firstStore.update({ ...target, expectedRevision: revision, patch: { observations: [] } });
        await firstStore.updateWithEvent({ ...unleased, expectedRevision: revision + 1 });
        assert.equal((await firstStore.appendEvent(unleased)).type, "unleased_event");
      });
    } finally {
      try {
        await deleteIntegrationRun(modules, runId);
      } finally {
        await modules.resetPostgresPool();
      }
    }
  });

  const verifyCrossProcessRecovery = (expiredClaim) => withLangSmithTracingOff(async () => {
    const modules = await loadModules();
    const suffix = randomUUID().replaceAll("-", "");
    const tableName = effectTable(`agent_graph_it_effects_${suffix}`);
    const runId = `graph-postgres-it-${suffix}`;
    const service = newRunService(modules);
    const skills = createSkills(modules, tableName, runId);
    const registry = modules.createSkillRegistry(skills);
    const plan = { mode: modules.SKILL_CHAIN_MODE };
    let effectTableCreated = false;
    let runCreated = false;

    try {
      await service.initialize();
      await createEffectTable(modules, tableName);
      effectTableCreated = true;
      await service.createRun({
        accessScope,
        goal: question,
        input: { docIds, sessionId, userId: accessScope.userId },
        plan: {
          mode: plan.mode,
          selectedSkills: skills.map((skill) => ({
            skillId: skill.id,
            skillVersion: skill.version,
          })),
        },
        runId,
      });
      runCreated = true;
      await service.appendRunEvent({
        accessScope,
        runId,
        type: "execution_planned",
        payload: { planner: { stepIds: ["custom_skills"] } },
      });

      const budgetState = modules.createAgentBudget({ maxCustomSkillCalls: 3 });
      const tracker = modules.createAgentSkillTracker({ budgetState, selectedSkills: [] });
      let interrupted = false;
      await assert.rejects(
        modules.runCustomSkillStage({
          accessScope,
          authorizedCustomSkills: skills,
          authorizedDocIds: docIds,
          budgetState,
          buildSkillTraceDetail: tracker.buildSkillTraceDetail,
          customSkills: skills,
          docIds,
          executeObservedSkill: tracker.executeObservedSkill,
          loadExecutionGraphCheckpoint: () =>
            service.getExecutionGraphCheckpoint({ accessScope, runId }),
          plan,
          plannerAdapter: {
            createExecutionGraph: () => ({ nodes: graphNodes }),
            id: "postgres_graph_integration_planner",
          },
          question,
          ragService: {},
          recordSkillResult: tracker.recordSkillResult,
          recordSkippedSkill: tracker.recordSkippedSkill,
          registry,
          saveExecutionGraphCheckpoint: async (checkpoint) => {
            await service.saveExecutionGraphCheckpoint({ accessScope, checkpoint, runId });
            if (!interrupted && checkpoint.nodeRuns.length === 1) {
              interrupted = true;
              throw new Error("simulated exit after durable graph checkpoint");
            }
          },
          sessionId,
          stepLifecycle: modules.createAgentRunStepLifecycle({
            accessScope,
            agentRunService: service,
            runId,
          }),
          userId: accessScope.userId,
        }),
        /simulated exit after durable graph checkpoint/
      );

      const firstCheckpoint = await service.getExecutionGraphCheckpoint({ accessScope, runId });
      assert.deepEqual(firstCheckpoint.checkpoint.nodeRuns.map((node) => node.nodeId), ["compare"]);
      assert.deepEqual(firstCheckpoint.steps.map((step) => step.status), ["completed"]);
      assert.deepEqual(await countEffects(modules, tableName, runId), {
        compare_documents: 1,
      });
      // The first worker stopped before LangGraph reached `risk`.
      assert.equal(
        Object.hasOwn(await readLangGraphReceiptStatuses(service, runId), "node:risk"),
        false
      );

      if (expiredClaim) {
        // Simulate a first restart that claimed the graph and died before
        // starting the next node. Expire its row without waiting for a timer.
        const prior = modules.createAgentRunService({
          agentRunStore: modules.createPostgresAgentRunStore(), executionLeases: true,
        });
        await assert.rejects(prior.withRunLease({ accessScope, runId }, async () => {
          const claim = await prior.claimExecutionGraphResume({
            accessScope, runId, checkpointDigest: firstCheckpoint.checkpoint.digest,
          });
          assert.equal(claim.checkpoint.resumeClaim.leaseEpoch, 1);
          await modules.queryPostgres(
            `UPDATE ${modules.getAgentRunsPostgresTable()}
             SET lease_expires_at = clock_timestamp() - interval '1 minute'
             WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
            [accessScope.userId, accessScope.workspaceId, runId]
          );
        }), { code: "AGENT_RUN_LEASE_LOST" });
      }

      // This is a real process boundary: the worker imports production modules
      // afresh and builds a new Postgres pool and run service from persisted rows.
      const child = await execFileAsync(process.execPath, [fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          AGENT_GRAPH_POSTGRES_RESUME_WORKER: "1",
          AGENT_GRAPH_POSTGRES_EFFECT_TABLE: tableName,
          AGENT_GRAPH_POSTGRES_RUN_ID: runId,
        },
        timeout: 90_000,
      });
      assert.match(child.stdout, /GRAPH_POSTGRES_RESUME_COMPLETE/);

      const restartedService = newRunService(modules);
      const completed = await restartedService.getRun({ accessScope, runId });
      const finalCheckpoint = await restartedService.getExecutionGraphCheckpoint({ accessScope, runId });
      const secondClaim = await restartedService.claimExecutionGraphResume({
        accessScope,
        checkpointDigest: finalCheckpoint.checkpoint.digest,
        runId,
      });
      assert.equal(secondClaim.claimed, false);
      assert.equal(completed.status, "completed");
      assert.equal(finalCheckpoint.checkpoint.phase, "completed");
      assert.ok(finalCheckpoint.checkpoint.resumeClaim?.claimId);
      assert.deepEqual(await countEffects(modules, tableName, runId), {
        compare_documents: 1,
        risk_review: 1,
      });
      assert.equal(finalCheckpoint.checkpoint.resumeClaim.leaseEpoch, expiredClaim ? 2 : 1);
      assert.equal(completed.events.filter((event) => event.type === "skill_graph_resume_claimed").length,
        expiredClaim ? 2 : 1);
      assert.equal(completed.events.filter((event) => event.type === "auto_recovery_completed").length, 1);
      assert.equal(completed.events.filter((event) => event.type === "manual_recovery_required").length, 0);
      const graphEvent = completed.events.find((event) => event.type === "skill_graph_planned");
      assert.deepEqual(graphEvent?.payload?.nodeRuns.map((node) => [node.nodeId, node.status]), [
        ["compare", "reused"],
        ["risk", "completed"],
      ]);
      // The child's recovery ran the graph on LangGraph: while `risk` ran
      // there, the thread was a new one that took `compare` from the graph
      // checkpoint (risk's own superstep not yet committed). Read inside risk
      // because, since phase 4, the save that settles the graph drops the
      // thread; before, this read the finished run's receipts, risk
      // "completed" included.
      assert.deepEqual(await receiptsSeenBy(modules, tableName, runId, "risk_review"), [
        { "node:compare": "reused" },
      ]);
      assert.deepEqual(await readStoredLangGraphRecord(modules, runId), {
        hasKey: true,
        record: null,
      });
    } finally {
      try {
        if (runCreated) {
          const runsTable = modules.getAgentRunsPostgresTable();
          const eventsTable = modules.getAgentRunEventsPostgresTable();
          if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(runsTable) ||
              !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(eventsTable)) {
            throw new Error("Invalid configured agent-run integration table name.");
          }
          const values = [accessScope.userId, accessScope.workspaceId, runId];
          await modules.queryPostgres(
            `DELETE FROM ${eventsTable} WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
            values
          );
          await modules.queryPostgres(
            `DELETE FROM ${runsTable} WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
            values
          );
        }
        if (effectTableCreated) {
          await modules.queryPostgres(`DROP TABLE ${tableName}`);
        }
      } finally {
        await modules.resetPostgresPool();
      }
    }
  });

  test("PostgreSQL guarded graph survives a separate Node process without replaying a completed write", {
    timeout: 120_000,
  }, () => verifyCrossProcessRecovery(false));

  test("PostgreSQL expired graph claim is replaced across processes without replaying a completed write", {
    timeout: 120_000,
  }, () => verifyCrossProcessRecovery(true));

  // Where the child claims the graph from the still-live original worker:
  // before its first node (the original case), or between its two nodes,
  // once compare's run is durable and before risk starts. The first fenced
  // write the stale worker reaches is a write of the thread: its tombstone
  // before the first node, and its record of compare's superstep between
  // them. (The removed native scheduler was fenced at a node step instead.)
  const CLAIM_POINTS = [
    {
      fencedBy: "LangGraph checkpoint writer does not own the run's running graph.",
      pauseAtNodeRuns: 0,
      title: "before its first write",
    },
    {
      fencedBy: "LangGraph checkpoint writer does not own the run's running graph.",
      pauseAtNodeRuns: 1,
      title: "between its nodes",
    },
  ];

  for (const claimPoint of CLAIM_POINTS) {
    test(`PostgreSQL cross-process claim fences a still-live graph ${claimPoint.title}`, {
      timeout: 120_000,
    }, () => withLangSmithTracingOff(async () => {
      const modules = await loadModules();
      const suffix = randomUUID().replaceAll("-", "");
      const tableName = effectTable(`agent_graph_it_effects_${suffix}`);
      const runId = `graph-postgres-it-${suffix}`;
      const service = newRunService(modules);
      const skills = createSkills(modules, tableName, runId);
      const registry = modules.createSkillRegistry(skills);
      const plan = { mode: modules.SKILL_CHAIN_MODE };
      const checkpointSaved = Promise.withResolvers();
      const releaseOriginal = Promise.withResolvers();
      let effectTableCreated = false;
      let runCreated = false;

      try {
        await service.initialize();
        await createEffectTable(modules, tableName);
        effectTableCreated = true;
        await service.createRun({
          accessScope,
          goal: question,
          input: { docIds, sessionId, userId: accessScope.userId },
          plan: {
            mode: plan.mode,
            selectedSkills: skills.map((skill) => ({
              skillId: skill.id,
              skillVersion: skill.version,
            })),
          },
          runId,
        });
        runCreated = true;
        await service.appendRunEvent({
          accessScope,
          runId,
          type: "execution_planned",
          payload: { planner: { stepIds: ["custom_skills"] } },
        });

        const budgetState = modules.createAgentBudget({ maxCustomSkillCalls: 3 });
        const tracker = modules.createAgentSkillTracker({ budgetState, selectedSkills: [] });
        const originalOutcome = modules.runCustomSkillStage({
          accessScope,
          authorizedCustomSkills: skills,
          authorizedDocIds: docIds,
          budgetState,
          buildSkillTraceDetail: tracker.buildSkillTraceDetail,
          customSkills: skills,
          docIds,
          executeObservedSkill: tracker.executeObservedSkill,
          loadExecutionGraphCheckpoint: () =>
            service.getExecutionGraphCheckpoint({ accessScope, runId }),
          plan,
          plannerAdapter: {
            createExecutionGraph: () => ({ nodes: graphNodes }),
            id: "postgres_graph_integration_planner",
          },
          question,
          ragService: {},
          recordSkillResult: tracker.recordSkillResult,
          recordSkippedSkill: tracker.recordSkippedSkill,
          registry,
          saveExecutionGraphCheckpoint: async (checkpoint) => {
            await service.saveExecutionGraphCheckpoint({ accessScope, checkpoint, runId });
            if (checkpoint.nodeRuns.length === claimPoint.pauseAtNodeRuns) {
              checkpointSaved.resolve();
              await releaseOriginal.promise;
            }
          },
          sessionId,
          stepLifecycle: modules.createAgentRunStepLifecycle({
            accessScope,
            agentRunService: service,
            runId,
          }),
          userId: accessScope.userId,
        }).then(
          () => ({ error: null }),
          (error) => ({ error })
        );

        await checkpointSaved.promise;
        const child = await execFileAsync(process.execPath, [fileURLToPath(import.meta.url)], {
          env: {
            ...process.env,
            AGENT_GRAPH_POSTGRES_RESUME_WORKER: "claim",
            AGENT_GRAPH_POSTGRES_RUN_ID: runId,
          },
          timeout: 90_000,
        });
        assert.match(child.stdout, /GRAPH_POSTGRES_CLAIMED/);

        releaseOriginal.resolve();
        const original = await originalOutcome;
        assert.equal(original.error?.code, "AGENT_GRAPH_EXECUTION_FENCED");
        assert.equal(original.error?.message, claimPoint.fencedBy);
        if (claimPoint.pauseAtNodeRuns === 0) {
          assert.deepEqual(await countEffects(modules, tableName, runId), {});
        } else {
          // compare ran before the claim; risk never started.
          assert.deepEqual(await countEffects(modules, tableName, runId), {
            compare_documents: 1,
          });
        }

        const loaded = await service.getExecutionGraphCheckpoint({ accessScope, runId });
        if (claimPoint.pauseAtNodeRuns === 0) {
          assert.deepEqual(loaded.steps, []);
        } else {
          assert.deepEqual(
            loaded.steps.map(({ id, status }) => `${id}:${status}`),
            ["custom_skill:compare:completed"]
          );
        }
        const resumed = await modules.resumeAgentExecutionGraphRun({
          accessScope,
          agentRunService: newRunService(modules),
          checkpoint: loaded.checkpoint,
          ragService: {
            getDocument: (docId, scope) =>
              docIds.includes(docId) &&
              scope?.userId === accessScope.userId &&
              scope?.workspaceId === accessScope.workspaceId
                ? { docId }
                : null,
          },
          run: await service.getRun({ accessScope, runId }),
          runId,
          skillRegistry: registry,
        });
        assert.equal(resumed.body?.agentRunStatus, "completed");
        assert.deepEqual(await countEffects(modules, tableName, runId), {
          compare_documents: 1,
          risk_review: 1,
        });
        // What the resume ran, on LangGraph, in a thread of its own: its
        // tombstone replaced anything the fenced worker had written, so these
        // receipts say nothing about that worker (the effects and steps above
        // and its error do). Seen by `risk` while it ran in the resume, since
        // the settling save drops the thread (phase 4; before, this read the
        // finished run's receipts).
        assert.deepEqual(await receiptsSeenBy(modules, tableName, runId, "risk_review"), [
          { "node:compare": claimPoint.pauseAtNodeRuns === 0 ? "completed" : "reused" },
        ]);
        assert.deepEqual(await readStoredLangGraphRecord(modules, runId), {
          hasKey: true,
          record: null,
        });
      } finally {
        releaseOriginal.resolve();
        try {
          if (runCreated) {
            const runsTable = modules.getAgentRunsPostgresTable();
            const eventsTable = modules.getAgentRunEventsPostgresTable();
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(runsTable) ||
                !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(eventsTable)) {
              throw new Error("Invalid configured agent-run integration table name.");
            }
            const values = [accessScope.userId, accessScope.workspaceId, runId];
            await modules.queryPostgres(
              `DELETE FROM ${eventsTable} WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
              values
            );
            await modules.queryPostgres(
              `DELETE FROM ${runsTable} WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3`,
              values
            );
          }
          if (effectTableCreated) {
            await modules.queryPostgres(`DROP TABLE ${tableName}`);
          }
        } finally {
          await modules.resetPostgresPool();
        }
      }
    }));
  }

  test("PostgreSQL manual recovery CAS wins over a concurrent graph claim and fences the old worker", {
    timeout: 120_000,
  }, async () => {
    const modules = await loadModules();
    const runId = `graph-postgres-it-${randomUUID().replaceAll("-", "")}`;
    const manual = newBarrierRunService(modules, "manual_recovery_required");
    const claimant = newBarrierRunService(modules, "skill_graph_resume_claimed");

    try {
      const { checkpoint } = await createRaceRun(modules, runId);
      const manualAttempt = manual.service.markManualRecovery({
        accessScope,
        recovery: { reason: "operator_required" },
        runId,
      });
      const claimAttempt = claimant.service.claimExecutionGraphResume({
        accessScope,
        checkpointDigest: checkpoint.digest,
        runId,
      });

      await Promise.all([manual.entered, claimant.entered]);
      manual.release();
      const manualResult = await manualAttempt;
      claimant.release();
      const claimResult = await claimAttempt;

      assert.equal(manualResult.marked, true);
      assert.equal(claimResult.claimed, false);
      const run = await claimant.service.getRun({ accessScope, runId });
      assert.equal(run.status, "waiting_for_user");
      assert.equal(run.result.recovery.mode, "manual");
      assert.equal(run.events.filter((event) => event.type === "manual_recovery_required").length, 1);
      assert.equal(run.events.filter((event) => event.type === "skill_graph_resume_claimed").length, 0);

      const oldWorker = modules.createAgentRunStepLifecycle({
        accessScope,
        agentRunService: claimant.service,
        runId,
      });
      await assert.rejects(
        oldWorker.startGraphStep({
          expectedResumeClaimId: null,
          id: "custom_skill:compare",
          input: { nodeId: "compare", skillId: "compare_documents" },
          label: "compare_documents",
          type: "custom_skill",
        }),
        (error) => error?.status === 409 && error?.code === "AGENT_GRAPH_EXECUTION_FENCED"
      );
      await assert.rejects(
        claimant.service.completeRun({ accessScope, runId }),
        (error) => error?.status === 409 && error?.code === "AGENT_GRAPH_EXECUTION_FENCED"
      );
      assert.deepEqual((await claimant.service.getRun({ accessScope, runId })).steps, []);
    } finally {
      manual.release();
      claimant.release();
      try {
        await deleteIntegrationRun(modules, runId);
      } finally {
        await modules.resetPostgresPool();
      }
    }
  });

  test("PostgreSQL graph claim CAS wins over concurrent manual recovery and permits fenced node settlement", {
    timeout: 120_000,
  }, async () => {
    const modules = await loadModules();
    const runId = `graph-postgres-it-${randomUUID().replaceAll("-", "")}`;
    const manual = newBarrierRunService(modules, "manual_recovery_required");
    const claimant = newBarrierRunService(modules, "skill_graph_resume_claimed");

    try {
      const { checkpoint } = await createRaceRun(modules, runId);
      const manualAttempt = manual.service.markManualRecovery({
        accessScope,
        recovery: { reason: "operator_required" },
        runId,
      });
      const claimAttempt = claimant.service.claimExecutionGraphResume({
        accessScope,
        checkpointDigest: checkpoint.digest,
        runId,
      });

      await Promise.all([manual.entered, claimant.entered]);
      claimant.release();
      const claimResult = await claimAttempt;
      manual.release();
      const manualResult = await manualAttempt;

      assert.equal(claimResult.claimed, true);
      assert.equal(manualResult.marked, false);
      const claimedRun = await manual.service.getRun({ accessScope, runId });
      assert.equal(claimedRun.status, "running");
      assert.equal(claimedRun.result.recovery, undefined);
      assert.equal(claimedRun.events.filter((event) => event.type === "skill_graph_resume_claimed").length, 1);
      assert.equal(claimedRun.events.filter((event) => event.type === "manual_recovery_required").length, 0);

      const worker = modules.createAgentRunStepLifecycle({
        accessScope,
        agentRunService: claimant.service,
        runId,
      });
      const id = "custom_skill:compare";
      await worker.startGraphStep({
        expectedResumeClaimId: claimResult.checkpoint.resumeClaim.claimId,
        id,
        input: { nodeId: "compare", skillId: "compare_documents" },
        label: "compare_documents",
        type: "custom_skill",
      });
      await worker.completeGraphStep({
        expectedResumeClaimId: claimResult.checkpoint.resumeClaim.claimId,
        id,
        output: { abstained: false, citations: [], text: "comparison" },
      });
      const settledRun = await manual.service.getRun({ accessScope, runId });
      assert.equal(settledRun.steps.find((step) => step.id === id)?.status, "completed");
      assert.equal(settledRun.events.filter((event) => event.type === "step_completed").length, 1);
      assert.equal(settledRun.events.filter((event) => event.type === "manual_recovery_required").length, 0);
    } finally {
      manual.release();
      claimant.release();
      try {
        await deleteIntegrationRun(modules, runId);
      } finally {
        await modules.resetPostgresPool();
      }
    }
  });

  test("PostgreSQL manual recovery CAS fences a concurrent in-flight graph node settlement", {
    timeout: 120_000,
  }, async () => {
    const modules = await loadModules();
    const runId = `graph-postgres-it-${randomUUID().replaceAll("-", "")}`;
    const manual = newBarrierRunService(modules, "manual_recovery_required");
    const worker = newBarrierRunService(modules, "step_completed");

    try {
      await createRaceRun(modules, runId);
      const lifecycle = modules.createAgentRunStepLifecycle({
        accessScope,
        agentRunService: worker.service,
        runId,
      });
      const id = "custom_skill:compare";
      await lifecycle.startGraphStep({
        expectedResumeClaimId: null,
        id,
        input: { nodeId: "compare", skillId: "compare_documents" },
        label: "compare_documents",
        type: "custom_skill",
      });

      const manualAttempt = manual.service.markManualRecovery({
        accessScope,
        recovery: { reason: "operator_required" },
        runId,
      });
      const settlementAttempt = lifecycle.completeGraphStep({
        expectedResumeClaimId: null,
        id,
        output: { abstained: false, citations: [], text: "comparison" },
      });
      await Promise.all([manual.entered, worker.entered]);
      manual.release();
      assert.equal((await manualAttempt).marked, true);
      worker.release();
      await assert.rejects(
        settlementAttempt,
        (error) => error?.status === 409 && error?.code === "AGENT_GRAPH_EXECUTION_FENCED"
      );

      const run = await manual.service.getRun({ accessScope, runId });
      assert.equal(run.status, "waiting_for_user");
      assert.equal(run.steps.find((step) => step.id === id)?.status, "running");
      assert.equal(run.events.filter((event) => event.type === "manual_recovery_required").length, 1);
      assert.equal(run.events.filter((event) => event.type === "step_completed").length, 0);
    } finally {
      manual.release();
      worker.release();
      try {
        await deleteIntegrationRun(modules, runId);
      } finally {
        await modules.resetPostgresPool();
      }
    }
  });

  test("PostgreSQL run writes return the stored projection, and a stale run cursor still loses the CAS", {
    timeout: 120_000,
  }, async () => {
    const modules = await loadModules();
    const { createAgentRunCursor } = await import("../rag/agent-runs.js");
    const { runWithDatabaseTenant } = await import("../rag/postgres-tenant.js");
    const runId = `graph-postgres-it-${randomUUID().replaceAll("-", "")}`;
    const statements = [];
    // The production store and query path, with every statement classified.
    const service = modules.createAgentRunService({
      agentRunStore: modules.createPostgresAgentRunStore({
        query: (queryText, values, options) => {
          statements.push(
            /WITH (inserted|updated|touched)_run AS/.test(queryText)
              ? "write"
              : /^\s*SELECT[\s\S]*FROM \w+\s+WHERE user_id = \$1/.test(queryText)
                ? "read"
                : "other"
          );
          return modules.queryPostgres(queryText, values, options);
        },
      }),
    });
    const other = newRunService(modules);

    try {
      await service.initialize();
      // Under the request's tenant, as /chat runs it with row-level security.
      await runWithDatabaseTenant(accessScope, async () => {
        const runCursor = createAgentRunCursor();
        statements.length = 0;
        const created = await service.createRun({
          accessScope,
          goal: question,
          input: { docIds, sessionId, userId: accessScope.userId },
          runCursor,
          runId,
        });
        await service.appendRunEvent({ accessScope, runId, type: "run_prepared" });
        const started = await service.recordRunStep({
          accessScope,
          eventType: "step_started",
          input: { question },
          label: "Document RAG",
          runCursor,
          runId,
          status: "running",
          stepId: "document_rag:primary",
          type: "document_rag",
        });
        const completedStep = await service.recordRunStep({
          accessScope,
          output: { text: "answer" },
          runCursor,
          runId,
          status: "completed",
          stepId: "document_rag:primary",
        });

        assert.deepEqual(statements, ["write", "write", "write", "write"]);
        assert.deepEqual(created.events.map(({ type }) => type), ["run_created"]);
        assert.deepEqual(started.events.map(({ type }) => type), [
          "run_created",
          "run_prepared",
          "step_started",
        ]);
        // The event list a write returns is exactly what a read returns:
        // same ids (int8 as text), payloads, timestamps and order.
        assert.deepEqual(completedStep, await service.getRun({ accessScope, runId }));
        assert.equal(typeof completedStep.events[0].eventId, "string");

        // A second writer moves the run on; this cursor is now one revision
        // behind. Its write must lose the CAS, re-read, and keep both changes.
        await other.recordRunStep({
          accessScope,
          eventType: "step_started",
          label: "Other writer",
          runId,
          status: "running",
          stepId: "other-writer",
          type: "capability_call",
        });
        await other.recordRunStep({
          accessScope,
          runId,
          status: "completed",
          stepId: "other-writer",
        });
        const completed = await service.completeRun({
          accessScope,
          result: { answer: "done" },
          runCursor,
          runId,
          steps: completedStep.steps,
        });
        const stored = await service.getRun({ accessScope, runId });

        assert.deepEqual(completed, stored);
        assert.equal(stored.status, "completed");
        assert.deepEqual(
          stored.steps.map(({ id, status }) => [id, status]),
          [
            ["document_rag:primary", "completed"],
            ["other-writer", "completed"],
          ]
        );
        assert.equal(
          stored.events.filter(({ type }) => type === "run_completed").length,
          1
        );
      });
    } finally {
      try {
        await deleteIntegrationRun(modules, runId);
      } finally {
        await modules.resetPostgresPool();
      }
    }
  });

  // READ COMMITTED takes a statement's snapshot when it starts. An appendEvent
  // locks the run row without bumping the revision, so a CAS that starts
  // while it is open waits for the lock, passes its revision re-check, and
  // would return an event list read before that append committed. The CAS
  // locks the run row first, in the same round trip, so its list includes it.
  test("a run write that waits for a concurrent append's row lock returns that append in its event list", {
    timeout: 120_000,
  }, async () => {
    const modules = await loadModules();
    const { createAgentRunCursor } = await import("../rag/agent-runs.js");
    const { runWithDatabaseTenant } = await import("../rag/postgres-tenant.js");
    const { default: pg } = await import("pg");
    const runsTable = modules.getAgentRunsPostgresTable();
    const eventsTable = modules.getAgentRunEventsPostgresTable();
    const service = newRunService(modules);

    try {
      await service.initialize?.();

      for (const path of ["tenant", "owner"]) {
        const runId = `graph-postgres-it-${randomUUID().replaceAll("-", "")}`;
        const inScope = (callback) =>
          path === "tenant" ? runWithDatabaseTenant(accessScope, callback) : callback();
        const runCursor = createAgentRunCursor();
        // Worker B: appendEvent's statement in a transaction held open.
        const appender = new pg.Client({ connectionString: databaseUrl });

        await appender.connect();

        try {
          await inScope(() =>
            service.createRun({ accessScope, goal: question, runCursor, runId })
          );

          const { rows: [{ pid: appenderPid }] } = await appender.query(
            "SELECT pg_backend_pid() AS pid"
          );

          await appender.query("BEGIN");
          await appender.query(
            `WITH touched_run AS (
               UPDATE ${runsTable}
               SET updated_at = GREATEST(updated_at, clock_timestamp())
               WHERE user_id = $1 AND workspace_id = $2 AND run_id = $3
               RETURNING run_id
             )
             INSERT INTO ${eventsTable} (user_id, workspace_id, run_id, event_type, event_payload)
             SELECT $1, $2, $3, 'concurrent_append', '{}'::jsonb FROM touched_run`,
            [accessScope.userId, accessScope.workspaceId, runId]
          );

          // Worker A: a cursor CAS on the same run, started while B is open.
          const write = inScope(() =>
            service.recordRunStep({
              accessScope,
              eventType: "step_started",
              label: "Document RAG",
              runCursor,
              runId,
              status: "running",
              stepId: "document_rag:primary",
              type: "document_rag",
            })
          );

          let waiting = 0;

          for (let attempt = 0; attempt < 2000 && waiting === 0; attempt += 1) {
            const { rows: [row] } = await modules.queryPostgres(
              `SELECT count(*)::int AS waiting FROM pg_stat_activity
               WHERE $1::int = ANY(pg_blocking_pids(pid))`,
              [appenderPid]
            );

            waiting = row.waiting;

            if (waiting === 0) {
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
          }

          assert.equal(waiting, 1, `${path}: the run write waits for the open append`);
          await appender.query("COMMIT");

          const started = await write;
          const stored = await inScope(() => service.getRun({ accessScope, runId }));

          assert.deepEqual(
            started.events.map(({ type }) => type),
            ["run_created", "concurrent_append", "step_started"],
            `${path}: the returned list holds the append that committed first`
          );
          assert.deepEqual(started, stored);
        } finally {
          await appender.end();
          await deleteIntegrationRun(modules, runId);
        }
      }
    } finally {
      await modules.resetPostgresPool();
    }
  });
}

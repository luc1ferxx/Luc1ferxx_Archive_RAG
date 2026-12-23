import test from "node:test";
import assert from "node:assert/strict";
import {
  createAgentRunRecoveryService,
  explainInterruptedRun,
} from "../rag/agent-run-recovery.js";
import {
  STEP_REPLAY_SAFETY_REASON_CODES,
} from "../rag/agent-run-step-replay-safety.js";
import {
  AGENT_RUN_STEP_STATUSES,
} from "../rag/agent-run-steps.js";
import {
  AGENT_RUN_STATUSES,
  createAgentRunService,
  createInMemoryAgentRunStore,
} from "../rag/agent-runs.js";
import { SKILL_EFFECTS } from "../rag/skills/skill-contract.js";
import { createAgentBudget } from "../rag/agent-budget.js";
import {
  buildExecutionGraphCheckpointOwner,
  createExecutionGraphCheckpoint,
  updateExecutionGraphCheckpoint,
} from "../rag/agent-execution-graph-checkpoint.js";
import { createExecutionGraph } from "../rag/agent-execution-graph.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
};

test("agent run recovery marks startup running runs for manual recovery", async () => {
  const accessScope = {
    userId: "alice",
    workspaceId: "workspace-a",
  };
  const agentRunService = createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore({
      now: () => "2026-06-18T00:00:00.000Z",
    }),
  });
  const recordedRecoveryEvents = [];
  const recoveryService = createAgentRunRecoveryService({
    agentRunService,
    now: () => "2026-06-18T00:01:00.000Z",
    recordRecoveryTrace: async (event) => recordedRecoveryEvents.push(event),
  });

  await agentRunService.createRun({
    accessScope,
    goal: "Recover this run",
    runId: "run-recoverable",
  });
  await agentRunService.createRun({
    accessScope,
    goal: "Completed run",
    runId: "run-completed",
  });
  await agentRunService.completeRun({
    accessScope,
    runId: "run-completed",
  });

  const result = await recoveryService.recoverOnStartup();

  assert.equal(result.mode, "manual");
  assert.equal(result.recoveredCount, 1);
  assert.equal(result.skippedCount, 0);
  assert.equal(result.runs[0].runId, "run-recoverable");
  assert.equal(result.runs[0].status, AGENT_RUN_STATUSES.waitingForUser);
  assert.deepEqual(
    {
      autoReplayAttemptCount: recordedRecoveryEvents[0].autoReplayAttemptCount,
      eventType: recordedRecoveryEvents[0].eventType,
      manualRecoveryCount: recordedRecoveryEvents[0].manualRecoveryCount,
      recoverableRunCount: recordedRecoveryEvents[0].recoverableRunCount,
      traceType: recordedRecoveryEvents[0].traceType,
    },
    {
      autoReplayAttemptCount: 0,
      eventType: "startup_recovery_completed",
      manualRecoveryCount: 1,
      recoverableRunCount: 1,
      traceType: "agent_run_recovery",
    }
  );

  const recoveredRun = await agentRunService.getRun({
    accessScope,
    runId: "run-recoverable",
  });

  assert.equal(recoveredRun.status, AGENT_RUN_STATUSES.waitingForUser);
  assert.deepEqual(recoveredRun.result.recovery, {
    mode: "manual",
    originalStatus: AGENT_RUN_STATUSES.running,
    reason: "server_startup_recovery",
    recoveredAt: "2026-06-18T00:01:00.000Z",
  });
  assert.ok(
    recoveredRun.events.some(
      (event) => event.type === "manual_recovery_required"
    )
  );

  const secondResult = await recoveryService.recoverOnStartup();

  assert.equal(secondResult.recoveredCount, 0);
  assert.equal(secondResult.skippedCount, 1);
});

test("agent run recovery leaves a memory-writing document step for manual recovery", async () => {
  const accessScope = {
    userId: "alice",
    workspaceId: "workspace-a",
  };
  const agentRunService = createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore({
      now: () => "2026-06-18T00:00:00.000Z",
    }),
  });
  // Startup recovery holds no step executor: it has nothing to run a step
  // with, so the document step cannot be replayed from here.
  const recoveryService = createAgentRunRecoveryService({
    agentRunService,
    now: () => "2026-06-18T00:01:00.000Z",
  });

  await agentRunService.createRun({
    accessScope,
    goal: "Recover document step",
    input: {
      docIds: ["doc-1"],
    },
    runId: "run-auto-document",
  });
  await agentRunService.updateRun({
    accessScope,
    runId: "run-auto-document",
    patch: {
      steps: [
        {
          id: "document-step",
          input: {
            docIds: ["doc-1"],
            question: "What changed?",
          },
          kind: "tool_call",
          status: AGENT_RUN_STEP_STATUSES.pending,
          type: "document_rag",
        },
      ],
    },
  });

  const result = await recoveryService.recoverOnStartup({
    mode: "auto",
  });
  const recoveredRun = await agentRunService.getRun({
    accessScope,
    runId: "run-auto-document",
  });

  assert.equal(result.mode, "auto");
  assert.equal(result.autoRecoveredCount, 0);
  assert.equal(result.manualRecoveredCount, 1);
  assert.equal(result.recoveredCount, 1);
  assert.equal(recoveredRun.status, AGENT_RUN_STATUSES.waitingForUser);
  assert.equal(recoveredRun.result.recovery.mode, "manual");
  assert.equal(recoveredRun.result.recovery.reason, "non_idempotent");
  assert.equal(
    recoveredRun.steps[0].status,
    AGENT_RUN_STEP_STATUSES.pending
  );
  assert.deepEqual(
    recoveredRun.events.map((event) => event.type),
    [
      "run_created",
      "manual_recovery_required",
    ]
  );
});

test("agent run recovery falls back to manual when auto finds an approval gate", async () => {
  const accessScope = {
    userId: "alice",
    workspaceId: "workspace-a",
  };
  const agentRunService = createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore(),
  });
  const recoveryService = createAgentRunRecoveryService({
    agentRunService,
    now: () => "2026-06-18T00:01:00.000Z",
  });

  await agentRunService.createRun({
    accessScope,
    goal: "Approve web search",
    runId: "run-approval",
    status: AGENT_RUN_STATUSES.waitingForUser,
  });
  await agentRunService.updateRun({
    accessScope,
    runId: "run-approval",
    patch: {
      approvalGates: [
        {
          capabilityId: "web.search",
          id: "gate-web",
          status: "pending",
        },
      ],
      steps: [
        {
          approvalGateId: "gate-web",
          id: "approval-step",
          kind: "approval_gate",
          status: AGENT_RUN_STEP_STATUSES.paused,
          type: "capability_approval_gate",
        },
      ],
    },
  });

  const result = await recoveryService.recoverOnStartup({
    mode: "auto",
  });
  const recoveredRun = await agentRunService.getRun({
    accessScope,
    runId: "run-approval",
  });

  assert.equal(result.autoRecoveredCount, 0);
  assert.equal(result.manualRecoveredCount, 1);
  assert.equal(recoveredRun.status, AGENT_RUN_STATUSES.waitingForUser);
  assert.deepEqual(recoveredRun.result.recovery, {
    mode: "manual",
    originalStatus: AGENT_RUN_STATUSES.waitingForUser,
    reason: "pending_approval_gate",
    recoveredAt: "2026-06-18T00:01:00.000Z",
    requestedMode: "auto",
  });
  assert.ok(
    recoveredRun.events.some(
      (event) => event.type === "manual_recovery_required"
    )
  );
});

test("agent run recovery can be disabled on startup", async () => {
  const accessScope = {
    userId: "alice",
    workspaceId: "workspace-a",
  };
  const agentRunService = createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore(),
  });
  const recoveryService = createAgentRunRecoveryService({
    agentRunService,
  });

  await agentRunService.createRun({
    accessScope,
    goal: "Leave this run untouched",
    runId: "run-off",
  });

  const result = await recoveryService.recoverOnStartup({
    mode: "off",
  });
  const run = await agentRunService.getRun({
    accessScope,
    runId: "run-off",
  });

  assert.equal(result.mode, "off");
  assert.equal(result.recoveredCount, 0);
  assert.equal(run.status, AGENT_RUN_STATUSES.running);
  assert.equal(run.result.recovery, undefined);
});

// ---------------------------------------------------------------------------
// Scenario F -- a graph node's step is never replayed on its own
// ---------------------------------------------------------------------------

/**
 * A graph node is persisted as a `custom_skill` step. Startup used to pick one
 * such step and re-run it on its own when its Skill declared no side effect.
 * Since ADR 0001 phase 9 nothing does: the only automatic continuation is the
 * whole-graph resume, and what is left here only explains, for the operator,
 * why a run without a graph to continue was handed over.
 */
const nodeStep = ({ effects, nodeId, skillId }) => ({
  id: `custom_skill:${nodeId}`,
  input: {
    docIds: ["doc-1"],
    effects,
    nodeId,
    question: "Which obligations changed?",
    skillId,
  },
  status: AGENT_RUN_STEP_STATUSES.running,
  type: "custom_skill",
});

test("startup explains an interrupted run and never picks a step to replay", () => {
  const writing = explainInterruptedRun({
    run: {
      steps: [
        nodeStep({
          effects: SKILL_EFFECTS.workspaceWrite,
          nodeId: "publish",
          skillId: "publish_report",
        }),
      ],
    },
  });

  assert.deepEqual(Object.keys(writing).sort(), ["reason", "safety"]);
  assert.equal(writing.reason, STEP_REPLAY_SAFETY_REASON_CODES.graphNodeStep);
  assert.deepEqual(writing.safety.reasonCodes, [
    STEP_REPLAY_SAFETY_REASON_CODES.graphNodeStep,
    STEP_REPLAY_SAFETY_REASON_CODES.externalWrite,
  ]);

  // A read-only node next to it changes nothing: before phase 9 it was picked
  // ("safe_step_ready") and replayed on its own.
  const mixed = explainInterruptedRun({
    run: {
      steps: [
        nodeStep({
          effects: SKILL_EFFECTS.externalWrite,
          nodeId: "publish",
          skillId: "publish_report",
        }),
        nodeStep({
          effects: SKILL_EFFECTS.readOnly,
          nodeId: "risk_a",
          skillId: "risk_review",
        }),
      ],
    },
  });
  const readOnly = explainInterruptedRun({
    run: {
      steps: [
        nodeStep({
          effects: SKILL_EFFECTS.readOnly,
          nodeId: "risk_a",
          skillId: "risk_review",
        }),
      ],
    },
  });

  assert.equal(mixed.reason, STEP_REPLAY_SAFETY_REASON_CODES.graphNodeStep);
  assert.equal(mixed.safety.stepId, "custom_skill:publish");
  assert.equal(readOnly.reason, STEP_REPLAY_SAFETY_REASON_CODES.graphNodeStep);
  assert.deepEqual(readOnly.safety.reasonCodes, [
    STEP_REPLAY_SAFETY_REASON_CODES.graphNodeStep,
  ]);

  // A pending approval gate is the reason before any step is looked at, and a
  // run with nothing in flight has no step to name.
  assert.deepEqual(
    explainInterruptedRun({
      run: {
        approvalGates: [{ id: "gate-1", status: "pending" }],
        steps: [nodeStep({ effects: SKILL_EFFECTS.readOnly, nodeId: "a", skillId: "s" })],
      },
    }),
    { reason: "pending_approval_gate", safety: null }
  );
  assert.deepEqual(explainInterruptedRun({ run: { steps: [] } }), {
    reason: "no_safe_recoverable_step",
    safety: null,
  });
});

const createGraphRecoveryFixture = async ({
  agentRunStore = createInMemoryAgentRunStore(),
  outerStepIds = ["custom_skills"],
} = {}) => {
  const accessScope = { userId: "alice", workspaceId: "workspace-a" };
  const agentRunService = createAgentRunService({
    agentRunStore,
  });
  const runId = `graph-${outerStepIds.join("-")}`;
  const goal = "Compare these documents.";
  const docIds = ["doc-1", "doc-2"];
  await agentRunService.createRun({
    accessScope,
    goal,
    input: { docIds, sessionId: "session-1", userId: "alice" },
    runId,
  });
  await agentRunService.appendRunEvent({
    accessScope,
    runId,
    type: "execution_planned",
    payload: { planner: { stepIds: outerStepIds } },
  });
  const checkpoint = createExecutionGraphCheckpoint({
    graph: createExecutionGraph({
      nodes: [{
        dependsOn: [],
        failurePolicy: "continue",
        inputBindings: {
          docIds: { source: "request", field: "docIds" },
          question: { source: "request", field: "question" },
        },
        nodeId: "compare",
        skillId: "compare_documents",
      }],
    }),
    owner: buildExecutionGraphCheckpointOwner({
      accessScope,
      budgetState: createAgentBudget(),
      docIds,
      question: goal,
      selectedSkills: [{ id: "compare_documents", version: "1.0.0" }],
      sessionId: "session-1",
      userId: "alice",
    }),
  });
  await agentRunService.saveExecutionGraphCheckpoint({
    accessScope,
    checkpoint,
    runId,
  });

  return { accessScope, agentRunService, checkpoint, runId };
};

test("startup auto recovery never replays a graph node as an isolated step", async () => {
  const fixture = await createGraphRecoveryFixture();
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
  });

  const outcome = await recovery.recoverOnStartup({ mode: "auto" });
  const run = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  assert.equal(outcome.autoRecoveredCount, 0);
  assert.equal(outcome.manualRecoveredCount, 1);
  assert.equal(run.status, AGENT_RUN_STATUSES.waitingForUser);
  assert.equal(run.result.recovery.reason, "graph_resume_executor_unavailable");
  assert.deepEqual(
    run.events.map((event) => event.type).filter((type) => type.startsWith("step_")),
    []
  );
  assert.equal(run.result.__skillGraphCheckpoint, undefined);
});

for (const effects of [SKILL_EFFECTS.readOnly, SKILL_EFFECTS.workspaceWrite]) {
  test(`an in-flight ${effects} graph node requires manual startup recovery`, async () => {
    const fixture = await createGraphRecoveryFixture();
    await fixture.agentRunService.recordRunStep({
      accessScope: fixture.accessScope,
      graphResumeClaimId: null,
      input: {
        docIds: ["doc-1", "doc-2"],
        effects,
        nodeId: "compare",
        question: "Compare these documents.",
        skillId: "compare_documents",
        skillVersion: "1.0.0",
      },
      runId: fixture.runId,
      status: "running",
      stepId: "custom_skill:compare",
      type: "custom_skill",
    });
    let graphResumes = 0;
    const recovery = createAgentRunRecoveryService({
      agentRunService: fixture.agentRunService,
      recordRecoveryTrace: async () => {},
      resumeExecutionGraph: async () => { graphResumes += 1; },
    });

    const outcome = await recovery.recoverOnStartup({ mode: "auto" });
    const run = await fixture.agentRunService.getRun({
      accessScope: fixture.accessScope,
      runId: fixture.runId,
    });
    assert.equal(outcome.autoRecoveredCount, 0);
    assert.equal(outcome.manualRecoveredCount, 1);
    assert.equal(graphResumes, 0);
    assert.equal(run.result.recovery.reason, "unknown_in_flight_node");
    assert.equal(run.status, AGENT_RUN_STATUSES.waitingForUser);
    assert.equal(
      run.events.filter((event) => event.type === "manual_recovery_required").length,
      1
    );
    const stored = await fixture.agentRunService.getExecutionGraphCheckpoint({
      accessScope: fixture.accessScope,
      runId: fixture.runId,
    });
    assert.deepEqual(
      await fixture.agentRunService.claimExecutionGraphResume({
        accessScope: fixture.accessScope,
        checkpointDigest: stored.checkpoint.digest,
        runId: fixture.runId,
      }),
      { checkpoint: null, claimed: false }
    );
    await assert.rejects(
      fixture.agentRunService.saveExecutionGraphCheckpoint({
        accessScope: fixture.accessScope,
        checkpoint: updateExecutionGraphCheckpoint(stored.checkpoint, {}),
        runId: fixture.runId,
      }),
      (error) => error.code === "AGENT_GRAPH_EXECUTION_FENCED"
    );
    await assert.rejects(
      fixture.agentRunService.completeRun({
        accessScope: fixture.accessScope,
        runId: fixture.runId,
      }),
      (error) => error.code === "AGENT_GRAPH_EXECUTION_FENCED"
    );
  });
}

test("graph-only callback cannot run when earlier outer stages were planned", async () => {
  const fixture = await createGraphRecoveryFixture({
    outerStepIds: ["document_rag", "custom_skills"],
  });
  let graphResumes = 0;
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
    resumeExecutionGraph: async () => { graphResumes += 1; },
  });

  await recovery.recoverOnStartup({ mode: "auto" });
  const run = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  assert.equal(graphResumes, 0);
  assert.equal(run.result.recovery.reason, "graph_outer_plan_not_resumable");
});

for (const phase of ["completed", "partial"]) {
  test(`startup treats a ${phase} graph checkpoint before run finalization as manual recovery`, async () => {
    const fixture = await createGraphRecoveryFixture();
    const terminalCheckpoint = updateExecutionGraphCheckpoint(fixture.checkpoint, { phase });
    await fixture.agentRunService.saveExecutionGraphCheckpoint({
      accessScope: fixture.accessScope,
      checkpoint: terminalCheckpoint,
      runId: fixture.runId,
    });
    const directClaim = await fixture.agentRunService.claimExecutionGraphResume({
      accessScope: fixture.accessScope,
      checkpointDigest: terminalCheckpoint.digest,
      runId: fixture.runId,
    });
    assert.equal(directClaim.claimed, false);
    let resumes = 0;
    const recovery = createAgentRunRecoveryService({
      agentRunService: fixture.agentRunService,
      recordRecoveryTrace: async () => {},
      resumeExecutionGraph: async () => { resumes += 1; },
    });

    const outcome = await recovery.recoverOnStartup({ mode: "auto" });
    const run = await fixture.agentRunService.getRun({
      accessScope: fixture.accessScope,
      runId: fixture.runId,
    });
    assert.equal(outcome.autoRecoveredCount, 0);
    assert.equal(outcome.manualRecoveredCount, 1);
    assert.equal(resumes, 0);
    assert.equal(run.result.recovery.reason, "graph_finalization_requires_recovery");
  });
}

test("graph-only startup callback receives the stored graph without replanning", async () => {
  const fixture = await createGraphRecoveryFixture();
  const received = [];
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
    resumeExecutionGraph: async ({ accessScope, checkpoint, runId }) => {
      received.push({ checkpoint, runId });
      await fixture.agentRunService.completeRun({
        accessScope,
        graphResumeClaimId: checkpoint.resumeClaim.claimId,
        runId,
      });
    },
  });

  const outcome = await recovery.recoverOnStartup({ mode: "auto" });
  assert.equal(outcome.autoRecoveredCount, 1);
  assert.equal(outcome.manualRecoveredCount, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].runId, fixture.runId);
  assert.deepEqual(received[0].checkpoint.graph, fixture.checkpoint.graph);
});

// A resume that fails under its claim is handed to an operator under that
// same claim: the run store marks a claimed run only for the caller that
// names the claim, and without the mark the run would stay `running`, claimed
// and unlisted for good. (Until ADR 0001 phase 10 this was pinned only in the
// suites of the removed v3 unified graph.)
test("a graph resume that fails is handed to an operator under its claim", async () => {
  const fixture = await createGraphRecoveryFixture();
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
    resumeExecutionGraph: async () => {
      const error = new Error("The Skill catalog changed since the graph was stored.");
      error.status = 409;
      throw error;
    },
  });

  const outcome = await recovery.recoverOnStartup({ mode: "auto" });
  const run = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  const loaded = await fixture.agentRunService.getExecutionGraphCheckpoint({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  const eventsOfType = (type) => run.events.filter((event) => event.type === type);

  assert.deepEqual(
    {
      autoRecoveredCount: outcome.autoRecoveredCount,
      failedCount: outcome.failedCount,
      manualRecoveredCount: outcome.manualRecoveredCount,
      skippedCount: outcome.skippedCount,
    },
    { autoRecoveredCount: 0, failedCount: 1, manualRecoveredCount: 1, skippedCount: 0 }
  );
  assert.deepEqual(
    eventsOfType("auto_recovery_failed").map((event) => event.payload),
    [{
      error: "The Skill catalog changed since the graph was stored.",
      status: 409,
      type: "execution_graph",
    }]
  );
  assert.equal(eventsOfType("auto_recovery_completed").length, 0);
  // Listed for an operator, the claim still on the checkpoint.
  assert.equal(run.status, AGENT_RUN_STATUSES.waitingForUser);
  assert.equal(run.result.recovery.mode, "manual");
  assert.equal(run.result.recovery.reason, "graph_resume_failed");
  assert.equal(eventsOfType("manual_recovery_required").length, 1);
  assert.equal(typeof loaded.checkpoint.resumeClaim?.claimId, "string");

  // The next startup leaves it alone.
  const again = await recovery.recoverOnStartup({ mode: "auto" });

  assert.equal(again.autoRecoveredCount + again.failedCount + again.manualRecoveredCount, 0);
});

// A resume that returns without settling the run is a failed resume too.
test("a graph resume that settles nothing is handed to an operator", async () => {
  const fixture = await createGraphRecoveryFixture();
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
    resumeExecutionGraph: async () => {},
  });

  const outcome = await recovery.recoverOnStartup({ mode: "auto" });
  const run = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });

  assert.equal(outcome.failedCount, 1);
  assert.equal(outcome.manualRecoveredCount, 1);
  assert.deepEqual(
    run.events.filter((event) => event.type === "auto_recovery_failed").map((event) => event.payload),
    // The run's events are public: the reason ("Graph resume did not settle
    // the agent run.") goes to the server log only (lib/error-text.js).
    [{ error: "Graph auto recovery failed.", status: 500, type: "execution_graph" }]
  );
  assert.equal(run.result.recovery.reason, "graph_resume_failed");
});

test("an existing graph claim cannot be claimed or executed again", async () => {
  const fixture = await createGraphRecoveryFixture();
  const firstClaim = await fixture.agentRunService.claimExecutionGraphResume({
    accessScope: fixture.accessScope,
    checkpointDigest: fixture.checkpoint.digest,
    runId: fixture.runId,
  });
  assert.equal(firstClaim.claimed, true);

  let graphResumes = 0;
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
    resumeExecutionGraph: async () => { graphResumes += 1; },
  });
  const outcome = await recovery.recoverOnStartup({ mode: "auto" });
  const run = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });

  assert.equal(graphResumes, 0);
  assert.equal(outcome.autoRecoveredCount, 0);
  assert.equal(outcome.manualRecoveredCount, 0);
  assert.equal(outcome.skippedCount, 1);
  assert.equal(run.status, AGENT_RUN_STATUSES.running);
  assert.equal(run.result.recovery, undefined);
  assert.equal(
    run.events.filter((event) => event.type === "skill_graph_resume_claimed").length,
    1
  );
});

test("manual startup recovery cannot overwrite a graph owned by a resumed worker", async () => {
  const fixture = await createGraphRecoveryFixture();
  const claim = await fixture.agentRunService.claimExecutionGraphResume({
    accessScope: fixture.accessScope,
    checkpointDigest: fixture.checkpoint.digest,
    runId: fixture.runId,
  });
  assert.equal(claim.claimed, true);
  const before = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
  });

  const outcome = await recovery.recoverOnStartup({ mode: "manual" });
  const after = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });

  assert.equal(outcome.manualRecoveredCount, 0);
  assert.equal(outcome.skippedCount, 1);
  assert.equal(after.status, AGENT_RUN_STATUSES.running);
  assert.equal(after.revision, before.revision);
  assert.equal(after.result.recovery, undefined);
  assert.deepEqual(after.events, before.events);
});

test("a graph resume claim racing a manual recovery CAS wins without a manual marker", async () => {
  let time = 0;
  const baseStore = createInMemoryAgentRunStore({ leaseClock: () => time });
  const atManualCommit = deferred();
  const releaseManualCommit = deferred();
  const agentRunStore = {
    ...baseStore,
    async updateWithEvent(args) {
      if (args.event?.type === "manual_recovery_required") {
        atManualCommit.resolve();
        await releaseManualCommit.promise;
      }

      return baseStore.updateWithEvent(args);
    },
  };
  const fixture = await createGraphRecoveryFixture({ agentRunStore });
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
  });
  const manualRecovery = recovery.recoverOnStartup({ mode: "manual" });
  await atManualCommit.promise;

  try {
    // The first worker stalls past its lease, so another one gets the run.
    time += 31_000;
    const target = { accessScope: fixture.accessScope, runId: fixture.runId };
    const claim = await fixture.agentRunService.withRunLease(target, () =>
      fixture.agentRunService.claimExecutionGraphResume({
        ...target,
        checkpointDigest: fixture.checkpoint.digest,
      })
    );
    assert.equal(claim.claimed, true);
  } finally {
    releaseManualCommit.resolve();
  }

  const outcome = await manualRecovery;
  const run = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  assert.equal(outcome.manualRecoveredCount, 0);
  assert.equal(outcome.skippedCount, 1);
  assert.equal(run.status, AGENT_RUN_STATUSES.running);
  assert.equal(run.result.recovery, undefined);
  assert.equal(run.events.some((event) => event.type === "manual_recovery_required"), false);
});

test("a second startup worker does not mark an actively resuming graph manual", async () => {
  const fixture = await createGraphRecoveryFixture();
  let signalStarted;
  let releaseFirst;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const finishFirst = new Promise((resolve) => { releaseFirst = resolve; });
  const recovery = createAgentRunRecoveryService({
    agentRunService: fixture.agentRunService,
    recordRecoveryTrace: async () => {},
    resumeExecutionGraph: async ({ accessScope, checkpoint, runId }) => {
      signalStarted();
      await finishFirst;
      await fixture.agentRunService.completeRun({
        accessScope,
        graphResumeClaimId: checkpoint.resumeClaim.claimId,
        runId,
      });
    },
  });

  const firstRecovery = recovery.recoverOnStartup({ mode: "auto" });
  await started;
  const secondOutcome = await recovery.recoverOnStartup({ mode: "auto" });
  const whileRunning = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });

  assert.equal(secondOutcome.skippedCount, 1);
  assert.equal(secondOutcome.manualRecoveredCount, 0);
  assert.equal(whileRunning.status, AGENT_RUN_STATUSES.running);
  assert.equal(
    whileRunning.events.some((event) => event.type === "manual_recovery_required"),
    false
  );

  releaseFirst();
  const firstOutcome = await firstRecovery;
  const completed = await fixture.agentRunService.getRun({
    accessScope: fixture.accessScope,
    runId: fixture.runId,
  });
  assert.equal(firstOutcome.autoRecoveredCount, 1);
  assert.equal(completed.status, AGENT_RUN_STATUSES.completed);
});

test("an executed guarded graph with a missing checkpoint is manual recovery", async () => {
  const accessScope = { userId: "alice", workspaceId: "workspace-a" };
  const agentRunService = createAgentRunService({
    agentRunStore: createInMemoryAgentRunStore(),
  });
  await agentRunService.createRun({
    accessScope,
    goal: "Compare documents",
    runId: "graph-missing-checkpoint",
  });
  await agentRunService.appendRunEvent({
    accessScope,
    runId: "graph-missing-checkpoint",
    type: "skill_graph_planned",
    payload: { mode: "guarded", executed: true },
  });
  const recovery = createAgentRunRecoveryService({
    agentRunService,
    recordRecoveryTrace: async () => {},
  });

  await recovery.recoverOnStartup({ mode: "auto" });
  const run = await agentRunService.getRun({
    accessScope,
    runId: "graph-missing-checkpoint",
  });
  assert.equal(run.result.recovery.reason, "graph_checkpoint_missing");
});


for (const inFlight of [false, true]) {
  test(`expired graph claim with ${inFlight ? "an uncertain write goes manual" : "no in-flight node is safely replaced once"}`, async () => {
    let time = 0;
    const agentRunStore = createInMemoryAgentRunStore({ leaseClock: () => time });
    const { agentRunService, accessScope, runId } = await createGraphRecoveryFixture({
      agentRunStore,
    });
    const target = { accessScope, runId };
    const entered = deferred();
    const release = deferred();
    const oldRecovery = createAgentRunRecoveryService({
      agentRunService,
      recordRecoveryTrace: () => {},
      resumeExecutionGraph: async ({ checkpoint }) => {
        assert.equal(checkpoint.resumeClaim.leaseEpoch, 1);
        if (inFlight) {
          await agentRunService.recordRunStep({
            ...target,
            graphResumeClaimId: checkpoint.resumeClaim.claimId,
            input: {
              docIds: ["doc-1", "doc-2"], effects: SKILL_EFFECTS.workspaceWrite,
              nodeId: "compare", question: "Compare these documents.",
              skillId: "compare_documents", skillVersion: "1.0.0",
            },
            status: "running",
            stepId: "custom_skill:compare",
            type: "custom_skill",
          });
        }
        entered.resolve();
        await release.promise;
        await agentRunService.appendRunEvent({ ...target, type: "stale_owner" });
      },
    });
    const old = oldRecovery.recoverOnStartup({ mode: "auto" });
    await entered.promise;
    time += 31_000;
    const successor = createAgentRunService({ agentRunStore });
    let resumes = 0;
    const recovery = createAgentRunRecoveryService({
      agentRunService: successor,
      recordRecoveryTrace: () => {},
      resumeExecutionGraph: async ({ checkpoint }) => {
        resumes += 1;
        assert.equal(checkpoint.resumeClaim.leaseEpoch, 2);
        await successor.completeRun({ ...target, graphResumeClaimId: checkpoint.resumeClaim.claimId });
      },
    });
    const [a, b] = await Promise.all([1, 2].map(() =>
      recovery.recoverOnStartup({ mode: "auto", expiredOnly: true })
    ));
    release.resolve();
    assert.equal((await old).skippedCount, 1);
    assert.equal(a.recoveredCount + b.recoveredCount, 1);
    assert.equal(resumes, inFlight ? 0 : 1);
    const final = await successor.getRun(target);
    assert.equal(final.status, inFlight ? "waiting_for_user" : "completed");
    assert.equal(final.events.some(({ type }) => type === "stale_owner"), false);
    assert.equal(final.events.filter(({ type }) => type === "skill_graph_resume_claimed").length, inFlight ? 1 : 2);
    if (inFlight) assert.equal(final.result.recovery.reason, "unknown_in_flight_node");
  });
}

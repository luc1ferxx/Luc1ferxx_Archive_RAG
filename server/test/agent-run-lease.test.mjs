import "./langgraph-support/langsmith-off.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createAgentRunService, createInMemoryAgentRunStore } from "../rag/agent-runs.js";
import { createAgentRunRecoveryActionService } from "../rag/agent-run-recovery-actions.js";
import { createAgentRunRecoveryService } from "../rag/agent-run-recovery.js";
import { createAgentRunStepExecutor } from "../rag/agent-run-step-executor.js";
import { runAgentRag } from "../rag/agent.js";

const accessScope = { userId: "alice", workspaceId: "team" };
const target = { accessScope, runId: "same-id" };
const busy = { code: "AGENT_RUN_LEASE_BUSY", status: 409 };
const fenced = { code: "AGENT_RUN_LEASE_LOST", status: 409 };
const deferred = () => Promise.withResolvers();

const fixture = (leaseTtlMs) => {
  let time = 0;
  const store = createInMemoryAgentRunStore({ leaseClock: () => time });
  const create = () => createAgentRunService({ agentRunStore: store, executionLeases: true, leaseTtlMs });
  const first = create();
  const second = create();
  const recovery = createAgentRunRecoveryService({
    agentRunService: second,
    recordRecoveryTrace: () => {},
  });
  return { first, second, recovery, store, expire: () => { time += 31_000; } };
};

test("lease tokens isolate tenants, cannot be renewed after expiry, and fence stale mutations even after release", async () => {
  const { first, second, store, expire } = fixture();
  const other = { ...target, accessScope: { ...accessScope, workspaceId: "other" } };
  const entered = deferred();
  const release = deferred();
  const stale = first.withRunLease({ create: true }, async () => {
    await first.createRun({ ...target, goal: "original" });
    entered.resolve();
    await release.promise;
    await assert.rejects(first.appendRunEvent({ ...target, type: "late" }), fenced);
    await assert.rejects(first.updateRun({ ...target, patch: { goal: "late" } }), fenced);
    await assert.rejects(first.completeRun(target), fenced);
  });
  await entered.promise;
  assert.equal((await store.get(target)).revision, 0);
  assert.equal((await second.getRun(target)).lease, undefined);
  await second.createRun({ ...other, goal: "unrelated" });
  await second.withRunLease(other, () => second.completeRun(other));
  await assert.rejects(second.withRunLease(target, assert.fail), busy);
  await assert.rejects(second.updateRun({ ...target, patch: { goal: "foreign" } }), fenced);
  expire();
  await second.withRunLease(target, async () => {
    await second.updateRun({ ...target, patch: { goal: "winner" } });
  });
  release.resolve();
  await assert.rejects(stale, fenced);
  const run = await second.getRun(target);
  assert.equal(run.goal, "winner");
  assert.deepEqual(run.events.map((event) => event.type), ["run_created"]);
});

test("renewal uses the store clock, changes no business revision, and cannot revive a dead owner", async () => {
  const { first, store, expire } = fixture();
  await first.createRun({ ...target, goal: "heartbeat" });
  const lease = await store.acquireLease({ ...target, ttlMs: 60_000 });
  expire();
  assert.equal(await store.renewLease({ ...target, lease }), true);
  expire();
  assert.equal(await store.acquireLease({ ...target, ttlMs: 60_000 }), null);
  expire();
  assert.equal(await store.renewLease({ ...target, lease }), false);
  const next = await store.acquireLease({ ...target, ttlMs: 60_000 });
  assert.equal(next.epoch, lease.epoch + 1);
  assert.equal(await store.releaseLease({ ...target, lease }), false);
  assert.equal((await store.get(target)).revision, 0);
});

test("real /chat runtime holds a renewed lease through planning, blocks startup and approval, then releases it", async () => {
  const { first, second, recovery, store } = fixture(120);
  const entered = deferred();
  const resume = deferred();
  const renewed = deferred();
  const renew = store.renewLease;
  store.renewLease = async (args) => {
    const result = await renew.call(store, args);
    renewed.resolve(result);
    return result;
  };
  const original = first.appendRunEvent;
  first.appendRunEvent = async (args) => {
    entered.resolve(args);
    await resume.promise;
    return original.call(first, args);
  };
  const request = runAgentRag({
    accessScope,
    agentRunService: first,
    docIds: [],
    question: "Hello",
    ragService: {},
    userId: accessScope.userId,
  });
  const { runId } = await Promise.race([entered.promise, request.then(() => assert.fail("No events"))]);
  const current = { accessScope, runId };
  try {
    const outcome = await recovery.recoverOnStartup({ mode: "auto" });
    assert.equal(outcome.skippedCount, 1);
    assert.equal(outcome.recoveredCount, 0);
    const executor = createAgentRunStepExecutor({ agentRunService: second });
    await assert.rejects(executor.applyApprovalAction({ ...current, action: "approve" }), busy);
    await assert.rejects(executor.retryStep({ ...current, stepId: "x" }), busy);
    assert.equal((await second.getRun(current)).status, "running");
    assert.equal(await renewed.promise, true);
  } finally {
    resume.resolve();
    await request;
  }
  await second.withRunLease(current, () => {});
});

test("only expired leases enter periodic recovery, and an interrupted capability is never reissued", async () => {
  const { first, second, recovery, store, expire } = fixture();
  await first.createRun({ ...target, goal: "interrupted" });
  await first.recordRunStep({ ...target, stepId: "write", type: "capability_call", status: "running" });
  await first.createRun({ ...target, runId: "unleased", goal: "legacy" });
  await store.acquireLease({ ...target, ttlMs: 30_000 });
  assert.equal((await recovery.recoverOnStartup({ mode: "auto", expiredOnly: true })).recoveredCount, 0);
  expire();
  const result = await recovery.recoverOnStartup({ mode: "auto", expiredOnly: true });
  assert.equal(result.autoRecoveredCount, 0);
  assert.equal(result.manualRecoveredCount, 1);
  assert.equal((await second.getRun(target)).status, "waiting_for_user");
  assert.equal((await second.getRun(target)).steps.length, 1);
  assert.equal((await second.getRun({ ...target, runId: "unleased" })).status, "running");
  assert.equal((await recovery.recoverOnStartup({ mode: "auto", expiredOnly: true })).recoveredCount, 0);

  // If a worker died after persisting the manual marker, cancellation still
  // competes for the lease and can retire that worker once it expires.
  await store.acquireLease({ ...target, ttlMs: 30_000 });
  const actions = createAgentRunRecoveryActionService({
    agentRunService: second, recordRecoveryTrace: () => {},
  });
  const cancel = () => actions.applyRecoveryAction({ ...target, action: "cancel" });
  await assert.rejects(cancel(), busy);
  expire();
  assert.equal((await cancel()).run.status, "canceled");
});

test("a start takes no lease for a run that already waits for an operator; the sweep still releases one left on it", async () => {
  const { first, second, recovery, store, expire } = fixture();
  await first.createRun({ ...target, goal: "interrupted" });
  const start = (options) => recovery.recoverOnStartup({ mode: "auto", ...options });
  assert.equal((await start()).manualRecoveredCount, 1);

  const marked = await store.get(target);
  const { acquireLease } = store;
  store.acquireLease = () => assert.fail("The next start took a lease.");
  const next = await start();
  assert.deepEqual([next.skippedCount, next.recoveredCount], [1, 0]);
  assert.deepEqual(await store.get(target), marked);
  store.acquireLease = acquireLease;

  // Its worker died after the mark. If the sweep skipped the run as well, it
  // would list it for good and every write without a lease would be refused.
  await store.acquireLease({ ...target, ttlMs: 30_000 });
  expire();
  assert.equal((await start({ expiredOnly: true })).skippedCount, 1);
  assert.deepEqual((await second.listRecoverableRuns({ expiredOnly: true })).runs, []);

  // Running again, after an approval or a retry: a new interruption.
  await first.updateRun({ ...target, patch: { status: "running" } });
  assert.equal((await start()).manualRecoveredCount, 1);
});

test("a failed renewal fences local work immediately, and a later sweep can take over", async () => {
  const { first, second, store, expire, recovery } = fixture(90);
  const renewal = deferred();
  store.renewLease = async () => {
    renewal.resolve();
    throw new Error("lost heartbeat acknowledgement");
  };
  await assert.rejects(first.withRunLease({ create: true }, async () => {
    await first.createRun({ ...target, goal: "heartbeat outage" });
    await renewal.promise;
    await new Promise((resolve) => setImmediate(resolve));
    await first.completeRun(target);
  }), fenced);
  await assert.rejects(second.withRunLease(target, assert.fail), busy);
  expire();
  const result = await recovery.recoverOnStartup({ mode: "manual", expiredOnly: true });
  assert.equal(result.manualRecoveredCount, 1);
});

test("an exception before settlement leaves the run discoverable by the background sweeper", async () => {
  const { first, recovery, expire, second } = fixture();
  await assert.rejects(first.withRunLease({ create: true }, async () => {
    await first.createRun({ ...target, goal: "process stopped" });
    throw new Error("process stopped");
  }), /process stopped/);
  expire();
  assert.equal(recovery.startLeaseRecovery({ mode: "off" }), null);
  const trace = deferred();
  const sweeper = createAgentRunRecoveryService({
    agentRunService: second, recordRecoveryTrace: trace.resolve,
  }).startLeaseRecovery({ intervalMs: 5, mode: "manual" });
  try {
    const event = await trace.promise;
    assert.equal(event.eventType, "expired_lease_recovery_completed");
    assert.equal(event.manualRecoveryCount, 1);
    assert.equal((await second.getRun(target)).result.recovery.reason, "execution_lease_expired");
  } finally {
    sweeper.stop();
  }
});

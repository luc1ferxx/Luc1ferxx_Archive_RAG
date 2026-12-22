import "./langgraph-support/langsmith-off.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { executeApproved } from "./capability-approval-test-helpers.mjs";
import { createApp } from "../app.js";
import { createAgentApp } from "../rag/agent-service/app.js";
import { runAgentRag } from "../rag/agent.js";
import { createAgentRunService, createInMemoryAgentRunStore } from "../rag/agent-runs.js";
import { createAgentRunStepExecutor } from "../rag/agent-run-step-executor.js";
import { createDefaultCapabilityRegistry, createInMemoryActionTaskService } from "../rag/capabilities/index.js";
import { buildContractAuthorization } from "../rag/contract-task-authorization.js";
import {
  createRequestCancellation, getRequestSignal, runWithRequestCancellation, runWithRequestDeadline,
} from "../rag/request-deadline.js";
import { resetServiceClients } from "../rag/service-client.js";
import { createInMemoryTaskStore } from "../rag/tasks.js";

const docIds = ["a", "b"];
const question = "比较两份合同的解约通知期，如果通知期相差超过 30 天，就创建一条复核待办。";
const accessScope = { userId: "user", workspaceId: "contracts" };
const changed = { code: "CONTRACT_SOURCE_CHANGED", status: 409 };
const deadline = { code: "AGENT_DEADLINE_EXCEEDED", status: 504 };
const createDocuments = () => docIds.map((docId, i) => ({
  docId, fileName: docId + ".pdf", version: 1, contentSha256: docId.repeat(64),
  updatedAt: "2026-12-01T12:00:00.000Z", notice: i ? 90 : 30,
}));
const createSource = (scope) => {
  const documents = createDocuments();
  const refreshes = [];
  const ragService = {
    initializeDocumentRegistry: async () => [],
    initializeLongMemory: async () => {},
    initializeSessionMemory: async () => {},
    recordConversationTurn: async () => {},
    isDocumentRegistryShared: () => true,
    refreshDocumentRegistry: async () => {},
    loadDocumentsFromStore: async (ids) => { refreshes.push(ids); },
    getDocument: (id, current) => (!scope || (scope.userId === current?.userId &&
      scope.workspaceId === current?.workspaceId)) ? documents.find(doc => doc.docId === id) : null,
    chat: async () => ({
      text: "unused",
      retrievedContexts: documents.map(doc => ({
        docId: doc.docId, pageNumber: 1, text: "Termination notice period: " + doc.notice + " days.",
      })),
    }),
  };
  return { documents, ragService, refreshes };
};

const fixture = async (prompt = question) => {
  const source = createSource(accessScope);
  const { ragService } = source;
  const store = createInMemoryAgentRunStore();
  const agentRunService = createAgentRunService({ agentRunStore: store, executionLeases: true });
  const tasks = createInMemoryActionTaskService();
  const writes = [];
  const sink = {
    createActionTask: async (args) => {
      writes.push(args);
      return tasks.createActionTask(args);
    },
  };
  const capabilityRegistry = createDefaultCapabilityRegistry({ actionTaskService: sink });
  const { body } = await runAgentRag({
    accessScope, agentRunService, capabilityRegistry, docIds, question: prompt, ragService,
  });
  const gate = body.approvalGates?.[0];
  assert.equal(gate?.capabilityId, "task.create");
  const target = { accessScope, runId: body.agentRunId };
  const get = () => agentRunService.getRun(target);
  const executor = createAgentRunStepExecutor({
    agentRunService, capabilityRegistry, ragService, recordStepReplayTrace: () => {},
  });
  const approve = (action = "approve") => executor.applyApprovalAction({
    ...target, action, gateId: gate.id, payload: { approvalObjectHash: gate.approvalObjectHash },
  });
  return { ...source, body, approve, get, sink, writes, tasks,
    snapshot: await store.getApprovalSnapshot({ ...target, gateId: gate.id }),
    retry: (stepId) => executor.retryStep({ ...target, stepId }),
  };
};

test("approval binds the exact pair privately, while an ordinary task keeps its original execution input", async () => {
  const f = await fixture();
  const digest = buildContractAuthorization(f.documents);
  assert.equal(f.snapshot.executionInput.contractAuthorization, digest);
  const result = await f.approve();
  assert.equal(result.run.status, "completed");
  assert.deepEqual(f.refreshes, [docIds, docIds]);
  assert.equal(f.writes.length, 1);
  const task = await f.tasks.getActionTask({ accessScope, taskId: f.writes[0].taskId });
  assert.deepEqual(Object.keys(task.input).sort(), ["description", "title"]);
  const publicData = JSON.stringify([f.body, result, task, await f.get()]);
  assert.doesNotMatch(publicData, /contractAuthorization|contentSha256/);
  assert.equal(publicData.includes(digest), false);

  const ordinary = await fixture("Create a task to follow up tomorrow.");
  ordinary.documents.length = 0;
  assert.equal(Object.hasOwn(ordinary.snapshot.executionInput, "contractAuthorization"), false);
  assert.equal((await ordinary.approve()).run.status, "completed");
  assert.equal(ordinary.refreshes.length, 0);
  assert.equal(ordinary.writes.length, 1);
});

test("replaced, revoked or unverifiable sources leave the gate pending and denial remains possible", async () => {
  for (const change of [
    f => { f.documents[0].version += 1; },
    f => { f.documents[1].contentSha256 = "c".repeat(64); },
    f => { f.documents.pop(); },
    f => { f.ragService.getDocument = () => null; },
    f => { f.ragService.loadDocumentsFromStore = async () => { f.documents.length = 0; }; },
  ]) {
    const f = await fixture();
    change(f);
    await assert.rejects(f.approve(), changed);
    assert.equal((await f.get()).approvalGates[0].status, "pending");
    assert.equal((await f.approve("deny")).run.result.agentTaskPlan.goals.at(-1).status, "skipped");
    assert.equal(f.writes.length, 0);
  }
  const failed = await fixture();
  failed.ragService.loadDocumentsFromStore = async () => { throw new Error("private outage"); };
  await assert.rejects(failed.approve(), { status: 503, code: "CONTRACT_SOURCE_UNAVAILABLE" });
  assert.equal(failed.writes.length, 0);
  assert.equal((await failed.get()).status, "waiting_for_user");
});

test("a change after approval blocks dispatch, and the manual retry rechecks documents", async () => {
  const f = await fixture();
  let checks = 0;
  f.ragService.loadDocumentsFromStore = async () => {
    if (++checks === 2) f.documents[0].version += 1;
  };
  await assert.rejects(f.approve(), changed);
  const blocked = await f.get();
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.result.agentTaskPlan.goals.at(-1).status, "blocked");
  const step = blocked.steps.find(step => step.kind === "capability_call");
  assert.equal(step.status, "failed");
  await assert.rejects(f.retry(step.id), changed);
  assert.equal(checks, 3);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.get()).status, "failed");
});

test("a deadline before approval leaves the gate pending, a disconnect after approval settles the step without a write", async () => {
  const f = await fixture();
  await assert.rejects(runWithRequestDeadline({ deadlineAt: Date.now() - 1 }, () => f.approve()), deadline);
  assert.equal((await f.get()).approvalGates[0].status, "pending");
  const cancellation = createRequestCancellation();
  let checks = 0;
  f.ragService.loadDocumentsFromStore = async () => {
    if (++checks === 2) cancellation.cancel();
  };
  try {
    await assert.rejects(runWithRequestCancellation(cancellation, () => f.approve()), {
      code: "AGENT_CLIENT_CANCELLED", status: 499,
    });
  } finally {
    cancellation.dispose();
  }
  assert.equal(f.writes.length, 0);
  const run = await f.get();
  assert.equal(run.status, "failed");
  const step = run.steps.find(step => step.kind === "capability_call");
  assert.equal(step.status, "failed");
  await assert.rejects(runWithRequestDeadline({ deadlineAt: Date.now() - 1 }, () => f.retry(step.id)), deadline);
  assert.deepEqual(await f.get(), run);
});

test("a direct approved write cannot start under an expired deadline", async () => {
  const writes = [];
  const registry = createDefaultCapabilityRegistry({
    actionTaskService: { createActionTask: async input => { writes.push(input); } },
  });
  await assert.rejects(runWithRequestDeadline({ deadlineAt: Date.now() - 1 }, () =>
    executeApproved(registry, "task.create", { accessScope, input: { title: "review" } })
  ), deadline);
  assert.equal(writes.length, 0);
});

test("once a workspace write has started, a disconnect cannot interrupt settlement", async () => {
  const f = await fixture();
  const cancellation = createRequestCancellation();
  const create = f.sink.createActionTask;
  f.sink.createActionTask = async args => {
    cancellation.cancel();
    assert.equal(getRequestSignal(), null);
    return create(args);
  };
  try {
    const result = await runWithRequestCancellation(cancellation, () => f.approve());
    assert.equal(result.run.status, "completed");
    assert.equal(f.writes.length, 1);
  } finally {
    cancellation.dispose();
  }
});

// Both production app factories build the same executor. The split case
// forwards the actual HTTP approval through a signed loopback service call.
for (const split of [false, true]) {
  test(`${split ? "API edge and agent tier" : "monolith"} refreshes a stale registry before a contract approval`, async (t) => {
    const saved = { ...process.env };
    process.env.VECTOR_STORE_PROVIDER = "local";
    process.env.API_AUTH_ENABLED = "false";
    process.env.INTERNAL_SERVICE_KEYS = "approval-test:" + "k".repeat(48);
    process.env.AGENT_PLANNER_ROLLOUT = "deterministic";
    delete process.env.AGENT_SERVICE_URL;
    delete process.env.ARCHIVE_RAG_ROLE;
    const uploadsDirectory = await mkdtemp(path.join(tmpdir(), "contract-approval-"));
    const servers = [];
    const listen = async (app) => {
      const server = createServer(app);
      await new Promise((resolve, reject) => {
        server.on("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      servers.push({ server, app });
      return `http://127.0.0.1:${server.address().port}`;
    };
    t.after(async () => {
      for (const { server, app } of servers.reverse()) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await app.locals.stop?.();
      }
      resetServiceClients();
      for (const key of ["VECTOR_STORE_PROVIDER", "API_AUTH_ENABLED", "INTERNAL_SERVICE_KEYS",
        "AGENT_PLANNER_ROLLOUT", "AGENT_SERVICE_URL", "ARCHIVE_RAG_ROLE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      await rm(uploadsDirectory, { recursive: true, force: true });
    });
    const source = createSource();
    let versionInStore = 1;
    source.ragService.loadDocumentsFromStore = async (ids) => {
      source.refreshes.push(ids);
      source.documents[1].version = versionInStore;
    };
    const writes = [];
    const options = {
      uploadsDirectory, ragService: source.ragService,
      taskStore: createInMemoryTaskStore(),
      agentRunStore: createInMemoryAgentRunStore(),
      uploadStore: { ensureUploadStorage: async () => {} },
      healthService: { runStartupHealthChecks: async () => ({ status: "ok" }) },
      actionTaskService: { createActionTask: async args => { writes.push(args); return { id: args.taskId }; } },
    };
    if (split) {
      process.env.ARCHIVE_RAG_ROLE = "agent";
      process.env.AGENT_SERVICE_URL = await listen(await createAgentApp(options));
      process.env.ARCHIVE_RAG_ROLE = "api";
      resetServiceClients();
    }
    const url = await listen(await createApp(options));
    const post = async (endpoint, body) => {
      const response = await fetch(url + endpoint, {
        body: JSON.stringify(body), headers: { "content-type": "application/json" }, method: "POST",
      });
      return { status: response.status, body: await response.json() };
    };
    const chat = await post("/chat", { docIds, question });
    assert.equal(chat.status, 200);
    const gate = chat.body.approvalGates[0];
    const approve = () => post(`/agent-runs/${chat.body.agentRunId}/actions/approve`, {
      gateId: gate.id, approvalObjectHash: gate.approvalObjectHash,
    });
    versionInStore = 2;
    assert.equal(source.documents[1].version, 1);
    assert.equal((await approve()).status, 409);
    assert.equal(source.documents[1].version, 2);
    assert.equal(writes.length, 0);
    versionInStore = 1;
    const accepted = await approve();
    assert.equal(accepted.status, 200);
    assert.equal(writes.length, 1);
    assert.ok(source.refreshes.length >= 3);
    assert.doesNotMatch(JSON.stringify([chat, accepted, writes]), /contractAuthorization|contentSha256/);
  });
}

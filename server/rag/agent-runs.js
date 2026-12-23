import { canRetryCapabilityAttempt } from "./agent-run-step-replay-safety.js";
import { assertContractTaskAuthorization } from "./contract-task-authorization.js";
import { throwIfRequestCancelled } from "./request-deadline.js";
import { resolveContractApproval } from "./contract-task-plan.js";
import { createAgentRunLeaseScope, leaseLost, newRunLease } from "./agent-run-lease.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  buildTaskScopeKey,
  normalizeTaskAccessScope,
} from "./tasks.js";
import {
  applyApprovalActionToSteps,
  AGENT_RUN_STEP_STATUSES,
  assertAgentRunStepStatusTransition,
  createUnsupportedAgentRunStepStatusError,
  isKnownAgentRunStepStatus,
  normalizeAgentRunSteps,
  normalizeAgentRunStepStatus,
  queueAgentRunStepRetry,
  updateAgentRunStep,
  upsertAgentRunStep,
} from "./agent-run-steps.js";
import {
  AGENT_RUN_STATUSES,
  assertAgentRunStatusTransition,
  assertInitialAgentRunStatus,
  isRetryableAgentRunStatus,
  normalizeAgentRunStatus,
} from "./agent-run-state-machine.js";
import {
  createAgentRunAlreadyExistsError,
  createAgentRunRevisionConflictError,
  isAgentRunRevisionConflictError,
  normalizeAgentRunRevision,
} from "./agent-run-revision.js";
import { verifyApprovalExecutionSnapshot } from "./capabilities/approval-execution-snapshot.js";

export {
  AGENT_RUN_STATUSES,
  assertAgentRunStatusTransition,
  assertInitialAgentRunStatus,
  isKnownAgentRunStatus,
  isRetryableAgentRunStatus,
  normalizeAgentRunStatus,
} from "./agent-run-state-machine.js";
import { serializeError } from "../lib/error-text.js";
import { normalizeText } from "../lib/normalize-text.js";
import { summarizeTenantRecords, tenantSelectorMatches } from "./tenant-records.js";
import {
  buildExecutionGraphNodeStepId,
  EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY,
  isExecutionGraphCheckpointIntact,
  updateExecutionGraphCheckpoint,
} from "./agent-execution-graph-checkpoint.js";
import { assertStandaloneGraphReplayAllowed } from "./agent-run-graph-replay-guard.js";
import {
  isRetentionExpired,
  normalizeRetentionBatchLimit,
  normalizeRetentionCutoffs,
} from "./retention-sql.js";

const toArray = (value) => (Array.isArray(value) ? value : []);

const findCheckpointGraphNode = (checkpoint, stepId) => {
  if (!checkpoint || !stepId) {
    return null;
  }

  return toArray(checkpoint.graph?.nodes).find(
    (node) => buildExecutionGraphNodeStepId({ nodeId: node.nodeId }) === stepId
  ) ?? null;
};

// The lifecycle step type of a graph node.
const GRAPH_NODE_STEP_TYPE = "custom_skill";

const normalizeRecord = (value, fallback = {}) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value
    : fallback;

const normalizeStoredApprovalSnapshot = (snapshot = {}) => {
  const executionInput =
    snapshot.executionInput &&
    typeof snapshot.executionInput === "object" &&
    !Array.isArray(snapshot.executionInput)
      ? snapshot.executionInput
      : null;
  const normalizedSnapshot = {
    gateId: normalizeText(snapshot.gateId),
    capabilityId: normalizeText(snapshot.capabilityId),
    capabilityVersion: normalizeText(snapshot.capabilityVersion),
    approvalObjectHash: normalizeText(snapshot.approvalObjectHash),
    snapshotVersion: Number(snapshot.snapshotVersion),
    executionInput,
  };

  if (
    !normalizedSnapshot.gateId ||
    !normalizedSnapshot.capabilityId ||
    !normalizedSnapshot.capabilityVersion ||
    !normalizedSnapshot.approvalObjectHash ||
    !Number.isInteger(normalizedSnapshot.snapshotVersion) ||
    normalizedSnapshot.snapshotVersion <= 0 ||
    !normalizedSnapshot.executionInput
  ) {
    const error = new Error(
      "Approval snapshot requires gateId, capabilityId, capabilityVersion, approvalObjectHash, a positive snapshotVersion, and object executionInput."
    );
    error.status = 400;
    throw error;
  }

  return normalizedSnapshot;
};

const normalizeStoredApprovalSnapshots = (snapshots = []) => {
  const normalizedSnapshots = toArray(snapshots).map(
    normalizeStoredApprovalSnapshot
  );
  const gateIds = new Set();

  for (const snapshot of normalizedSnapshots) {
    if (gateIds.has(snapshot.gateId)) {
      const error = new Error(
        `Approval snapshot gateId must be unique per update: ${snapshot.gateId}.`
      );
      error.status = 400;
      throw error;
    }

    gateIds.add(snapshot.gateId);
  }

  return normalizedSnapshots;
};

export const AGENT_RUN_ACTIONS = Object.freeze({
  approve: "approve",
  deny: "deny",
});

export const normalizeAgentRunEvent = (event = {}) => {
  const type = normalizeText(event.type ?? event.eventType);

  if (!type) {
    return null;
  }

  return {
    eventId: normalizeText(event.eventId),
    type,
    payload: normalizeRecord(event.payload),
    createdAt: normalizeText(event.createdAt),
  };
};

const normalizeAgentRunEvents = (events) =>
  toArray(events).map(normalizeAgentRunEvent).filter(Boolean);

const normalizeAction = (action) => normalizeText(action).toLowerCase();

const AGENT_RUN_STEP_STATUS_EVENTS = Object.freeze({
  [AGENT_RUN_STEP_STATUSES.completed]: "step_completed",
  [AGENT_RUN_STEP_STATUSES.failed]: "step_failed",
  [AGENT_RUN_STEP_STATUSES.paused]: "step_paused",
  [AGENT_RUN_STEP_STATUSES.running]: "step_started",
});

const normalizeApprovalGateStatus = ({ action }) =>
  normalizeAction(action) === AGENT_RUN_ACTIONS.approve
    ? "approved"
    : "denied";

const getApprovalGateKey = (gate = {}) =>
  normalizeText(gate.id) ||
  `${normalizeText(gate.type)}:${normalizeText(gate.capabilityId)}`;

const mergeAgentRunApprovalGates = (...gateLists) => {
  const gatesById = new Map();

  for (const gate of gateLists.flatMap(toArray)) {
    if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
      continue;
    }

    const gateKey = getApprovalGateKey(gate);

    if (!gateKey) {
      continue;
    }

    gatesById.set(gateKey, {
      ...(gatesById.get(gateKey) ?? {}),
      ...gate,
    });
  }

  return [...gatesById.values()];
};

const updateApprovalGatesForAction = ({
  action,
  gateId = "",
  gates = [],
  now,
  payload = {},
} = {}) => {
  const normalizedGateId = normalizeText(gateId ?? payload.gateId);
  let matchedGate = null;
  let matched = false;
  const updatedGates = toArray(gates).map((gate) => {
    const gateKey = getApprovalGateKey(gate);
    const isMatch =
      gate.status === "pending" &&
      ((!normalizedGateId && !matched) ||
        (normalizedGateId && gateKey === normalizedGateId));

    if (!isMatch) {
      return gate;
    }

    matched = true;
    matchedGate = {
      ...gate,
      status: normalizeApprovalGateStatus({
        action,
      }),
      decision: normalizeAction(action),
      decidedAt: now(),
      decisionReason: normalizeText(payload.reason),
    };

    return matchedGate;
  });

  return {
    gate: matchedGate,
    gates: updatedGates,
    matched,
  };
};

export const normalizeAgentRun = (run = {}) => {
  const runId = normalizeText(run.runId);
  const goal = normalizeText(run.goal);

  if (!runId || !goal) {
    return null;
  }

  return {
    runId,
    status: normalizeAgentRunStatus(run.status),
    goal,
    input: normalizeRecord(run.input),
    plan: normalizeRecord(run.plan),
    steps: normalizeAgentRunSteps(run.steps),
    observations: toArray(run.observations),
    decisions: toArray(run.decisions),
    approvalGates: structuredClone(toArray(run.approvalGates)),
    result: normalizeRecord(run.result),
    error: normalizeRecord(run.error, null),
    events: normalizeAgentRunEvents(run.events),
    revision: normalizeAgentRunRevision(run.revision),
    createdAt: normalizeText(run.createdAt),
    updatedAt: normalizeText(run.updatedAt),
  };
};

/**
 * Where the LangGraph checkpointer (rag/langgraph/checkpointer.js) keeps its
 * record: a private key on the run's result, next to the graph checkpoint and
 * never inside it. The graph checkpoint stays the authority for recovery,
 * node reuse, fencing and replay safety; this record only lets LangGraph
 * resume its own loop, and it is written only through
 * mutateLangGraphCheckpointRecord, under the graph checkpoint's fences.
 */
export const LANGGRAPH_CHECKPOINT_RESULT_KEY = "__langGraphCheckpoint";

// The PostgreSQL store's event ids are one BIGSERIAL every tenant shares
// (migration 007), so the gaps between a run's ids would count every other
// tenant's events. Every projection this service hands out numbers a run's
// events per run instead, `${runId}:${n}` by id order, the form the in-memory
// store assigns; ids in any other form (the in-memory store's) are kept. The
// order is stable: every event insert takes the run row's lock first, so a
// run's ids grow in commit order and a later event never ranks before an
// earlier one. The stores keep the BIGSERIAL, which orders the event list and
// pages the tenant export.
//
// The store lists events by created_at, the start of the writing transaction,
// which is taken before that lock: of two appends racing for it, the one that
// started first may commit second and list first with the higher id. So when
// every event carries a store id, the projection lists them in id order (the
// order of the numbers), never `run:2` before `run:1`. Numbering by list
// position instead would renumber an event when a racing append with an
// earlier created_at commits after a read; the id rank never moves.
const STORE_SEQUENCE_EVENT_ID = /^\d+$/;

const compareBigInts = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

const isStoreSequenceEventId = (eventId) => typeof eventId === "string" && STORE_SEQUENCE_EVENT_ID.test(eventId);

const toPublicRunEventIds = (runId, events) => {
  const sequenceIds = events
    .map((event) => event?.eventId)
    .filter(isStoreSequenceEventId)
    .map((eventId) => BigInt(eventId))
    .sort(compareBigInts);

  if (sequenceIds.length === 0) {
    return events;
  }

  const ordinals = new Map(sequenceIds.map((eventId, index) => [eventId, index + 1]));
  const publicRunId = normalizeText(runId);
  const numbered = events.map((event) =>
    isStoreSequenceEventId(event?.eventId)
      ? { ...event, eventId: `${publicRunId}:${ordinals.get(BigInt(event.eventId))}` }
      : event
  );

  // Every id from the store: list them in the order of their numbers (a
  // stable sort on the rank; a list with ids in any other form keeps its
  // order, which mixes no sequence to sort by).
  if (sequenceIds.length !== events.length) {
    return numbered;
  }

  return numbered
    .map((event, index) => ({ event, rank: ordinals.get(BigInt(events[index].eventId)) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ event }) => event);
};

// The LangGraph record is stripped from every projection, including the ones
// that keep the graph checkpoint for an internal decision: the record holds
// serialized LangGraph channel state that no caller of this service reads,
// and getRun, listRuns, the cursor's peek and GET /agent-runs all come
// through here. Only the LangGraph service methods read it, from the stored
// run itself (readLangGraphCheckpointRecord).
const stripInternalRunFields = (run = {}, { includeGraphCheckpoint = false } = {}) => {
  const {
    accessScope,
    revision,
    scopeKey,
    ...publicRun
  } = run;

  const result = structuredClone(publicRun);

  if (Array.isArray(result.events)) {
    result.events = toPublicRunEventIds(result.runId, result.events);
  }

  if (result.result) {
    if (!includeGraphCheckpoint) {
      delete result.result[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];
    }

    delete result.result[LANGGRAPH_CHECKPOINT_RESULT_KEY];
  }

  return result;
};

// A private copy: the in-memory store hands out its own nested objects. A
// missing key and the null tombstone both read as no record.
const readLangGraphCheckpointRecord = (run) => {
  const record = run?.result?.[LANGGRAPH_CHECKPOINT_RESULT_KEY];

  return record === undefined || record === null ? null : structuredClone(record);
};

const createApprovalBindingError = (message, code) => {
  const error = new Error(message);
  error.code = code;
  error.status = 409;
  return error;
};

const assertApprovalObjectBinding = ({ gate = {}, payload = {} } = {}) => {
  const expectedHash = normalizeText(gate.approvalObjectHash);
  const suppliedHash = normalizeText(payload.approvalObjectHash);

  if (!expectedHash || !suppliedHash) {
    throw createApprovalBindingError(
      "Approval action requires the approval object hash shown with this gate.",
      "approval_object_hash_required"
    );
  }

  if (suppliedHash !== expectedHash) {
    throw createApprovalBindingError(
      "Approval action does not match the current approval object.",
      "approval_object_hash_mismatch"
    );
  }

  return expectedHash;
};

const assertApprovalSnapshotMetadata = ({ gate = {}, snapshot = {} } = {}) => {
  const matches =
    normalizeText(snapshot.gateId) === normalizeText(gate.id) &&
    normalizeText(snapshot.capabilityId) === normalizeText(gate.capabilityId) &&
    normalizeText(snapshot.capabilityVersion) ===
      normalizeText(gate.capabilityVersion) &&
    normalizeText(snapshot.approvalObjectHash) ===
      normalizeText(gate.approvalObjectHash) &&
    Number(snapshot.snapshotVersion) === Number(gate.snapshotVersion);

  if (!matches) {
    throw createApprovalBindingError(
      "Approval execution snapshot metadata does not match the current gate.",
      "approval_snapshot_metadata_mismatch"
    );
  }
};

const resolveApprovalExecutionSnapshot = async ({
  accessScope = {},
  agentRunStore,
  gate = {},
  runId,
} = {}) => {
  if (typeof agentRunStore.getApprovalSnapshot !== "function") {
    throw createApprovalBindingError(
      "Approval execution snapshot storage is unavailable.",
      "approval_snapshot_store_unavailable"
    );
  }

  const snapshot = await agentRunStore.getApprovalSnapshot({
    accessScope,
    gateId: gate.id,
    runId,
  });

  if (!snapshot) {
    throw createApprovalBindingError(
      "Approval execution snapshot is missing; request approval again.",
      "approval_snapshot_missing"
    );
  }

  assertApprovalSnapshotMetadata({
    gate,
    snapshot,
  });

  return verifyApprovalExecutionSnapshot({
    accessScope,
    approvalObjectHash: gate.approvalObjectHash,
    capabilityId: gate.capabilityId,
    capabilityVersion: gate.capabilityVersion,
    inputPreview: gate.inputPreview,
    privateSnapshot: {
      executionInput: snapshot.executionInput,
      snapshotVersion: snapshot.snapshotVersion,
    },
  });
};

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
const MIN_LIST_LIMIT = 1;

const normalizePaginationParams = ({ limit, offset } = {}) => {
  let normalizedLimit = Number(limit);

  if (limit === "all") {
    // Internal callers pass "all" when correctness needs the complete result
    // set (status counts, recovery scans). HTTP-facing callers stay capped.
    normalizedLimit = null;
  } else if (!Number.isFinite(normalizedLimit) || normalizedLimit < MIN_LIST_LIMIT) {
    normalizedLimit = DEFAULT_LIST_LIMIT;
  } else if (normalizedLimit > MAX_LIST_LIMIT) {
    normalizedLimit = MAX_LIST_LIMIT;
  } else {
    normalizedLimit = Math.floor(normalizedLimit);
  }

  let normalizedOffset = Number(offset);

  if (!Number.isFinite(normalizedOffset) || normalizedOffset < 0) {
    normalizedOffset = 0;
  } else {
    normalizedOffset = Math.floor(normalizedOffset);
  }

  return { limit: normalizedLimit, offset: normalizedOffset };
};

export const createInMemoryAgentRunStore = ({
  leaseClock = Date.now,
  now = () => new Date().toISOString(),
} = {}) => {
  const runs = new Map();
  const leases = new Map();
  const owns = (current, lease) =>
    Boolean(lease?.owner && current?.owner === lease.owner &&
      current.epoch === lease.epoch && current.expiresAt > leaseClock());
  // The rule of leasePredicate (postgres-agent-run-store.js), on the status
  // the run had before the write.
  const assertLease = (key, lease, status = runs.get(key)?.status) => {
    const current = leases.get(key);
    const allowed = lease
      ? owns(current, lease)
      : !current?.owner ||
        (current.expiresAt <= leaseClock() && TERMINAL_AGENT_RUN_STATUSES.has(status));
    if (!allowed) throw leaseLost();
  };
  const eventsByRunKey = new Map();
  const approvalSnapshotsByRunKey = new Map();

  const buildRunKey = ({ accessScope = {}, runId }) =>
    `${buildTaskScopeKey(accessScope)}\u0000${normalizeText(runId)}`;

  const getRunEvents = (runKey) => eventsByRunKey.get(runKey) ?? [];
  const getRunApprovalSnapshots = (runKey) =>
    approvalSnapshotsByRunKey.get(runKey) ?? new Map();
  const cloneApprovalSnapshot = (snapshot) =>
    snapshot ? structuredClone(snapshot) : null;
  const persistApprovalSnapshots = ({ approvalSnapshots = [], runKey } = {}) => {
    const snapshots = new Map(getRunApprovalSnapshots(runKey));

    for (const snapshot of normalizeStoredApprovalSnapshots(
      approvalSnapshots
    )) {
      const gateId = snapshot.gateId;
      const existingSnapshot = snapshots.get(gateId);

      if (existingSnapshot && !isDeepStrictEqual(existingSnapshot, snapshot)) {
        const error = new Error(
          "Agent run approval snapshot conflicts with the immutable stored snapshot."
        );
        error.code = "AGENT_RUN_APPROVAL_SNAPSHOT_CONFLICT";
        error.status = 409;
        throw error;
      }

      snapshots.set(gateId, cloneApprovalSnapshot(snapshot));
    }

    approvalSnapshotsByRunKey.set(runKey, snapshots);
  };

  // The tenant erase and export (rag/tenant-records.js): a run with its
  // events and approval snapshots.
  const listTenantRuns = (selector) =>
    [...runs.entries()].filter(([, run]) => tenantSelectorMatches(selector, run.accessScope));
  const TENANT_TABLES = ["agent_runs", "agent_run_events", "agent_run_approval_snapshots"];

  return {
    initialize() {
      return true;
    },

    acquireLease({ accessScope, runId, ttlMs, expiredOnly = false, recovery = false }) {
      const key = buildRunKey({ accessScope, runId });
      const run = runs.get(key);
      const current = leases.get(key);
      const time = leaseClock();
      if (!run || (recovery && TERMINAL_AGENT_RUN_STATUSES.has(run.status)) ||
          (current?.owner && current.expiresAt > time) || (expiredOnly && !current?.owner)) {
        return null;
      }
      const lease = newRunLease(ttlMs, (current?.epoch ?? 0) + 1);
      leases.set(key, { ...lease, expiresAt: time + ttlMs });
      return lease;
    },

    renewLease({ accessScope, runId, lease }) {
      const current = leases.get(buildRunKey({ accessScope, runId }));
      if (!owns(current, lease)) return false;
      current.expiresAt = leaseClock() + lease.ttlMs;
      return true;
    },

    releaseLease({ accessScope, runId, lease, keepIfRunning = false }) {
      const key = buildRunKey({ accessScope, runId });
      if (!owns(leases.get(key), lease) ||
          (keepIfRunning && runs.get(key)?.status === AGENT_RUN_STATUSES.running)) return false;
      leases.set(key, { epoch: lease.epoch });
      return true;
    },

    countTenantRecords(selector) {
      return summarizeTenantRecords(this.listTenantRecords(selector), TENANT_TABLES);
    },

    listTenantRecords(selector) {
      return listTenantRuns(selector).flatMap(([runKey, run]) => [
        { record: structuredClone(run), table: "agent_runs" },
        ...getRunEvents(runKey).map((event) => ({
          record: structuredClone({ ...event, runId: run.runId }),
          table: "agent_run_events",
        })),
        ...[...getRunApprovalSnapshots(runKey).values()].map((snapshot) => ({
          record: structuredClone({ ...snapshot, runId: run.runId }),
          table: "agent_run_approval_snapshots",
        })),
      ]);
    },

    deleteTenantRecords(selector) {
      const deleted = Object.fromEntries(TENANT_TABLES.map((table) => [table, { deleted: 0 }]));

      for (const [runKey] of listTenantRuns(selector)) {
        deleted.agent_run_events.deleted += getRunEvents(runKey).length;
        deleted.agent_run_approval_snapshots.deleted += getRunApprovalSnapshots(runKey).size;
        deleted.agent_runs.deleted += 1;
        eventsByRunKey.delete(runKey);
        approvalSnapshotsByRunKey.delete(runKey);
        runs.delete(runKey);
        leases.delete(runKey);
      }

      return deleted;
    },

    create({ accessScope = {}, lease = null, run } = {}) {
      const normalizedRun = normalizeAgentRun(run);

      if (!normalizedRun) {
        throw new Error("Agent run requires runId and goal.");
      }

      const scope = normalizeTaskAccessScope(accessScope);
      const scopeKey = buildTaskScopeKey(scope);
      const timestamp = now();
      const storedRun = {
        ...normalizedRun,
        revision: normalizeAgentRunRevision(normalizedRun.revision),
        createdAt: normalizedRun.createdAt || timestamp,
        updatedAt: normalizedRun.updatedAt || timestamp,
        accessScope: scope,
        scopeKey,
      };
      const runKey = buildRunKey({
        accessScope: scope,
        runId: storedRun.runId,
      });

      if (runs.has(runKey)) {
        throw createAgentRunAlreadyExistsError({
          runId: storedRun.runId,
        });
      }

      if (lease) leases.set(runKey, { ...lease, expiresAt: leaseClock() + lease.ttlMs });
      runs.set(runKey, storedRun);
      eventsByRunKey.set(runKey, normalizeAgentRunEvents(normalizedRun.events));
      approvalSnapshotsByRunKey.set(runKey, new Map());

      return {
        ...storedRun,
        events: getRunEvents(runKey),
      };
    },

    async createWithEvent({ accessScope = {}, event, lease = null, run } = {}) {
      if (!normalizeAgentRunEvent(event)) {
        throw new Error("Agent run event requires a type.");
      }

      const createdRun = await this.create({
        accessScope,
        lease,
        run,
      });
      const runKey = buildRunKey({
        accessScope,
        runId: createdRun.runId,
      });

      try {
        const storedEvent = await this.appendEvent({
          accessScope,
          event,
          lease,
          runId: createdRun.runId,
        });

        if (!storedEvent) {
          throw new Error("Agent run creation event could not be recorded.");
        }
      } catch (error) {
        runs.delete(runKey);
        leases.delete(runKey);
        eventsByRunKey.delete(runKey);
        approvalSnapshotsByRunKey.delete(runKey);
        throw error;
      }

      return this.get({
        accessScope,
        runId: createdRun.runId,
      });
    },

    get({ accessScope = {}, runId } = {}) {
      const runKey = buildRunKey({
        accessScope,
        runId,
      });
      const run = runs.get(runKey);

      return run
        ? {
            ...run,
            events: getRunEvents(runKey),
          }
        : null;
    },

    getApprovalSnapshot({ accessScope = {}, gateId, runId } = {}) {
      const runKey = buildRunKey({
        accessScope,
        runId,
      });

      return cloneApprovalSnapshot(
        getRunApprovalSnapshots(runKey).get(normalizeText(gateId))
      );
    },

    list({ accessScope = {}, failedStepOnly = false, status = "", limit, offset, view } = {}) {
      const scopeKey = buildTaskScopeKey(accessScope);
      const normalizedStatus = normalizeText(status);
      const pagination = normalizePaginationParams({ limit, offset });
      const listed = [...runs.values()]
        .filter(
          (run) =>
            run.scopeKey === scopeKey &&
            (!normalizedStatus || run.status === normalizedStatus) &&
            (!failedStepOnly || toArray(run.steps).some((step) => step?.status === AGENT_RUN_STEP_STATUSES.failed))
        )
        .sort((left, right) =>
          String(right.updatedAt).localeCompare(String(left.updatedAt))
        )
        .slice(
          pagination.offset,
          pagination.limit === null
            ? undefined
            : pagination.offset + pagination.limit
        );

      return view === "summary"
        ? listed.map((run) => ({
            runId: run.runId,
            status: run.status,
            goal: run.goal,
            updatedAt: run.updatedAt,
          }))
        : listed;
    },

    // The PostgreSQL store's contract (postgres-agent-run-store.js): runs that
    // serialize one of `needles`, exact pair or every pair, in key order.
    listRunsReferencingDocuments({
      accessScope = {},
      after = null,
      limit = 25,
      needles = [],
    } = {}) {
      const values = toArray(needles).map(String).filter(Boolean);
      const scope = normalizeTaskAccessScope(accessScope);
      const scoped = Boolean(scope.userId || scope.workspaceId);
      const pageSize = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 25));
      const orderKey = (run) => `${run.scopeKey}\u0000${run.runId}`;
      const afterKey = after
        ? `${buildTaskScopeKey(after)}\u0000${normalizeText(after.runId)}`
        : null;

      if (values.length === 0) {
        return { next: null, runs: [] };
      }

      const matches = [...runs.entries()]
        .filter(([, run]) => !scoped || run.scopeKey === buildTaskScopeKey(scope))
        .filter(([, run]) => afterKey === null || orderKey(run) > afterKey)
        .filter(([, run]) => {
          const serialized = JSON.stringify([
            run.steps,
            run.observations,
            run.decisions,
            run.result,
          ]);

          return values.some((needle) => serialized.includes(needle));
        })
        .sort(([, left], [, right]) => (orderKey(left) < orderKey(right) ? -1 : 1))
        .slice(0, pageSize);
      const last = matches.at(-1)?.[1];

      return {
        next:
          matches.length === pageSize && last
            ? { runId: last.runId, ...last.accessScope }
            : null,
        runs: matches.map(([runKey, run]) => ({
          ...structuredClone(run),
          events: getRunEvents(runKey),
        })),
      };
    },

    listRecoverable({
      expiredOnly = false,
      statuses = [
        AGENT_RUN_STATUSES.running,
        AGENT_RUN_STATUSES.waitingForUser,
      ],
    } = {}) {
      const normalizedStatuses = new Set(
        toArray(statuses).map(normalizeAgentRunStatus)
      );

      return [...runs.values()]
        .filter((run) => normalizedStatuses.has(run.status))
        .filter((run) => {
          if (!expiredOnly) return true;
          const lease = leases.get(buildRunKey(run));
          return lease?.owner && lease.expiresAt <= leaseClock();
        })
        .sort((left, right) =>
          String(left.updatedAt).localeCompare(String(right.updatedAt))
        );
    },

    // Retention (rag/retention.js), as the PostgreSQL store: at most `limit`
    // finished runs last updated before their workspace's cutoff, oldest
    // first, with their events and approval snapshots.
    deleteExpired({ cutoff, limit, workspaceCutoffs = [] } = {}) {
      const normalized = normalizeRetentionCutoffs({ cutoff, workspaceCutoffs });
      const expiredKeys = [...runs.entries()]
        .filter(
          ([, run]) =>
            TERMINAL_AGENT_RUN_STATUSES.has(run.status) &&
            isRetentionExpired(normalized, {
              timestamp: run.updatedAt,
              workspaceId: run.accessScope?.workspaceId,
            })
        )
        .sort(
          ([, left], [, right]) =>
            Date.parse(left.updatedAt) - Date.parse(right.updatedAt) ||
            String(left.runId).localeCompare(String(right.runId))
        )
        .slice(0, normalizeRetentionBatchLimit(limit))
        .map(([runKey]) => runKey);
      let deletedEvents = 0;

      for (const runKey of expiredKeys) {
        deletedEvents += getRunEvents(runKey).length;
        runs.delete(runKey);
        leases.delete(runKey);
        eventsByRunKey.delete(runKey);
        approvalSnapshotsByRunKey.delete(runKey);
      }

      return { acquired: true, deleted: expiredKeys.length, deletedEvents };
    },

    update({
      accessScope = {},
      expectedRevision,
      lease = null,
      runId,
      patch = {},
    } = {}) {
      const existingRun = this.get({
        accessScope,
        runId,
      });

      if (!existingRun) {
        return null;
      }

      assertLease(buildRunKey({ accessScope, runId }), lease);
      const currentRevision = normalizeAgentRunRevision(existingRun.revision);
      const normalizedExpectedRevision = normalizeAgentRunRevision(
        expectedRevision
      );

      if (currentRevision !== normalizedExpectedRevision) {
        throw createAgentRunRevisionConflictError({
          actualRevision: currentRevision,
          expectedRevision: normalizedExpectedRevision,
          runId,
        });
      }

      const updatedRun = {
        ...existingRun,
        ...patch,
        input: {
          ...existingRun.input,
          ...normalizeRecord(patch.input),
        },
        plan:
          patch.plan === undefined
            ? existingRun.plan
            : normalizeRecord(patch.plan),
        result: {
          ...existingRun.result,
          ...normalizeRecord(patch.result),
        },
        revision: currentRevision + 1,
        updatedAt: patch.updatedAt || now(),
      };
      const normalizedRun = normalizeAgentRun(updatedRun);
      const runKey = buildRunKey({
        accessScope,
        runId,
      });
      const storedRun = {
        ...normalizedRun,
        accessScope: normalizeTaskAccessScope(accessScope),
        scopeKey: buildTaskScopeKey(accessScope),
      };

      runs.set(runKey, storedRun);

      return {
        ...storedRun,
        events: getRunEvents(runKey),
      };
    },

    async updateWithEvent({
      accessScope = {},
      approvalSnapshots = [],
      event,
      expectedRevision,
      lease = null,
      patch = {},
      runId,
    } = {}) {
      if (!normalizeAgentRunEvent(event)) {
        throw new Error("Agent run event requires a type.");
      }

      const runKey = buildRunKey({
        accessScope,
        runId,
      });
      const previousRun = runs.get(runKey);
      const previousEvents = getRunEvents(runKey);
      const previousApprovalSnapshots = new Map(
        getRunApprovalSnapshots(runKey)
      );
      let updatedRun = null;

      try {
        const updateResult = this.update({
          accessScope,
          expectedRevision,
          lease,
          patch,
          runId,
        });
        updatedRun =
          updateResult && typeof updateResult.then === "function"
            ? await updateResult
            : updateResult;

        if (!updatedRun) {
          return null;
        }

        persistApprovalSnapshots({
          approvalSnapshots,
          runKey,
        });
        const eventResult = this.appendEvent({
          accessScope,
          lease,
          event,
          runId,
          statusBefore: previousRun?.status,
        });
        const storedEvent =
          eventResult && typeof eventResult.then === "function"
            ? await eventResult
            : eventResult;

        if (!storedEvent) {
          throw new Error("Agent run update event could not be recorded.");
        }

        return this.get({
          accessScope,
          runId,
        });
      } catch (error) {
        const currentRun = runs.get(runKey);
        const canRollback =
          previousRun &&
          updatedRun &&
          currentRun &&
          normalizeAgentRunRevision(currentRun.revision) ===
            normalizeAgentRunRevision(updatedRun.revision);

        if (canRollback) {
          runs.set(runKey, previousRun);
          eventsByRunKey.set(runKey, previousEvents);
          approvalSnapshotsByRunKey.set(
            runKey,
            previousApprovalSnapshots
          );
        }

        throw error;
      }
    },

    appendEvent({ accessScope = {}, event, lease = null, runId, statusBefore } = {}) {
      const existingRun = this.get({
        accessScope,
        runId,
      });

      if (!existingRun) {
        return null;
      }

      const runKey = buildRunKey({
        accessScope,
        runId,
      });
      assertLease(runKey, lease, statusBefore);
      const events = getRunEvents(runKey);
      const timestamp = now();
      const storedEvent = normalizeAgentRunEvent({
        ...event,
        eventId: event.eventId || `${normalizeText(runId)}:${events.length + 1}`,
        createdAt: event.createdAt || timestamp,
      });

      if (!storedEvent) {
        return null;
      }

      eventsByRunKey.set(runKey, [...events, storedEvent]);
      runs.set(runKey, {
        ...runs.get(runKey),
        updatedAt: timestamp,
      });

      return storedEvent;
    },
  };
};

// Why a run ended, for an error that says so (request-deadline.js
// cancellations, dependency-outage.js outages): its stable code, reason and
// retryable flag, plus the dependency kind and cause code of an outage. Other
// errors keep the plain { message, name } shape.
const RUN_FAILURE_FIELDS = ["causeCode", "code", "dependency", "reason"];

const pickRunFailure = (runFailure) => {
  if (!runFailure || typeof runFailure !== "object") {
    return {};
  }

  const picked = {};

  for (const field of RUN_FAILURE_FIELDS) {
    const value = normalizeText(runFailure[field]);

    if (value) {
      picked[field] = value;
    }
  }

  if (typeof runFailure.retryable === "boolean") {
    picked.retryable = runFailure.retryable;
  }

  return picked;
};

// A completed Capability call wrote outside the run, and its idempotency is
// the adapter's (agent-run-step-replay-safety.js). A run that ends after one
// is not retryable: a client that retries it would repeat the write. (An arXiv
// import is deduplicated by the importer, so it does not count.)
const hasCommittedCapabilityWrite = (steps = []) =>
  (Array.isArray(steps) ? steps : []).some(
    (step) =>
      step?.type === "capability_call" && step?.status === AGENT_RUN_STEP_STATUSES.completed
  );

// A run's and a step's error are what GET /agent-runs/:runId and the run's
// events show: an Error goes through lib/error-text.js; text and a
// { message, name } record were made public where they were built.
const buildRunError = (error) => {
  if (!error) {
    return null;
  }

  return {
    message: error instanceof Error ? serializeError(error, "Agent run failed.") : normalizeText(error),
    name: error instanceof Error ? error.name : "Error",
    ...pickRunFailure(error?.runFailure),
  };
};

const buildStepError = (error) => {
  if (!error) {
    return undefined;
  }

  if (error instanceof Error) {
    return {
      message: normalizeText(serializeError(error, "Step failed.")) || "Step failed.",
      name: normalizeText(error.name) || "Error",
    };
  }

  if (error && typeof error === "object" && !Array.isArray(error)) {
    return {
      message: normalizeText(error.message) || "Step failed.",
      name: normalizeText(error.name) || "Error",
    };
  }

  return {
    message: normalizeText(error) || "Step failed.",
    name: "Error",
  };
};

const buildStepPatch = ({
  detail,
  error,
  input,
  label,
  output,
  type,
} = {}) => {
  const patch = {};

  if (type !== undefined) {
    patch.type = type;
  }
  if (label !== undefined) {
    patch.label = label;
  }
  if (input !== undefined) {
    patch.input = input;
  }
  if (output !== undefined) {
    patch.output = output;
  }
  if (detail !== undefined) {
    patch.detail = detail;
  }
  if (error !== undefined) {
    patch.error = buildStepError(error);
  }

  return patch;
};

const buildNewStepTimestamps = ({ status, timestamp } = {}) => ({
  completedAt:
    status === AGENT_RUN_STEP_STATUSES.completed ||
    status === AGENT_RUN_STEP_STATUSES.failed
      ? timestamp
      : "",
  createdAt: timestamp,
  pausedAt: status === AGENT_RUN_STEP_STATUSES.paused ? timestamp : "",
  startedAt:
    status === AGENT_RUN_STEP_STATUSES.pending ? "" : timestamp,
  updatedAt: timestamp,
});

const getRunStepEventType = ({ eventType, status } = {}) =>
  normalizeText(eventType) ||
  AGENT_RUN_STEP_STATUS_EVENTS[status] ||
  "step_updated";

const NEW_AGENT_RUN_STEP_STATUSES = new Set([
  AGENT_RUN_STEP_STATUSES.paused,
  AGENT_RUN_STEP_STATUSES.pending,
  AGENT_RUN_STEP_STATUSES.running,
]);

const createInvalidNewRunStepStatusError = (status) => {
  const error = new Error(
    `New agent run steps must start as running, pending, or paused: ${status}.`
  );
  error.status = 409;
  return error;
};

const getNewRunStepStatus = (status) => {
  if (status === undefined) {
    return AGENT_RUN_STEP_STATUSES.pending;
  }
  if (!isKnownAgentRunStepStatus(status)) {
    throw createUnsupportedAgentRunStepStatusError(status);
  }

  const normalizedStatus = normalizeAgentRunStepStatus(status);

  if (!NEW_AGENT_RUN_STEP_STATUSES.has(normalizedStatus)) {
    throw createInvalidNewRunStepStatusError(normalizedStatus);
  }

  return normalizedStatus;
};

const getRequestedRunStepStatus = (status) =>
  status === undefined ? undefined : normalizeAgentRunStepStatus(status);

const assertNewRunStepEventType = ({ eventType, status } = {}) => {
  if (status !== AGENT_RUN_STEP_STATUSES.pending || normalizeText(eventType)) {
    return;
  }

  const error = new Error(
    "Pending agent run step creation requires an explicit eventType."
  );
  error.status = 400;
  throw error;
};

const AGENT_RUN_STEP_MUTABLE_STATUSES = new Set([
  AGENT_RUN_STATUSES.running,
  AGENT_RUN_STATUSES.waitingForUser,
]);
const TERMINAL_AGENT_RUN_STATUSES = new Set([
  AGENT_RUN_STATUSES.canceled,
  AGENT_RUN_STATUSES.completed,
  AGENT_RUN_STATUSES.failed,
]);

const assertAgentRunAcceptsStepMutation = (status) => {
  const normalizedStatus = normalizeAgentRunStatus(status);

  if (AGENT_RUN_STEP_MUTABLE_STATUSES.has(normalizedStatus)) {
    return;
  }

  const error = new Error(
    `Agent run steps cannot be changed while run is ${normalizedStatus}.`
  );
  error.status = 409;
  throw error;
};

const TERMINAL_AGENT_RUN_STEP_STATUSES = new Set([
  AGENT_RUN_STEP_STATUSES.completed,
  AGENT_RUN_STEP_STATUSES.failed,
  AGENT_RUN_STEP_STATUSES.skipped,
]);
const ACTIVE_AGENT_RUN_STEP_STATUSES = new Set([
  AGENT_RUN_STEP_STATUSES.paused,
  AGENT_RUN_STEP_STATUSES.pending,
  AGENT_RUN_STEP_STATUSES.running,
]);

const mergePersistedRunStepSnapshot = ({
  currentStep,
  incomingStep,
} = {}) => {
  if (!currentStep) {
    return incomingStep;
  }

  const currentStepIsTerminal = TERMINAL_AGENT_RUN_STEP_STATUSES.has(
    currentStep.status
  );

  if (!currentStepIsTerminal) {
    assertAgentRunStepStatusTransition({
      from: currentStep.status,
      to: incomingStep.status,
    });
  }
  const hasPersistedStepType = currentStep.type !== "step";
  const hasPersistedLabel =
    currentStep.label !== "step" || hasPersistedStepType;

  return {
    ...incomingStep,
    type: hasPersistedStepType ? currentStep.type : incomingStep.type,
    kind: hasPersistedStepType ? currentStep.kind : incomingStep.kind,
    status: currentStepIsTerminal ? currentStep.status : incomingStep.status,
    label: hasPersistedLabel ? currentStep.label : incomingStep.label,
    summary: currentStep.summary || incomingStep.summary,
    detail:
      currentStep.detail || incomingStep.detail
        ? {
            ...(incomingStep.detail ?? {}),
            ...(currentStep.detail ?? {}),
          }
        : null,
    parentStepId: currentStep.parentStepId || incomingStep.parentStepId,
    traceStepId: currentStep.traceStepId || incomingStep.traceStepId,
    approvalGateId:
      currentStep.approvalGateId || incomingStep.approvalGateId,
    capabilityId: currentStep.capabilityId || incomingStep.capabilityId,
    capabilityVersion:
      currentStep.capabilityVersion || incomingStep.capabilityVersion,
    input: currentStep.input ?? incomingStep.input,
    attempt: currentStep.attempt,
    retryOfStepId:
      currentStep.retryOfStepId || incomingStep.retryOfStepId,
    decision: currentStep.decision || incomingStep.decision,
    error:
      currentStepIsTerminal
        ? currentStep.status === AGENT_RUN_STEP_STATUSES.failed
          ? currentStep.error ?? incomingStep.error
          : currentStep.error
        : currentStep.error ?? incomingStep.error,
    output:
      currentStepIsTerminal
        ? currentStep.status === AGENT_RUN_STEP_STATUSES.completed
          ? currentStep.output ?? incomingStep.output
          : currentStep.output
        : currentStep.output ?? incomingStep.output,
    createdAt: currentStep.createdAt || incomingStep.createdAt,
    startedAt: currentStep.startedAt || incomingStep.startedAt,
    pausedAt: currentStep.pausedAt || incomingStep.pausedAt,
    completedAt: currentStep.completedAt || incomingStep.completedAt,
    updatedAt: currentStep.updatedAt || incomingStep.updatedAt,
  };
};

const mergeAgentRunStepSnapshots = ({
  currentSteps = [],
  incomingSteps = [],
} = {}) => {
  const normalizedCurrentSteps = normalizeAgentRunSteps(currentSteps);
  const normalizedIncomingSteps = normalizeAgentRunSteps(incomingSteps);
  const currentStepsById = new Map(
    normalizedCurrentSteps.map((step) => [step.id, step])
  );

  // Completion callers provide the full logical trace snapshot in display
  // order. A CAS retry may reveal newer persisted-only steps; append those,
  // but never let the older snapshot regress a terminal execution lifecycle.
  const mergedSteps = normalizedIncomingSteps.reduce(
    (steps, step) =>
      upsertAgentRunStep({
        steps,
        step: mergePersistedRunStepSnapshot({
          currentStep: currentStepsById.get(step.id),
          incomingStep: step,
        }),
      }),
    normalizedCurrentSteps
  );
  const mergedStepsById = new Map(
    mergedSteps.map((step) => [step.id, step])
  );
  const orderedStepIds = [
    ...normalizedIncomingSteps,
    ...normalizedCurrentSteps,
  ].map((step) => step.id);

  return [...new Set(orderedStepIds)]
    .map((stepId) => mergedStepsById.get(stepId))
    .filter(Boolean);
};

const getActiveAgentRunStep = (steps = []) =>
  normalizeAgentRunSteps(steps).find((step) =>
    ACTIVE_AGENT_RUN_STEP_STATUSES.has(step.status)
  ) ?? null;

const isRunMarkedForManualRecovery = (run) =>
  run?.result?.recovery?.mode === "manual";

const createActiveRunStepCompletionConflictError = ({ status, step } = {}) => {
  const error = new Error(
    `Agent run cannot become ${status} with concurrent active step ${step.id} (${step.status}).`
  );
  error.code = "AGENT_RUN_ACTIVE_STEP_CONFLICT";
  error.status = 409;
  return error;
};

const assertExecutionGraphRunOwner = ({ expectedResumeClaimId = null, run } = {}) => {
  const checkpoint = run?.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];

  if (!checkpoint) {
    return false;
  }

  if (
    // The operator's mark fences a graph that can still execute. A settled one
    // has nothing left to fence: a gate approved after the mark ends its run.
    (isRunMarkedForManualRecovery(run) &&
      !SETTLED_EXECUTION_GRAPH_CHECKPOINT_PHASES.has(checkpoint.phase)) ||
    !isExecutionGraphCheckpointIntact(checkpoint) ||
    normalizeText(checkpoint.resumeClaim?.claimId) !==
      normalizeText(expectedResumeClaimId)
  ) {
    const error = new Error(
      "Agent run completion conflicts with the persisted graph owner."
    );
    error.code = "AGENT_GRAPH_EXECUTION_FENCED";
    error.status = 409;
    throw error;
  }

  return true;
};

// The graph phases after which no LangGraph superstep can follow: only a
// save of one of these may drop the thread record (saveExecutionGraphCheckpoint).
const SETTLED_EXECUTION_GRAPH_CHECKPOINT_PHASES = new Set(["completed", "partial"]);

/**
 * The fence every LangGraph record write passes, decided on the run snapshot
 * the same revision CAS commits against. It is the graph-writer rule of
 * recordRunStep and assertExecutionGraphRunOwner, so a LangGraph superstep is
 * owned by exactly the worker that owns the graph's node steps:
 *   - the run is running and not handed to an operator. A run that waits for
 *     the user has no LangGraph writer: nothing parks a graph at a gate or
 *     resumes its thread any more (ADR 0001 phase 11), and every invocation
 *     starts a fresh thread on a running run (run-execution-graph.js);
 *   - with a graph checkpoint (the custom-Skill DAG's): the graph phase is
 *     running, the checkpoint digest reseals, and its resume claim
 *     is the writer's (null for the original request's worker, the UUID
 *     claimExecutionGraphResume issued for a startup-recovery worker). A
 *     settled graph has no LangGraph writer: the runner writes the final
 *     phase only after LangGraph has stopped writing. Neither has a
 *     checkpoint this runtime does not write (the removed v3 unified
 *     graph's), which never reseals.
 *   - without one: the writer holds no claim, since there is no graph it
 *     could have claimed.
 * A stale worker's next superstep therefore fails as soon as a recovery
 * worker claims the graph or an operator takes the run.
 */
const assertLangGraphCheckpointWriter = ({ graphResumeClaimId = null, run } = {}) => {
  const checkpoint = run?.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];
  const expectedClaimId = normalizeText(graphResumeClaimId);

  if (
    run?.status !== AGENT_RUN_STATUSES.running ||
    isRunMarkedForManualRecovery(run) ||
    (checkpoint
      ? checkpoint.phase !== "running" ||
        !isExecutionGraphCheckpointIntact(checkpoint) ||
        normalizeText(checkpoint.resumeClaim?.claimId) !== expectedClaimId
      : expectedClaimId !== "")
  ) {
    const error = new Error(
      "LangGraph checkpoint writer does not own the run's running graph."
    );
    error.code = "AGENT_GRAPH_EXECUTION_FENCED";
    error.status = 409;
    throw error;
  }
};

const DEFAULT_AGENT_RUN_MUTATION_RETRIES = 32;

const buildAgentRunCursorKey = ({ accessScope = {}, runId } = {}) =>
  `${buildTaskScopeKey(normalizeTaskAccessScope(accessScope))}\u0000${normalizeText(runId)}`;

/**
 * The run snapshot one invocation (one /chat request or one graph resume)
 * last wrote or read, carried through its call chain so its next mutation
 * does not first re-read the row it has just written.
 *
 * It is an optimistic CAS base, never a cache. A mutation decided on it
 * commits only when the stored revision still equals the snapshot's revision,
 * which makes the snapshot exactly the stored row. Every other outcome (a
 * revision conflict, a no-op, a rejected mutation) is decided again from a
 * fresh read with the method's full retry budget, so it behaves exactly as if
 * the cursor had not been passed. One method opts out of that for its no-ops
 * (mutateStoredRun's acceptCursorNoOp): the LangGraph record's, whose
 * decision reads nothing but that record, which only the invocation's own
 * checkpointer writes and every commit of which the cursor remembers, so the
 * snapshot's record is the stored one and a decision to write nothing needs
 * no read to confirm it. Its event list is the stored list as of the
 * write or read that produced it (the PostgreSQL CAS locks the run row before
 * its snapshot, so a concurrent append that committed first is included) and
 * may lag appends made after it, which do not bump the revision; a mutation
 * whose decision reads events asks for a fresh read instead (see
 * requiresFreshRun). A cursor belongs to one invocation and one (scope, runId)
 * and is never shared between requests.
 */
export const createAgentRunCursor = () => {
  let key = "";
  let snapshot = null;

  return {
    remember({ accessScope = {}, run } = {}) {
      if (!run || !normalizeText(run.runId)) {
        return;
      }

      const nextKey = buildAgentRunCursorKey({
        accessScope,
        runId: run.runId,
      });

      if (
        key === nextKey &&
        snapshot &&
        normalizeAgentRunRevision(snapshot.revision) >
          normalizeAgentRunRevision(run.revision)
      ) {
        // Concurrent graph nodes settle in any order; keep the newest.
        return;
      }

      key = nextKey;
      snapshot = structuredClone(run);
    },

    read({ accessScope = {}, runId } = {}) {
      return snapshot &&
        key === buildAgentRunCursorKey({ accessScope, runId })
        ? structuredClone(snapshot)
        : null;
    },

    // The public projection of the latest known snapshot, for a caller that
    // only builds a payload from it (the CAS base is still checked on write).
    peek({ accessScope = {}, runId } = {}) {
      const run = this.read({ accessScope, runId });

      return run ? stripInternalRunFields(run) : null;
    },
  };
};

const rememberRunInCursor = ({ accessScope, run, runCursor } = {}) => {
  if (run && typeof runCursor?.remember === "function") {
    runCursor.remember({ accessScope, run });
  }
};

const readRunFromCursor = ({ accessScope, runCursor, runId } = {}) =>
  typeof runCursor?.read === "function"
    ? runCursor.read({ accessScope, runId })
    : null;

export const createAgentRunService = ({
  agentRunStore = createInMemoryAgentRunStore(),
  leaseTtlMs,
} = {}) => {
  const leases = typeof agentRunStore.acquireLease === "function"
    ? createAgentRunLeaseScope({ store: agentRunStore, ttlMs: leaseTtlMs })
    : null;
  // Decide a mutation against one stored run snapshot. Returns null when the
  // mutation declines (no-op); throws when the decision rejects it.
  const decideRunMutation = async ({
    allowRetryTransition,
    existingRun,
    includeGraphCheckpoint,
    includeLangGraphCheckpoint = false,
    mutate,
  }) => {
    // The LangGraph record never rides on the run projection (see
    // stripInternalRunFields); its own methods get it as a second argument.
    const mutation = await mutate(
      stripInternalRunFields(existingRun, { includeGraphCheckpoint }),
      includeLangGraphCheckpoint
        ? { langGraphCheckpoint: readLangGraphCheckpointRecord(existingRun) }
        : undefined
    );

    if (!mutation) {
      return null;
    }

    const patch = mutation.patch ?? mutation;

    if (
      !includeGraphCheckpoint &&
      Object.hasOwn(normalizeRecord(patch.result), EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY)
    ) {
      const error = new Error(
        "Execution graph checkpoint requires the scoped checkpoint API."
      );
      error.code = "AGENT_GRAPH_CHECKPOINT_PRIVATE_FIELD";
      error.status = 409;
      throw error;
    }

    if (
      !includeLangGraphCheckpoint &&
      Object.hasOwn(normalizeRecord(patch.result), LANGGRAPH_CHECKPOINT_RESULT_KEY)
    ) {
      // Every other method is refused, the graph-checkpoint ones included:
      // nothing may forge, replace or drop the record past
      // mutateLangGraphCheckpointRecord's writer fence.
      const error = new Error(
        "LangGraph checkpoint requires the scoped checkpoint API."
      );
      error.code = "AGENT_GRAPH_CHECKPOINT_PRIVATE_FIELD";
      error.status = 409;
      throw error;
    }

    if (patch.status !== undefined) {
      assertAgentRunStatusTransition({
        allowRetryTransition,
        from: existingRun.status,
        to: patch.status,
      });
    }

    if (
      TERMINAL_AGENT_RUN_STATUSES.has(existingRun.status) &&
      !allowRetryTransition
    ) {
      const error = new Error(
        `Terminal agent run cannot be updated: ${existingRun.status}.`
      );
      error.status = 409;
      throw error;
    }

    return mutation;
  };

  // One revision CAS of a decided mutation on existingRun. Throws the store's
  // revision conflict when existingRun is no longer the stored revision.
  const commitRunMutation = async ({
    accessScope,
    existingRun,
    mutation,
    reuseBaseEvents = false,
    runId,
  }) => {
    const patch = mutation.patch ?? mutation;
    const approvalSnapshots = toArray(mutation.approvalSnapshots);

    if (approvalSnapshots.length > 0 && !agentRunStore.updateWithEvent) {
      throw new Error(
        "Agent run store cannot atomically persist approval execution snapshots."
      );
    }

    const updateOptions = {
      accessScope,
      lease: leases?.forWrite({ accessScope, runId }),
      // The store merges the patch onto this exact snapshot instead of
      // reading the row again; the revision CAS still guards the write.
      baseRun: existingRun,
      expectedRevision: normalizeAgentRunRevision(existingRun.revision),
      runId,
      patch,
    };
    const atomicEvent = Boolean(mutation.event && agentRunStore.updateWithEvent);
    const updatedRun = atomicEvent
      ? await agentRunStore.updateWithEvent({
          ...updateOptions,
          approvalSnapshots,
          event: mutation.event,
        })
      : await agentRunStore.update?.({
          ...updateOptions,
          // An event-less write whose caller takes the base's event list as
          // the returned run's (see mutateStoredRun): the PostgreSQL store
          // then skips the event-list read its plain UPDATE cannot return.
          ...(reuseBaseEvents ? { reuseBaseEvents: true } : {}),
        });

    if (updatedRun && mutation.event && !agentRunStore.updateWithEvent) {
      await agentRunStore.appendEvent?.({
        accessScope,
        lease: leases?.forWrite({ accessScope, runId }),
        event: mutation.event,
        runId,
      });
    }

    return {
      applied: Boolean(updatedRun),
      // The run the write returned already holds the committed row and, for
      // an atomic event, the event; a store that appends it separately is
      // re-read by the caller, as before.
      current: Boolean(updatedRun) && (atomicEvent || !mutation.event),
      run: updatedRun ? stripInternalRunFields(updatedRun) : null,
      storedRun: updatedRun ?? null,
      value: mutation.value ?? null,
    };
  };

  // `reuseBaseEvents`: the returned run of an event-less write carries the
  // event list of the snapshot it was decided on (the cursor's, or this
  // method's own fresh read) instead of a list read after the write. Only for
  // a method whose decision never reads events and whose callers never
  // answer a read from the returned run: the thread record's. Its cost is the
  // documented cursor staleness (an append between the snapshot and the
  // write is missing until the next read or event-carrying write); its gain
  // is one statement less per LangGraph superstep on PostgreSQL.
  const mutateStoredRun = async ({
    acceptCursorNoOp = false,
    accessScope = {},
    allowRetryTransition = false,
    includeGraphCheckpoint = false,
    includeLangGraphCheckpoint = false,
    maxRetries = 0,
    mutate,
    requiresFreshRun = null,
    reuseBaseEvents = false,
    runCursor = null,
    runId,
  } = {}) => {
    const knownRun = readRunFromCursor({ accessScope, runCursor, runId });

    if (knownRun && !requiresFreshRun?.(knownRun)) {
      // Optimistic attempt on the snapshot this invocation last wrote. Only a
      // committed CAS proves it was the stored revision; a no-op, a rejected
      // decision or a revision conflict falls through to the fresh-read loop
      // below, which decides again exactly as without a cursor. Store errors
      // other than a revision conflict propagate unchanged.
      let mutation = null;
      let decided = false;

      try {
        mutation = await decideRunMutation({
          allowRetryTransition,
          existingRun: knownRun,
          includeGraphCheckpoint,
          includeLangGraphCheckpoint,
          mutate,
        });
        decided = true;
      } catch {
        mutation = null;
      }

      if (!mutation && decided && acceptCursorNoOp) {
        // A decision to write nothing, taken on a snapshot the caller vouches
        // for (see createAgentRunCursor): final without a read, as a no-op
        // from the fresh-read loop would be reported.
        return {
          applied: false,
          current: false,
          run: stripInternalRunFields(knownRun),
          value: null,
        };
      }

      if (mutation) {
        try {
          const committed = await commitRunMutation({
            accessScope,
            existingRun: knownRun,
            mutation,
            reuseBaseEvents,
            runId,
          });

          if (committed.applied) {
            rememberRunInCursor({
              accessScope,
              run: committed.storedRun,
              runCursor,
            });
            return committed;
          }
        } catch (error) {
          if (!isAgentRunRevisionConflictError(error)) {
            throw error;
          }
        }
      }
    }

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const existingRun = await agentRunStore.get?.({
        accessScope,
        runId,
      });

      if (!existingRun) {
        return {
          applied: false,
          current: false,
          run: null,
          value: null,
        };
      }

      rememberRunInCursor({ accessScope, run: existingRun, runCursor });

      const mutation = await decideRunMutation({
        allowRetryTransition,
        existingRun,
        includeGraphCheckpoint,
        includeLangGraphCheckpoint,
        mutate,
      });

      if (!mutation) {
        return {
          applied: false,
          current: false,
          run: stripInternalRunFields(existingRun),
          value: null,
        };
      }

      try {
        const committed = await commitRunMutation({
          accessScope,
          existingRun,
          mutation,
          reuseBaseEvents,
          runId,
        });

        rememberRunInCursor({
          accessScope,
          run: committed.storedRun,
          runCursor,
        });
        return committed;
      } catch (error) {
        if (
          !isAgentRunRevisionConflictError(error) ||
          attempt >= maxRetries
        ) {
          throw error;
        }
      }
    }

    throw createAgentRunRevisionConflictError({
      runId,
    });
  };

  return {
  withRunLease: leases?.withRunLease,

  async initialize() {
    return agentRunStore.initialize?.() ?? true;
  },

  async createRun({
    accessScope = {},
    goal,
    input = {},
    plan = {},
    runCursor = null,
    runId = randomUUID(),
    status = AGENT_RUN_STATUSES.running,
  } = {}) {
    const initialStatus = assertInitialAgentRunStatus(status);
    const runSnapshot = {
      runId,
      status: initialStatus,
      goal,
      input,
      plan,
    };
    const creationEvent = {
      type: "run_created",
      payload: {
        status: initialStatus,
      },
    };
    const lease = leases?.forCreation();
    const run = agentRunStore.createWithEvent
      ? await agentRunStore.createWithEvent({
          accessScope,
          event: creationEvent,
          lease,
          run: runSnapshot,
        })
      : await agentRunStore.create({
          accessScope,
          lease,
          run: runSnapshot,
        });

    leases?.created({ accessScope, runId: run.runId }, lease);
    let storedRun = run;

    if (!agentRunStore.createWithEvent) {
      await this.appendRunEvent({
        accessScope,
        runId: run.runId,
        ...creationEvent,
      });
      storedRun = await agentRunStore.get({
        accessScope,
        runId: run.runId,
      });
    }

    // createWithEvent returns the inserted row with its creation event, which
    // is the whole stored run: reading it back would return the same row.
    rememberRunInCursor({ accessScope, run: storedRun, runCursor });

    return stripInternalRunFields(storedRun);
  },

  async appendRunEvent({
    accessScope = {},
    runId,
    type,
    payload = {},
  } = {}) {
    return agentRunStore.appendEvent?.({
      accessScope,
      lease: leases?.forWrite({ accessScope, runId }),
      runId,
      event: {
        type,
        payload,
      },
    });
  },

  async updateRun({
    accessScope = {},
    runCursor = null,
    runId,
    patch = {},
  } = {}) {
    const mutation = await mutateStoredRun({
      accessScope,
      runCursor,
      runId,
      mutate: () => ({ patch }),
    });

    return mutation.run;
  },

  /**
   * `expectedGraphResumeClaimId` lets the recovery worker that owns a graph
   * resume claim hand that run to an operator after its own resume failed
   * (its work has stopped: the scheduler awaits every in-flight node before
   * it throws). Without it, a claimed run is never marked.
   */
  async markManualRecovery({
    accessScope = {},
    expectedGraphResumeClaimId = null,
    recovery = {},
    runId,
  } = {}) {
    if (typeof agentRunStore.updateWithEvent !== "function") {
      throw new Error(
        "Agent run store cannot atomically persist manual recovery and its event."
      );
    }

    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      runId,
      mutate: (run) => {
        const checkpoint = run.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];

        // The decision to stop a graph and the manual-recovery event must win
        // the same revision CAS as a graph resume claim or node transition.
        // Never change a run already owned by a resume worker.
        const expectedClaimId = normalizeText(expectedGraphResumeClaimId);

        if (
          TERMINAL_AGENT_RUN_STATUSES.has(run.status) ||
          // A mark parks its run as waiting. One that is running again was
          // approved or retried since, so this interruption is a new one.
          (run.status !== AGENT_RUN_STATUSES.running &&
            (isRunMarkedForManualRecovery(run) ||
              toArray(run.events).some((event) => event.type === "manual_recovery_required"))) ||
          (expectedClaimId
            ? normalizeText(checkpoint?.resumeClaim?.claimId) !== expectedClaimId
            : Boolean(checkpoint?.resumeClaim))
        ) {
          return null;
        }

        const status = run.status === AGENT_RUN_STATUSES.running
          ? AGENT_RUN_STATUSES.waitingForUser
          : run.status;
        const nextRecovery = {
          ...recovery,
          mode: "manual",
          originalStatus: run.status,
        };

        return {
          event: {
            type: "manual_recovery_required",
            payload: {
              mode: "manual",
              originalStatus: run.status,
              reason: nextRecovery.reason,
              requestedMode: nextRecovery.requestedMode,
              status,
              stepId: nextRecovery.stepId ?? null,
              stepType: nextRecovery.stepType ?? null,
            },
          },
          patch: {
            result: { recovery: nextRecovery },
            status,
          },
          value: true,
        };
      },
    });

    return {
      marked: mutation.applied,
      run: mutation.run,
    };
  },

  async getExecutionGraphCheckpoint({ accessScope = {}, runCursor = null, runId } = {}) {
    const run = await agentRunStore.get?.({ accessScope, runId });

    if (!run) {
      return null;
    }

    rememberRunInCursor({ accessScope, run, runCursor });

    const checkpoint = run.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];

    return checkpoint
      ? {
          checkpoint: structuredClone(checkpoint),
          steps: structuredClone(run.steps ?? []),
        }
      : null;
  },

  async claimExecutionGraphResume({
    accessScope = {},
    checkpointDigest,
    expectedPreviousClaimId = null,
    runId,
  } = {}) {
    const claimId = randomUUID();
    const lease = leases?.forWrite({ accessScope, runId });
    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      runId,
      mutate: (run) => {
        const previous = run.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];

        if (
          !previous ||
          isRunMarkedForManualRecovery(run) ||
          // A graph in a terminal phase stays with an operator.
          previous.phase !== "running" ||
          previous.digest !== checkpointDigest ||
          !isExecutionGraphCheckpointIntact(previous) ||
          (previous.resumeClaim && !(
            expectedPreviousClaimId &&
            previous.resumeClaim.claimId === expectedPreviousClaimId &&
            Number.isSafeInteger(previous.resumeClaim.leaseEpoch) &&
            previous.resumeClaim.leaseEpoch > 0 &&
            previous.resumeClaim.leaseEpoch < lease?.epoch
          )) ||
          toArray(run.steps).some(
            (step) =>
              step.type === GRAPH_NODE_STEP_TYPE &&
              Boolean(findCheckpointGraphNode(previous, normalizeText(step.id))) &&
              ACTIVE_AGENT_RUN_STEP_STATUSES.has(step.status)
          ) ||
          toArray(run.approvalGates).some((gate) => gate.status === "pending") ||
          ![AGENT_RUN_STATUSES.running, AGENT_RUN_STATUSES.waitingForUser].includes(
            run.status
          )
        ) {
          return null;
        }

        const checkpoint = updateExecutionGraphCheckpoint(previous, {
          resumeClaim: {
            claimId,
            ...(lease ? { leaseEpoch: lease.epoch } : {}),
            claimedAt: new Date().toISOString(),
          },
        });

        return {
          event: {
            type: "skill_graph_resume_claimed",
            payload: {
              sequence: checkpoint.sequence,
              version: checkpoint.version,
            },
          },
          patch: {
            result: { [EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY]: checkpoint },
          },
          value: checkpoint,
        };
      },
    });

    return mutation.applied
      ? { checkpoint: structuredClone(mutation.value), claimed: true }
      : { checkpoint: null, claimed: false };
  },

  /**
   * One revision CAS of the graph checkpoint, with its skill_graph_checkpointed
   * event. `dropLangGraphRecord: true` also clears the LangGraph thread record
   * (rag/langgraph/checkpointer.js) in that same CAS, and is accepted only
   * for a settled graph (phase completed or partial): it is for the graph's
   * final save, so a finished run never carries a thread, while a running
   * graph keeps its thread. The
   * drop rides on this save's own fences (owner, sequence,
   * resume claim, run status), which admit exactly the worker that owns the
   * graph, the one whose checkpointer wrote the thread. A run without a
   * record gets no tombstone (absent and null both read as no record).
   */
  async saveExecutionGraphCheckpoint({
    accessScope = {},
    checkpoint,
    dropLangGraphRecord = false,
    runCursor = null,
    runId,
  } = {}) {
    if (!checkpoint || !isExecutionGraphCheckpointIntact(checkpoint)) {
      throw new Error("Execution graph checkpoint has an invalid digest.");
    }

    if (typeof dropLangGraphRecord !== "boolean") {
      throw new TypeError("dropLangGraphRecord must be a boolean.");
    }

    if (
      dropLangGraphRecord &&
      !SETTLED_EXECUTION_GRAPH_CHECKPOINT_PHASES.has(checkpoint.phase)
    ) {
      throw new TypeError(
        "The LangGraph record can be dropped only with a settled graph checkpoint."
      );
    }

    const requestedScope = normalizeTaskAccessScope(accessScope);
    if (
      !isDeepStrictEqual(
        normalizeTaskAccessScope(checkpoint.owner?.accessScope),
        requestedScope
      )
    ) {
      const error = new Error("Execution graph checkpoint scope does not match the run.");
      error.code = "AGENT_GRAPH_CHECKPOINT_OWNER_MISMATCH";
      error.status = 409;
      throw error;
    }

    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      // Only a drop may name the record key in its patch (decideRunMutation
      // refuses it otherwise); the record itself is read, never changed, by
      // anything else here.
      includeLangGraphCheckpoint: dropLangGraphRecord,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      runCursor,
      runId,
      mutate: (run, { langGraphCheckpoint = null } = {}) => {
        const previous = run.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];
        // The tombstone, when there is a thread to drop.
        const recordPatch =
          dropLangGraphRecord && langGraphCheckpoint !== null
            ? { [LANGGRAPH_CHECKPOINT_RESULT_KEY]: null }
            : {};

        if (isRunMarkedForManualRecovery(run)) {
          const error = new Error(
            "Execution graph cannot change after manual recovery was required."
          );
          error.code = "AGENT_GRAPH_EXECUTION_FENCED";
          error.status = 409;
          throw error;
        }

        if (
          normalizeText(run.goal) !== checkpoint.owner.question ||
          (Array.isArray(run.input?.docIds) &&
            !isDeepStrictEqual(run.input.docIds, checkpoint.owner.docIds)) ||
          (run.input?.sessionId &&
            normalizeText(run.input.sessionId) !== checkpoint.owner.sessionId) ||
          (run.input?.userId &&
            normalizeText(run.input.userId) !== checkpoint.owner.userId) ||
          (run.plan?.mode &&
            normalizeText(run.plan.mode) !==
              normalizeText(checkpoint.owner.intentPlan?.mode))
        ) {
          const error = new Error("Execution graph checkpoint input does not match the run.");
          error.code = "AGENT_GRAPH_CHECKPOINT_OWNER_MISMATCH";
          error.status = 409;
          throw error;
        }

        // Initial graph ownership and a previously started outer/standalone
        // step are mutually exclusive. This check shares the run-revision CAS
        // with checkpoint insertion, so a generic replay cannot slip between
        // a preflight read and the graph's first durable receipt.
        if (
          !previous &&
          (getActiveAgentRunStep(run.steps) ||
            toArray(run.approvalGates).some((gate) => gate.status === "pending"))
        ) {
          const error = new Error(
            "Execution graph cannot start while another step or approval is active."
          );
          error.code = "AGENT_GRAPH_EXECUTION_FENCED";
          error.status = 409;
          throw error;
        }

        if (previous?.digest === checkpoint.digest) {
          // The checkpoint is already stored. A replayed final save still
          // owes the drop (and nothing else, so no second event) while the
          // replaying worker still owns the running graph; otherwise it is
          // the no-op it always was.
          return Object.keys(recordPatch).length > 0 &&
            run.status === AGENT_RUN_STATUSES.running &&
            isDeepStrictEqual(previous.resumeClaim ?? null, checkpoint.resumeClaim ?? null)
            ? { patch: { result: recordPatch } }
            : null;
        }

        if (
          previous &&
          (!isDeepStrictEqual(previous.owner, checkpoint.owner) ||
            Number(checkpoint.sequence) !== Number(previous.sequence) + 1)
        ) {
          const error = new Error(
            "Execution graph checkpoint conflicts with the stored run."
          );
          error.code = "AGENT_GRAPH_CHECKPOINT_CONFLICT";
          error.status = 409;
          throw error;
        }

        if (
          (previous?.resumeClaim &&
            !isDeepStrictEqual(previous.resumeClaim, checkpoint.resumeClaim)) ||
          (previous && run.status !== AGENT_RUN_STATUSES.running)
        ) {
          const error = new Error(
            "Execution graph checkpoint is owned by a resume claim, or its run is no longer running."
          );
          error.code = "AGENT_GRAPH_EXECUTION_FENCED";
          error.status = 409;
          throw error;
        }

        return {
          event: {
            type: "skill_graph_checkpointed",
            payload: {
              graphRevision: checkpoint.graph?.revision ?? 0,
              phase: checkpoint.phase,
              sequence: checkpoint.sequence,
              version: checkpoint.version,
            },
          },
          patch: {
            result: {
              [EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY]: checkpoint,
              ...recordPatch,
            },
          },
        };
      },
    });

    if (!mutation.run) {
      const error = new Error("Agent run not found.");
      error.status = 404;
      throw error;
    }

    return structuredClone(checkpoint);
  },

  /**
   * The LangGraph checkpointer's record of one run, read fresh from the store
   * (never from a run cursor, which is a CAS base and not a cache). Returns
   * null when the run does not exist in this scope, and { record } otherwise,
   * with record null when there is none or it was tombstoned. Reads are not
   * fenced: a worker that lost its claim may still read, only its writes fail.
   */
  async getLangGraphCheckpointRecord({ accessScope = {}, runId } = {}) {
    const run = await agentRunStore.get?.({ accessScope, runId });

    return run ? { record: readLangGraphCheckpointRecord(run) } : null;
  },

  /**
   * One fenced revision CAS on the LangGraph record. `decide(record)` gets a
   * private copy of the stored record (null when absent) and returns null for
   * a no-op, or { record, value? } where record is the whole next record and
   * null is the tombstone (a result key can be overwritten, never removed).
   * It may be called more than once (a cursor attempt, then each retry after
   * a revision conflict, up to the same 32 retries as every graph write), each
   * time on that attempt's snapshot, so it must decide from its argument
   * alone. The writer fence (assertLangGraphCheckpointWriter) is decided on
   * the same snapshot before `decide` runs.
   *
   * No event is recorded: one per LangGraph superstep and task write would
   * grow every run's event log (and, on PostgreSQL, the events every CAS
   * returns) for a record nothing outside the checkpointer reads
   * (docs/adr/0001-langgraph-runtime.md, write amplification). For the same
   * reason a no-op decided on the run cursor's snapshot is final without a
   * fresh read (acceptCursorNoOp; the cursor's doc says why that snapshot's
   * record is the stored one), so the thread tombstone every invocation
   * writes first costs nothing on a run that holds no thread; and the write
   * does not read the event list back (reuseBaseEvents), because nothing
   * decides on the returned run's events. Returns null when the run does not
   * exist in this scope, else { applied, value }.
   */
  async mutateLangGraphCheckpointRecord({
    accessScope = {},
    decide,
    graphResumeClaimId = null,
    runCursor = null,
    runId,
  } = {}) {
    if (typeof decide !== "function") {
      throw new TypeError("mutateLangGraphCheckpointRecord requires a decide function.");
    }

    const mutation = await mutateStoredRun({
      acceptCursorNoOp: true,
      accessScope,
      includeGraphCheckpoint: true,
      includeLangGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      reuseBaseEvents: true,
      runCursor,
      runId,
      mutate: async (run, { langGraphCheckpoint }) => {
        assertLangGraphCheckpointWriter({ graphResumeClaimId, run });

        const decision = await decide(langGraphCheckpoint);

        if (!decision) {
          return null;
        }

        if (
          !Object.hasOwn(decision, "record") ||
          (decision.record !== null &&
            (typeof decision.record !== "object" || Array.isArray(decision.record)))
        ) {
          throw new TypeError("A LangGraph checkpoint record must be an object or null.");
        }

        return {
          // Only this key: decide cannot reach any other run field. The
          // shallow result merge keeps every other result key, the graph
          // checkpoint included. A copy, since
          // the in-memory store keeps what it is given by reference.
          patch: {
            result: {
              [LANGGRAPH_CHECKPOINT_RESULT_KEY]: structuredClone(decision.record),
            },
          },
          value: decision.value ?? null,
        };
      },
    });

    return mutation.run
      ? { applied: mutation.applied, value: mutation.value }
      : null;
  },

  async completeRun({
    accessScope = {},
    approvalSnapshots = [],
    approvalGates = [],
    decisions = [],
    graphResumeClaimId = null,
    observations = [],
    result = {},
    runCursor = null,
    runId,
    status = AGENT_RUN_STATUSES.completed,
    steps,
  } = {}) {
    const pendingApprovalGate = toArray(approvalGates).find(
      (gate) => gate?.status === "pending"
    );
    const completionEventType =
      status === AGENT_RUN_STATUSES.waitingForUser && pendingApprovalGate
        ? "approval_gate_created"
        : status === AGENT_RUN_STATUSES.waitingForUser
          ? "run_waiting_for_user"
        : status === AGENT_RUN_STATUSES.failed
          ? "run_failed"
          : status === AGENT_RUN_STATUSES.canceled
            ? "run_canceled"
            : "run_completed";
    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      runCursor,
      runId,
      mutate: (existingRun) => {
        const hasGraph = assertExecutionGraphRunOwner({
          expectedResumeClaimId: graphResumeClaimId,
          run: existingRun,
        });

        if (TERMINAL_AGENT_RUN_STATUSES.has(existingRun.status)) {
          if (hasGraph) {
            const error = new Error("Execution graph run was already finalized.");
            error.code = "AGENT_GRAPH_EXECUTION_FENCED";
            error.status = 409;
            throw error;
          }

          assertAgentRunStatusTransition({
            from: existingRun.status,
            to: status,
          });
          return null;
        }

        const mergedSteps =
          steps === undefined
            ? existingRun.steps
            : mergeAgentRunStepSnapshots({
                currentSteps: existingRun.steps,
                incomingSteps: steps,
              });
        const activeStep = TERMINAL_AGENT_RUN_STATUSES.has(status)
          ? getActiveAgentRunStep(mergedSteps)
          : null;

        if (activeStep) {
          throw createActiveRunStepCompletionConflictError({
            status,
            step: activeStep,
          });
        }

        const patch = {
          approvalGates: mergeAgentRunApprovalGates(
            existingRun.approvalGates,
            approvalGates
          ),
          decisions,
          observations,
          result,
          status,
        };

        if (steps !== undefined) {
          patch.steps = mergedSteps;
        }

        return {
          approvalSnapshots,
          event: {
            type: completionEventType,
            payload: {
              ...(pendingApprovalGate
                ? {
                    approvalObjectHash:
                      pendingApprovalGate.approvalObjectHash ?? null,
                    capabilityId: pendingApprovalGate.capabilityId ?? null,
                    gateId: pendingApprovalGate.id ?? null,
                  }
                : {}),
              status,
            },
          },
          patch,
        };
      },
    });
    const run = mutation.run;

    // A committed write returned the stored run with its completion event.
    if (mutation.current) {
      return run;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? run
    );
  },

  async cancelRun({ accessScope = {}, reason = "", runId } = {}) {
    const normalizedReason = normalizeText(reason);
    const mutation = await mutateStoredRun({
      accessScope,
      runId,
      mutate: (existingRun) => {
        if (
          ![
            AGENT_RUN_STATUSES.running,
            AGENT_RUN_STATUSES.waitingForUser,
          ].includes(existingRun.status)
        ) {
          const error = new Error(
            "Only running or waiting agent runs can be canceled."
          );
          error.status = 409;
          throw error;
        }

        return {
          event: {
            type: "run_canceled",
            payload: {
              reason: normalizedReason,
              status: AGENT_RUN_STATUSES.canceled,
            },
          },
          patch: {
            result: {
              canceled: true,
              cancelReason: normalizedReason,
            },
            status: AGENT_RUN_STATUSES.canceled,
          },
        };
      },
    });

    if (!mutation.run) {
      const error = new Error("Agent run not found.");
      error.status = 404;
      throw error;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? mutation.run
    );
  },

  // `status` is failed (the default) or canceled: a run whose client went away
  // ends canceled through this same fenced write (agent.js).
  async failRun({
    accessScope = {},
    error,
    graphResumeClaimId = null,
    runCursor = null,
    runId,
    status = AGENT_RUN_STATUSES.failed,
  } = {}) {
    const builtRunError = buildRunError(error);
    const terminalStatus =
      status === AGENT_RUN_STATUSES.canceled
        ? AGENT_RUN_STATUSES.canceled
        : AGENT_RUN_STATUSES.failed;
    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      // A terminal run carries no LangGraph thread (rag/langgraph/checkpointer.js):
      // the thread of a run that fails or is cancelled inside its graph is
      // dropped in this same CAS, under this method's own graph-owner fence.
      includeLangGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      runCursor,
      runId,
      mutate: (existingRun, { langGraphCheckpoint = null } = {}) => {
        const hasGraph = assertExecutionGraphRunOwner({
          expectedResumeClaimId: graphResumeClaimId,
          run: existingRun,
        });
        const runError =
          builtRunError?.retryable === true && hasCommittedCapabilityWrite(existingRun.steps)
            ? { ...builtRunError, retryable: false }
            : builtRunError;

        // A graph node may already have entered an external Skill call. A
        // second request must not turn the shared run terminal while its
        // lifecycle step is still active, leaving the side effect unrecorded.
        const activeStep = hasGraph
          ? getActiveAgentRunStep(existingRun.steps)
          : null;

        if (activeStep) {
          throw createActiveRunStepCompletionConflictError({
            status: terminalStatus,
            step: activeStep,
          });
        }

        return {
          event:
            terminalStatus === AGENT_RUN_STATUSES.canceled
              ? {
                  type: "run_canceled",
                  payload: {
                    error: runError,
                    reason: runError?.reason ?? "",
                    status: terminalStatus,
                  },
                }
              : {
                  type: "run_failed",
                  payload: {
                    error: runError,
                  },
                },
          patch: {
            error: runError,
            status: terminalStatus,
            // The tombstone (null, the key is never removed), only when there
            // is a thread to drop; a run without one keeps its result as is.
            ...(langGraphCheckpoint !== null
              ? { result: { [LANGGRAPH_CHECKPOINT_RESULT_KEY]: null } }
              : {}),
          },
        };
      },
    });
    const run = mutation.run;

    if (mutation.current) {
      return run;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? run
    );
  },

  async applyApprovalAction({
    accessScope = {},
    action,
    gateId = "",
    payload = {},
    ragService,
    runId,
  } = {}) {
    const normalizedAction = normalizeAction(action);
    const argumentGateId = normalizeText(gateId);
    const payloadGateId = normalizeText(payload.gateId);
    const normalizedGateId = argumentGateId || payloadGateId;

    if (!Object.values(AGENT_RUN_ACTIONS).includes(normalizedAction)) {
      const error = new Error(`Unsupported agent run action: ${action}`);
      error.status = 400;
      throw error;
    }

    if (!normalizedGateId) {
      const error = new Error("gateId is required for approval actions.");
      error.status = 400;
      throw error;
    }

    if (
      argumentGateId &&
      payloadGateId &&
      argumentGateId !== payloadGateId
    ) {
      const error = new Error("Approval action contains conflicting gate ids.");
      error.status = 400;
      throw error;
    }

    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      runId,
      mutate: async (existingRun) => {
        assertStandaloneGraphReplayAllowed({
          gateId: normalizedGateId,
          run: existingRun,
        });

        if (existingRun.status !== AGENT_RUN_STATUSES.waitingForUser) {
          const error = new Error("Agent run is not waiting for user input.");
          error.status = 409;
          throw error;
        }

        const pendingGate = toArray(existingRun.approvalGates).find(
          (gate) =>
            gate?.status === "pending" &&
            getApprovalGateKey(gate) === normalizedGateId
        );

        if (!pendingGate) {
          const error = new Error("Pending approval gate not found.");
          error.status = 404;
          throw error;
        }

        const approvalObjectHash = assertApprovalObjectBinding({
          gate: pendingGate,
          payload,
        });

        if (normalizedAction === AGENT_RUN_ACTIONS.approve) {
          const input = await resolveApprovalExecutionSnapshot({
            accessScope,
            agentRunStore,
            gate: pendingGate,
            runId,
          });
          await assertContractTaskAuthorization({
            accessScope, capabilityId: pendingGate.capabilityId, input, ragService, run: existingRun,
          });
        }

        // A slow snapshot or document read may have spent the request's
        // remaining budget. Leave the gate pending until a live decision.
        throwIfRequestCancelled();
        const updateResult = updateApprovalGatesForAction({
          action: normalizedAction,
          gateId: normalizedGateId,
          gates: existingRun.approvalGates,
          now: () => new Date().toISOString(),
          payload,
        });

        if (!updateResult.matched) {
          const error = new Error("Approval gate not found.");
          error.status = 404;
          throw error;
        }

        const nextStatus =
          normalizedAction === AGENT_RUN_ACTIONS.approve
            ? AGENT_RUN_STATUSES.running
            : AGENT_RUN_STATUSES.completed;
        const stepUpdateResult = applyApprovalActionToSteps({
          action: normalizedAction,
          gate: updateResult.gate,
          steps: existingRun.steps,
        });
        const resultPatch =
          normalizedAction === AGENT_RUN_ACTIONS.deny
            ? {
                approvalDenied: true,
                deniedGateId: getApprovalGateKey(updateResult.gate),
                status: 200,
              }
            : {};

        const taskPlan = resolveContractApproval(existingRun.result?.agentTaskPlan,
          normalizedAction === AGENT_RUN_ACTIONS.approve ? "pending" : "skipped");
        if (taskPlan) {
          resultPatch.agentTaskPlan = taskPlan;
          resultPatch.answer = taskPlan.goals.map(g => g.summary).join("\n");
        }
        return {
          event: {
            type:
              normalizedAction === AGENT_RUN_ACTIONS.approve
                ? "approval_gate_approved"
                : "approval_gate_denied",
            payload: {
              approvalObjectHash,
              capabilityId: updateResult.gate?.capabilityId ?? null,
              gateId: getApprovalGateKey(updateResult.gate),
              reason: normalizeText(payload.reason),
              stepId: stepUpdateResult.gateStep?.id ?? null,
            },
          },
          patch: {
            approvalGates: updateResult.gates,
            result: resultPatch,
            status: nextStatus,
            steps: stepUpdateResult.steps,
          },
          value: {
            gate: updateResult.gate,
            gateStep: stepUpdateResult.gateStep,
          },
        };
      },
    });

    if (!mutation.run) {
      const error = new Error("Agent run not found.");
      error.status = 404;
      throw error;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? mutation.run
    );
  },

  async getApprovedCapabilityExecution({
    accessScope = {},
    approvalObjectHash,
    gateId,
    runId,
  } = {}) {
    const normalizedGateId = normalizeText(gateId);
    const existingRun = await agentRunStore.get?.({
      accessScope,
      runId,
    });

    if (!existingRun) {
      const error = new Error("Agent run not found.");
      error.status = 404;
      throw error;
    }

    if (existingRun.status !== AGENT_RUN_STATUSES.running) {
      throw createApprovalBindingError(
        "Approved capability execution requires a running agent run.",
        "approval_execution_run_not_running"
      );
    }

    const gate = toArray(existingRun.approvalGates).find(
      (candidate) =>
        candidate?.status === "approved" &&
        normalizeText(candidate.id) === normalizedGateId
    );

    if (!gate) {
      throw createApprovalBindingError(
        "Approved capability gate not found.",
        "approved_gate_not_found"
      );
    }

    const expectedHash = assertApprovalObjectBinding({
      gate,
      payload: {
        approvalObjectHash,
      },
    });
    const input = await resolveApprovalExecutionSnapshot({
      accessScope,
      agentRunStore,
      gate,
      runId,
    });

    return {
      approvalObjectHash: expectedHash,
      capabilityId: normalizeText(gate.capabilityId),
      capabilityVersion: normalizeText(gate.capabilityVersion),
      gate: structuredClone(gate),
      input,
    };
  },

  async updateRunStep({
    accessScope = {},
    eventType = "step_updated",
    patch = {},
    runId,
    status,
    stepId,
  } = {}) {
    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      runId,
      mutate: (existingRun) => {
        assertStandaloneGraphReplayAllowed({ run: existingRun, stepId });
        assertAgentRunAcceptsStepMutation(existingRun.status);

        const updateResult = updateAgentRunStep({
          patch,
          status,
          stepId,
          steps: existingRun.steps,
        });

        return updateResult.matched
          ? {
              event: {
                type: eventType,
                payload: {
                  status: updateResult.step.status,
                  stepId: updateResult.step.id,
                },
              },
              patch: {
                steps: updateResult.steps,
              },
              value: updateResult.step,
            }
          : null;
      },
    });

    if (!mutation.applied) {
      return null;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? mutation.run
    );
  },

  async recordRunStep({
    accessScope = {},
    detail,
    error,
    eventType = "",
    graphResumeClaimId = undefined,
    input,
    label,
    output,
    runCursor = null,
    runId,
    status,
    stepId,
    type,
  } = {}) {
    const normalizedStepId = normalizeText(stepId);

    if (!normalizedStepId) {
      return null;
    }

    const patch = buildStepPatch({
      detail,
      error,
      input,
      label,
      output,
      type,
    });
    const mutation = await mutateStoredRun({
      accessScope,
      includeGraphCheckpoint: true,
      maxRetries: DEFAULT_AGENT_RUN_MUTATION_RETRIES,
      // A standalone step next to a persisted graph is admitted by the
      // graph's durable event order (assertStandaloneGraphReplayAllowed),
      // which a cursor snapshot may not hold in full; decide it on a fresh
      // read. Every other step decision depends on revisioned fields only.
      requiresFreshRun: (run) =>
        graphResumeClaimId === undefined &&
        Boolean(run.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY]),
      runCursor,
      runId,
      mutate: (existingRun) => {
        const checkpoint = existingRun.result?.[EXECUTION_GRAPH_CHECKPOINT_RESULT_KEY];
        const existingSteps = normalizeAgentRunSteps(existingRun.steps);
        const existingStep = existingSteps.find(
          (step) => step.id === normalizedStepId
        );

        if (graphResumeClaimId === undefined && checkpoint) {
          const isCheckpointGraphNode = Boolean(
            findCheckpointGraphNode(checkpoint, normalizedStepId)
          );

          if (
            !isExecutionGraphCheckpointIntact(checkpoint) ||
            !["completed", "partial"].includes(checkpoint.phase) ||
            checkpoint.resumeClaim ||
            isCheckpointGraphNode
          ) {
            const error = new Error(
              "Standalone step transition conflicts with an active execution graph."
            );
            error.code = "AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY";
            error.status = 409;
            throw error;
          }

          if (existingStep) {
            assertStandaloneGraphReplayAllowed({
              run: existingRun,
              stepId: normalizedStepId,
            });
          }
        }

        if (graphResumeClaimId !== undefined) {
          const expectedClaimId = normalizeText(graphResumeClaimId);
          const actualClaimId = normalizeText(checkpoint?.resumeClaim?.claimId);
          const graphNode = findCheckpointGraphNode(checkpoint, normalizedStepId);
          const graphStepType = GRAPH_NODE_STEP_TYPE;
          const requestedStatus = getRequestedRunStepStatus(status);
          const startingNode = requestedStatus === AGENT_RUN_STEP_STATUSES.running &&
            type === graphStepType &&
            !existingStep &&
            normalizeText(input?.skillId) === normalizeText(graphNode?.skillId) &&
            normalizeText(input?.nodeId) === normalizeText(graphNode?.nodeId);
          const settlingNode = [
            AGENT_RUN_STEP_STATUSES.completed,
            AGENT_RUN_STEP_STATUSES.failed,
            AGENT_RUN_STEP_STATUSES.paused,
          ].includes(requestedStatus) &&
            existingStep?.type === graphStepType &&
            existingStep.status === AGENT_RUN_STEP_STATUSES.running &&
            normalizeText(existingStep.input?.skillId) === normalizeText(graphNode?.skillId) &&
            normalizeText(existingStep.input?.nodeId) === normalizeText(graphNode?.nodeId);

          // Both node start and settlement are fenced by the same persisted
          // graph claim. A stale worker cannot finish a node after ownership
          // changes, and an unrelated standalone step cannot join the graph.
          if (
            existingRun.status !== AGENT_RUN_STATUSES.running ||
            !checkpoint ||
            checkpoint.phase !== "running" ||
            !isExecutionGraphCheckpointIntact(checkpoint) ||
            expectedClaimId !== actualClaimId ||
            !graphNode ||
            (!startingNode && !settlingNode)
          ) {
            const fenceError = new Error(
              "Execution graph node transition conflicts with the persisted graph owner."
            );
            fenceError.code = "AGENT_GRAPH_EXECUTION_FENCED";
            fenceError.status = 409;
            throw fenceError;
          }
        }

        assertAgentRunAcceptsStepMutation(existingRun.status);
        let requestedStatus = getRequestedRunStepStatus(status);
        let nextSteps = existingSteps;
        let recordedStep = null;

        if (existingStep) {
          const updateResult = updateAgentRunStep({
            patch,
            status,
            stepId: normalizedStepId,
            steps: existingSteps,
          });
          nextSteps = updateResult.steps;
          recordedStep = updateResult.step;
        } else {
          const timestamp = new Date().toISOString();
          const nextStatus = getNewRunStepStatus(status);
          requestedStatus = nextStatus;
          assertNewRunStepEventType({
            eventType,
            status: nextStatus,
          });
          recordedStep = {
            ...buildNewStepTimestamps({
              status: nextStatus,
              timestamp,
            }),
            ...patch,
            id: normalizedStepId,
            status: nextStatus,
          };
          nextSteps = upsertAgentRunStep({
            steps: existingSteps,
            step: recordedStep,
          });
          recordedStep = nextSteps.find(
            (step) => step.id === normalizedStepId
          );
        }

        const typeToRecord = getRunStepEventType({
          eventType,
          status: requestedStatus,
        });

        return {
          event: {
            type: typeToRecord,
            payload: {
              status: recordedStep.status,
              stepId: recordedStep.id,
            },
          },
          patch: {
            steps: nextSteps,
          },
          value: {
            requestedStatus,
            step: recordedStep,
          },
        };
      },
    });

    if (!mutation.applied) {
      return null;
    }

    if (mutation.current) {
      return mutation.run;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? mutation.run
    );
  },

  async retryStep({ accessScope = {}, runId, stepId } = {}) {
    const mutation = await mutateStoredRun({
      allowRetryTransition: true,
      accessScope,
      includeGraphCheckpoint: true,
      runId,
      mutate: (existingRun) => {
        assertStandaloneGraphReplayAllowed({ run: existingRun, stepId });
        if (!isRetryableAgentRunStatus(existingRun.status)) {
          const error = new Error(
            "Agent run steps can only be retried from completed or failed runs."
          );
          error.status = 409;
          throw error;
        }

        // Recheck inside the revision-guarded mutation, including after a
        // concurrent retry has finished between handler preparation and CAS.
        const step = existingRun.steps.find((candidate) => candidate.id === stepId);
        if (!canRetryCapabilityAttempt(existingRun, step)) {
          const error = new Error("This capability attempt is no longer eligible for retry.");
          error.status = 409;
          throw error;
        }

        const retryResult = queueAgentRunStepRetry({
          stepId,
          steps: existingRun.steps,
        });

        if (!retryResult.matched) {
          const error = new Error("Agent run step not found.");
          error.status = 404;
          throw error;
        }

        return {
          event: {
            type: "step_retry_queued",
            payload: {
              retryOfStepId: retryResult.retryStep.retryOfStepId,
              stepId: retryResult.retryStep.id,
            },
          },
          patch: {
            status: AGENT_RUN_STATUSES.running,
            steps: retryResult.steps,
          },
          value: retryResult.retryStep,
        };
      },
    });

    if (!mutation.run) {
      const error = new Error("Agent run not found.");
      error.status = 404;
      throw error;
    }

    return (
      (await this.getRun({
        accessScope,
        runId,
      })) ?? mutation.run
    );
  },

  async getRun({ accessScope = {}, runId } = {}) {
    const run = await agentRunStore.get?.({
      accessScope,
      runId,
    });

    return run ? stripInternalRunFields(run) : null;
  },

  async listRuns({ accessScope = {}, failedStepOnly, status = "", limit, offset, view } = {}) {
    return {
      runs: toArray(
        await agentRunStore.list?.({
          accessScope,
          // Only runs that hold a failed step.
          failedStepOnly,
          status,
          limit,
          offset,
          // "summary": { runId, status, goal, updatedAt } per run.
          view,
        })
      ).map(stripInternalRunFields),
    };
  },

  /**
   * Retention (rag/retention.js): one batch of expired finished runs, or
   * null when the store has no retention delete. See the stores'
   * deleteExpired.
   */
  async deleteExpiredRuns({ cutoff, limit, workspaceCutoffs = [] } = {}) {
    if (typeof agentRunStore.deleteExpired !== "function") {
      return null;
    }

    return agentRunStore.deleteExpired({ cutoff, limit, workspaceCutoffs });
  },

  async listRecoverableRuns({
    expiredOnly = false,
    includeAccessScope = false,
    statuses = [
      AGENT_RUN_STATUSES.running,
      AGENT_RUN_STATUSES.waitingForUser,
    ],
  } = {}) {
    const stripRun = (run) => {
      const publicRun = stripInternalRunFields(run);

      return includeAccessScope
        ? {
            ...publicRun,
            accessScope: run.accessScope,
          }
        : publicRun;
    };

    return {
      runs: toArray(
        await agentRunStore.listRecoverable?.({
          expiredOnly,
          statuses,
        })
      ).map(stripRun),
    };
  },
  };
};

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { buildTaskScopeKey } from "./tasks.js";
import { normalizeText } from "../lib/normalize-text.js";

export const RUN_LEASE_TTL_MS = 30_000;

export const leaseLost = () => Object.assign(
  new Error("Agent run execution lease is no longer valid."),
  { code: "AGENT_RUN_LEASE_LOST", status: 409 }
);

const leaseBusy = () => Object.assign(
  new Error("Another worker owns this agent run."),
  { code: "AGENT_RUN_LEASE_BUSY", status: 409 }
);

// Stores never expose the owner through a run projection. A fresh UUID per
// acquisition also fences a worker after tenant erase and run-id reuse.
export const newRunLease = (ttlMs, epoch = 1) => {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 3 || ttlMs > 2_147_483_647 ||
      !Number.isSafeInteger(epoch) || epoch < 1) {
    throw new RangeError("Invalid agent run lease duration or epoch.");
  }
  return { owner: randomUUID(), epoch, ttlMs };
};

// Run-scoped, not process-scoped: two concurrent requests in one worker
// compete on the same terms as two workers. Detached promises retain their
// expired context and cannot silently fall back to a token-less write.
export const createAgentRunLeaseScope = ({ store, ttlMs = RUN_LEASE_TTL_MS }) => {
  const context = new AsyncLocalStorage();

  const bind = (state, target, lease) => {
    state.target = target;
    state.lease = lease;
    const heartbeat = async () => {
      try {
        if (!await store.renewLease({ ...target, lease })) state.lost = true;
      } catch {
        // A renewal that throws is no proof of loss: the next tick retries.
        // The store refuses a write whose lease has expired or changed owner.
      }
      if (!state.closed && !state.lost) schedule();
    };
    const schedule = () => {
      state.timer = setTimeout(() => { state.renewal = heartbeat(); }, Math.floor(ttlMs / 3));
      state.timer.unref();
    };
    schedule();
  };

  return {
    forCreation() {
      const state = context.getStore();
      if (!state) return null;
      if (!state.create || state.started || state.closed) throw leaseLost();
      state.started = true;
      return newRunLease(ttlMs);
    },
    created(target, lease) {
      if (lease) bind(context.getStore(), target, lease);
    },
    forWrite({ accessScope, runId }) {
      const state = context.getStore();
      if (!state) return null;
      if (!state.lease || state.closed || state.lost ||
          normalizeText(runId) !== state.target.runId ||
          buildTaskScopeKey(accessScope) !== buildTaskScopeKey(state.target.accessScope)) {
        throw leaseLost();
      }
      return state.lease;
    },
    async withRunLease({ accessScope = {}, create = false, expiredOnly = false, recovery = false, runId }, work) {
      const state = { create };
      if (!create) {
        const target = { accessScope, runId: normalizeText(runId) };
        const lease = await store.acquireLease({ ...target, expiredOnly, recovery, ttlMs });
        if (!lease) {
          if (!recovery && !await store.get(target)) {
            throw Object.assign(new Error("Agent run not found."), { status: 404 });
          }
          throw leaseBusy();
        }
        bind(state, target, lease);
      }

      let succeeded = false;
      try {
        const result = await context.run(state, () => work(state.lease?.epoch));
        succeeded = true;
        return result;
      } finally {
        state.closed = true;
        clearTimeout(state.timer);
        await state.renewal;
        if (state.lease && !state.lost) {
          try {
            // An exception before failRun could settle the run must leave its
            // row discoverable by the next expiry sweep.
            state.lost = !await store.releaseLease({
              ...state.target, lease: state.lease, keepIfRunning: !succeeded,
            });
          } catch {
            // The result or error of the work stands; the lease expires.
          }
        }
        if (succeeded && state.lost) throw leaseLost();
      }
    },
  };
};

// An injected service, or one over a store without leases, runs the work
// directly. Both built-in stores enforce outstanding tokens on every write.
export const withAgentRunLease = (service, options, work) =>
  service?.withRunLease ? service.withRunLease(options, work) : work();

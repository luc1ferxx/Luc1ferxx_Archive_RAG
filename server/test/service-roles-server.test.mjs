import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import express from "express";

import { buildHealthReport } from "../health.js";
import { createAgentApp } from "../rag/agent-service/app.js";
import {
  createGracefulShutdown,
  createRoleApp,
  resolveRolePort,
  startServiceRole,
} from "../rag/agent-service/role-server.js";
import { deterministicPlannerAdapter } from "../rag/agent-execution-plan.js";
import { deterministicIntentPlannerAdapter } from "../rag/agent-intent-planner.js";
import { getAgentServiceTimeoutMs, getServiceShutdownGraceMs } from "../rag/config.js";
import { resetServiceClients, SERVICE_CLIENT_ERROR_CODES } from "../rag/service-client.js";
import { SERVICE_TOKEN_HEADER, signServiceToken } from "../rag/service-identity.js";
import { configureRagDataDirectory, getRagDataDirectory } from "../rag/storage.js";
import {
  configureTenantUsageLedger,
  createTenantUsageLedger,
  recordTenantUsage,
} from "../rag/tenant-usage.js";
import { describeChunkProfile } from "../rag/chunk-profile.js";
import { resetVectorStore } from "../rag/vector-store.js";
import { configurePgvectorRuntime, resetPgvectorRuntime } from "../rag/vector-store-pgvector.js";
import { invalidateIndexVersionSnapshot } from "../rag/vector-store-pgvector-versions.js";
import { buildRetrievalHealthReport } from "../rag/retrieval-service/app.js";
import { createFakeVersionDatabase } from "./pgvector-version-fake-database.mjs";

// Start-up, graceful shutdown, and health for the split-deployment roles
// (rag/agent-service/role-server.js, health.js). Everything listens on port 0
// with in-memory stores and the local vector store; no database is touched.

process.env.VECTOR_STORE_PROVIDER = "local";
process.env.RAG_HYBRID_ENABLED = "false";

const SERVICE_KEYS = `roles-server:${"q".repeat(48)}`;
process.env.INTERNAL_SERVICE_KEYS = SERVICE_KEYS;

const quietLogger = { error() {}, log() {}, warn() {} };

const okHealthService = {
  buildHealthReport: async () => ({ checks: {}, status: "ok" }),
  runStartupHealthChecks: async () => ({ checks: {}, status: "ok" }),
};

const createDeferred = () => {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });

  return { promise, resolve };
};

const createStubRagService = ({ chat } = {}) => {
  const documents = new Map([["doc-1", { docId: "doc-1", fileName: "notes.pdf" }]]);

  return {
    chat: async (...args) =>
      chat ? chat(...args) : { citations: [], text: "The amount is 5 [Source 1]." },
    getDocument: (docId) => documents.get(docId) ?? null,
    initializeDocumentRegistry: async () => [],
    initializeSessionMemory: async () => true,
    listDocuments: () => [...documents.values()],
  };
};

const appOptions = (overrides = {}) => ({
  chatMcp: async () => ({ text: "web" }),
  executionPlannerAdapter: deterministicPlannerAdapter,
  healthService: okHealthService,
  intentPlannerAdapter: deterministicIntentPlannerAdapter,
  ragService: createStubRagService(),
  ...overrides,
});

const withEnvironment = async (overrides, work) => {
  const previous = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, process.env[key]])
  );

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await work();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

const findClosedPort = async () => {
  const server = createServer();

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  return port;
};

const createExitSpy = () => {
  const codes = [];

  return { codes, exit: (code) => codes.push(code) };
};

const tenantToken = () =>
  signServiceToken({
    accessScope: { authenticated: false, userId: "", workspaceId: "" },
    audience: "agent",
    issuer: "api",
  });

const askAgent = (baseUrl) =>
  fetch(`${baseUrl}/chat`, {
    body: JSON.stringify({ docId: "doc-1", question: "What is the amount?" }),
    headers: { "content-type": "application/json", [SERVICE_TOKEN_HEADER]: tenantToken() },
    method: "POST",
  });

test("role agent starts, reports its role, and drains in-flight requests on SIGTERM", async () => {
  const release = createDeferred();
  const chatStarted = createDeferred();
  const exitSpy = createExitSpy();
  const signals = new (await import("node:events")).EventEmitter();

  await withEnvironment({ ARCHIVE_RAG_ROLE: "agent" }, async () => {
    const started = await startServiceRole({
      appOptions: appOptions({
        ragService: createStubRagService({
          chat: async () => {
            chatStarted.resolve();
            await release.promise;

            return { citations: [], text: "The amount is 5 [Source 1]." };
          },
        }),
      }),
      exit: exitSpy.exit,
      graceMs: 5000,
      host: "127.0.0.1",
      logger: quietLogger,
      port: 0,
      role: "agent",
      signals,
    });
    const baseUrl = `http://127.0.0.1:${started.port}`;

    assert.deepEqual(await (await fetch(`${baseUrl}/livez`)).json(), {
      role: "agent",
      status: "ok",
    });

    const inFlight = askAgent(baseUrl);

    await chatStarted.promise;
    signals.emit("SIGTERM");

    // No new connections once draining started.
    await assert.rejects(
      fetch(`${baseUrl}/livez`, { headers: { connection: "close" } })
    );
    assert.deepEqual(exitSpy.codes, []);

    release.resolve();

    const answer = await inFlight;

    assert.equal(answer.status, 200);
    await started.shutdown("SIGTERM");
    assert.deepEqual(exitSpy.codes, [0]);
  });
});

test("requests still running when the grace period ends are cut, then the process exits", async () => {
  const release = createDeferred();
  const chatStarted = createDeferred();
  const exitSpy = createExitSpy();

  await withEnvironment({ ARCHIVE_RAG_ROLE: "agent" }, async () => {
    const started = await startServiceRole({
      appOptions: appOptions({
        ragService: createStubRagService({
          chat: async () => {
            chatStarted.resolve();
            await release.promise;

            return { citations: [], text: "late" };
          },
        }),
      }),
      exit: exitSpy.exit,
      graceMs: 50,
      handleSignals: false,
      host: "127.0.0.1",
      logger: quietLogger,
      port: 0,
      role: "agent",
    });
    const inFlight = askAgent(`http://127.0.0.1:${started.port}`);

    await chatStarted.promise;
    await started.shutdown("SIGTERM");

    assert.deepEqual(exitSpy.codes, [0]);
    await assert.rejects(inFlight);
    release.resolve();
  });
});

test("role agent loads LangGraph in the background once it listens", async () => {
  const exitSpy = createExitSpy();
  const calls = [];

  await withEnvironment({ ARCHIVE_RAG_ROLE: "agent" }, async () => {
    const started = await startServiceRole({
      appOptions: appOptions(),
      exit: exitSpy.exit,
      handleSignals: false,
      host: "127.0.0.1",
      logger: quietLogger,
      port: 0,
      role: "agent",
      warmAgentRuntime: async (options) => {
        calls.push(options);

        return { ms: 0, ok: true };
      },
    });

    try {
      assert.deepEqual(calls, [{ logger: quietLogger }]);
      assert.deepEqual(await started.warmUp, { ms: 0, ok: true });
      assert.equal((await fetch(`http://127.0.0.1:${started.port}/livez`)).status, 200);
    } finally {
      await started.shutdown("SIGTERM");
    }

    assert.deepEqual(exitSpy.codes, [0]);
  });
});

test("role agent's default warm-up loads the outer plan's graph module", async () => {
  const exitSpy = createExitSpy();
  const lines = [];
  const logger = { ...quietLogger, log: (line) => lines.push(line) };

  await withEnvironment({ ARCHIVE_RAG_ROLE: "agent" }, async () => {
    const started = await startServiceRole({
      appOptions: appOptions(),
      exit: exitSpy.exit,
      handleSignals: false,
      host: "127.0.0.1",
      logger,
      port: 0,
      role: "agent",
    });

    try {
      assert.equal((await started.warmUp).ok, true);
      assert.ok(
        lines.some((line) =>
          /^\[agent\] LangGraph loaded ahead of the first agent request \(\d+ ms\)\.$/u.test(line)
        ),
        lines.join("\n")
      );
    } finally {
      await started.shutdown("SIGTERM");
    }

    assert.deepEqual(exitSpy.codes, [0]);
  });
});

test("a role refuses to start when the topology has errors", async () => {
  await assert.rejects(
    startServiceRole({
      env: { ARCHIVE_RAG_ROLE: "api", INTERNAL_SERVICE_KEYS: SERVICE_KEYS },
      logger: quietLogger,
      port: 0,
      role: "api",
    }),
    /Role api cannot start: .*AGENT_SERVICE_URL/u
  );
  await assert.rejects(
    startServiceRole({
      env: { ARCHIVE_RAG_ROLE: "agent" },
      logger: quietLogger,
      port: 0,
      role: "agent",
    }),
    /INTERNAL_SERVICE_KEYS/u
  );
  await assert.rejects(createRoleApp({ role: "all" }), /server\.js starts it/u);
  await assert.rejects(createRoleApp({ role: "edge" }), /Unknown service role/u);
});

test("role api starts the public edge: documents answer while agent routes wait for the agent tier", async () => {
  const exitSpy = createExitSpy();
  const agentUrl = `http://127.0.0.1:${await findClosedPort()}`;

  await withEnvironment({ AGENT_SERVICE_URL: agentUrl, ARCHIVE_RAG_ROLE: "api" }, async () => {
    resetServiceClients();

    const started = await startServiceRole({
      appOptions: appOptions(),
      exit: exitSpy.exit,
      handleSignals: false,
      host: "127.0.0.1",
      logger: quietLogger,
      port: 0,
      role: "api",
    });
    const baseUrl = `http://127.0.0.1:${started.port}`;

    try {
      assert.equal((await fetch(`${baseUrl}/documents`)).status, 200);
      assert.deepEqual(await (await fetch(`${baseUrl}/livez`)).json(), {
        role: "api",
        status: "ok",
      });

      const chat = await fetch(`${baseUrl}/chat`, {
        body: JSON.stringify({ docId: "doc-1", question: "Anything" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });

      assert.equal(chat.status, 503);
      assert.equal((await chat.json()).code, SERVICE_CLIENT_ERROR_CODES.unreachable);
      // The edge does not host the agent tier, so it never loads LangGraph.
      assert.equal(started.warmUp, null);
    } finally {
      await started.shutdown("SIGTERM");
    }

    assert.deepEqual(exitSpy.codes, [0]);
  });
});

// What role retrieval requires: PostgreSQL and a shared
// vector store. The URL is never connected to; the health report is a stub.
const RETRIEVAL_PREFLIGHT_ENVIRONMENT = {
  ARCHIVE_RAG_ROLE: "retrieval",
  DOCCOMPARE_STANDALONE: undefined,
  POSTGRES_DATABASE_URL: "postgres://preflight-only@127.0.0.1:9/never-connected",
  STARTUP_HEALTH_STRICT: undefined,
  VECTOR_STORE_PROVIDER: "pgvector",
};

test("retrieval and model-gateway roles load their own app lazily", async () => {
  const exitSpy = createExitSpy();
  const stops = [];
  const createTierApp = () => {
    const app = express();

    app.get("/livez", (req, res) => res.json({ role: "retrieval", status: "ok" }));
    app.locals.stop = async () => {
      stops.push("stopped");
    };

    return app;
  };

  await withEnvironment(RETRIEVAL_PREFLIGHT_ENVIRONMENT, async () => {
    const started = await startServiceRole({
      exit: exitSpy.exit,
      handleSignals: false,
      host: "127.0.0.1",
      loaders: {
        retrieval: async () => ({
          buildRetrievalHealthReport: async () => ({ checks: {}, status: "ok" }),
          createRetrievalApp: createTierApp,
        }),
      },
      logger: quietLogger,
      port: 0,
      role: "retrieval",
    });

    assert.equal(
      (await (await fetch(`http://127.0.0.1:${started.port}/livez`)).json()).role,
      "retrieval"
    );
    // Only the agent role loads LangGraph.
    assert.equal(started.warmUp, null);
    await started.shutdown("SIGTERM");
  });

  assert.deepEqual(stops, ["stopped"]);
  assert.deepEqual(exitSpy.codes, [0]);

  // The gateway's finalizers close its upstream pools.
  const closed = [];
  const gateway = await createRoleApp({
    loaders: {
      "model-gateway": async () => ({
        createModelGatewayApp: () => {
          const app = express();

          app.locals.modelGateway = { close: () => closed.push("pools") };

          return app;
        },
      }),
    },
    role: "model-gateway",
  });

  for (const finalize of gateway.finalizers) {
    await finalize();
  }

  assert.deepEqual(closed, ["pools"]);

  const missing = Object.assign(
    new Error("Cannot find module '/srv/server/rag/model-gateway/app.js' imported from role-server.js"),
    { code: "ERR_MODULE_NOT_FOUND" }
  );

  await assert.rejects(
    createRoleApp({
      loaders: { "model-gateway": async () => Promise.reject(missing) },
      role: "model-gateway",
    }),
    /Role model-gateway is not available in this build/u
  );
  await assert.rejects(
    createRoleApp({ loaders: { "model-gateway": async () => ({}) }, role: "model-gateway" }),
    /does not export createModelGatewayApp/u
  );
});

test("role retrieval refuses a document registry or an index of its own", async () => {
  const created = [];
  let health = { checks: { vectorStore: { status: "error" } }, status: "error" };
  const loaders = {
    retrieval: async () => ({
      buildRetrievalHealthReport: async () => health,
      createRetrievalApp: () => {
        created.push("app");

        return express();
      },
    }),
  };
  const startRetrieval = (overrides) =>
    withEnvironment({ ...RETRIEVAL_PREFLIGHT_ENVIRONMENT, ...overrides }, () =>
      createRoleApp({ loaders, logger: quietLogger, role: "retrieval" })
    );

  // A per-process index would be searched as a stale copy.
  await assert.rejects(
    startRetrieval({ VECTOR_STORE_PROVIDER: "local" }),
    /Role retrieval cannot start: VECTOR_STORE_PROVIDER=local .*; use pgvector\.$/u
  );
  // Without PostgreSQL the document registry would be this process's own.
  await assert.rejects(
    startRetrieval({ LONG_MEMORY_DATABASE_URL: undefined, POSTGRES_DATABASE_URL: undefined }),
    /Role retrieval cannot start: it needs PostgreSQL/u
  );
  await assert.rejects(
    startRetrieval({ DOCCOMPARE_STANDALONE: "1" }),
    /Role retrieval cannot start: it needs PostgreSQL/u
  );
  // A failing start-up health report stops the start only when strict.
  await assert.rejects(
    startRetrieval({ STARTUP_HEALTH_STRICT: "true" }),
    /startup health check failed \(vectorStore=error\)/u
  );
  assert.deepEqual(created, []);

  await startRetrieval({});
  health = { checks: { vectorStore: { status: "ok" } }, status: "ok" };
  await startRetrieval({ STARTUP_HEALTH_STRICT: "true" });
  assert.deepEqual(created, ["app", "app"]);
});

test("graceful shutdown runs workers alongside the drain and finalizers after it, once", async () => {
  const order = [];
  const server = createServer((req, res) => res.end("ok"));

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const exitSpy = createExitSpy();
  const shutdown = createGracefulShutdown({
    exit: exitSpy.exit,
    finalizers: [
      async () => order.push("finalizer"),
      async () => {
        throw new Error("a failing finalizer is logged, not fatal");
      },
    ],
    graceMs: 1000,
    logger: quietLogger,
    role: "agent",
    server,
    stoppers: [async () => order.push("worker")],
  });

  await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

  assert.deepEqual(order, ["worker", "finalizer"]);
  assert.deepEqual(exitSpy.codes, [0]);
  assert.equal(server.listening, false);
});

test("a split role writes its tenant usage before a span flush that does not settle", async () => {
  const order = [];
  const flushStarted = createDeferred();
  const collectorAnswers = createDeferred();
  const exitSpy = createExitSpy();

  configureTenantUsageLedger(
    createTenantUsageLedger({
      isDatabaseConfigured: () => true,
      isEnabled: () => true,
      query: async () => {
        order.push("usage written");
        return { rows: [] };
      },
      runAsSystem: (callback) => callback(),
      setTimer: () => null,
    })
  );

  try {
    await withEnvironment({ ARCHIVE_RAG_ROLE: "model-gateway" }, async () => {
      const started = await startServiceRole({
        exit: exitSpy.exit,
        handleSignals: false,
        host: "127.0.0.1",
        loaders: { "model-gateway": async () => ({ createModelGatewayApp: () => express() }) },
        logger: quietLogger,
        port: 0,
        role: "model-gateway",
        // server.js's span flush while the OTLP collector does not answer.
        shutdownFinalizers: [
          async () => {
            order.push("span flush");
            flushStarted.resolve();
            await collectorAnswers.promise;
          },
        ],
      });

      recordTenantUsage({ userId: "alice", workspaceId: "ws-a" }, { model_tokens: 42 });

      const stopping = started.shutdown("SIGTERM");

      await flushStarted.promise;
      assert.deepEqual(order, ["usage written", "span flush"]);

      collectorAnswers.resolve();
      await stopping;
      assert.deepEqual(exitSpy.codes, [0]);
    });
  } finally {
    configureTenantUsageLedger(null);
  }
});

test("each role listens on its own default port", async () => {
  assert.equal(resolveRolePort("api", {}), 5001);
  assert.equal(resolveRolePort("agent", { PORT: "7001" }), 7001);
  assert.equal(resolveRolePort("retrieval", {}), 5002);
  assert.equal(resolveRolePort("retrieval", { PORT: "7002" }), 7002);

  await withEnvironment({ MODEL_GATEWAY_PORT: undefined, PORT: undefined }, () => {
    assert.equal(resolveRolePort("model-gateway"), 5003);
  });
});

test("role settings fall back to their defaults and clamp to their bounds", async () => {
  await withEnvironment(
    { AGENT_SERVICE_TIMEOUT_MS: undefined, SERVICE_SHUTDOWN_GRACE_MS: undefined },
    () => {
      assert.equal(getAgentServiceTimeoutMs(), 300_000);
      assert.equal(getServiceShutdownGraceMs(), 25_000);
    }
  );
  await withEnvironment(
    { AGENT_SERVICE_TIMEOUT_MS: "5", SERVICE_SHUTDOWN_GRACE_MS: "-3" },
    () => {
      assert.equal(getAgentServiceTimeoutMs(), 1000);
      assert.equal(getServiceShutdownGraceMs(), 0);
    }
  );
  await withEnvironment(
    { AGENT_SERVICE_TIMEOUT_MS: "not a number", SERVICE_SHUTDOWN_GRACE_MS: "" },
    () => {
      assert.equal(getAgentServiceTimeoutMs(), 300_000);
      assert.equal(getServiceShutdownGraceMs(), 25_000);
    }
  );
});

// --- health -----------------------------------------------------------------

const quietStores = {
  ADMIN_AUDIT_STORE_PROVIDER: "memory",
  AGENT_RUN_STORE_PROVIDER: "memory",
  API_AUTH_ENABLED: "false",
  LONG_MEMORY_DATABASE_URL: undefined,
  OPENAI_API_KEY: "test-key",
  POSTGRES_DATABASE_URL: undefined,
  TASK_STORE_PROVIDER: "memory",
  WORKSPACE_ARTIFACT_STORE_PROVIDER: "memory",
};

const withHealthEnvironment = async (overrides, work) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "service-roles-health-"));
  const originalDirectory = getRagDataDirectory();

  configureRagDataDirectory(path.join(tempRoot, "data"));

  try {
    return await withEnvironment({ ...quietStores, ...overrides }, work);
  } finally {
    configureRagDataDirectory(originalDirectory);
    await rm(tempRoot, { force: true, recursive: true });
  }
};

const MONOLITH_CHECKS = [
  "apiAuth",
  "openai",
  "vectorStore",
  "documentStore",
  "sessionMemory",
  "longMemory",
  "agentExperienceMemory",
  "taskStore",
  "agentRunStore",
  "adminAuditStore",
  "workspaceArtifactStore",
  "rowLevelSecurity",
  "sharedState",
  "pdfParser",
  "ingestJobs",
  "queryAdapter",
];

test("the monolith's health runs every check it ran before and names its role", async () => {
  await withHealthEnvironment({ AGENT_SERVICE_URL: undefined, ARCHIVE_RAG_ROLE: undefined }, async () => {
    const report = await buildHealthReport();

    assert.deepEqual(Object.keys(report.checks), MONOLITH_CHECKS);
    assert.equal(report.service.role, "all");
    assert.equal(report.service.status, "ok");
    assert.equal(JSON.stringify(report.service).includes(SERVICE_KEYS.split(":")[1]), false);
  });
});

test("an invalid chunking setting adds a chunking error where documents are chunked, and nothing otherwise", async () => {
  const monolith = { AGENT_SERVICE_URL: undefined, ARCHIVE_RAG_ROLE: undefined };

  await withHealthEnvironment({ ...monolith, RAG_CHUNK_STRATEGY: "fixed" }, async () => {
    const report = await buildHealthReport();

    // Appended after the checks every report has (before tenantEncryption,
    // which stays last), so the 16 keep their order.
    assert.deepEqual(Object.keys(report.checks), [...MONOLITH_CHECKS, "chunking"]);
    assert.equal(report.checks.chunking.status, "error");
    assert.equal(report.checks.chunking.setting, "RAG_CHUNK_STRATEGY");
    assert.match(
      report.checks.chunking.message,
      /RAG_CHUNK_STRATEGY must be one of structured, simple, sentence; got "fixed"/
    );
    assert.equal(report.status, "error");
  });

  // Unset, blank or valid: no entry at all.
  for (const value of [undefined, "", "   ", "\t", "sentence", " Simple "]) {
    await withHealthEnvironment({ ...monolith, RAG_CHUNK_STRATEGY: value }, async () => {
      assert.deepEqual(Object.keys((await buildHealthReport()).checks), MONOLITH_CHECKS, JSON.stringify(value));
    });
  }

  // The retrieval tier chunks no document.
  await withHealthEnvironment({ ARCHIVE_RAG_ROLE: "retrieval", RAG_CHUNK_STRATEGY: "fixed" }, async () => {
    const report = await buildHealthReport();

    assert.equal(report.service.role, "retrieval");
    assert.equal("chunking" in report.checks, false);
  });
});

test("an index version's chunk profile is compared with this process's only on the tiers that chunk documents", async () => {
  // The registry's active version was cut with another chunk size than any
  // of these processes uses (a fake database, no PostgreSQL).
  const database = createFakeVersionDatabase();
  const recorded = describeChunkProfile({ size: 600 });

  database.state.versions.get(1).index_params = { chunkProfile: JSON.parse(JSON.stringify(recorded)) };
  configurePgvectorRuntime(database.runtime);

  try {
    for (const [role, compares] of [
      [undefined, true],
      ["api", true],
      ["agent", true],
      // Retrieval never chunks: its settings say nothing about new chunks.
      ["retrieval", false],
    ]) {
      await withHealthEnvironment(
        { AGENT_SERVICE_URL: undefined, ARCHIVE_RAG_ROLE: role, RAG_CHUNK_SIZE: undefined, VECTOR_STORE_PROVIDER: "pgvector" },
        async () => {
          resetVectorStore();
          invalidateIndexVersionSnapshot();

          const entry = (await buildHealthReport()).checks.vectorStore;

          assert.equal(entry.provider, "pgvector", String(role));
          assert.ok(entry.indexVersions, String(role));
          assert.equal(
            entry.indexVersions.warnings.some((warning) => warning.code === "chunk_profile_differs_from_active"),
            compares,
            String(role)
          );
        }
      );
    }

    // The retrieval tier's own report (rag/retrieval-service/app.js).
    await withHealthEnvironment({ ARCHIVE_RAG_ROLE: "retrieval", VECTOR_STORE_PROVIDER: "pgvector" }, async () => {
      resetVectorStore();
      invalidateIndexVersionSnapshot();

      const { indexVersions } = (await buildRetrievalHealthReport()).checks.vectorStore;

      assert.ok(indexVersions);
      assert.deepEqual(indexVersions.warnings.filter((warning) => warning.code.startsWith("chunk_profile_")), []);
    });
  } finally {
    resetPgvectorRuntime();
    invalidateIndexVersionSnapshot();
    resetVectorStore();
  }
});

test("the edge's health probes every agent replica and never fails on the agent tier", async () => {
  const agentApp = await withEnvironment({ ARCHIVE_RAG_ROLE: "agent" }, () =>
    createAgentApp(appOptions())
  );
  const agentServer = createServer(agentApp);

  await new Promise((resolve) => agentServer.listen(0, "127.0.0.1", resolve));

  const liveUrl = `http://127.0.0.1:${agentServer.address().port}`;
  const deadUrl = `http://127.0.0.1:${await findClosedPort()}`;

  try {
    await withHealthEnvironment(
      { AGENT_SERVICE_URL: `${liveUrl},${deadUrl}`, ARCHIVE_RAG_ROLE: "api" },
      async () => {
        const report = await buildHealthReport();
        const { agentService } = report.checks;

        assert.equal(report.service.role, "api");
        assert.equal("queryAdapter" in report.checks, false);
        assert.equal(report.checks.serviceTopology.role, "api");
        assert.equal(agentService.status, "warning");
        assert.equal(agentService.reachableReplicas, 1);
        assert.deepEqual(
          agentService.replicas.map(({ ok }) => ok),
          [true, false]
        );
        assert.equal(agentService.replicas[1].code, SERVICE_CLIENT_ERROR_CODES.unreachable);
        assert.equal(agentService.replicas[1].causeCode, "ECONNREFUSED");
        // /ready stays 200 for a missing agent tier: only errors fail it.
        assert.notEqual(agentService.status, "error");
      }
    );

    await withHealthEnvironment({ AGENT_SERVICE_URL: liveUrl, ARCHIVE_RAG_ROLE: "api" }, async () => {
      const report = await buildHealthReport();

      assert.equal(report.checks.agentService.status, "ok");
    });

    // A key the agent tier does not know is reported per replica. The agent
    // (in this process) verifies with process.env, so only the report's own
    // environment carries the stranger key.
    await withHealthEnvironment({ AGENT_SERVICE_URL: liveUrl, ARCHIVE_RAG_ROLE: "api" }, async () => {
      const report = await buildHealthReport({
        env: { ...process.env, INTERNAL_SERVICE_KEYS: `stranger:${"z".repeat(48)}` },
      });

      assert.equal(report.checks.agentService.status, "warning");
      assert.equal(report.checks.agentService.replicas[0].code, "SERVICE_TOKEN_UNKNOWN_KEY");
    });
  } finally {
    agentServer.closeAllConnections();
    await new Promise((resolve) => agentServer.close(resolve));
  }
});

test("the edge's health warns when one AGENT_SERVICE_URL name resolves to several agents", async () => {
  const agentApp = await withEnvironment({ ARCHIVE_RAG_ROLE: "agent" }, () =>
    createAgentApp(appOptions())
  );
  const agentServer = createServer(agentApp);

  await new Promise((resolve) => agentServer.listen(0, "127.0.0.1", resolve));

  const { port } = agentServer.address();
  const looked = [];
  // A stubbed resolver: `localhost` is the one name the probe itself reaches
  // without a DNS server.
  const resolver = (answer) => async (host, options) => {
    looked.push([host, options]);
    return answer();
  };
  const agentServiceEntry = (lookup, agentUrl = `http://localhost:${port}`) =>
    withHealthEnvironment({ AGENT_SERVICE_URL: agentUrl, ARCHIVE_RAG_ROLE: "api" }, async () =>
      (await buildHealthReport({ lookup })).checks.agentService
    );

  try {
    // Compose `--scale agent=2`: one service name, two containers.
    const scaled = await agentServiceEntry(
      resolver(() => [
        { address: "172.18.0.5", family: 4 },
        { address: "172.18.0.6", family: 4 },
      ])
    );

    assert.equal(scaled.status, "warning");
    assert.deepEqual(scaled.warnings, ["several_agents_behind_one_name"]);
    assert.match(scaled.message, /AGENT_SERVICE_URL's host localhost resolves to 2 addresses/u);
    assert.match(scaled.message, /run a single agent/u);
    assert.match(scaled.message, /AgentRun leases protect individual runs/u);
    assert.match(scaled.message, /Background task scheduling and per-tenant concurrency checks still rely on process-local state/u);
    assert.deepEqual(looked, [["localhost", { all: true }]]);

    // One dual-stack host, and a name the resolver cannot answer for: no warning.
    for (const answer of [
      () => [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
      () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      },
    ]) {
      const entry = await agentServiceEntry(resolver(answer));

      assert.equal("warnings" in entry, false);
      assert.doesNotMatch(entry.message, /resolves to/u);
    }

    // An address is not looked up.
    looked.length = 0;
    assert.equal((await agentServiceEntry(resolver(() => []), `http://127.0.0.1:${port}`)).status, "ok");
    assert.deepEqual(looked, []);

    // A resolver that hangs: each report gives up on it after a short wait,
    // not the probe timeout, and starts no second lookup of the name while
    // the first one still holds its thread.
    let answerHung;
    const hung = new Promise((resolve) => {
      answerHung = resolve;
    });

    try {
      for (let report = 0; report < 2; report += 1) {
        const started = performance.now();

        assert.equal((await agentServiceEntry(resolver(() => hung))).status, "ok");
        assert.ok(performance.now() - started < 1000, "the report waited on the resolver");
      }

      assert.equal(looked.length, 1);
    } finally {
      answerHung([
        { address: "172.18.0.5", family: 4 },
        { address: "172.18.0.6", family: 4 },
      ]);
    }

    // Once that lookup has ended, the next report looks the name up again.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await agentServiceEntry(resolver(() => hung))).status, "warning");
    assert.equal(looked.length, 2);
  } finally {
    agentServer.closeAllConnections();
    await new Promise((resolve) => agentServer.close(resolve));
  }
});

test("the agent tier's health leaves out the edge's checks and follows remote retrieval", async () => {
  await withHealthEnvironment({ ARCHIVE_RAG_ROLE: "agent", RETRIEVAL_SERVICE_URL: undefined }, async () => {
    const report = await buildHealthReport();

    assert.equal(report.service.role, "agent");
    assert.equal("apiAuth" in report.checks, false);
    assert.equal("ingestJobs" in report.checks, false);
    assert.equal("agentService" in report.checks, false);
    assert.equal("queryAdapter" in report.checks, true);
    assert.equal(report.checks.serviceTopology.status, "warning");
  });

  await withHealthEnvironment(
    {
      ARCHIVE_RAG_ROLE: "agent",
      MODEL_GATEWAY_URL: "http://127.0.0.1:1",
      OPENAI_API_KEY: undefined,
      RETRIEVAL_SERVICE_URL: "http://127.0.0.1:2",
    },
    async () => {
      const report = await buildHealthReport();

      assert.equal("queryAdapter" in report.checks, false);
      // Behind the model gateway the provider key is not this tier's to hold.
      assert.equal(report.checks.openai.status, "ok");
      assert.equal(report.checks.openai.gateway, true);
    }
  );

  await withHealthEnvironment({ ARCHIVE_RAG_ROLE: "agent", INTERNAL_SERVICE_KEYS: undefined }, async () => {
    const report = await buildHealthReport();

    assert.equal(report.checks.serviceTopology.status, "error");
    assert.equal(report.status, "error");
  });
});

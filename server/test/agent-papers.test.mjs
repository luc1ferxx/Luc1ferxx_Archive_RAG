import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import assert from "node:assert/strict";
import { measurePaperTask, paperTasks } from "../evaluation/agent-paper-metrics.js";

const paper = {
  id: "example", question: "Compare these two studies.", docKeys: ["a", "b"],
  expectedEvidence: [{ docKey: "a", pages: [1] }, { docKey: "b", pages: [2] }],
};
const sources = [{ docId: "a", pageNumber: 1 }, { docId: "b", pageNumber: 2 }];
const [, task, interrupted, refused] = paperTasks([paper]);
const body = { agentAnswer: "A [Source 1] and B [Source 2]", ragSources: sources, ragAbstained: false };
const reads = [
  { docIds: ["a", "b"], pages: sources, abstained: false, retrieved: 2 },
  { docIds: ["b"], pages: [sources[1]], abstained: false, retrieved: 1 },
];
const root = { skillId: "compare_documents", nodeId: "x", status: "completed", citationCount: 2, ok: true, abstained: false };
const review = { skillId: "risk_review", nodeId: "y", status: "completed", citationCount: 1, dependsOn: ["x"], ok: true, abstained: false };
const graph = { nodeRuns: [root, review] };
const measure = extra => measurePaperTask({ task, body, graph, reads, status: 200, injected: false, ...extra });

test("paper metrics separate available pages, cited evidence, dependent reads and fault injection", () => {
  assert.equal(measure().evidenceAndSteps, true);
  const one = measure({ body: { ...body, agentAnswer: "Only A [Source 1]" } });
  assert.deepEqual(one.contextHits, ["a", "b"]);
  assert.deepEqual(one.citedHits, ["a"]);
  assert.equal(one.grounded, false);
  assert.equal(measure({ body: { ...body, ragSources: [...sources, { ...sources[1], rank: 1 }] } }).grounded, false);
  assert.equal(measure({ body: { ...body, agentAnswer: body.agentAnswer + " [Source 8]" } }).invalidLabels, 1);
  assert.equal(measure({ reads: [{ docIds: ["b"], pages: [sources[1]] }] }).grounded, false);
  assert.equal(measure({ body: { ...body, ragAbstained: true } }).grounded, false);
  assert.equal(measure({ body: { ...body, approvalGates: [{ capabilityId: "web.search" }] } }).grounded, false);
  assert.equal(measure({ graph: { nodeRuns: [root, { ...review, dependsOn: [] }] } }).chain, false);
  assert.equal(measure({ graph: { nodeRuns: [{ ...root, citationCount: 0 }, review] } }).chain, false);
  for (const faulty of [interrupted, refused]) {
    assert.equal(measure({ task: faulty }).evidenceAndSteps, false);
    assert.equal(measure({ task: faulty, injected: true }).evidenceAndSteps, true);
  }
});

test("paper chain distinguishes an executed dependency from an answer even when refusal carries citations", () => {
  const refusal = measure({ graph: { nodeRuns: [{ ...root, abstained: true }, review] } });
  assert.equal(refusal.executedChain, true);
  assert.equal(refusal.chain, false);
  assert.equal(refusal.evidenceAndSteps, false);
  assert.equal(measure({ graph: { nodeRuns: [root, { ...review, ok: false }] } }).chain, false);
  assert.equal(measure({ reads: reads.map(read => ({ ...read, abstained: true })) }).chain, false);
  assert.equal(measure({ task: { ...task, kind: "compare" }, graph: {} }).evidenceAndSteps, false);
  assert.equal(measure({ reads: [{ ...reads[0], docIds: ["a"] }, reads[1]] }).grounded, false);
});

test("paper candidate coverage drops unpaired diagnostics and never copies passage text", () => {
  const events = [
    { retrievalResults: [{ ...sources[1], text: "private" }] },
    { perDocumentResults: { a: [sources[0]], b: [sources[1]] } },
  ];
  const row = measure({ events });
  assert.deepEqual(row.candidateHits, ["a", "b"]);
  assert.equal(JSON.stringify(row).includes("private"), false);
  assert.equal(measure({ events: events.slice(0, 1) }).candidateHits, null);
  assert.equal(measure({ events: [events[0], events[0]] }).candidateHits, null);
  assert.equal(measure().candidateHits, null);
  const rejected = measure({ graph: {
    planner: { fallbackReasonCodes: ["input_type_mismatch", "private"] },
    replans: [{ errorCodes: ["invalid_node_shape", "private"] }],
  } });
  assert.deepEqual(rejected.graphFallbackCodes, ["input_type_mismatch"]);
  assert.deepEqual(rejected.patchValidationCodes, ["invalid_node_shape"]);
});

const runPapers = (dir, args, nodeOptions = []) => promisify(execFile)(process.execPath, [...nodeOptions,
  fileURLToPath(new URL("../evaluation/run-agent-papers.mjs", import.meta.url)),
  "--pair", "compare_react_toolformer_tool_use", ...args], {
  cwd: dir, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
});

test("a paper request that throws is an error row, the next one still runs, and the CLI exits 1", async () => {
  // Preloaded into the CLI: the model is down for the first question, which
  // ends that agent request with an error (rag/dependency-outage.js).
  const simulator = new URL("../evaluation/agent-benchmark-simulator.js", import.meta.url).href;
  const downOnce = "data:text/javascript," + encodeURIComponent(`
    const { simulatedProvider } = await import("${simulator}");
    const { embedQuery } = simulatedProvider;
    simulatedProvider.embedQuery = async () => {
      simulatedProvider.embedQuery = embedQuery;
      throw Object.assign(new Error("Model down"), { code: "CIRCUIT_OPEN" });
    };
  `);
  const dir = await mkdtemp(join(tmpdir(), "paper-error-test-"));
  const output = join(dir, "report.json");
  try {
    await assert.rejects(runPapers(dir, ["--arms", "rules,llm", "--kinds", "compare", "--output", output],
      ["--import", downOnce]), { code: 1 });
    const { rows, summary } = JSON.parse(await readFile(output, "utf8"));
    assert.deepEqual(rows.map(({ arm, error, status }) => ({ arm, error, status })), [
      { arm: "rules", error: "AGENT_DEPENDENCY_UNAVAILABLE", status: 503 },
      { arm: "llm", error: null, status: 200 },
    ]);
    // Measured like any other row, from the run the request left behind.
    assert.deepEqual(rows[0].states.map(({ status }) => status), ["failed"]);
    assert.equal(rows[0].candidateHits, null);
    assert.equal(rows[0].evidenceAndSteps, false);
    assert.ok(rows[1].reads[0].pages.length > 0);
    assert.deepEqual(summary.map(({ candidateTraces, errors, n }) => ({ candidateTraces, errors, n })), [
      { candidateTraces: 0, errors: 1, n: 1 }, { candidateTraces: 1, errors: 0, n: 1 },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pinned paper CLI ingests scoped documents and exercises a dependent retry without a provider", { timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "paper-test-"));
  const output = join(dir, "report.json");
  const run = () => runPapers(dir, ["--arms", "rules,llm-replan", "--kinds", "interrupted,refused", "--output", output]);
  try {
    await run();
    const report = JSON.parse(await readFile(output, "utf8"));
    assert.equal(report.mode, "simulated");
    assert.equal(report.corpus.id, "arxiv-computer-science-rerank-seed");
    assert.equal(report.rows.length, 4);
    const [rules, dynamic, ...afterRefusal] = report.rows;
    // With and without a model to ask, the comparison reads again before the
    // review, and the review searches as it would have.
    for (const row of report.rows) {
      assert.equal(row.injected, true);
      assert.equal(row.intervenedBeforeReview, true);
      assert.equal(row.replanApplied, true);
      assert.equal(row.retryReadChosen, true);
      assert.deepEqual(row.reads.map(read => read.phase), ["primary", "follow_up", "primary"]);
    }
    assert.equal(rules.graphPlanner, "deterministic_dag");
    assert.equal(dynamic.reads[0].pages.length, 0);
    assert.equal(dynamic.reads[0].abstained, true);
    // The refusal kept its excerpts, and all three searches are accounted for.
    for (const row of afterRefusal) {
      assert.equal(row.reads[0].abstained, true);
      assert.ok(row.reads[0].pages.length > 0);
      assert.ok(Array.isArray(row.candidateHits));
    }
    assert.equal(typeof dynamic.reads[1].confident, "boolean");
    assert.ok(dynamic.reads[1].retrieved >= dynamic.reads[1].usable);
    assert.ok(Array.isArray(dynamic.candidateHits));
    assert.equal(typeof dynamic.finalAbstained, "boolean");
    assert.ok(dynamic.reads[1].pages.length > 0);
    assert.equal(dynamic.askedForTool, false);
    await assert.rejects(run(), /Report already exists/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

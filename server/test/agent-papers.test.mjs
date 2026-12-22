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
const [, task, interrupted] = paperTasks([paper]);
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
  assert.equal(measure({ task: interrupted }).evidenceAndSteps, false);
  assert.equal(measure({ task: interrupted, injected: true }).evidenceAndSteps, true);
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

test("pinned paper CLI ingests scoped documents and exercises a dependent retry without a provider", { timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "paper-test-"));
  const output = join(dir, "report.json");
  const script = fileURLToPath(new URL("../evaluation/run-agent-papers.mjs", import.meta.url));
  const run = () => promisify(execFile)(process.execPath, [script, "--pair", "compare_react_toolformer_tool_use",
    "--arms", "rules,llm-replan", "--kinds", "interrupted", "--output", output], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
  });
  try {
    await run();
    const report = JSON.parse(await readFile(output, "utf8"));
    assert.equal(report.mode, "simulated");
    assert.equal(report.corpus.id, "arxiv-computer-science-rerank-seed");
    assert.equal(report.rows.length, 2);
    const [rules, dynamic] = report.rows;
    assert.equal(rules.injected, true);
    assert.equal(rules.replanApplied, false);
    assert.equal(dynamic.injected, true);
    assert.equal(dynamic.intervenedBeforeReview, true);
    assert.equal(dynamic.replanApplied, true);
    assert.equal(dynamic.retryReadChosen, true);
    assert.equal(dynamic.reads.length, 3);
    assert.equal(dynamic.reads[0].pages.length, 0);
    assert.equal(dynamic.reads[0].abstained, true);
    assert.equal(typeof dynamic.reads[1].confident, "boolean");
    assert.ok(dynamic.reads[1].retrieved >= dynamic.reads[1].usable);
    assert.ok(Array.isArray(dynamic.candidateHits));
    assert.equal(typeof dynamic.finalAbstained, "boolean");
    assert.ok(dynamic.reads[1].pages.length > 0);
    assert.equal(dynamic.reads[1].phase, "follow_up");
    assert.equal(dynamic.askedForTool, false);
    await assert.rejects(run(), /Report already exists/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

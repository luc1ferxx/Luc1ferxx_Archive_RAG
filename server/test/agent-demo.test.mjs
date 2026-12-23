import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const startDemo = async (t, nodeOptions = []) => {
  const directory = await mkdtemp(join(tmpdir(), "test-demo-"));
  const script = fileURLToPath(new URL("../evaluation/run-agent-demo.mjs", import.meta.url));
  const child = spawn(process.execPath, [...nodeOptions, script, "--api-only", "--interrupt-comparison"], {
    cwd: directory, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: directory, TMPDIR: directory, TEMP: directory, TMP: directory,
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
      POSTGRES_DATABASE_URL: "postgresql://127.0.0.1:1/unused",
      OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    },
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  const printed = { errors: "", output: "" };
  child.stderr.on("data", chunk => { printed.errors += chunk; });
  child.stdout.setEncoding("utf8").on("data", chunk => { printed.output += chunk; });
  const shown = pattern => new Promise((resolve, reject) => {
    const look = () => {
      const match = printed.output.match(pattern);
      if (match) resolve(match);
    };
    child.stdout.on("data", look);
    look();
    closed.then(() => reject(new Error(printed.errors || printed.output)), reject);
  });
  const [, url] = await shown(/(http:\/\/127\.0\.0\.1:\d+)\/chat/);
  return { child, closed, directory, printed, shown, url };
};

test("offline demo ingests both PDFs, verifies evidence and conditions, and cleans up on exit", { timeout: 45000 }, async t => {
  const { child, closed, directory, printed, url } = await startDemo(t);
  const post = async (path, body, status = 200) => {
    const response = await fetch(url + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    assert.equal(response.status, status, result.error);
    return result;
  };
  const compare = (days, extra = "") => post("/chat", {
    docIds: ["verify-vendor-a", "verify-vendor-b"],
    question: `比较两份合同的责任上限${extra}和解约通知期，找出风险。如果解约通知期相差超过 ${days} 天，就生成一条法务复核待办。`,
  });
  const pending = await compare(30);
  assert.equal(pending.agentTaskPlan.condition.actual, 60);
  assert.equal(pending.agentTaskPlan.goals.at(-1).status, "waiting_for_user");
  assert.equal(pending.approvalGates.length, 1);
  const [gate] = pending.approvalGates;
  const approved = await post(`/agent-runs/${pending.agentRunId}/actions/approve`, {
    gateId: gate.id, approvalObjectHash: gate.approvalObjectHash,
  });
  assert.equal(approved.run.status, "completed");
  const equal = await compare(60);
  assert.equal(equal.agentTaskPlan.goals.at(-1).status, "skipped");
  assert.equal(equal.approvalGates?.length ?? 0, 0);
  const missing = await compare(30, "、付款期限");
  assert.equal(missing.agentTaskPlan.goals.at(-1).status, "blocked");
  assert.equal(missing.approvalGates?.length ?? 0, 0);
  const review = async () => (await post("/chat", {
    docIds: ["verify-vendor-a", "verify-vendor-b"],
    question: "比较两份合同的主要差异，再审查风险。",
  })).agentObservability.executionGraph;
  const repaired = await review();
  assert.equal(repaired.replans[0].decision, "applied");
  assert.equal(repaired.replans[0].observation.missingDocIds.length, 2);
  assert.deepEqual(repaired.nodeRuns.map(n => [n.skillId, n.status, n.citationCount > 0]), [
    ["compare_documents", "reused", false],
    ["compare_documents", "completed", true],
    ["risk_review", "completed", true],
  ]);
  const healthy = await review();
  assert.deepEqual(healthy.nodeRuns.map(n => n.skillId), ["compare_documents", "risk_review"]);
  assert.ok(!healthy.replans.some(r => r.decision === "applied"));
  // A thumbs click is demo data too: it lands in the temporary folder, not in server/data/feedback.
  await post("/feedback", { feedbackType: "helpful", question: "q", answer: { agentAnswer: "a" } }, 201);
  const [demoDirectory] = (await readdir(directory)).filter(name => name.startsWith("archive-agent-demo-"));
  assert.match(await readFile(join(directory, demoDirectory, "feedback", "feedback.jsonl"), "utf8"), /"feedbackType":"helpful"/);
  child.kill("SIGTERM");
  assert.deepEqual(await closed, [0, null]);
  assert.equal((await readdir(directory)).some(name => name.startsWith("archive-agent-demo-")), false);
  // The start-up warns about the model service, and the demo has said that it would.
  assert.match(printed.errors, /Startup health error: .*openai=error/);
  assert.match(printed.output, /openai=error，这是正常的/);
});

test("one Ctrl+C may arrive twice, a second one ends a demo that hangs while it stops", { timeout: 45000 }, async t => {
  const { child, closed, shown } = await startDemo(t, ["--import",
    "data:text/javascript,import http from 'node:http'; http.Server.prototype.close = () => console.log('stopping');"]);
  child.kill("SIGINT");
  await shown(/stopping/);
  // npm passes the terminal's signal on: this is still the first press.
  child.kill("SIGINT");
  await sleep(1100);
  assert.equal(child.exitCode, null);
  child.kill("SIGINT");
  assert.deepEqual(await closed, [1, null]);
});

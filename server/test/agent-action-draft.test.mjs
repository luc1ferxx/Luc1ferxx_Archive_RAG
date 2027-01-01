import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";

import { createAgentRunStepExecutor } from "../rag/agent-run-step-executor.js";
import { createAgentRunService, createInMemoryAgentRunStore } from "../rag/agent-runs.js";
import { runAgentRag } from "../rag/agent.js";
import { createDefaultCapabilityRegistry } from "../rag/capabilities/index.js";
import { configureSessionMemoryStore, recordSessionTurn, resetSessionMemoryStore } from "../rag/memory.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { createRequestCancellation, REQUEST_CANCELLATION_REASONS, RequestCancelledError, runWithRequestCancellation } from "../rag/request-deadline.js";
import { createInMemoryWorkspaceArtifactStore, createWorkspaceArtifactService } from "../rag/workspace-artifacts/index.js";
import { createInMemorySessionMemoryStore } from "../standalone-profile.js";

// What an action will do is ready, and shown, before the user approves it (rag/agent-action-draft.js). Every case runs
// the whole agent: the request, the approval gate, the approved step.

const accessScope = { userId: "alice", workspaceId: "ws-1" };
const RENT = "The monthly rent is $2,150, due on the first day of each month.";
const citation = { chunkIndex: 0, docId: "lease", excerpt: RENT, fileName: "lease.pdf", pageNumber: 2, rank: 1 };
const answer = { abstained: false, citations: [citation], retrievedContexts: [{ ...citation, text: RENT }], text: `${RENT} [Source 1]` };
const pinned = { AGENT_PLANNER_ROLLOUT: "deterministic", RAG_CLAIM_JUDGE: "off" };
const saved = Object.fromEntries(Object.keys(pinned).map((name) => [name, process.env[name]]));

before(() => Object.assign(process.env, pinned));
beforeEach(() => {
  configureSessionMemoryStore(createInMemorySessionMemoryStore());
  configureOpenAIProvider({ completeText: async () => assert.fail("no model call is expected") });
});
after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetOpenAIProvider();
  await resetSessionMemoryStore();
});

const createHarness = ({ chat = async () => answer } = {}) => {
  const agentRunService = createAgentRunService({ agentRunStore: createInMemoryAgentRunStore() });
  const calls = { arxiv: [], chat: [], imports: [] };
  const ragService = {
    chat: (docIds, prompt, options) => {
      calls.chat.push({ docIds, options, prompt });
      return chat({ docIds, options, prompt });
    },
    getDocument: (docId) => ({ docId, fileName: `${docId}.pdf` }),
    listDocuments: () => [],
    recordConversationTurn: (turn) => recordSessionTurn({ ...turn, documents: [] }),
  };
  const artifactStore = createInMemoryWorkspaceArtifactStore();
  const capabilityRegistry = createDefaultCapabilityRegistry({
    arxivImportService: {
      importTopic: async ({ maxResults, topic }) => {
        calls.arxiv.push([topic, maxResults]);
        return { failedCount: 0, foundCount: 0, importedCount: 0, importedPapers: [], skippedCount: 0, topic };
      },
    },
    externalImportService: {
      importExternal: async ({ request }) => {
        calls.imports.push(request.sourceUrl);
        return { docId: "new", duplicate: false, fileName: "page.docx", finalUrl: request.sourceUrl };
      },
    },
    ragService,
    workspaceArtifactService: createWorkspaceArtifactService({ store: artifactStore }),
  });

  return {
    ask: async (question, { docIds = [], sessionId = null } = {}) =>
      (await runAgentRag({ accessScope, agentRunService, capabilityRegistry, docIds, question, ragService, sessionId, userId: "alice" })).body,
    approve: (body) => {
      const [gate] = body.approvalGates;

      return createAgentRunStepExecutor({ agentRunService, capabilityRegistry, ragService }).applyApprovalAction({
        accessScope,
        action: "approve",
        gateId: gate.id,
        payload: { approvalObjectHash: gate.approvalObjectHash },
        runId: body.agentRunId,
      });
    },
    calls,
  };
};

test("a summary is written first, shown for approval, and saved as shown", async () => {
  const { approve, ask, calls } = createHarness();
  const body = await ask("Create a summary of this document", { docIds: ["lease"] });

  assert.equal(body.approvalGates[0].capabilityId, "summary.create");
  assert.equal(body.approvalGates[0].inputPreview.title, "Summary: lease.pdf");
  assert.equal(body.agentAnswer, answer.text);
  assert.deepEqual(body.ragSources.map(({ docId, pageNumber }) => [docId, pageNumber]), [["lease", 2]]);
  // The documents are asked what they are about, not for the words "create a summary"; nothing is remembered.
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.chat[0].options.skillRequest.question, "What is this document about?");
  assert.equal(calls.chat[0].options.memoryWrites, false);

  const { response, run } = await approve(body);

  assert.equal(run.status, "completed");
  assert.equal(response.agentAnswer, `Summary recorded: Summary: lease.pdf.\n\n${answer.text}`);
  assert.equal(calls.chat.length, 1, "the approved text is saved, not written again");
});

test("a summary in Chinese is asked for and recorded in Chinese; several documents are each read", async () => {
  const { approve, ask, calls } = createHarness();
  const body = await ask("帮我创建这两份文档的摘要并保存", { docIds: ["lease", "annex"] });

  assert.equal(body.approvalGates[0].inputPreview.title, "2 份文档的摘要");
  assert.equal(calls.chat[0].options.skillRequest.forceComparison, true);
  assert.match(calls.chat[0].prompt, /Write it in Chinese\./);
  assert.match((await approve(body)).response.agentAnswer, /^已保存：2 份文档的摘要。\n\n/);
});

test("a summary is of the document the request names, else of every selected one", async () => {
  for (const [question, docIds] of [
    ["Create a summary of the annex", ["annex"]],
    ["给 lease 创建一份摘要", ["lease"]],
    ["Create a summary of the lease and the annex", ["lease", "annex"]],
    ["Create a summary of the release notes", ["lease", "annex"]],
  ]) {
    const { ask, calls } = createHarness({});
    await ask(question, { docIds: ["lease", "annex"] });
    assert.deepEqual(calls.chat[0].docIds, docIds, question);
  }
});

test("a summary the documents do not support is never offered for approval", async () => {
  for (const reply of [
    { abstained: true, citations: [], text: "I could not find it." },
    { ...answer, text: "The tenant may keep ten horses in the flat. [Source 1]" },
  ]) {
    const body = await createHarness({ chat: async () => reply }).ask("Create a summary of this document", { docIds: ["lease"] });

    assert.deepEqual(body.approvalGates ?? [], []);
    assert.equal(body.clarification.reason, "summary_not_grounded");
  }

  const body = await createHarness().ask("创建一份摘要");
  assert.equal(body.clarification.reason, "missing_required_documents");
});

test("the to-do of an answer is its first sentence that says something, as it was written", async () => {
  for (const [text, title] of [
    ["1. The rent is due on the first day of each month. [Source 1]\n2. The deposit is returned within 30 days. [Source 1]", "The rent is due on the first day of each month."],
    ["合同规定了以下日期：\n1. 租金每月 1 日支付。[Source 1]\n2. 押金 30 天内退还。[Source 1]", "租金每月 1 日支付"],
    ["Yes. The tenant may sublet with written consent. [Source 1]", "The tenant may sublet with written consent."],
    ["Mr. Smith signs the lease with Acme Inc. on June 1. [Source 1]", "Mr. Smith signs the lease with Acme Inc. on June 1."],
  ]) {
    await recordSessionTurn({ accessScope, answer: text, documents: [], query: "q?", routeMode: "document", sessionId: title });
    const body = await createHarness().ask("把这个加到待办", { sessionId: title });
    assert.equal(body.approvalGates[0].inputPreview.title, title);
  }
});

test("\"this\" is asked for when the page has shown something since that the conversation does not hold", async () => {
  const harness = createHarness();
  const inSession = { docIds: ["lease"], sessionId: "web" };

  await harness.ask("What is the monthly rent?", inSession);
  // The answer comes after an approval.
  assert.equal((await harness.ask("Search the web for the market rent in Leeds", inSession)).approvalGates[0].capabilityId, "web.search");
  assert.equal((await harness.ask("Add this to my to-do list", inSession)).clarification.reason, "task_text_missing");
});

test("\"this\" in a to-do stands for the last answer of the conversation", async () => {
  const harness = createHarness();
  const inSession = { docIds: ["lease"], sessionId: "s1" };

  // Nothing was answered yet: what the to-do should say is asked for.
  assert.equal((await harness.ask("把这个添加到待办", inSession)).clarification.reason, "task_text_missing");
  assert.equal((await harness.ask("What is the monthly rent?", inSession)).agentAnswer, answer.text);

  const body = await harness.ask("把这个添加到待办", inSession);
  assert.equal(body.approvalGates[0].inputPreview.title, RENT);
  assert.match(body.approvalGates[0].inputPreview.description, /^把这个添加到待办\s+The monthly rent/);
  assert.equal((await harness.approve(body)).response.agentAnswer, `已记录待办：${RENT}`);

  // Orders of to-dos in between do not hide the answer.
  assert.equal((await harness.ask("好的，加到待办里", inSession)).approvalGates[0].inputPreview.title, RENT);

  // A to-do with a text of its own does not take the answer's, and a day is such a text.
  for (const [question, title] of [
    ["Create a task to call Bob", "Call Bob."],
    ["提醒我这周五开会", "这周五开会"],
    ["创建待办：这周五，给张伟打电话", "这周五，给张伟打电话"],
    ["Create a task: this Friday, call Bob", "This Friday, call Bob."],
    ["把这份合同加到待办", "这份合同"],
  ]) {
    assert.equal((await harness.ask(question, inSession)).approvalGates[0].inputPreview.title, title, question);
  }
  assert.equal((await harness.ask("Create a task to call Bob")).approvalGates[0].inputPreview.title, "Call Bob.");
  assert.equal((await harness.ask("Create a task", { sessionId: "another" })).clarification.reason, "task_text_missing");
});

test("a link is imported only after an approval that names it, and a missing or private one is asked about", async () => {
  const { approve, ask, calls } = createHarness();
  const body = await ask("导入这个链接：https://example.com/report.html。");

  assert.equal(body.approvalGates[0].inputPreview.sourceUrl, "https://example.com/report.html");
  assert.deepEqual(calls.imports, []);
  const { response } = await approve(body);
  assert.deepEqual(calls.imports, ["https://example.com/report.html"]);
  assert.match(response.agentAnswer, /^已导入：page\.docx。/);
  assert.equal(response.ragSources?.[0]?.docId ?? response.citations?.[0]?.docId, "new");

  assert.equal((await ask("导入这个链接")).clarification.reason, "import_address_missing");
  assert.equal((await ask("导入 https://example.com/a 和 https://example.com/b")).clarification.reason, "import_one_address");
  assert.equal((await ask("Import http://169.254.169.254/latest")).clarification.reason, "import_address_refused");
});

test("an arXiv topic is English before the approval, or asked for", async () => {
  const { approve, ask, calls } = createHarness();

  await approve(await ask("Import 5 arXiv papers about image search"));
  assert.deepEqual(calls.arxiv.splice(0), [["image search", 5]]);

  configureOpenAIProvider({ completeText: async () => "graph neural networks" });
  const body = await ask("从 arXiv 导入两篇 GNN 图神经网络的论文");
  assert.equal(body.approvalGates[0].inputPreview.topic, "graph neural networks");
  await approve(body);
  assert.deepEqual(calls.arxiv.splice(0), [["graph neural networks", 2]]);

  configureOpenAIProvider({ completeText: async () => Promise.reject(new Error("the model is down")) });
  assert.equal((await ask("从 arXiv 导入两篇图神经网络的论文")).clarification.reason, "arxiv_topic_missing");
  assert.deepEqual(calls.arxiv, []);
});

test("a request stopped while its action is prepared ends there, with no question left waiting", async () => {
  const cancellation = createRequestCancellation();
  configureOpenAIProvider({
    completeText: async () => {
      cancellation.cancel(REQUEST_CANCELLATION_REASONS.clientCancelled);
      throw cancellation.signal.reason;
    },
  });

  await assert.rejects(
    runWithRequestCancellation(cancellation, () => createHarness().ask("从 arXiv 导入两篇图神经网络的论文", { sessionId: "stopped" })),
    RequestCancelledError
  );
});

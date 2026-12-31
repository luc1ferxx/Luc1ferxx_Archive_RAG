import assert from "node:assert/strict";
import test from "node:test";

import { createDefaultCapabilityRegistry } from "../rag/capabilities/index.js";
import { CAPABILITY_IDS } from "../rag/capabilities/shared.js";
import { evaluateCapabilityPolicy } from "../rag/capabilities/policy-enforcer.js";
import {
  createInMemoryWorkspaceArtifactStore,
  createWorkspaceArtifactService,
} from "../rag/workspace-artifacts/index.js";
import { buildWorkspaceActionSkillInput } from "../rag/skills/built-ins.js";

const executeApproved = (registry, capabilityId, payload) => {
  const capability = registry.get(capabilityId);
  const policy = evaluateCapabilityPolicy(capability, payload);
  return registry.execute(capabilityId, {
    ...payload,
    approval: {
      approved: true,
      approvalObjectHash: policy.approvalGate.approvalObjectHash,
      decision: "approved",
      gateId: policy.approvalGate.id,
    },
  });
};

test("buildWorkspaceActionSkillInput never stores the user prompt as summary text", () => {
  const built = buildWorkspaceActionSkillInput({
    docIds: ["doc-1"],
    documents: [{ docId: "doc-1", fileName: "contract.pdf" }],
    question: "创建这份文档的摘要",
  });

  assert.equal(built.capabilityId, CAPABILITY_IDS.summaryCreate);
  assert.equal(built.input.summary, undefined);
  assert.equal(built.input.request, "创建这份文档的摘要");
  assert.deepEqual(built.input.docIds, ["doc-1"]);
  assert.equal(built.input.title, "contract.pdf 摘要");
});

test("summary_create reads documents with memoryWrites: false and persists real summary + citations", async () => {
  const chatCalls = [];
  const workspaceArtifactService = createWorkspaceArtifactService({
    store: createInMemoryWorkspaceArtifactStore(),
  });
  const registry = createDefaultCapabilityRegistry({
    ragService: {
      chat: async (docIds, prompt, options) => {
        chatCalls.push({ docIds, options, prompt });
        return {
          abstained: false,
          citations: [{ docId: "doc-1", fileName: "contract.pdf", pageNumber: 2, rank: 1 }],
          text: "付款周期为收到发票后 30 天 [Source 1]。",
        };
      },
      getDocument: (docId) => (docId === "doc-1" ? { docId, fileName: "contract.pdf" } : null),
    },
    workspaceArtifactService,
  });

  const result = await executeApproved(registry, CAPABILITY_IDS.summaryCreate, {
    accessScope: { userId: "alice", workspaceId: "ws-1" },
    input: {
      docIds: ["doc-1"],
      request: "创建这份文档的摘要",
      title: "contract.pdf 摘要",
    },
  });

  assert.equal(chatCalls.length, 1);
  assert.deepEqual(chatCalls[0].docIds, ["doc-1"]);
  assert.equal(chatCalls[0].options.memoryWrites, false);
  assert.equal(result.summary.text, "付款周期为收到发票后 30 天 [Source 1]。");
  assert.equal(result.citations.length, 1);
  assert.match(result.text, /付款周期为收到发票后 30 天/);
  assert.equal(result.task.status, "completed");

  const stored = await workspaceArtifactService.getArtifact({
    accessScope: { userId: "alice", workspaceId: "ws-1" },
    artifactId: result.artifact.artifactId,
  });
  assert.equal(stored.content, "付款周期为收到发票后 30 天 [Source 1]。");
  assert.equal(stored.citationManifest.length, 1);
});

test("summary_create refuses to save anything when generation abstains or docs are missing", async () => {
  let artifactWrites = 0;
  const registry = createDefaultCapabilityRegistry({
    ragService: {
      chat: async () => ({ abstained: true, citations: [], text: "未找到相关内容。" }),
      getDocument: (docId) => (docId === "doc-1" ? { docId, fileName: "empty.pdf" } : null),
    },
    workspaceArtifactService: {
      createArtifact: async () => {
        artifactWrites += 1;
        return {};
      },
    },
  });

  await assert.rejects(
    () =>
      executeApproved(registry, CAPABILITY_IDS.summaryCreate, {
        accessScope: { userId: "alice", workspaceId: "ws-1" },
        input: { docIds: ["doc-1"], request: "总结这份文档", title: "empty.pdf 摘要" },
      }),
    { code: "SUMMARY_NOT_GROUNDED", status: 422 }
  );
  assert.equal(artifactWrites, 0);

  await assert.rejects(
    () =>
      executeApproved(registry, CAPABILITY_IDS.summaryCreate, {
        accessScope: { userId: "alice", workspaceId: "ws-1" },
        input: { docIds: [], request: "总结文档", title: "文档摘要" },
      }),
    { code: "SUMMARY_DOCUMENTS_REQUIRED", status: 400 }
  );
  assert.equal(artifactWrites, 0);
});

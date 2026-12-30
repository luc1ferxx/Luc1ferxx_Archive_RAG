import test from "node:test";
import assert from "node:assert/strict";
import {
  finalizeAgentRun,
  selectPrimaryCustomResult,
  selectRagSources,
} from "../rag/agent-finalization-flow.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { resetClaimJudgeCache } from "../rag/self-check/claim-judge.js";

test("finalization flow selects sources from research, document, then custom skills", () => {
  assert.deepEqual(
    selectRagSources({
      researchBrief: {
        citations: [
          {
            docId: "research",
          },
        ],
      },
    }),
    [
      {
        docId: "research",
      },
    ]
  );
  assert.deepEqual(
    selectRagSources({
      ragResult: {
        ok: true,
        value: {
          citations: [
            {
              docId: "rag",
            },
          ],
        },
      },
    }),
    [
      {
        docId: "rag",
      },
    ]
  );
  assert.deepEqual(
    selectRagSources({
      customSkillResults: [
        {
          ok: true,
          citations: [
            {
              docId: "custom",
            },
          ],
        },
      ],
    }),
    [
      {
        docId: "custom",
      },
    ]
  );
});

test("finalization flow finalizes cited document answers and records agent trace", async () => {
  const trace = [];
  const claimSupportRecords = [];
  const recordedAgentTraces = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({
      agentMode,
      planMode: "document",
    }),
    customSkillResults: [],
    customSkills: [],
    discoveryAnswer: null,
    documentRagSkill: {
      id: "document_rag",
      version: "1.0.0",
      label: "Document RAG",
    },
    getAgentSkills: () => [
      {
        skillId: "document_rag",
        status: "completed",
      },
    ],
    getBudgetSnapshot: () => ({
      used: {
        documentRagCalls: 1,
      },
    }),
    inventoryAnswer: null,
    plan: {
      mode: "document",
    },
    question: "What is supported?",
    ragResult: {
      ok: true,
      value: {
        text: "Remote work requires manager approval. The stipend is 500 dollars. [Source 1]",
        citations: [
          {
            docId: "doc-1",
            excerpt: "Remote work requires manager approval.",
          },
        ],
        memoryApplied: false,
        resolvedQuery: "What is supported?",
        abstained: false,
      },
    },
    recordAgentTrace: async (event) => recordedAgentTraces.push(event),
    recordWorkingMemoryClaimSupport: (record) => claimSupportRecords.push(record),
    researchBrief: null,
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.agentMode, "document");
  assert.doesNotMatch(response.body.agentAnswer, /500 dollars/i);
  assert.deepEqual(
    trace.map((step) => step.type),
    ["synthesis", "answer_finalizer"]
  );
  assert.equal(claimSupportRecords[0].phase, "final");
  assert.equal(recordedAgentTraces[0].agentMode, "document");
  assert.equal(recordedAgentTraces[0].status, 200);
});

// Web search never answers inside the outer plan (it asks for approval), so a
// document_web plan whose Web search was skipped for budget, or failed before
// its gate, answers from its documents and is finalized like a document
// answer.
test("finalization flow answers a document_web plan without Web results from its documents", async () => {
  for (const { mcpAnswer, skippedWebBecauseBudget, webResult } of [
    {
      mcpAnswer: "Web search not used: agent budget exhausted.",
      skippedWebBecauseBudget: true,
      webResult: null,
    },
    {
      // An error not raised for the client is its fallback text (lib/error-text.js).
      mcpAnswer: "Web search unavailable: Unable to answer from web search.",
      skippedWebBecauseBudget: false,
      webResult: {
        ok: false,
        error: new Error("Capability registry unavailable."),
      },
    },
  ]) {
    const trace = [];
    const response = await finalizeAgentRun({
      addTraceStep: (step) => trace.push(step),
      buildAgentObservability: ({ agentMode }) => ({ agentMode }),
      customSkillResults: [],
      customSkills: [],
      documentRagSkill: {
        id: "document_rag",
        version: "1.0.0",
        label: "Document RAG",
      },
      getAgentSkills: () => [],
      getBudgetSnapshot: () => ({}),
      plan: {
        mode: "document_web",
      },
      question: "What does remote work require?",
      ragResult: {
        ok: true,
        value: {
          text: "Remote work requires manager approval. [Source 1] The satellite stipend is 500 dollars. [Source 1]",
          citations: [
            {
              docId: "doc-1",
              excerpt: "Remote work requires manager approval.",
            },
          ],
          memoryApplied: false,
          resolvedQuery: "What does remote work require?",
          abstained: false,
        },
      },
      recordAgentTrace: async () => {},
      recordWorkingMemoryClaimSupport: () => {},
      researchBrief: null,
      skippedWebBecauseBudget,
      trace,
      webResult,
      workingMemory: {},
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.agentMode, "document_web");
    assert.match(response.body.agentAnswer, /manager approval/);
    assert.doesNotMatch(response.body.agentAnswer, /500 dollars/i);
    assert.equal(response.body.ragAnswer, response.body.agentAnswer);
    assert.equal(response.body.mcpAnswer, mcpAnswer);
    assert.deepEqual(
      trace.map((step) => step.type),
      ["synthesis", "answer_finalizer"]
    );
  }
});

test("guarded graph and document RAG evidence get distinct global source ranks", async () => {
  const trace = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillGraphExecuted: true,
    customSkillResults: [{
      ok: true,
      skillId: "risk_review",
      text: "Contract B omits the notice clause. [Source 1]",
      citations: [{
        docId: "doc-b",
        fileName: "b.pdf",
        pageNumber: 1,
        rank: 1,
      }],
      retrievedContexts: [{
        docId: "doc-b",
        fileName: "b.pdf",
        pageNumber: 1,
        rank: 1,
        text: "Contract B omits the notice clause.",
      }],
    }],
    customSkills: [],
    docIds: ["doc-a", "doc-b"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: {} }),
    plan: { mode: "document" },
    question: "What changed and what is risky?",
    ragResult: {
      ok: true,
      value: {
        abstained: false,
        citations: [{
          docId: "doc-a",
          fileName: "a.pdf",
          pageNumber: 1,
          rank: 1,
        }],
        retrievedContexts: [{
          docId: "doc-a",
          fileName: "a.pdf",
          pageNumber: 1,
          rank: 1,
          text: "Contract A requires 30 days notice.",
        }],
        text: "Contract A requires 30 days notice. [Source 1]",
      },
    },
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: () => {},
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.match(response.body.agentAnswer, /notice clause\. \[Source 1\]/);
  assert.match(response.body.agentAnswer, /30 days notice\. \[Source 2\]/);
  assert.deepEqual(response.body.ragSources.map((citation) => citation.rank), [1, 2]);
  assert.equal(response.body.ragSources.some((citation) => "evidenceText" in citation), false);
});

test("guarded graph keeps research brief findings and verifies their rebased evidence", async () => {
  const trace = [];
  const gaps = [];
  const contractA = {
    docId: "agreement-a",
    excerpt: "Agreement A requires 30 days notice.",
    rank: 1,
  };
  const contractB = {
    docId: "agreement-b",
    excerpt: "Agreement B has a notice clause.",
    rank: 1,
  };
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillGraphExecuted: true,
    customSkillResults: [{
      ok: true,
      skillId: "risk_review",
      skillVersion: "1.0.0",
      text: "Agreement A requires 30 days notice. [Source 1]",
      citations: [contractA],
    }],
    customSkills: [],
    docIds: ["agreement-a", "agreement-b"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: {} }),
    plan: { mode: "research_brief" },
    question: "Review both agreements.",
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: (record) => gaps.push(record),
    researchBrief: {
      text: "Agreement B requires 60 days notice. [Source 1]",
      citations: [contractB],
      evidenceCitations: [{
        ...contractB,
        evidenceText: "Agreement B requires 60 days notice.",
      }],
      findings: [{
        status: "completed",
        text: "Agreement B requires 60 days notice. [Source 1]",
        citations: [contractB],
        abstained: false,
      }],
    },
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.match(response.body.agentAnswer, /Agreement A requires 30 days notice\. \[Source 1\]/);
  assert.match(response.body.agentAnswer, /Agreement B requires 60 days notice\. \[Source 2\]/);
  assert.deepEqual(
    response.body.ragSources.map(({ rank, docId }) => ({ rank, docId })),
    [
      { rank: 1, docId: "agreement-a" },
      { rank: 2, docId: "agreement-b" },
    ]
  );
  assert.deepEqual(
    response.body.researchBrief.findings[0].citations.map(({ rank }) => rank),
    [2]
  );
  assert.equal(
    response.body.ragSources.some((citation) => "evidenceText" in citation),
    false
  );
  const finalSelfCheck = trace.find(
    (step) => step.type === "self_check" && step.detail?.finalAnswer
  );
  assert.equal(finalSelfCheck?.status, "completed");
  assert.equal(finalSelfCheck?.detail?.claimSupport?.unsupportedClaimCount, 0);
  assert.deepEqual(gaps, []);
});

test("finalization flow exposes the same continuously rebased evidence projection as the final answer", async () => {
  const trace = [
    {
      type: "self_check",
      label: "Primary Self Check",
      detail: {
        finalAnswer: false,
        claimSupport: {
          checked: true,
          claims: [
            {
              supported: true,
              sourceRanks: [2],
              verifiedSourceRanks: [2],
              supportedSourceRanks: [2],
            },
          ],
        },
      },
    },
    {
      type: "self_check",
      label: "Final Self Check Fixture",
      detail: {
        finalAnswer: true,
        claimSupport: {
          checked: true,
          claims: [
            {
              supported: true,
              sourceRanks: [2],
              verifiedSourceRanks: [2],
              supportedSourceRanks: [2],
            },
          ],
        },
      },
    },
  ];
  let persistedTraceSnapshot = null;
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillResults: [],
    customSkills: [],
    documentRagSkill: {
      id: "document_rag",
      version: "1.0.0",
      label: "Document RAG",
    },
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: { documentRagCalls: 1 } }),
    plan: { mode: "document" },
    question: "What approval is required?",
    ragResult: {
      ok: true,
      value: {
        text: [
          "A satellite stipend is provided. [Source 1]",
          "Remote work requires manager approval. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-removed",
            fileName: "removed.pdf",
            pageNumber: 1,
          },
          {
            rank: 2,
            docId: "doc-kept",
            fileName: "kept.pdf",
            pageNumber: 1,
          },
        ],
        retrievedContexts: [
          {
            rank: 1,
            docId: "doc-removed",
            fileName: "removed.pdf",
            pageNumber: 1,
            text: "Parking is available.",
          },
          {
            rank: 2,
            docId: "doc-kept",
            fileName: "kept.pdf",
            pageNumber: 1,
            text: "Remote work requires manager approval.",
          },
        ],
        abstained: false,
      },
    },
    recordAgentTrace: async () => {
      persistedTraceSnapshot = structuredClone(trace);
    },
    recordWorkingMemoryClaimSupport: () => {},
    researchBrief: null,
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(
    response.body.agentAnswer,
    "Remote work requires manager approval. [Source 1]"
  );
  assert.equal(response.body.ragAnswer, response.body.agentAnswer);
  assert.deepEqual(
    response.body.ragSources.map(({ rank, docId }) => ({ rank, docId })),
    [{ rank: 1, docId: "doc-kept" }]
  );
  assert.equal("retrievedContexts" in response.body, false);
  assert.deepEqual(
    response.body.agentTrace
      .find((step) => step.label === "Primary Self Check")
      ?.detail.claimSupport.claims[0].supportedSourceRanks,
    [2]
  );
  assert.deepEqual(
    response.body.agentTrace
      .find((step) => step.label === "Final Self Check Fixture")
      ?.detail.claimSupport.claims.find((claim) => claim.supported)
      ?.supportedSourceRanks,
    [1]
  );
  assert.deepEqual(
    response.body.agentTrace.find((step) => step.type === "answer_finalizer")
      ?.detail.claimSupport.claims.find((claim) => claim.supported)
      ?.supportedSourceRanks,
    [1]
  );
  assert.deepEqual(
    persistedTraceSnapshot
      ?.find((step) => step.type === "answer_finalizer")
      ?.detail.claimSupport.claims.find((claim) => claim.supported)
      ?.supportedSourceRanks,
    [1]
  );
  assert.deepEqual(
    persistedTraceSnapshot
      ?.find((step) => step.label === "Primary Self Check")
      ?.detail.claimSupport.claims[0].supportedSourceRanks,
    [2]
  );
});

test("finalization flow preserves comparison conclusions backed by the matching analysis", async () => {
  const trace = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillResults: [],
    customSkills: [],
    documentRagSkill: {
      id: "document_rag",
      version: "1.0.0",
      label: "Document RAG",
    },
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: { documentRagCalls: 1 } }),
    plan: { mode: "document" },
    question: "Compare the remote work policies.",
    ragResult: {
      ok: true,
      value: {
        text: [
          "No evidence-backed material differences were found across the selected documents based on the retrieved evidence. [Source 1] [Source 2]",
          "Employees may work remotely 2 days per week with manager approval. [Source 1] [Source 2]",
        ].join("\n"),
        comparisonAnalysisSummary: {
          comparedDocIds: ["doc-alpha", "doc-beta"],
          explicitConflictPairs: [],
          shouldShortCircuitNoMaterialDifference: true,
        },
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
        ],
        abstained: false,
      },
    },
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    researchBrief: null,
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.match(
    response.body.agentAnswer,
    /No evidence-backed material differences were found/i
  );
  assert.equal(
    trace.find((step) => step.type === "answer_finalizer")?.detail.changed,
    false
  );
});

test("finalization flow preserves comparison conclusions from a later custom skill result", async () => {
  const trace = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillResults: [
      {
        ok: true,
        skillId: "extract_timeline",
        skillVersion: "1.0.0",
        label: "Extract Timeline",
        text: "Employees may work remotely 2 days per week with manager approval. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
        ],
        value: {},
      },
      {
        ok: true,
        skillId: "compare_documents",
        skillVersion: "1.0.0",
        label: "Compare Documents",
        text: [
          "No evidence-backed material differences were found across the selected documents based on the retrieved evidence. [Source 1] [Source 2]",
          "Employees may work remotely 2 days per week with manager approval. [Source 1] [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
        ],
        value: {
          comparisonAnalysisSummary: {
            comparedDocIds: ["doc-alpha", "doc-beta"],
            explicitConflictPairs: [],
            shouldShortCircuitNoMaterialDifference: true,
          },
        },
      },
    ],
    customSkills: [],
    docIds: ["doc-alpha", "doc-beta"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: { customSkillCalls: 2 } }),
    plan: { mode: "skill_chain" },
    question: "Build a timeline and compare project changes.",
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: () => {},
    researchBrief: null,
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.match(
    response.body.agentAnswer,
    /No evidence-backed material differences were found/i
  );
  assert.equal(
    trace.find((step) => step.type === "answer_finalizer")?.detail.changed,
    false
  );
});

test("finalization hydrates rebased custom source ranks without exposing full evidence", async () => {
  const trace = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillResults: [
      {
        ok: true,
        skillId: "extract_timeline",
        skillVersion: "1.0.0",
        label: "Extract Timeline",
        text: "Alpha requires archive-owner approval. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            chunkIndex: 1,
            excerpt: "Alpha background without the approval rule.",
          },
        ],
        value: {
          retrievedContexts: [
            {
              rank: 1,
              docId: "doc-alpha",
              chunkIndex: 1,
              text: "Alpha requires archive-owner approval.",
            },
          ],
        },
      },
      {
        ok: true,
        skillId: "risk_review",
        skillVersion: "1.0.0",
        label: "Risk Review",
        text: "Beta requires security-owner approval. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-beta",
            chunkIndex: 2,
            excerpt: "Beta background without the approval rule.",
          },
        ],
        value: {
          retrievedContexts: [
            {
              rank: 1,
              docId: "doc-beta",
              chunkIndex: 2,
              text: "Beta requires security-owner approval.",
            },
          ],
        },
      },
    ],
    customSkills: [],
    docIds: ["doc-alpha", "doc-beta"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: { customSkillCalls: 2 } }),
    plan: { mode: "skill_chain" },
    question: "Review both policies.",
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: () => {},
    researchBrief: null,
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.match(response.body.agentAnswer, /archive-owner approval/i);
  assert.match(response.body.agentAnswer, /security-owner approval/i);
  assert.deepEqual(
    response.body.ragSources.map((citation) => citation.rank),
    [1, 2]
  );
  assert.ok(
    response.body.ragSources.every(
      (citation) => citation.evidenceText === undefined
    )
  );
  assert.equal(
    trace.find((step) => step.label === "Final Self Check")?.status,
    "completed"
  );
});

test("finalization fails closed when a custom answer has no checkable evidence", async () => {
  const trace = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillResults: [
      {
        ok: true,
        skillId: "risk_review",
        skillVersion: "1.0.0",
        label: "Risk Review",
        text: "CFO approval is required for every refund.",
        citations: [],
      },
    ],
    customSkills: [{ id: "risk_review" }],
    docIds: ["doc-1"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: { customSkillCalls: 1 } }),
    plan: { mode: "risk_review" },
    question: "Review refund risks.",
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: () => {},
    researchBrief: null,
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.equal(
    response.body.agentAnswer,
    "I do not have enough citation-backed evidence to answer reliably."
  );
  assert.equal(response.body.ragAnswer, response.body.agentAnswer);
  assert.equal(response.body.ragAbstained, true);
  assert.deepEqual(response.body.ragSources, []);
  assert.equal(response.body.researchBrief, null);
  assert.doesNotMatch(response.body.agentAnswer, /CFO approval/i);
  assert.equal(
    trace.find((step) => step.type === "answer_finalizer")?.status,
    "completed"
  );
});

test("a Skill that refuses without sources keeps its own advice", async () => {
  const refusal = "The excerpts that differ exceed the comparison source limit. Select fewer documents or ask about one item.";
  const finalize = async (...results) => {
    const response = await finalizeAgentRun({
      addTraceStep: () => {},
      buildAgentObservability: ({ agentMode }) => ({ agentMode }),
      customSkillGraphExecuted: results.length > 1,
      customSkillResults: results.map((result) => ({ ok: true, skillVersion: "1.0.0", citations: [], ...result })),
      customSkills: results.map(({ skillId }) => ({ id: skillId })),
      docIds: ["doc-1", "doc-2"],
      getAgentSkills: () => [],
      getBudgetSnapshot: () => ({ used: { customSkillCalls: 1 } }),
      plan: { mode: "compare_documents" },
      question: "Compare the contracts.",
      recordAgentTrace: async () => {},
      recordWorkingMemoryClaimSupport: () => {},
      recordWorkingMemoryGaps: () => {},
      researchBrief: null,
      skippedWebBecauseBudget: false,
      trace: [],
      webResult: null,
      workingMemory: {},
    });

    assert.equal(response.body.ragAbstained, true);
    return response.body.agentAnswer;
  };

  assert.equal(await finalize({ skillId: "compare_documents", text: refusal, abstained: true }), refusal);
  // Not what another Skill says without a source.
  assert.equal(
    await finalize(
      { skillId: "compare_documents", text: refusal, abstained: true },
      { skillId: "risk_review", text: "CFO approval is required for every refund." }
    ),
    refusal
  );
});

// The answer of a request with two parts, and the gaps it leaves open.
const finalizeParts = async (customSkillResults, { question = "Compare the contracts, then review the risks.", researchBrief, ...plan } = {}) => {
  const open = [];
  const { body } = await finalizeAgentRun({
    addTraceStep: () => {},
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillGraphExecuted: true,
    customSkillResults: customSkillResults.map((result) => ({ ok: true, skillVersion: "1.0.0", ...result })),
    docIds: ["doc-1"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({}),
    plan: { mode: "skill_chain", skillChain: ["compare_documents", "risk_review"], ...plan },
    question,
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: ({ gaps }) =>
      open.push(...gaps.filter(({ type }) => type === "insufficient_evidence").map(({ message }) => message)),
    researchBrief,
    trace: [],
    workingMemory: {},
  });

  assert.equal(body.ragAnswer, body.agentAnswer);
  assert.deepEqual(open, body.agentAnswer.split("\n").filter((line) => /is missing: |^缺少/.test(line)));
  return body.agentAnswer;
};
const REFUND_RULE = "Every refund requires CFO approval.";
const answered = (skillId, text = `${REFUND_RULE} [Source 1]`) => ({
  skillId, text, citations: [{ rank: 1, docId: "doc-1", excerpt: REFUND_RULE }],
});
const refused = (skillId, text = "Select fewer documents.") => ({ skillId, text, abstained: true, citations: [] });

test("an answer says which part of the request it does not have, and why", async () => {
  const [comparison, review] = ["compare_documents", "risk_review"].map((skillId) => answered(skillId));
  const kept = `${REFUND_RULE} [Source 1]`;
  const unconfirmed = "this step gave no answer that the selected documents confirm.";
  const falls = "The supplier can cancel at any time. [Source 1]";

  assert.equal(await finalizeParts([comparison, review]), `${kept}\n\n${REFUND_RULE} [Source 2]`);
  // What a step refused with, in the language of the question. Of two attempts, the last.
  const noComparison = `The comparison is missing: Select fewer documents.\n\n${kept}`;
  assert.equal(await finalizeParts([refused("compare_documents", "No evidence."), refused("compare_documents"), review]), noComparison);
  assert.equal(
    await finalizeParts([refused("compare_documents"), review], { question: "Compare 采购合同.pdf with the lease, then review the risks." }),
    noComparison
  );
  const inChinese = { question: "比较这两份合同，再审查风险。" };
  assert.equal(await finalizeParts([refused("compare_documents"), review], inChinese), `缺少比较部分：这一步没有给出能用所选文档核实的答案。\n\n${kept}`);
  assert.equal(await finalizeParts([refused("compare_documents", "请少选几份文档，例如 A-1。"), review], inChinese), `缺少比较部分：请少选几份文档，例如 A-1。\n\n${kept}`);
  // The other part, which no source supports: the check has removed all of it.
  assert.equal(await finalizeParts([comparison, answered("risk_review", falls)]), `The risk review is missing: ${unconfirmed}\n\n${kept}`);
  assert.equal(
    await finalizeParts([comparison, { ok: false, skillId: "risk_review" }]),
    `The risk review is missing: this step could not be completed.\n\n${kept}`
  );
  // Nothing is left of the answer: its refusal says it all.
  assert.equal(await finalizeParts([refused("compare_documents"), refused("risk_review")]), "Select fewer documents.");
});

test("only a part that was asked for and is not in the answer is called missing", async () => {
  const kept = `${REFUND_RULE} [Source 1]`;
  const falls = "The supplier can cancel at any time. [Source 1]";
  const comparison = answered("compare_documents");

  // A step that only the planner asked for, and one that it chose in place of the one asked for.
  assert.equal(await finalizeParts([comparison, refused("risk_review")], { mode: "compare_documents", skillChain: [] }), kept);
  assert.equal(await finalizeParts([comparison], { mode: "extract_timeline", skillChain: [] }), kept);
  // A brief whose findings the check has removed, beside a step that the planner added.
  const { citations } = comparison;
  assert.equal(
    await finalizeParts([answered("risk_review")], {
      mode: "research_brief",
      researchBrief: { text: falls, citations, findings: [{ status: "completed", text: falls, citations }] },
      skillChain: [],
    }),
    `The research brief is missing: this step gave no answer that the selected documents confirm.\n\n${kept}`
  );
});

test("a refused part does not cost the other one its list", async (t) => {
  const rules = ["three", "two"].map((count) => `Remote work is allowed on ${count} days per week.`);
  const differences = [
    "Differences", ...rules.map((text, index) => `- handbook-${index + 1}.pdf: ${text} [Source ${index + 1}]`),
  ].join("\n");

  // Below a comparison that ends on its differences, a refusal was read as one more of them.
  assert.equal(
    await finalizeParts([
      {
        skillId: "compare_documents",
        text: differences,
        citations: rules.map((excerpt, index) => ({
          rank: index + 1, docId: `doc-${index + 1}`, fileName: `handbook-${index + 1}.pdf`, excerpt,
        })),
      },
      refused("risk_review"),
    ]),
    `The risk review is missing: Select fewer documents.\n\n${differences}`
  );

  t.after(() => {
    resetOpenAIProvider();
    resetClaimJudgeCache();
  });
  const confirm = (isConfirmed) => {
    resetClaimJudgeCache();
    configureOpenAIProvider({
      completeText: async (prompt) =>
        JSON.stringify({
          verdicts: [...prompt.matchAll(/^Claim (\d+) \(.*?\): (.*(?:\n {2}.*)*)/gm)].map(([, claim, text]) => ({
            claim: Number(claim), supported: isConfirmed(text),
          })),
        }),
    });
  };
  const list = "- Nobody but the CFO can release a refund. [Source 1]\n- An absent CFO blocks refunds. [Source 1]";
  const summaryAndReview = (review) =>
    finalizeParts([answered("summarize_contract"), answered("risk_review", review)], {
      question: "Summarize the contract, then review the risks.",
      skillChain: ["summarize_contract", "risk_review"],
    });

  // Each item holds, but not as something said of the line above the list. A refusal was read as such a line.
  confirm((claim) => !/(?:documents|approval)[.:]/.test(claim));
  assert.equal(
    await finalizeParts([refused("compare_documents"), answered("risk_review", list)]),
    `The comparison is missing: Select fewer documents.\n\n${list}`
  );
  // The items hold, and none is in the answer.
  assert.equal(
    await summaryAndReview(list),
    `The risk review is missing: this step gave no answer that the selected documents confirm.\n\n${REFUND_RULE} [Source 1]`
  );
  // Without a source of its own, a list is written with that of the line above it.
  confirm(() => true);
  assert.equal(
    await summaryAndReview(list.replaceAll(" [Source 1]", "")),
    `${REFUND_RULE} [Source 1]\n\n${list.replaceAll(" [Source 1]", "")}`
  );
});

test("a research brief keeps the server's own sentence above the quotes of a comparison", async () => {
  const [left, right] = [5, 10].map((figure) => `The penalty is ${figure}% of the price.`);
  const text = [
    "Summary:",
    "- The cited evidence is worded the same except for the passages below, which may change its meaning. [Source 1] [Source 2]",
    "Per document:",
    `- ${left} [Source 1]`,
    `- ${right} [Source 2]`,
  ].join("\n");
  const citations = [left, right].map((excerpt, index) => ({ rank: index + 1, docId: `doc-${index + 1}`, excerpt }));
  const response = await finalizeAgentRun({
    addTraceStep: () => {},
    buildAgentObservability: ({ agentMode }) => ({ agentMode }),
    customSkillResults: [],
    customSkills: [],
    docIds: ["doc-1", "doc-2"],
    getAgentSkills: () => [],
    getBudgetSnapshot: () => ({ used: {} }),
    plan: { mode: "research_brief" },
    question: "Write a brief about the penalties.",
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: () => {},
    recordWorkingMemoryGaps: () => {},
    researchBrief: {
      text: `Key Findings\n${text}`,
      citations,
      comparisonAnalysisSummary: {
        comparedDocIds: ["doc-1", "doc-2"],
        explicitConflictPairs: [],
        shouldShortCircuitNoMaterialDifference: false,
      },
      findings: [{ status: "completed", text, citations, abstained: false }],
    },
    skippedWebBecauseBudget: false,
    trace: [],
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.body.agentAnswer, `Key Findings\n${text}`);
  assert.equal(response.body.researchBrief.findings[0].text, text);
  assert.equal(response.body.researchBrief.comparisonAnalysisSummary, undefined);
});

test("finalization flow verifies and finalizes research brief answers", async () => {
  const trace = [];
  const claimSupportRecords = [];
  const gapRecords = [];
  const response = await finalizeAgentRun({
    addTraceStep: (step) => trace.push(step),
    buildAgentObservability: ({ agentMode }) => ({
      agentMode,
      planMode: "research_brief",
    }),
    customSkillResults: [],
    customSkills: [],
    docIds: ["doc-1"],
    getAgentSkills: () => [
      {
        skillId: "research_brief",
        status: "completed",
      },
    ],
    getBudgetSnapshot: () => ({
      used: {
        researchQuestions: 2,
      },
    }),
    plan: {
      mode: "research_brief",
    },
    question: "Create a research brief.",
    recordAgentTrace: async () => {},
    recordWorkingMemoryClaimSupport: (record) => claimSupportRecords.push(record),
    recordWorkingMemoryGaps: (record) => gapRecords.push(record),
    researchBrief: {
      text: [
        "Executive Summary",
        "Refunds require 30 days notice. [Source 2]",
        "CFO approval is required for every refund. [Source 1]",
      ].join("\n"),
      citations: [
        {
          rank: 1,
          docId: "doc-unsupported",
          excerpt: "Parking is available.",
        },
        {
          rank: 2,
          docId: "doc-1",
          excerpt: "Refunds require 30 days notice.",
        },
      ],
      findings: [
        {
          status: "completed",
          text: "Refunds require 30 days notice. [Source 2]",
          citations: [
            {
              rank: 2,
              docId: "doc-1",
              excerpt: "Refunds require 30 days notice.",
            },
          ],
          abstained: false,
        },
        {
          status: "completed",
          text: "CFO approval is required for every refund. [Source 1]",
          citations: [
            {
              rank: 1,
              docId: "doc-unsupported",
              excerpt: "Parking is available.",
            },
          ],
          abstained: false,
        },
      ],
    },
    skippedWebBecauseBudget: false,
    trace,
    webResult: null,
    workingMemory: {},
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.agentMode, "research_brief");
  assert.doesNotMatch(response.body.agentAnswer, /CFO approval/i);
  assert.doesNotMatch(
    JSON.stringify(response.body.researchBrief),
    /CFO approval/i
  );
  assert.doesNotMatch(
    JSON.stringify(response.body.researchBrief),
    /Parking is available/i
  );
  assert.equal(response.body.researchBrief.text, response.body.agentAnswer);
  assert.deepEqual(
    response.body.ragSources.map(({ rank, docId }) => ({ rank, docId })),
    [{ rank: 1, docId: "doc-1" }]
  );
  assert.deepEqual(
    response.body.researchBrief.citations.map(({ rank, docId }) => ({
      rank,
      docId,
    })),
    [{ rank: 1, docId: "doc-1" }]
  );
  assert.deepEqual(
    response.body.researchBrief.findings.map((finding) => ({
      text: finding.text,
      citations: finding.citations.map(({ rank, docId }) => ({ rank, docId })),
    })),
    [
      {
        text: "Refunds require 30 days notice. [Source 1]",
        citations: [{ rank: 1, docId: "doc-1" }],
      },
    ]
  );
  assert.deepEqual(
    trace.map((step) => step.type),
    ["synthesis", "self_check", "gap_analysis", "answer_finalizer"]
  );
  assert.equal(trace[1].detail.claimSupport.unsupportedClaimCount, 1);
  assert.equal(trace[2].detail.gaps[0].type, "unsupported_claim");
  assert.equal(claimSupportRecords[0].phase, "final");
  assert.equal(gapRecords[0].phase, "final");
});

test("a step that found nothing and was done again does not mark the answer as a refusal", () => {
  const empty = { abstained: true, ok: true, skillId: "compare_documents" };
  const review = { ok: true, skillId: "risk_review" };
  const again = { ok: true, skillId: "compare_documents" };

  assert.equal(selectPrimaryCustomResult([empty, again, review]), again);
  assert.equal(selectPrimaryCustomResult([empty, review]), empty);
});

test("finalization flow picks the first successful custom result", () => {
  assert.deepEqual(
    selectPrimaryCustomResult([
      {
        ok: false,
        skillId: "failed",
      },
      {
        ok: true,
        skillId: "risk_review",
      },
    ]),
    {
      ok: true,
      skillId: "risk_review",
    }
  );
});

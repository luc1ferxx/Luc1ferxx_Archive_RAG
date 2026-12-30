import test from "node:test";
import assert from "node:assert/strict";
import { runAgentRag } from "../rag/agent.js";
import { buildFeedbackRecord } from "../feedback.js";
import { buildFeedbackCorpusFromRecords } from "../evaluation/feedback-corpus.js";
import { finalizeAgentAnswer } from "../rag/agent-finalizer.js";
import { evaluateDocumentEvidence } from "../rag/agent-self-check.js";
import {
  buildCitationSupportSentences,
  getCitationDocumentAliases,
  joinWrappedLines,
} from "../rag/self-check/attribution.js";
import { splitAnswerStructure } from "../rag/self-check/claims.js";
import { evaluateClaimSupport } from "../rag/self-check/evaluate.js";
import { splitModalityClauses } from "../rag/self-check/modality.js";
import { collapseParenthesizedNumberRestatements } from "../rag/self-check/text.js";

test("document evidence check fails when an answer claim is unsupported by citations", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work requires manager approval. [Source 1] The satellite stipend is 500 dollars. [Source 1]",
        citations: [
          {
            docId: "doc-1",
            fileName: "policy.pdf",
            pageNumber: 2,
            excerpt: "Remote work requires manager approval before the first remote day.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.retryRecommended, true);
  assert.equal(check.claimSupport.supportedClaimCount, 1);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
  assert.match(check.reasons.join(" "), /claim lacks citation support/i);
  assert.match(
    check.claimSupport.claims.find((claim) => !claim.supported).text,
    /satellite stipend/i
  );
});

test("document evidence check does not treat a multi-word file name as claim evidence", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "remote-work.pdf",
            excerpt: "Onsite work is allowed.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.supportedClaimCount, 0);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check uses the full retrieved chunk beyond the UI excerpt", () => {
  const prefix = "Background context without the requested rule. ".repeat(8);
  const fullEvidence = `${prefix}Remote work requires manager approval.`;
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work requires manager approval. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            chunkIndex: 4,
            fileName: "policy.pdf",
            excerpt: fullEvidence.slice(0, 220),
          },
        ],
        retrievedContexts: [
          {
            rank: 1,
            docId: "doc-1",
            chunkIndex: 4,
            text: fullEvidence,
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check rejects evidence with the opposite polarity", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "policy.pdf",
            excerpt: "Remote work is not allowed.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.supportedClaimCount, 0);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check binds permission polarity to the matching evidence sentence", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "policy.pdf",
            excerpt:
              "Onsite work is allowed. Remote work is not permitted.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check separates opposite permission clauses in one sentence", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "policy.pdf",
            excerpt:
              "Onsite work is allowed, but remote work is not permitted.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check separates opposite permission clauses joined by and", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "policy.pdf",
            excerpt:
              "Onsite work is allowed and remote work is not permitted.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check does not strip topical file names in multi-document claims", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1", "doc-2"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work allows flexible hours. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "remote-work.pdf",
            excerpt: "Employees may choose flexible hours.",
          },
          {
            rank: 2,
            docId: "doc-2",
            fileName: "onsite-policy.pdf",
            excerpt: "Employees must work onsite during core hours.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check ignores pure document labels in structured comparisons", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Summary:",
          "- Employees may work remotely with manager approval in both documents. [Source 1] [Source 2]",
          "Per document:",
          "- handbook-alpha.pdf:",
          "  - Employees may work remotely with manager approval. [Source 1]",
          "- handbook-beta.pdf:",
          "  - Employees may work remotely with manager approval. [Source 2]",
        ].join("\n"),
        citations: [
          {
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt: "Employees may work remotely with manager approval.",
          },
          {
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            pageNumber: 1,
            excerpt: "Employees may work remotely with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check ignores Chinese comparison headings and full-width labels", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "摘要：",
          "- 两份文档都要求员工远程办公前获得经理批准。[来源 1] [来源 2]",
          "逐文档：",
          "- handbook-alpha.pdf：",
          "  - 员工远程办公前需要获得经理批准。[来源 1]",
          "- handbook-beta.pdf：",
          "  - 员工远程办公前需要获得经理批准。[来源 2]",
          "共同点：",
          "差异：",
          "缺口或不确定性：",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "员工远程办公前需要获得经理批准。",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "员工远程办公前需要获得经理批准。",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check still rejects unsupported claims ending with a colon", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Remote work requires manager approval. [Source 1]",
          "The satellite stipend is 500 dollars:",
        ].join("\n"),
        citations: [
          {
            docId: "doc-1",
            fileName: "policy.pdf",
            pageNumber: 2,
            excerpt: "Remote work requires manager approval before the first remote day.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.match(
    check.claimSupport.claims.find((claim) => !claim.supported)?.text ?? "",
    /satellite stipend/i
  );
});

test("document evidence check validates claims against their explicit source", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Employees may work remotely 2 days per week with manager approval. [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-gamma",
            fileName: "handbook-gamma.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 3 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(
    check.claimSupport.claims.find((claim) => !claim.supported)?.missingAnchors,
    ["2"]
  );
});

test("document evidence check supports grounded cross-document differences", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Summary:",
          "- Allowed remote days differ: handbook-alpha allows 2 days per week, while handbook-gamma allows 3 days per week. [Source 1] [Source 2]",
          "Per document:",
          "- handbook-alpha: Employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- handbook-gamma: Employees may work remotely 3 days per week with manager approval. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-gamma",
            fileName: "handbook-gamma.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 3 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check supports grounded Chinese contrast relations", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "handbook-alpha 允许每周远程办公 2 天，而 handbook-beta 允许每周远程办公 3 天。[来源 1] [来源 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "员工允许每周远程办公 2 天。",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "员工允许每周远程办公 3 天。",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [1, 2]);
});

test("document evidence check treats controlled number words as distinct contrast values", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "handbook-alpha allows two remote days, while handbook-beta allows three remote days. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "The handbook allows two remote days.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "The handbook allows three remote days.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check supports grouped source labels from model output", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Both documents allow remote work 2 days per week with manager approval. [Source 1 Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].sourceRanks, [1, 2]);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [1, 2]);
});

test("document evidence check treats document reportive wrappers as attribution, not evidence facts", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval. Security checklists must be completed before each remote day.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval. Security checklists must be completed before every remote day.",
    },
  ];
  const supportedAnswers = [
    "Both documents state remote work is 2 days per week with manager approval. [Source 1] [Source 2]",
    "Both documents include the condition \u201cwith manager approval\u201d for remote work. [Source 1] [Source 2]",
    "Both reference manager approval for remote work. [Source 1] [Source 2]",
    "Both require completing a security checklist before each/every remote day. [Source 1] [Source 2]",
    "handbook-alpha states \u201c2 days per week\u201d for remote work. [Source 1]",
  ];

  for (const text of supportedAnswers) {
    const scopedCitations = text.includes("handbook-alpha states")
      ? citations.slice(0, 1)
      : citations;
    const check = evaluateDocumentEvidence({
      docIds: scopedCitations.map((citation) => citation.docId),
      ragResult: {
        ok: true,
        value: {
          text,
          citations: scopedCitations,
        },
      },
    });

    assert.equal(check.passed, true, text);
    assert.equal(check.claimSupport.unsupportedClaimCount, 0, text);
  }
});

test("document reportive wrappers still reject wrong facts and wrong document cardinality", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Employees may work remotely 2 days per week with manager approval.",
    },
  ];

  for (const text of [
    "Both documents state remote work is 3 days per week with manager approval. [Source 1] [Source 2]",
    "Both documents state remote work is 2 days per week with director approval. [Source 1] [Source 2]",
    "All three documents state remote work is 2 days per week with manager approval. [Source 1] [Source 2]",
    "All thirteen documents state remote work is 2 days per week with manager approval. [Source 1] [Source 2]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: citations.map((citation) => citation.docId),
      ragResult: {
        ok: true,
        value: { text, citations },
      },
    });

    assert.equal(check.passed, false, text);
    assert.equal(check.claimSupport.unsupportedClaimCount, 1, text);
  }
});

test("document reportive normalization preserves substantive include predicates", () => {
  const citations = ["alpha", "beta"].map((name, index) => ({
    rank: index + 1,
    docId: `doc-${name}`,
    fileName: `handbook-${name}.pdf`,
    excerpt: "The plan excludes dental coverage.",
  }));
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text:
          "Both documents include dental coverage. [Source 1] [Source 2]",
        citations,
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document reportive normalization preserves nominal requirement modality", () => {
  const evaluateRequirement = (excerpt) => {
    const citations = ["alpha", "beta"].map((name, index) => ({
      rank: index + 1,
      docId: `doc-${name}`,
      fileName: `handbook-${name}.pdf`,
      excerpt,
    }));

    return evaluateDocumentEvidence({
      docIds: citations.map((citation) => citation.docId),
      ragResult: {
        ok: true,
        value: {
          text:
            "Both documents state the requirement for manager approval for remote work. [Source 1] [Source 2]",
          citations,
        },
      },
    });
  };

  assert.equal(
    evaluateRequirement("Manager approval is required for remote work.").passed,
    true
  );
  assert.equal(
    evaluateRequirement("Manager approval is optional for remote work.").passed,
    false
  );
});

test("document evidence check validates all-document cardinality separately from business numbers", () => {
  const citations = ["alpha", "beta", "gamma"].map((name, index) => ({
    rank: index + 1,
    docId: `doc-${name}`,
    fileName: `handbook-${name}.pdf`,
    excerpt: "Security checklists must be completed before each remote day.",
  }));
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text:
          "All three documents state that security checklists must be completed before each remote day. [Source 1] [Source 2] [Source 3]",
        citations,
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [1, 2, 3]);
  assert.doesNotMatch(check.claimSupport.claims[0].anchors.join(" "), /3/);
});

test("document evidence check rejects unknown ranks inside grouped source labels", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Employees may work remotely 2 days per week. [Source 1 Source 999]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            excerpt: "Employees may work remotely 2 days per week.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(check.claimSupport.claims[0].sourceRanks, [1, 999]);
  assert.deepEqual(check.claimSupport.claims[0].missingSourceRanks, [999]);
});

test("document evidence check binds standalone Both allow claims to two supporting documents", () => {
  const evaluateBothAllow = (citations) =>
    evaluateDocumentEvidence({
      docIds: [...new Set(citations.map((citation) => citation.docId))],
      ragResult: {
        ok: true,
        value: {
          text:
            "Both allow employees to work remotely 2 days per week. [Source 1] [Source 2]" +
            (citations.length > 2 ? " [Source 3]" : ""),
          citations,
        },
      },
    });

  const supporting = evaluateBothAllow([
    {
      rank: 1,
      docId: "doc-alpha",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      excerpt: "Employees are allowed to work remotely 2 days per week.",
    },
  ]);
  const oneDocument = evaluateBothAllow([
    {
      rank: 1,
      docId: "doc-alpha",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 2,
      docId: "doc-alpha",
      excerpt: "Employees are allowed to work remotely 2 days per week.",
    },
  ]);
  const oppositeModality = evaluateBothAllow([
    {
      rank: 1,
      docId: "doc-alpha",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      excerpt: "Employees are prohibited from working remotely 2 days per week.",
    },
  ]);
  const wrongNumber = evaluateBothAllow([
    {
      rank: 1,
      docId: "doc-alpha",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      excerpt: "Employees may work remotely 3 days per week.",
    },
  ]);
  const unrelatedExtraSource = evaluateBothAllow([
    {
      rank: 1,
      docId: "doc-alpha",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 3,
      docId: "doc-gamma",
      excerpt: "The cafeteria opens at 8 AM.",
    },
  ]);

  assert.equal(supporting.passed, true);
  assert.deepEqual(
    supporting.claimSupport.claims[0].supportedSourceRanks,
    [1, 2]
  );
  assert.equal(oneDocument.passed, false);
  assert.equal(oppositeModality.passed, false);
  assert.equal(wrongNumber.passed, false);
  assert.equal(unrelatedExtraSource.passed, false);
});

test("document evidence check canonicalizes only controlled completion inflections", () => {
  for (const evidence of [
    "Employees must complete the security checklist before remote work.",
    "The security checklist must be completed before remote work.",
    "The policy requires completing the security checklist before remote work.",
    "Security checklist completion is required before remote work.",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text:
            "Security checklist completion is required before remote work. [Source 1]",
          citations: [{ rank: 1, docId: "doc-1", excerpt: evidence }],
        },
      },
    });

    assert.equal(check.passed, true, evidence);
  }

  for (const evidence of [
    "Completing the security checklist is optional before remote work.",
    "The security checklist is incomplete before remote work.",
    "The policy requires completing security training before remote work.",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text:
            "Security checklist completion is required before remote work. [Source 1]",
          citations: [{ rank: 1, docId: "doc-1", excerpt: evidence }],
        },
      },
    });

    assert.equal(check.passed, false, evidence);
  }
});

test("document evidence check treats only is or was stated to be as a reportive wrapper", () => {
  const evaluateClaim = ({ claim, evidence }) =>
    evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: `${claim} [Source 1]`,
          citations: [{ rank: 1, docId: "doc-1", excerpt: evidence }],
        },
      },
    });

  assert.equal(
    evaluateClaim({
      claim: "Manager approval is stated to be required for remote work.",
      evidence: "Manager approval is required for remote work.",
    }).passed,
    true
  );
  assert.equal(
    evaluateClaim({
      claim: "Manager approval was stated to be required for remote work.",
      evidence: "Manager approval is required for remote work.",
    }).passed,
    true
  );

  for (const { claim, evidence } of [
    {
      claim: "Manager approval is stated to be required for remote work.",
      evidence: "Director approval is required for remote work.",
    },
    {
      claim: "Manager approval is stated to be required for remote work.",
      evidence: "Manager approval is required for business travel.",
    },
    {
      claim:
        "Manager approval is stated to be required for 2 remote days per week.",
      evidence: "Manager approval is required for 3 remote days per week.",
    },
    {
      claim: "Manager approval is repeatedly stated to be required for remote work.",
      evidence: "Manager approval is required for remote work.",
    },
  ]) {
    assert.equal(evaluateClaim({ claim, evidence }).passed, false, claim);
  }
});

test("document evidence check rejects unbound generic differences and requires explicit distinct values", () => {
  const evaluateContrast = ({ claim, citations }) =>
    evaluateDocumentEvidence({
      docIds: citations.map((citation) => citation.docId),
      ragResult: {
        ok: true,
        value: {
          text: `${claim} [Source 1] [Source 2]`,
          citations,
        },
      },
    });
  const sameApproval = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Remote work requires manager approval.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Remote work requires manager approval.",
    },
  ];
  const differentApproval = [
    sameApproval[0],
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Remote work requires director approval.",
    },
  ];

  assert.equal(
    evaluateContrast({ claim: "Approval differs.", citations: sameApproval })
      .passed,
    false
  );
  assert.equal(
    evaluateContrast({
      claim: "Approval differs.",
      citations: differentApproval,
    }).passed,
    false
  );
  assert.equal(
    evaluateContrast({
      claim:
        "handbook-alpha requires manager approval, while handbook-beta requires director approval.",
      citations: differentApproval,
    }).passed,
    true
  );
});

test("document evidence check rejects identical facts presented as a Differences section", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Remote work requires manager approval.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Remote work requires manager approval.",
    },
  ];
  const evaluateSection = ({ alphaApprover, betaApprover }) =>
    evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: [
            "Differences:",
            `- handbook-alpha requires ${alphaApprover} approval. [Source 1]`,
            `- handbook-beta requires ${betaApprover} approval. [Source 2]`,
          ].join("\n"),
          citations:
            betaApprover === "manager"
              ? citations
              : [
                  citations[0],
                  {
                    ...citations[1],
                    excerpt: "Remote work requires director approval.",
                  },
                ],
        },
      },
    });

  const identical = evaluateSection({
    alphaApprover: "manager",
    betaApprover: "manager",
  });
  const distinct = evaluateSection({
    alphaApprover: "manager",
    betaApprover: "director",
  });

  assert.equal(identical.passed, false);
  assert.equal(identical.claimSupport.unsupportedClaimCount, 2);
  assert.equal(distinct.passed, true);
  assert.equal(distinct.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check rejects numeric contrasts across different fact subjects", () => {
  for (const fixture of [
    {
      claims: [
        "- handbook-alpha allows remote work 2 days. [Source 1]",
        "- handbook-beta allows safety training 3 days. [Source 2]",
      ],
      excerpts: [
        "The handbook allows remote work 2 days.",
        "The handbook allows safety training 3 days.",
      ],
    },
    {
      claims: [
        "- handbook-alpha sets a remote work budget of $500. [Source 1]",
        "- handbook-beta sets a safety training budget of $700. [Source 2]",
      ],
      excerpts: [
        "The handbook sets a remote work budget of $500.",
        "The handbook sets a safety training budget of $700.",
      ],
    },
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: ["Differences:", ...fixture.claims].join("\n"),
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: fixture.excerpts[0],
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: fixture.excerpts[1],
            },
          ],
        },
      },
    });

    assert.equal(check.passed, false, fixture.claims.join(" "));
    assert.equal(check.claimSupport.unsupportedClaimCount, 2);
  }
});

test("document evidence check keeps Differences active across document subheadings", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "handbook-alpha.pdf:",
          "- handbook-alpha requires manager approval. [Source 1]",
          "handbook-beta.pdf:",
          "- handbook-beta requires manager approval. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work requires manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 2);
});

test("document evidence check rejects an unpaired Differences bullet", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Summary:",
          "- handbook-beta requires manager approval. [Source 2]",
          "Differences:",
          "- handbook-alpha requires manager approval. [Source 1]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work requires manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check validates every adjacent Differences pair", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha requires manager approval. [Source 1]",
          "- handbook-beta requires manager approval. [Source 2]",
          "- handbook-alpha requires 2 training days. [Source 1]",
          "- handbook-beta requires 3 training days. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt:
              "Remote work requires manager approval. Remote work requires 2 training days.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt:
              "Remote work requires manager approval. Remote work requires 3 training days.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 4);
});

test("document evidence check invalidates a Differences section before filtering unsupported bullets", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha requires manager approval. [Source 1]",
          "- handbook-beta requires manager approval. [Source 2]",
          "- handbook-alpha provides a satellite stipend. [Source 1]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work requires manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 3);
});

test("document evidence check accepts multiple independently valid Differences pairs", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha specifies a remote allowance of 2 days. [Source 1]",
          "- handbook-beta specifies a remote allowance of 3 days. [Source 2]",
          "- handbook-alpha states an equipment budget of $500. [Source 1]",
          "- handbook-beta states an equipment budget of $700. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt:
              "The handbook specifies a remote allowance of 2 days and states an equipment budget of $500.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt:
              "The handbook specifies a remote allowance of 3 days and states an equipment budget of $700.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check rejects synonymous relation wording as a substantive contrast", () => {
  for (const fixture of [
    {
      answer:
        "handbook-alpha says the approval authority is manager, while handbook-beta says the approver is manager. [Source 1] [Source 2]",
      excerpts: [
        "The approval authority is manager.",
        "The approver is manager.",
      ],
    },
    {
      answer:
        "handbook-alpha uses manager sign-off, while handbook-beta uses manager approval. [Source 1] [Source 2]",
      excerpts: [
        "Remote work uses manager sign-off.",
        "Remote work uses manager approval.",
      ],
    },
    {
      answer:
        "handbook-alpha requires HR approval, while handbook-beta requires human resources approval. [Source 1] [Source 2]",
      excerpts: [
        "Remote work requires HR approval.",
        "Remote work requires human resources approval.",
      ],
    },
    {
      answer:
        "handbook-alpha requires CEO approval, while handbook-beta requires chief executive officer approval. [Source 1] [Source 2]",
      excerpts: [
        "Remote work requires CEO approval.",
        "Remote work requires chief executive officer approval.",
      ],
    },
    {
      answer:
        "handbook-alpha covers U.S. employees, while handbook-beta covers United States employees. [Source 1] [Source 2]",
      excerpts: [
        "The policy covers U.S. employees.",
        "The policy covers United States employees.",
      ],
    },
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: fixture.answer,
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: fixture.excerpts[0],
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: fixture.excerpts[1],
            },
          ],
        },
      },
    });

    assert.equal(check.passed, false, fixture.answer);
    assert.equal(check.claimSupport.unsupportedClaimCount, 1, fixture.answer);
  }
});

test("explicit document claims cannot use another document citation to fake coverage", () => {
  for (const sourceLabels of [
    "[Source 1 Source 2]",
    "[Source 1] [Source 2]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: `handbook-alpha requires manager approval. ${sourceLabels}`,
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: "Remote work requires manager approval.",
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: "Remote work requires manager approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.passed, false, sourceLabels);
    assert.equal(check.claimSupport.unsupportedClaimCount, 1, sourceLabels);
    assert.deepEqual(
      check.claimSupport.claims[0].verifiedSourceRanks,
      [1],
      sourceLabels
    );
  }
});

test("document evidence check binds native Chinese document aliases", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "文档甲允许每周远程工作 2 天，而文档乙允许每周远程工作 3 天。[来源 1] [来源 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "文档甲.pdf",
            excerpt: "文档甲允许每周远程工作 2 天。",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "文档乙.pdf",
            excerpt: "文档乙允许每周远程工作 3 天。",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [1, 2]);
});

test("document evidence check rejects cross-document differences with swapped values", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Allowed remote days differ: handbook-alpha allows 3 days per week, while handbook-gamma allows 2 days per week. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-gamma",
            fileName: "handbook-gamma.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 3 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.ok(
    check.claimSupport.claims.some(
      (claim) => !claim.supported && claim.missingAnchors.length > 0
    )
  );
});

test("document evidence check requires shared claims to hold in every cited document", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Both handbooks allow remote work 2 days per week with manager approval. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-gamma",
            fileName: "handbook-gamma.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 3 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(
    check.claimSupport.claims.find((claim) => !claim.supported)?.missingAnchors,
    ["2"]
  );
});

test("document evidence check requires all compared sources for exclusive claims", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-delta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Only handbook-delta restricts eligibility to full-time engineering employees. [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-delta",
            fileName: "handbook-delta.pdf",
            pageNumber: 1,
            excerpt:
              "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(
    check.claimSupport.claims.find((claim) => !claim.supported)?.sourceRanks.length,
    1
  );
});

test("document evidence check rejects exclusive claims shared by another source", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-delta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Only handbook-delta restricts eligibility to full-time engineering employees. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-delta",
            fileName: "handbook-delta.pdf",
            pageNumber: 1,
            excerpt:
              "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
});

test("document evidence check preserves claim support but requires selected-document coverage", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-delta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Only full-time engineering employees may work remotely 2 days per week with manager approval. [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt:
              "Employees may work remotely 2 days per week with manager approval.",
          },
          {
            rank: 2,
            docId: "doc-delta",
            fileName: "handbook-delta.pdf",
            excerpt:
              "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [2]);
  assert.equal(check.citedDocCount, 1);
  assert.equal(check.passed, false);
});

test("a document label colon keeps only scoped to the evidence subject", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-delta",
      fileName: "handbook-delta.pdf",
      excerpt:
        "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text:
          "handbook-delta: Only full-time engineering employees may work remotely 2 days per week with manager approval. [Source 2]",
        citations,
      },
    },
  });

  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [2]);
  assert.equal(check.passed, false, "selected-document coverage remains enforced");
});

test("difference sections recognize a supported eligibility-scope restriction", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-delta",
      fileName: "handbook-delta.pdf",
      excerpt:
        "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha: Employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- handbook-delta: Only full-time engineering employees may work remotely 2 days per week with manager approval. [Source 2]",
        ].join("\n"),
        citations,
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(
    check.claimSupport.claims.flatMap((claim) => claim.supportedSourceRanks),
    [1, 2]
  );
});

test("difference sections preserve eligibility scope through document reportive wrappers", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-delta",
      fileName: "handbook-delta.pdf",
      excerpt:
        "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha states Employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- handbook-delta states Only full-time engineering employees may work remotely 2 days per week with manager approval. [Source 2]",
        ].join("\n"),
        citations,
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(
    check.claimSupport.claims.flatMap((claim) => claim.supportedSourceRanks),
    [1, 2]
  );
});

test("difference sections do not pair unrelated subjects as an eligibility scope contrast", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-employees",
      fileName: "handbook-employees.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-contractors",
      fileName: "handbook-contractors.pdf",
      excerpt:
        "Only full-time engineering contractors may work remotely 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-employees states Employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- handbook-contractors states Only full-time engineering contractors may work remotely 2 days per week with manager approval. [Source 2]",
        ].join("\n"),
        citations,
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 2);
  assert.ok(
    check.claimSupport.claims.every((claim) =>
      claim.missingAnchors.includes("substantive_contrast")
    )
  );
});

test("document reportive normalization still rejects a document-scoped only claim", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text:
          "Only handbook-alpha states Employees may work remotely 2 days per week with manager approval. [Source 1] [Source 2]",
        citations,
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("difference sections do not invent a scope contrast for identical populations", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-delta",
      fileName: "handbook-delta.pdf",
      excerpt:
        "Only full-time engineering employees may work remotely 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha: Only full-time engineering employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- handbook-delta: Only full-time engineering employees may work remotely 2 days per week with manager approval. [Source 2]",
        ].join("\n"),
        citations,
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 2);
  assert.ok(
    check.claimSupport.claims.every((claim) =>
      claim.missingAnchors.includes("substantive_contrast")
    )
  );
});

test("difference sections do not treat a subject reordering as a scope restriction", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt:
        "Employees working remotely may do so 2 days per week with manager approval.",
    },
  ];
  const check = evaluateDocumentEvidence({
    docIds: citations.map((citation) => citation.docId),
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha: Employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- handbook-beta: Employees working remotely may do so 2 days per week with manager approval. [Source 2]",
        ].join("\n"),
        citations,
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 2);
  assert.ok(
    check.claimSupport.claims.every((claim) =>
      claim.missingAnchors.includes("substantive_contrast")
    )
  );
});

test("relationship claims reject citations that do not contribute evidence", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Both documents require manager approval for remote work. [Source 1] [Source 2] [Source 3]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            pageNumber: 1,
            excerpt: "Remote work requires manager approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            pageNumber: 1,
            excerpt: "Remote work requires manager approval.",
          },
          {
            rank: 3,
            docId: "doc-beta",
            pageNumber: 99,
            excerpt: "The cafeteria opens at 8 AM.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(check.claimSupport.claims[0].verifiedSourceRanks, [1, 2]);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, []);
});

test("document evidence check rejects an unlabeled factual claim for one document", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work requires manager approval.",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, []);
  assert.equal(check.citedDocCount, 0);
  assert.equal(check.passed, false);
});

test("document evidence check rejects unsupported additive details", () => {
  for (const answer of [
    "Remote work requires manager approval with a satellite stipend. [Source 1]",
    "Remote work requires manager approval plus a satellite stipend. [Source 1]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [
            {
              rank: 1,
              docId: "doc-1",
              excerpt: "Remote work requires manager approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
    assert.equal(check.passed, false, answer);
  }
});

test("document evidence check binds polarity and anchors to one evidence segment", () => {
  const cases = [
    {
      answer: "Remote work requires manager approval. [Source 1]",
      excerpt:
        "Onsite work requires manager approval. Remote work does not require manager approval.",
    },
    {
      answer: "Remote work is allowed 2 days per week. [Source 1]",
      excerpt:
        "Onsite work is allowed 2 days per week. Remote work is allowed 3 days per week.",
    },
    {
      answer: "Remote work starts May 3. [Source 1]",
      excerpt: "Onsite work starts May 3. Remote work starts May 30.",
    },
  ];

  for (const { answer, excerpt } of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
    assert.equal(check.passed, false, answer);
  }
});

test("document evidence check matches signed and percentage numeric anchors exactly", () => {
  const cases = [
    {
      answer: "The adjustment is -2 dollars. [Source 1]",
      excerpt: "The adjustment is +2 dollars.",
    },
    {
      answer: "The adjustment rate is 10%. [Source 1]",
      excerpt: "The adjustment rate is 10.",
    },
  ];

  for (const { answer, excerpt } of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("document evidence check accepts exact numeric anchors before sentence punctuation", () => {
  for (const statement of [
    "The limit is 500.",
    "The deadline is May 3.",
    "The multiplier is 2.5.",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: `${statement} [Source 1]`,
          citations: [{ rank: 1, docId: "doc-1", excerpt: statement }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 0, statement);
    assert.equal(check.passed, true, statement);
  }
});

test("document evidence check rejects unsupported details behind alternate separators", () => {
  for (const suffix of [
    "& a satellite stipend",
    "/ a satellite stipend",
    ", a satellite stipend",
    "(plus a satellite stipend)",
    "— a satellite stipend",
  ]) {
    const answer = `Remote work requires manager approval ${suffix}. [Source 1]`;
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [
            {
              rank: 1,
              docId: "doc-1",
              excerpt: "Remote work requires manager approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("document evidence check binds post-predicate subjects to the same evidence segment", () => {
  const cases = [
    {
      answer: "Manager approval is required for remote work. [Source 1]",
      excerpt: "Manager approval is required for onsite work.",
    },
    {
      answer: "Allowed for remote work 2 days per week. [Source 1]",
      excerpt: "Allowed for onsite work 2 days per week.",
    },
    {
      answer: "May 3 is the remote-work deadline. [Source 1]",
      excerpt: "May 3 is the onsite-work deadline.",
    },
  ];

  for (const { answer, excerpt } of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("document evidence check distinguishes negated prohibition and requirement scope", () => {
  const cases = [
    {
      answer: "Remote work is not prohibited. [Source 1]",
      excerpt: "Remote work is not allowed.",
    },
    {
      answer: "Manager approval is not required for remote work. [Source 1]",
      excerpt: "Employees cannot work remotely without manager approval.",
    },
  ];

  for (const { answer, excerpt } of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("document evidence check distinguishes obligation and optionality variants", () => {
  const cases = [
    ["Employees shall obtain manager approval. [Source 1]", "Employees may obtain manager approval."],
    ["Manager approval is compulsory. [Source 1]", "Manager approval is optional."],
    ["Manager approval is voluntary. [Source 1]", "Manager approval is required."],
    ["Manager approval is waived. [Source 1]", "Manager approval is required."],
    ["Employees mustn't obtain manager approval. [Source 1]", "Employees must obtain manager approval."],
    ["Employees needn't obtain manager approval. [Source 1]", "Employees need manager approval."],
  ];

  for (const [answer, excerpt] of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("document evidence check preserves numeric constraint direction", () => {
  const cases = [
    ["Remote work is allowed 2-3 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed up to 2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed only 2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed exactly 2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is limited to 2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work has a limit of 2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed =2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed ≤2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed ≥2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed 2+ days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed 2 days only. [Source 1]", "Remote work is allowed 2 days."],
    [
      "Remote work is allowed only 2 days per week. [Source 1]",
      "Remote work is allowed 2 days per week only during summer.",
    ],
    [
      "Remote work is allowed only 2 days. [Source 1]",
      "Only 2 days after onboarding, remote work is allowed.",
    ],
    [
      "Remote work is limited to 2 days, while training is allowed 3 days. [Source 1]",
      "Remote work is allowed 2 days, while training is limited to 2 days and allowed 3 days.",
    ],
    ["Remote work is allowed at least 2 days. [Source 1]", "Remote work is allowed up to 2 days."],
    ["The limit is <2 days. [Source 1]", "The limit is >2 days."],
    ["The tolerance is ±2 units. [Source 1]", "The tolerance is 2 units."],
  ];

  for (const [answer, excerpt] of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("numeric binding rejects the wrong clause without dropping a valid inherited subject", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Remote work is limited to 2 days and training is allowed 3 days. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "Remote work is allowed 2 days, while training is limited to 2 days and allowed 3 days.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.claims.length, 2);
  assert.equal(check.claimSupport.claims[0].supported, false);
  assert.equal(check.claimSupport.claims[1].supported, true);
});

test("numeric binding ignores a structural lead label when matching fact context", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text:
          "- Key Terms: The agreement renews every 12 months unless either party gives 30 days notice. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "The agreement renews every 12 months unless either party gives 30 days notice.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("comparison quantity qualifiers cannot hide behind comparison scaffold terms", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Employees may work remotely 2 days per week.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Employees may work remotely 2 days per week.",
    },
  ];

  for (const answer of [
    "Both allow employees to work remotely only 2 days per week. [Source 1] [Source 2]",
    "Only 2 days per week are allowed by both documents. [Source 1] [Source 2]",
    "Both allow employees to work remotely ≤2 days per week. [Source 1] [Source 2]",
    "Both allow employees to work remotely ≧2 days per week. [Source 1] [Source 2]",
    "Both allow employees to work remotely 2+ days per week. [Source 1] [Source 2]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations,
        },
      },
    });

    assert.equal(check.passed, false, answer);
    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("equivalent numeric constraint surfaces normalize to the same direction", () => {
  for (const [answer, excerpt] of [
    ["Remote work is allowed only 2 days. [Source 1]", "Remote work is allowed exactly 2 days."],
    ["Remote work is allowed ≤2 days. [Source 1]", "Remote work is allowed up to 2 days."],
    ["Remote work is allowed ≧2 days. [Source 1]", "Remote work is allowed at least 2 days."],
    ["Remote work is allowed 2+ days. [Source 1]", "Remote work is allowed at least 2 days."],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, true, `${answer} <- ${excerpt}`);
  }
});

test("document evidence check rejects lexical and Chinese fact reversals", () => {
  const cases = [
    ["The policy includes health insurance. [Source 1]", "The policy excludes health insurance."],
    ["The policy increases the stipend to 500. [Source 1]", "The policy decreases the stipend to 500."],
    ["Employees are eligible. [Source 1]", "Employees are ineligible."],
    ["员工允许远程工作。[来源 1]", "员工禁止远程工作。"],
    ["合同包含医疗保险。[来源 1]", "合同不包含医疗保险。"],
    ["员工符合资格。[来源 1]", "员工不符合资格。"],
  ];

  for (const [answer, excerpt] of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
  }
});

test("document evidence check binds explicit document aliases to cited sources", () => {
  for (const answer of [
    "Handbook-alpha allows remote work. [Source 2]",
    "Handbook-alpha: remote work is allowed. [Source 2]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: [
            "Handbook-beta allows remote work. [Source 2]",
            answer,
            "Handbook-alpha allows remote work. [Source 1]",
          ].join("\n"),
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: "Remote work is allowed.",
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: "Remote work is allowed.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
    assert.equal(check.passed, false, answer);
  }
});

test("document evidence check rejects adverbial cross-document exclusivity", () => {
  for (const answer of [
    "Manager approval is required exclusively under handbook-beta. [Source 2]",
    "Manager approval is required in handbook-beta alone. [Source 2]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: [
            "Handbook-alpha requires manager approval for remote work. [Source 1]",
            answer,
          ].join("\n"),
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: "Remote work requires manager approval.",
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: "Remote work requires manager approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
    assert.equal(check.passed, false, answer);
  }
});

test("document evidence check rejects generic cross-document exclusivity", () => {
  for (const subject of ["the second policy", "the latter document", "one policy"]) {
    const answer = `Only ${subject} requires director approval. [Source 2]`;
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: "Remote work requires director approval.",
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: "Remote work requires director approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
    assert.equal(check.passed, false, answer);
  }
});

test("document evidence check allows source-local only restrictions", () => {
  for (const answer of [
    "Handbook-delta allows only full-time employees to work remotely. [Source 1]",
    "Under handbook-delta, only full-time employees may work remotely. [Source 1]",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-delta"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [
            {
              rank: 1,
              docId: "doc-delta",
              fileName: "handbook-delta.pdf",
              excerpt: "Only full-time employees may work remotely.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 0, answer);
    assert.equal(check.passed, true, answer);
  }
});

test("document evidence check allows source-local temporal while clauses", () => {
  const answer = "Employees may listen to music while working remotely. [Source 1]";
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: answer,
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Employees may listen to music while working remotely.",
          },
        ],
      },
    },
  });

  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.equal(check.passed, true);
});

test("document evidence check does not omit short unlabeled factual lines", () => {
  for (const shortClaim of ["Approved.", "Unlimited.", "Mandatory.", "Eligible."]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: `Remote work requires manager approval. [Source 1]\n${shortClaim}`,
          citations: [
            {
              rank: 1,
              docId: "doc-1",
              excerpt: "Remote work requires manager approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.claims.length, 2, shortClaim);
    assert.equal(check.claimSupport.unsupportedClaimCount, 1, shortClaim);
    assert.equal(check.passed, false, shortClaim);
  }
});

test("document evidence check accepts every directly supporting agreement source", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Both documents require manager approval for remote work. [Source 1] [Source 2] [Source 3] [Source 4]",
        citations: [
          { rank: 1, docId: "doc-alpha", excerpt: "Remote work requires manager approval." },
          { rank: 2, docId: "doc-alpha", excerpt: "Remote work requires manager approval." },
          { rank: 3, docId: "doc-beta", excerpt: "Remote work requires manager approval." },
          { rank: 4, docId: "doc-beta", excerpt: "Remote work requires manager approval." },
        ],
      },
    },
  });

  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [1, 2, 3, 4]);
  assert.equal(check.passed, true);
});

test("document evidence check accepts analysis-backed no-difference conclusions", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Summary:",
          "- No evidence-backed material differences were found across the selected documents based on the retrieved evidence. [Source 1] [Source 2]",
          "- The retrieved evidence aligns on the key facts below. [Source 1] [Source 2]",
          "Per document:",
          "- handbook-alpha.pdf:",
          "- Employees may work remotely 2 days per week with manager approval. [Source 1]",
          "- Security checklists must be completed before each remote day. [Source 1]",
          "- handbook-beta.pdf:",
          "- Employees may work remotely 2 days per week with manager approval. [Source 2]",
          "- Security checklists must be completed before each remote day. [Source 2]",
          "Agreements:",
          "- Employees may work remotely 2 days per week with manager approval. [Source 1] [Source 2]",
          "- Security checklists must be completed before each remote day. [Source 1] [Source 2]",
          "Differences:",
          "- No conflicting values or conditions were detected in the retrieved evidence. [Source 1] [Source 2]",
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
            fileName: "handbook-alpha.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval. Security checklists must be completed before each remote day.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            pageNumber: 1,
            excerpt:
              "Employees may work remotely 2 days per week with manager approval. Security checklists must be completed before each remote day.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check rejects no-difference conclusions without conflict-free analysis", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      pageNumber: 1,
      excerpt:
        "Remote work policy: employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-gamma",
      fileName: "handbook-gamma.pdf",
      pageNumber: 1,
      excerpt:
        "Remote work policy: employees may work remotely 3 days per week with manager approval.",
    },
  ];
  const text =
    "The remote work policies have no differences. [Source 1] [Source 2]";
  const withoutSupportedAnalysis = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text,
        citations,
        comparisonAnalysisSummary: {
          explicitConflictPairs: [],
          shouldShortCircuitNoMaterialDifference: false,
        },
      },
    },
  });
  const withConflict = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text,
        citations,
        comparisonAnalysisSummary: {
          explicitConflictPairs: [{ leftDocId: "doc-alpha", rightDocId: "doc-gamma" }],
          shouldShortCircuitNoMaterialDifference: true,
        },
      },
    },
  });

  assert.equal(withoutSupportedAnalysis.passed, false);
  assert.equal(withConflict.passed, false);
  assert.equal(withoutSupportedAnalysis.claimSupport.unsupportedClaimCount, 1);
  assert.equal(withConflict.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check requires explicit matching sources for no-difference conclusions", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt:
        "Employees may work remotely 2 days per week with manager approval.",
    },
  ];
  const comparisonAnalysisSummary = {
    comparedDocIds: ["doc-alpha", "doc-beta"],
    explicitConflictPairs: [],
    shouldShortCircuitNoMaterialDifference: true,
  };
  const withoutSources = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "No evidence-backed material differences were found based on the retrieved evidence.",
        citations,
        comparisonAnalysisSummary,
      },
    },
  });
  const withStaleSummary = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "No evidence-backed material differences were found based on the retrieved evidence. [Source 1] [Source 2]",
        citations,
        comparisonAnalysisSummary: {
          ...comparisonAnalysisSummary,
          comparedDocIds: ["doc-gamma", "doc-delta"],
        },
      },
    },
  });

  assert.equal(withoutSources.passed, false);
  assert.equal(withStaleSummary.passed, false);
});

test("document evidence check does not use file metadata as factual support", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "The stipend requires manager approval. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "stipend.pdf",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check rejects agreement claims that reverse policy modality", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Both documents explicitly allowed remote work. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work is prohibited.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work is prohibited.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
});

test("document evidence check applies every relationship constraint in a mixed claim", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta", "doc-gamma"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Only handbook-alpha uses director approval, while handbook-beta uses manager approval. [Source 1] [Source 2] [Source 3]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work requires director approval.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work requires manager approval.",
          },
          {
            rank: 3,
            docId: "doc-gamma",
            fileName: "handbook-gamma.pdf",
            excerpt: "Remote work requires director approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
});

test("document evidence check rejects ambiguous duplicate source ranks", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work requires manager approval. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work is prohibited.",
          },
          {
            rank: 1,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(
    check.claimSupport.claims[0].ambiguousSourceRanks,
    [1]
  );
});

test("document evidence check validates unsupported claims after the twelfth claim", () => {
  const supportedClaims = Array.from(
    { length: 12 },
    () => "Remote work requires manager approval. [Source 1]"
  );
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: [
          ...supportedClaims,
          "The satellite stipend is 500 dollars. [Source 1]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            fileName: "policy.pdf",
            pageNumber: 2,
            excerpt:
              "Remote work requires manager approval before the first remote day.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.supportedClaimCount, 12);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
  assert.match(
    check.claimSupport.claims.find((claim) => !claim.supported)?.text ?? "",
    /satellite stipend/i
  );
});

test("document evidence check rejects compound claims with an unsupported coordinated fact", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Remote work requires manager approval and includes a satellite stipend. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.match(
    check.claimSupport.claims.find((claim) => !claim.supported)?.text ?? "",
    /satellite stipend/i
  );
});

test("document evidence check keeps adjacent source-labelled sentences separate", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Remote work requires manager approval. [Source 1] A satellite stipend exists. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.claims.length, 2);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check preserves dotted geographic abbreviations in claims", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "U.S. employees are eligible. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Canadian employees are eligible.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.supportedClaimCount, 0);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
  assert.match(check.claimSupport.claims[0].text, /^U\.S\. employees/i);
});

test("document evidence check validates short anchored claims and unknown sources", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Remote work requires manager approval. [Source 1]",
          "500. [Source 999]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Remote work requires manager approval.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.claims.length, 2);
  assert.deepEqual(check.claimSupport.claims[1].missingSourceRanks, [999]);
});

test("document evidence check matches numeric and month anchors exactly", () => {
  const numeric = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Employees may work remotely 2 days per week. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Employees may work remotely 20 days per week.",
          },
        ],
      },
    },
  });
  const monthDay = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "The deadline is May 3. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "The deadline is May 30.",
          },
        ],
      },
    },
  });

  assert.equal(numeric.passed, false);
  assert.deepEqual(numeric.claimSupport.claims[0].missingAnchors, ["2"]);
  assert.equal(monthDay.passed, false);
  assert.ok(monthDay.claimSupport.claims[0].missingAnchors.includes("May 3"));
});

test("document evidence check rejects opposite generic and permission polarity", () => {
  const cases = [
    {
      answer: "Remote work is allowed. [Source 1]",
      evidence: "Remote work may not be permitted.",
    },
    {
      answer: "Remote work is prohibited. [Source 1]",
      evidence: "Remote work is not prohibited.",
    },
    {
      answer: "Remote work requires manager approval. [Source 1]",
      evidence: "Remote work does not require manager approval.",
    },
    {
      answer: "The policy includes equipment reimbursement. [Source 1]",
      evidence: "The policy does not include equipment reimbursement.",
    },
    {
      answer: "Employees may work remotely without manager approval. [Source 1]",
      evidence: "Employees may work remotely with manager approval.",
    },
    {
      answer: "Manager approval is required for remote work. [Source 1]",
      evidence: "Manager approval is optional for remote work.",
    },
    {
      answer: "Manager approval is required for remote work. [Source 1]",
      evidence: "Remote work may proceed independently of manager approval.",
    },
  ];

  for (const { answer, evidence } of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [
            {
              rank: 1,
              docId: "doc-1",
              excerpt: evidence,
            },
          ],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${evidence}`);
  }
});

test("document evidence check rejects false differences with equal grounded values", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Policies differ: handbook-alpha allows 2 days, while handbook-beta allows 2 days. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Employees may work remotely 2 days per week.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Employees may work remotely 2 days per week.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 1);
});

test("document evidence check rejects wording-only differences", () => {
  for (const [leftVerb, rightVerb] of [
    ["requires", "mandates"],
    ["requires", "needs"],
    ["uses", "requires"],
    ["explicitly requires", "formally requires"],
  ]) {
    const answer = `Handbook-alpha ${leftVerb} manager approval, while handbook-beta ${rightVerb} manager approval. [Source 1] [Source 2]`;
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [
            {
              rank: 1,
              docId: "doc-alpha",
              fileName: "handbook-alpha.pdf",
              excerpt: "Remote work requires manager approval.",
            },
            {
              rank: 2,
              docId: "doc-beta",
              fileName: "handbook-beta.pdf",
              excerpt: "Remote work requires manager approval.",
            },
          ],
        },
      },
    });

    assert.equal(check.claimSupport.unsupportedClaimCount, 1, answer);
    assert.equal(check.passed, false, answer);
  }
});

test("document evidence check does not treat single-document all as agreement", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "All employees must complete the security checklist. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "All employees must complete the security checklist.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
});

test("document evidence check rejects explicit sources that do not contribute", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Employees may work remotely 2 days per week. [Source 1] [Source 2]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            pageNumber: 1,
            excerpt: "Employees may work remotely 2 days per week.",
          },
          {
            rank: 2,
            docId: "doc-1",
            pageNumber: 99,
            excerpt: "The cafeteria opens at 8 AM.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, []);
});

test("relationship claims do not credit unrelated chunks in a supporting document", () => {
  const citations = [
    { rank: 1, docId: "doc-a", pageNumber: 1, excerpt: "The policy provides a remote stipend." },
    { rank: 2, docId: "doc-a", pageNumber: 2, excerpt: "The reimbursement amount is 500 dollars." },
    { rank: 3, docId: "doc-a", pageNumber: 99, excerpt: "The cafeteria serves lunch." },
    { rank: 4, docId: "doc-b", pageNumber: 1, excerpt: "The policy provides a remote stipend." },
    { rank: 5, docId: "doc-b", pageNumber: 2, excerpt: "The reimbursement amount is 500 dollars." },
    { rank: 6, docId: "doc-b", pageNumber: 99, excerpt: "The cafeteria serves lunch." },
  ];
  const check = evaluateDocumentEvidence({
    docIds: ["doc-a", "doc-b"],
    ragResult: {
      ok: true,
      value: {
        text:
          "Both documents provide a remote stipend reimbursement amount of 500 dollars. [Source 1] [Source 2] [Source 3] [Source 4] [Source 5] [Source 6]",
        citations,
      },
    },
  });

  assert.equal(check.passed, false);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, []);
});

test("analysis-backed no-difference claims provide minimal document coverage", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-a", "doc-b"],
    ragResult: {
      ok: true,
      value: {
        text:
          "No evidence-backed material differences were found based on the retrieved evidence. [Source 1] [Source 2]",
        comparisonAnalysisSummary: {
          comparedDocIds: ["doc-a", "doc-b"],
          explicitConflictPairs: [],
          shouldShortCircuitNoMaterialDifference: true,
        },
        citations: [
          { rank: 1, docId: "doc-a", pageNumber: 1, excerpt: "The same fact." },
          { rank: 2, docId: "doc-b", pageNumber: 1, excerpt: "The same fact." },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.citedDocCount, 2);
  assert.deepEqual(check.claimSupport.claims[0].supportedSourceRanks, [1, 2]);
});

test("agent rag runs follow-up retrieval when claim support check finds unsupported answer claims", async () => {
  const askedQuestions = [];
  const ragService = {
    chat: async (_docIds, query) => {
      askedQuestions.push(query);

      if (askedQuestions.length === 1) {
        return {
          text: "Remote work requires manager approval before the first remote day. [Source 1] The satellite stipend is 500 dollars. [Source 1]",
          citations: [
            {
              docId: "doc-1",
              fileName: "policy.pdf",
              pageNumber: 2,
              excerpt: "Remote work requires manager approval before the first remote day.",
            },
          ],
          abstained: false,
          resolvedQuery: query,
          memoryApplied: false,
        };
      }

      return {
        text: "Remote work requires manager approval before the first remote day. [Source 1]",
        citations: [
          {
            docId: "doc-1",
            fileName: "policy.pdf",
            pageNumber: 2,
            excerpt: "Remote work requires manager approval before the first remote day.",
          },
        ],
        abstained: false,
        resolvedQuery: query,
        memoryApplied: false,
      };
    },
    listDocuments: () => [
      {
        docId: "doc-1",
        fileName: "policy.pdf",
      },
    ],
  };

  const response = await runAgentRag({
    ragService,
    webChatService: async () => {
      throw new Error("Web search should not run when document follow-up succeeds.");
    },
    question: "What does remote work require?",
    docIds: ["doc-1"],
    sessionId: "session-1",
    userId: "alice",
    accessScope: {
      userId: "alice",
      workspaceId: "workspace-a",
    },
  });

  assert.equal(response.status, 200);
  assert.equal(askedQuestions.length, 2);
  assert.equal(askedQuestions[1], "What does remote work require?");
  assert.equal(
    response.body.ragAnswer,
    "Remote work requires manager approval before the first remote day. [Source 1]"
  );

  const selfChecks = response.body.agentTrace.filter(
    (step) => step.type === "self_check"
  );
  assert.equal(selfChecks[0].status, "failed");
  assert.equal(selfChecks[0].detail.claimSupport.unsupportedClaimCount, 1);
  assert.equal(selfChecks[1].status, "completed");
  assert.equal(selfChecks[1].detail.claimSupport.unsupportedClaimCount, 0);

  const gapAnalysis = response.body.agentTrace.find(
    (step) => step.type === "gap_analysis"
  );
  assert.equal(gapAnalysis.status, "completed");
  assert.equal(gapAnalysis.detail.gaps[0].type, "unsupported_claim");
  assert.equal(gapAnalysis.detail.gaps[0].redacted, true);
  assert.doesNotMatch(JSON.stringify(response.body), /satellite stipend/i);

  const followUpRetrieval = response.body.agentTrace.find(
    (step) => step.type === "follow_up_retrieval"
  );
  assert.equal(followUpRetrieval.status, "completed");
  assert.equal(followUpRetrieval.detail.retrievalPlan.phase, "follow_up");
  assert.deepEqual(
    followUpRetrieval.detail.retrievalPlan.retrievalQueries.map((query) => query.id),
    ["primary", "follow-up-evidence", "follow-up-source-check"]
  );

  const documentObservation = response.body.agentObservability.skills.find(
    (skill) => skill.skillId === "document_rag"
  );
  assert.equal(documentObservation.attempts, 2);
  assert.equal(documentObservation.retryCount, 1);
  assert.equal(documentObservation.followUpCount, 1);
  assert.equal(documentObservation.citationCount, 2);
  assert.equal(documentObservation.budgetUsed, 2);
  assert.equal(response.body.agentObservability.executionLoop.followUpsRun, 1);
  assert.equal(
    response.body.agentObservability.executionLoop.stoppedReason,
    "follow_up_resolved"
  );
  assert.equal(
    response.body.agentObservability.executionLoop.gaps[0].type,
    "unsupported_claim"
  );
  assert.equal(response.body.agentWorkingMemory.goal, "What does remote work require?");
  // The follow-up's primary query is the question, already checked once.
  assert.deepEqual(
    response.body.agentWorkingMemory.checkedQueries.map((query) => query.phase),
    ["primary", "primary", "follow_up", "follow_up"]
  );
  assert.ok(
    response.body.agentWorkingMemory.supportedClaims.some((claim) =>
      /Remote work requires manager approval/i.test(claim.text)
    )
  );
  assert.equal(response.body.agentWorkingMemory.unresolvedGaps.length, 0);
  assert.equal(response.body.agentWorkingMemory.resolvedGaps[0].type, "unsupported_claim");
  assert.equal(
    response.body.agentObservability.workingMemory,
    response.body.agentWorkingMemory
  );
  assert.deepEqual(
    response.body.agentObservability.runs.map((run) => run.phase),
    ["primary", "follow_up"]
  );
});

test("agent rag asks for clarification when follow-up is unavailable", async () => {
  const ragService = {
    chat: async (_docIds, query) => ({
      text: "Remote work requires manager approval. [Source 1] The satellite stipend is 500 dollars. [Source 1]",
      citations: [
        {
          docId: "doc-1",
          fileName: "policy.pdf",
          pageNumber: 2,
          excerpt: "Remote work requires manager approval before the first remote day.",
        },
      ],
      abstained: false,
      resolvedQuery: query,
      memoryApplied: false,
    }),
    listDocuments: () => [
      {
        docId: "doc-1",
        fileName: "policy.pdf",
      },
    ],
  };

  const response = await runAgentRag({
    agentBudget: {
      maxDocumentRagCalls: 1,
    },
    ragService,
    webChatService: async () => {
      throw new Error("Web search should not run for a non-abstained document answer.");
    },
    question: "What does remote work require?",
    docIds: ["doc-1"],
    sessionId: "session-1",
    userId: "alice",
    accessScope: {
      userId: "alice",
      workspaceId: "workspace-a",
    },
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.agentMode, "clarification");
  assert.match(response.body.agentAnswer, /could not verify/i);
  assert.equal(
    response.body.clarification.reason,
    "document_follow_up_budget_exhausted"
  );
  assert.equal(response.body.ragAnswer, response.body.agentAnswer);
  assert.equal(response.body.agentWorkingMemory.checkedQueries.length, 2);
  assert.equal(response.body.agentWorkingMemory.unresolvedGaps[0].type, "unsupported_claim");
  assert.equal(response.body.agentWorkingMemory.unsupportedClaims[0].redacted, true);
  assert.doesNotMatch(JSON.stringify(response.body), /satellite stipend/i);

  const clarificationStep = response.body.agentTrace.find(
    (step) => step.type === "clarification_gate"
  );
  assert.equal(clarificationStep.status, "needs_input");
  assert.equal(
    clarificationStep.detail.reason,
    "document_follow_up_budget_exhausted"
  );
});

test("answer finalizer preserves section headings without counting them as evidence claims", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Risk Review",
      "- Risk: Refund approval is required before issuing payment. [Source 1]",
      "- Unsupported: The policy requires CFO approval. [Source 1]",
    ].join("\n"),
    citations: [
      {
        docId: "doc-1",
        fileName: "refund-policy.pdf",
        pageNumber: 4,
        excerpt: "Refund approval is required before issuing payment.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.match(result.text, /^Risk Review\n/);
  assert.match(result.text, /Refund approval is required/i);
  assert.doesNotMatch(result.text, /CFO approval/i);
  assert.equal(result.claimSupport.supportedClaimCount, 1);
  assert.equal(result.claimSupport.unsupportedClaimCount, 1);
  assert.equal(result.claimSupport.claims.some((claim) => claim.heading), false);
});

test("answer finalizer preserves analysis-backed no-difference conclusions", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Summary:",
      "- No evidence-backed material differences were found across the selected documents based on the retrieved evidence. [Source 1] [Source 2]",
      "- Employees may work remotely 2 days per week with manager approval. [Source 1] [Source 2]",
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
        fileName: "handbook-alpha.pdf",
        excerpt:
          "Employees may work remotely 2 days per week with manager approval.",
      },
      {
        rank: 2,
        docId: "doc-beta",
        fileName: "handbook-beta.pdf",
        excerpt:
          "Employees may work remotely 2 days per week with manager approval.",
      },
    ],
  });

  assert.equal(result.changed, false);
  assert.equal(result.abstained, false);
  assert.equal(result.claimSupport.unsupportedClaimCount, 0);
  assert.match(result.text, /No evidence-backed material differences/i);
});

test("answer finalizer retains analysis-backed Differences during a rewrite", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Differences:",
      "- No conflicting values or conditions were detected in the retrieved evidence. [Source 1] [Source 2]",
      "Gaps or uncertainty:",
      "- A satellite stipend may be available. [Source 1]",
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
        fileName: "handbook-alpha.pdf",
        excerpt: "Remote work requires manager approval.",
      },
      {
        rank: 2,
        docId: "doc-beta",
        fileName: "handbook-beta.pdf",
        excerpt: "Remote work requires manager approval.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.match(result.text, /^Differences\n/);
  assert.match(result.text, /No conflicting values or conditions/i);
  assert.doesNotMatch(result.text, /satellite stipend/i);
});

test("answer finalizer removes an empty Differences heading with rejected pairs", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Summary:",
      "- Both documents require manager approval. [Source 1] [Source 2]",
      "Differences:",
      "- handbook-alpha requires manager approval. [Source 1]",
      "- handbook-beta requires manager approval. [Source 2]",
    ].join("\n"),
    citations: [
      {
        rank: 1,
        docId: "doc-alpha",
        fileName: "handbook-alpha.pdf",
        excerpt: "Remote work requires manager approval.",
      },
      {
        rank: 2,
        docId: "doc-beta",
        fileName: "handbook-beta.pdf",
        excerpt: "Remote work requires manager approval.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.match(result.text, /^Summary\n/);
  assert.match(result.text, /Both documents require manager approval/i);
  assert.doesNotMatch(result.text, /Differences/i);
  assert.doesNotMatch(result.text, /handbook-alpha requires/i);
  assert.doesNotMatch(result.text, /handbook-beta requires/i);
});

test("answer finalizer preserves claim order across retained sections", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Summary:",
      "- Both documents require manager approval. [Source 1] [Source 2]",
      "Differences:",
      "- handbook-alpha allows 2 remote days. [Source 1]",
      "- handbook-beta allows 3 remote days. [Source 2]",
      "Gaps or uncertainty:",
      "- A satellite stipend may be available. [Source 1]",
    ].join("\n"),
    citations: [
      {
        rank: 1,
        docId: "doc-alpha",
        fileName: "handbook-alpha.pdf",
        excerpt:
          "Remote work requires manager approval and is allowed 2 days per week.",
      },
      {
        rank: 2,
        docId: "doc-beta",
        fileName: "handbook-beta.pdf",
        excerpt:
          "Remote work requires manager approval and is allowed 3 days per week.",
      },
    ],
  });

  const summaryIndex = result.text.indexOf("Summary");
  const agreementIndex = result.text.indexOf(
    "Both documents require manager approval"
  );
  const differencesIndex = result.text.indexOf("Differences");
  const alphaIndex = result.text.indexOf("handbook-alpha allows 2 remote days");
  const betaIndex = result.text.indexOf("handbook-beta allows 3 remote days");

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.ok(summaryIndex >= 0);
  assert.ok(summaryIndex < agreementIndex);
  assert.ok(agreementIndex < differencesIndex);
  assert.ok(differencesIndex < alphaIndex);
  assert.ok(alphaIndex < betaIndex);
  assert.doesNotMatch(result.text, /satellite stipend/i);
});

test("answer finalizer isolates repeated Differences sections by section id", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Differences:",
      "- handbook-alpha allows 2 remote days. [Source 1]",
      "- handbook-beta allows 3 remote days. [Source 2]",
      "Differences:",
      "- handbook-alpha requires manager approval. [Source 1]",
      "- handbook-beta requires manager approval. [Source 2]",
    ].join("\n"),
    citations: [
      {
        rank: 1,
        docId: "doc-alpha",
        fileName: "handbook-alpha.pdf",
        excerpt:
          "Remote work allows 2 days per week and requires manager approval.",
      },
      {
        rank: 2,
        docId: "doc-beta",
        fileName: "handbook-beta.pdf",
        excerpt:
          "Remote work allows 3 days per week and requires manager approval.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.equal(result.text.match(/^Differences$/gm)?.length ?? 0, 1);
  assert.match(result.text, /handbook-alpha allows 2 remote days/i);
  assert.match(result.text, /handbook-beta allows 3 remote days/i);
  assert.doesNotMatch(result.text, /requires manager approval/i);
});

test("answer finalizer never appends unrelated citations to a supported relationship", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Both documents require manager approval for remote work. [Source 1] [Source 2]",
      "A satellite stipend is provided. [Source 3]",
    ].join("\n"),
    citations: [
      {
        rank: 1,
        docId: "doc-alpha",
        excerpt: "Remote work requires manager approval.",
      },
      {
        rank: 2,
        docId: "doc-beta",
        excerpt: "Remote work requires manager approval.",
      },
      {
        rank: 3,
        docId: "doc-beta",
        excerpt: "The cafeteria opens at 8 AM.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.match(result.text, /\[Source 1\].*\[Source 2\]/);
  assert.doesNotMatch(result.text, /\[Source 3\]/);
  assert.doesNotMatch(result.text, /satellite stipend/i);
});

test("answer finalizer preserves every verified source in a multi-document relationship", () => {
  const citations = Array.from({ length: 5 }, (_, index) => ({
    rank: index + 1,
    docId: `doc-${index + 1}`,
    excerpt: "Remote work requires manager approval.",
  }));
  const result = finalizeAgentAnswer({
    answerText: [
      "All documents require manager approval for remote work. [Source 1] [Source 2] [Source 3] [Source 4] [Source 5]",
      "A satellite stipend is provided. [Source 1]",
    ].join("\n"),
    citations,
  });

  assert.equal(result.changed, true);
  for (let rank = 1; rank <= 5; rank += 1) {
    assert.match(result.text, new RegExp(`\\[Source ${rank}\\]`));
  }
  assert.doesNotMatch(result.text, /satellite stipend/i);
});

test("answer finalizer preserves contract summary section headings", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Contract Summary",
      "Parties",
      "- Acme Corp and Beta LLC are parties to the services agreement. [Source 1]",
      "Key Terms",
      "- The agreement renews every 12 months unless either party gives 30 days notice. [Source 1]",
      "Obligations",
      "- Beta LLC must provide monthly support reports. [Source 1]",
      "Deadlines",
      "- Unsupported: Payment is due by the fifth business day. [Source 1]",
      "Unknowns",
      "- The payment deadline is not specified. [Source 1]",
    ].join("\n"),
    citations: [
      {
        docId: "doc-1",
        fileName: "services-agreement.pdf",
        pageNumber: 1,
        excerpt: "Acme Corp and Beta LLC are parties to the services agreement. The agreement renews every 12 months unless either party gives 30 days notice. Beta LLC must provide monthly support reports. The payment deadline is not specified.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.match(result.text, /^Contract Summary\n/);
  assert.match(result.text, /\nParties\n/);
  assert.match(result.text, /\nKey Terms\n/);
  assert.match(result.text, /\nObligations\n/);
  // Nothing is left below it.
  assert.doesNotMatch(result.text, /Deadlines/);
  assert.match(result.text, /\nUnknowns\n/);
  assert.doesNotMatch(result.text, /fifth business day/i);
  assert.equal(result.claimSupport.supportedClaimCount, 4);
  assert.equal(result.claimSupport.unsupportedClaimCount, 1);

  const contractOrder = [
    "Contract Summary",
    "Parties",
    "Acme Corp and Beta LLC",
    "Key Terms",
    "renews every 12 months",
    "Obligations",
    "monthly support reports",
    "Unknowns",
    "payment deadline is not specified",
  ].map((value) => result.text.indexOf(value));

  assert.ok(contractOrder.every((index) => index >= 0));
  assert.deepEqual(contractOrder, [...contractOrder].sort((a, b) => a - b));
});

test("answer finalizer preserves document comparison section headings", () => {
  const result = finalizeAgentAnswer({
    answerText: [
      "Document Comparison",
      "Common Ground",
      "- Both policies require manager approval for remote work. [Source 1] [Source 2]",
      "Differences",
      "- policy-2024 allows 2 remote days per week. [Source 1]",
      "- policy-2025 allows 3 remote days per week. [Source 2]",
      "Conflicts",
      "- Unsupported: Policy 2025 provides a 500 dollar remote stipend. [Source 2]",
      "Missing Terms",
      "- No reimbursement term is specified in either policy. [Source 1] [Source 2]",
    ].join("\n"),
    citations: [
      {
        docId: "doc-1",
        fileName: "policy-2024.pdf",
        pageNumber: 1,
        excerpt: "Policy 2024 requires manager approval for remote work and allows 2 remote days per week. No reimbursement term is specified.",
      },
      {
        docId: "doc-2",
        fileName: "policy-2025.pdf",
        pageNumber: 1,
        excerpt: "Policy 2025 requires manager approval for remote work and allows 3 remote days per week. No reimbursement term is specified.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, false);
  assert.match(result.text, /^Document Comparison\n/);
  assert.match(result.text, /\nCommon Ground\n/);
  assert.match(result.text, /\nDifferences\n/);
  assert.doesNotMatch(result.text, /Conflicts/);
  assert.match(result.text, /\nMissing Terms\n/);
  assert.doesNotMatch(result.text, /500 dollar/i);
  assert.equal(result.claimSupport.supportedClaimCount, 4);
  assert.equal(result.claimSupport.unsupportedClaimCount, 1);

  const comparisonOrder = [
    "Document Comparison",
    "Common Ground",
    "Both policies require manager approval",
    "Differences",
    "policy-2024 allows 2 remote days",
    "policy-2025 allows 3 remote days",
    "Missing Terms",
    "No reimbursement term",
  ].map((value) => result.text.indexOf(value));

  assert.ok(comparisonOrder.every((index) => index >= 0));
  assert.deepEqual(
    comparisonOrder,
    [...comparisonOrder].sort((a, b) => a - b)
  );
});

test("answer finalizer abstains when only a preserved heading is supported", () => {
  const result = finalizeAgentAnswer({
    answerText: "Risk Review",
    citations: [
      {
        docId: "doc-1",
        fileName: "refund-policy.pdf",
        pageNumber: 4,
        excerpt: "Refund approval is required before issuing payment.",
      },
    ],
  });

  assert.equal(result.changed, true);
  assert.equal(result.abstained, true);
  assert.equal(
    result.text,
    "I do not have enough citation-backed evidence to answer reliably."
  );
  assert.equal(result.claimSupport.supportedClaimCount, 0);
  assert.equal(result.claimSupport.unsupportedClaimCount, 0);
});

test("feedback records and feedback eval metadata retain claim support checks", () => {
  const claimSupport = {
    supportedClaimCount: 1,
    unsupportedClaimCount: 1,
    claims: [
      {
        text: "Remote work requires manager approval.",
        supported: true,
      },
      {
        text: "The satellite stipend is 500 dollars.",
        supported: false,
      },
    ],
  };
  const feedback = buildFeedbackRecord({
    payload: {
      question: "What does remote work require?",
      feedbackType: "hallucination",
      answer: {
        agentAnswer: "Remote work requires manager approval. The satellite stipend is 500 dollars.",
        agentTrace: [
          {
            type: "self_check",
            detail: {
              claimSupport,
            },
          },
        ],
        ragSources: [
          {
            docId: "doc-1",
            fileName: "policy.pdf",
            pageNumber: 2,
            excerpt: "Remote work requires manager approval before the first remote day.",
          },
        ],
      },
      docIds: ["doc-1"],
    },
    accessScope: {
      userId: "alice",
      workspaceId: "workspace-a",
    },
  });

  assert.equal(feedback.claimChecks.length, 1);
  assert.equal(feedback.claimChecks[0].supportedClaimCount, 1);
  assert.equal(feedback.claimChecks[0].unsupportedClaimCount, 1);
  assert.equal(feedback.claimChecks[0].claims[1].supported, false);
  assert.match(feedback.claimChecks[0].claims[1].text, /satellite stipend/i);

  const corpus = buildFeedbackCorpusFromRecords([feedback]);
  assert.deepEqual(corpus.cases[0].metadata.feedback.claimChecks, feedback.claimChecks);
});

test("numeric binding keeps parentheticals and canonical numeric spellings intact", () => {
  const cases = [
    ["Remote work is allowed 2 days. [Source 1]", "Remote work, after onboarding, is allowed 2 days."],
    ["Remote work is allowed up to 2 days. [Source 1]", "Remote work, after onboarding, is allowed up to 2 days."],
    ["The budget is $1,000. [Source 1]", "The budget is $1,000."],
    ["The budget is $1,000. [Source 1]", "The budget is $1000."],
    ["The budget is $1000. [Source 1]", "The budget is $1,000."],
    ["The threshold is 2.00 units. [Source 1]", "The threshold is 2 units."],
    ["The threshold is 2 units. [Source 1]", "The threshold is 2.00 units."],
    ["The threshold is 10.00%. [Source 1]", "The threshold is 10%."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed two days."],
    ["Remote work is allowed two days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed up to 2 days. [Source 1]", "Remote work is allowed up to two days."],
  ];

  for (const [answer, excerpt] of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, true, `${answer} <- ${excerpt}`);
  }
});

test("numeric binding rejects inherited and predicate-local subject confusion", () => {
  const cases = [
    [
      "Remote work is allowed 2 days. [Source 1]",
      "Remote work is allowed 3 days, while allowed for training 2 days.",
    ],
    [
      "Remote work is allowed up to 2 days. [Source 1]",
      "Remote work is allowed up to 3 days, while allowed up to 2 days for training.",
    ],
    [
      "Remote work is allowed 2 days. [Source 1]",
      "Remote work is allowed 3 days, while permitted 2 days to trainees.",
    ],
    [
      "2 days are allowed for remote work. [Source 1]",
      "Remote work is allowed 3 days, while 2 days are allowed for training.",
    ],
    [
      "Remote work is limited to 2 days. [Source 1]",
      "Remote work is discussed, and safety training lasts up to 2 days.",
    ],
    [
      "Remote work is allowed 2 days. [Source 1]",
      "Remote work is allowed 3 days with 2 days advance notice.",
    ],
    [
      "Remote work is allowed only 2 days. [Source 1]",
      "Only 2 days after onboarding remote work is allowed 3 days.",
    ],
  ];

  for (const [answer, excerpt] of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("numeric binding preserves coordinated subjects without borrowing partial support", () => {
  const supported = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed up to 2 days. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Remote work and training are allowed up to 2 days.",
          },
        ],
      },
    },
  });
  const unsupported = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work and training are allowed 2 days. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "Remote work is allowed 3 days, while training is allowed 2 days.",
          },
        ],
      },
    },
  });

  assert.equal(supported.passed, true);
  assert.equal(unsupported.passed, false);
});

test("numeric constraint direction is symmetric and supports signed values", () => {
  const rejectedCases = [
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed up to 2 days."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed at least 2 days."],
    ["Remote work is allowed just 2 days. [Source 1]", "Remote work is allowed 2 days."],
    ["The threshold is <= -2 units. [Source 1]", "The threshold is >= -2 units."],
    ["Payment is due 2 days. [Source 1]", "Payment is due within 2 days."],
  ];

  for (const [answer, excerpt] of rejectedCases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("Differences accepts one self-contained cited cross-document contrast", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- policy-2024 allows 2 remote days, while policy-2025 allows 3 remote days. [Source 1] [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "policy-2024.pdf",
            excerpt: "The policy allows 2 remote days.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "policy-2025.pdf",
            excerpt: "The policy allows 3 remote days.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("numeric facts fail closed across independent predicates and ambiguous occurrences", () => {
  const rejectedExcerpts = [
    "Remote work is discussed and safety training lasts up to 2 days.",
    "Remote work is allowed 3 days, training is allowed 2 days.",
    "Remote work is allowed 3 days: training is allowed 2 days.",
    "Remote work is allowed 3 days / training is allowed 2 days.",
    "Remote work is allowed 3 days — training is allowed 2 days.",
    "Remote work is allowed 3 days then training is allowed 2 days.",
    "Remote work is allowed 3 days plus training is allowed 2 days.",
    "Remote work is allowed 3 days as well as training is allowed 2 days.",
    "Remote work is allowed 3 days followed by training is allowed 2 days.",
    "Remote work is allowed 3 days subject to 2 days advance notice.",
    "Remote work is allowed 3 days provided employees give 2 days advance notice.",
    "Remote work is allowed 3 days requiring 2 days advance notice.",
  ];

  for (const excerpt of rejectedExcerpts) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: "Remote work is allowed 2 days. [Source 1]",
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, excerpt);
  }
});

test("numeric facts support compound subjects across separate evidence clauses", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work and training are allowed 2 days. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "Remote work is allowed 2 days, while training is allowed 2 days.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
});

test("numeric fact matching ignores unrelated policy metadata numbers", () => {
  for (const excerpt of [
    "Under the 2024 policy, remote work is allowed 2 days.",
    "Policy version 3 states remote work is allowed 2 days.",
    "Section 7 allows remote work 2 days.",
    "Remote work is allowed 2 days under rule 7.",
    "Remote work is allowed 2 days (see page 7).",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: "Remote work is allowed 2 days. [Source 1]",
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, true, excerpt);
  }
});

test("numeric metadata cannot satisfy a business quantity with the same value", () => {
  for (const excerpt of [
    "Section 7 states remote work days are allowed.",
    "Page 7 states remote work days are allowed.",
    "Policy version 7 states remote work days are allowed.",
    "Rule 7 states remote work days are allowed.",
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: "Remote work is allowed 7 days. [Source 1]",
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, excerpt);
  }
});

test("numeric facts preserve inherited subjects across predicate adjuncts", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Training is allowed 3 days during onboarding. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "Training is limited to 2 days and allowed 3 days during onboarding.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, true);
});

test("numeric operators fail closed across common English and Chinese surfaces", () => {
  const cases = [
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed at or below 2 days."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is capped at 2 days."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days max."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed more than 2 days."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed under 2 days."],
    ["远程办公允许2天。[来源 1]", "远程办公最多允许2天。"],
    ["远程办公允许2天。[来源 1]", "远程办公至少允许2天。"],
  ];

  for (const [answer, excerpt] of cases) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("numeric signs ranges and repeated values preserve occurrence identity", () => {
  const accepted = [
    ["Remote work is allowed 2-3 days. [Source 1]", "Remote work is allowed 2 to 3 days."],
    ["The floor is -2, while the ceiling is +2. [Source 1]", "The floor is -2, while the ceiling is +2."],
    ["The threshold is <= −2 units. [Source 1]", "The threshold is <= -2 units."],
    ["The threshold is <= $-2 units. [Source 1]", "The threshold is <= -$2 units."],
  ];
  const rejected = [
    ["The floor is +2, while the ceiling is -2. [Source 1]", "The floor is +2, while the ceiling is +2."],
    ["The threshold is <= −2 units. [Source 1]", "The threshold is >= −2 units."],
    ["The adjustment is -2 dollars. [Source 1]", "The adjustment is at least -2 dollars."],
    [
      "Remote work is allowed 2 days for 3 employees. [Source 1]",
      "Remote work is allowed 3 days for 2 employees.",
    ],
    [
      "Remote work is allowed up to 2 days for up to 3 employees. [Source 1]",
      "Remote work is allowed up to 3 days for up to 2 employees.",
    ],
    [
      "Remote work is allowed up to 2 days plus 2 days advance notice. [Source 1]",
      "Remote work is allowed up to 2 days plus at most 2 days advance notice.",
    ],
    ["Employees may work remotely up to 2 days. [Source 1]", "Employees may work remotely within 2 days after approval."],
  ];

  for (const [answer, excerpt] of accepted) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: { ok: true, value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] } },
    });
    assert.equal(check.passed, true, `${answer} <- ${excerpt}`);
  }

  for (const [answer, excerpt] of rejected) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: { ok: true, value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] } },
    });
    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("Differences requires the same fact dimension rather than one generic token", () => {
  for (const [left, right, leftEvidence, rightEvidence] of [
    [
      "handbook-alpha allows employees remote work 2 days",
      "handbook-beta allows employees safety training 3 days",
      "Employees may perform remote work 2 days.",
      "Employees may attend safety training 3 days.",
    ],
    [
      "handbook-alpha states an annual travel budget of $500",
      "handbook-beta states an annual equipment budget of $700",
      "The annual travel budget is $500.",
      "The annual equipment budget is $700.",
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: {
        ok: true,
        value: {
          text: ["Differences:", `- ${left}. [Source 1]`, `- ${right}. [Source 2]`].join("\n"),
          citations: [
            { rank: 1, docId: "doc-alpha", fileName: "handbook-alpha.pdf", excerpt: leftEvidence },
            { rank: 2, docId: "doc-beta", fileName: "handbook-beta.pdf", excerpt: rightEvidence },
          ],
        },
      },
    });
    assert.equal(check.passed, false, `${left} <> ${right}`);
  }
});

test("Differences supports contrast wording and topic pairing independent of bullet order", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Remote work is allowed 2 days and the equipment budget is $500.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Remote work is allowed 3 days and the equipment budget is $700.",
    },
  ];

  for (const text of [
    [
      "Differences:",
      "- handbook-alpha allows 2 remote days, but handbook-beta allows 3 remote days. [Source 1] [Source 2]",
    ].join("\n"),
    [
      "Differences:",
      "- handbook-alpha allows 2 remote days. [Source 1]",
      "- handbook-alpha sets an equipment budget of $500. [Source 1]",
      "- handbook-beta allows 3 remote days. [Source 2]",
      "- handbook-beta sets an equipment budget of $700. [Source 2]",
    ].join("\n"),
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: { ok: true, value: { text, citations } },
    });
    assert.equal(check.passed, true, text);
  }
});

test("numeric occurrences bind values to generic local fact roles", () => {
  const rejected = [
    [
      "Remote work is allowed up to 2 days. [Source 1]",
      "Remote work is allowed up to 3 days, while allowed up to 2 days for training.",
    ],
    [
      "Remote work is allowed up to 2 days. [Source 1]",
      "Remote work is allowed up to 3 days, while allowed up to 2 days for safety training!",
    ],
    [
      "The policy provides 2 licenses to Alpha alongside 3 credits to Beta. [Source 1]",
      "The policy provides 2 credits to Beta alongside 3 licenses to Alpha.",
    ],
    [
      "The policy provides 2 days of remote work alongside 3 days of training. [Source 1]",
      "The policy provides 2 days of training alongside 3 days of remote work.",
    ],
  ];

  for (const [answer, excerpt] of rejected) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }

  const reordered = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "The policy provides 2 licenses to Alpha alongside 3 credits to Beta. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "The policy provides 3 credits to Beta alongside 2 licenses to Alpha.",
          },
        ],
      },
    },
  });

  assert.equal(reordered.passed, true);
});

test("numeric syntax preserves approximate ranges suffix operators and number words", () => {
  const accepted = [
    ["Remote work is allowed about 2 days. [Source 1]", "Remote work is allowed approximately 2 days."],
    ["Remote work is allowed between 2 and 3 days. [Source 1]", "Remote work is allowed 2 through 3 days."],
    ["Remote work is allowed at least 2 days. [Source 1]", "Remote work is allowed 2 days or more."],
    ["Remote work is allowed at most 2 days. [Source 1]", "Remote work is allowed 2 days or fewer."],
    ["Remote work is allowed at least 2 days. [Source 1]", "Remote work is allowed 2 days at least."],
    ["Remote work is allowed at most 2 days. [Source 1]", "Remote work is allowed 2 days at most."],
    ["Remote work is allowed up to about 2 days. [Source 1]", "Remote work is allowed up to approximately 2 days."],
    ["The limit is 15 licenses. [Source 1]", "The limit is fifteen licenses."],
    ["The limit is 21 licenses. [Source 1]", "The limit is twenty-one licenses."],
    ["The allocation is 100 units. [Source 1]", "The allocation is one hundred units."],
    ["The allocation is 0.5 unit. [Source 1]", "The allocation is one-half unit."],
    ["The floor is -2 units. [Source 1]", "The floor is minus two units."],
    ["Values of $2-$3 are allowed. [Source 1]", "Values from $2 through $3 are allowed."],
    ["远程办公允许12天。[来源 1]", "远程办公允许十二天。"],
    ["远程办公允许至少2天。[来源 1]", "远程办公允许2天以上。"],
    ["远程办公允许最多2天。[来源 1]", "远程办公允许2天以内。"],
  ];
  const rejected = [
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed around 2 days."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days or higher."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days or lower."],
    ["The allocation is 1 unit. [Source 1]", "The allocation is one hundred units."],
    ["The allocation is 1 unit. [Source 1]", "The allocation is one-half unit."],
    ["The floor is 2 units. [Source 1]", "The floor is negative two units."],
    ["The threshold is exactly 2 units. [Source 1]", "The threshold is approximately equal to 2 units."],
    ["The threshold is 2 units. [Source 1]", "The threshold is ~2 units."],
    ["The threshold is 2 units. [Source 1]", "The threshold is higher than 2 units."],
    ["Values of 2-3 units are allowed. [Source 1]", "Values outside 2-3 units are allowed."],
    ["远程办公允许2天。[来源 1]", "远程办公约2天。"],
  ];

  for (const [answer, excerpt] of accepted) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] },
      },
    });
    assert.equal(check.passed, true, `${answer} <- ${excerpt}`);
  }

  for (const [answer, excerpt] of rejected) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] },
      },
    });
    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("ISO dates remain date anchors rather than numeric ranges", () => {
  for (const [answer, excerpt, expected] of [
    [
      "Contract signed on 2024-01-10. [Source 1]",
      "Contract signed on 2024-01-10.",
      true,
    ],
    [
      "Contract signed on 2024-01-10. [Source 1]",
      "Contract signed on 2024-10-01.",
      false,
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, expected, `${answer} <- ${excerpt}`);
  }
});

test("numeric role matching preserves compound and respectively ordering semantics", () => {
  const compound = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work, training, and travel are allowed up to 2 days. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "Remote work is allowed up to 2 days. Training is allowed up to 2 days. Travel is allowed up to 2 days.",
          },
        ],
      },
    },
  });
  const reversedRespectively = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Alpha and Beta receive 2 and 3 licenses, respectively. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "Beta and Alpha receive 2 and 3 licenses, respectively.",
          },
        ],
      },
    },
  });

  assert.equal(compound.passed, true);
  assert.equal(reversedRespectively.passed, false);
});

test("Differences rejects padded scopes and supports mixed standalone and atomic contrasts", () => {
  const padded = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha allows permanent salaried domestic office personnel remote work 2 days. [Source 1]",
          "- handbook-beta allows permanent salaried domestic office personnel safety training 3 days. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt:
              "Permanent salaried domestic office personnel may perform remote work 2 days.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt:
              "Permanent salaried domestic office personnel may attend safety training 3 days.",
          },
        ],
      },
    },
  });
  const mixed = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha allows 2 remote days, while handbook-beta allows 3 remote days. [Source 1] [Source 2]",
          "- handbook-alpha sets an equipment budget of $500. [Source 1]",
          "- handbook-beta sets an equipment budget of $700. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Remote work is allowed 2 days and the equipment budget is $500.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Remote work is allowed 3 days and the equipment budget is $700.",
          },
        ],
      },
    },
  });

  assert.equal(padded.passed, false);
  assert.equal(mixed.passed, true);
});

test("Differences requires compatible measurement dimensions", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha sets a remote work budget of $500. [Source 1]",
          "- handbook-beta sets a remote work duration of 8 hours. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "The remote work budget is $500.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "The remote work duration is 8 hours.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
});

test("numeric roles preserve actor and object direction", () => {
  for (const [answer, excerpt] of [
    [
      "Alpha provides Beta 2 licenses. [Source 1]",
      "Alpha provides Beta 2 licenses.",
    ],
    [
      "Alpha receives 2 licenses from Beta. [Source 1]",
      "Alpha receives 2 licenses from Beta.",
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, true, `${answer} <- ${excerpt}`);
  }

  for (const [answer, excerpt] of [
    [
      "Alpha provides Beta 2 licenses. [Source 1]",
      "Beta provides Alpha 2 licenses.",
    ],
    [
      "Alpha receives 2 licenses from Beta. [Source 1]",
      "Beta receives 2 licenses from Alpha.",
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("numeric qualifiers fail closed for suffix and nested forms", () => {
  for (const [answer, excerpt] of [
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days at least."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days at most."],
    ["Remote work is allowed up to about 2 days. [Source 1]", "Remote work is allowed about 2 days."],
    ["远程办公允许2天。[来源 1]", "远程办公允许2天以上。"],
    ["远程办公允许2天。[来源 1]", "远程办公允许2天以内。"],
    ["远程办公允许2天。[来源 1]", "远程办公允许2天左右。"],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("Differences does not treat one appended topic as the same fact", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha allows employee data access 2 days. [Source 1]",
          "- handbook-beta allows employee data access training 3 days. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "Employee data access is allowed 2 days.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "Employee data access training is allowed 3 days.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
});

test("nested markdown headings cannot escape a Differences section", () => {
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Remote work is allowed 2 days.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Safety training is allowed 3 days.",
    },
  ];
  const answerText = [
    "## Differences",
    "### Key Findings",
    "- handbook-alpha allows remote work 2 days. [Source 1]",
    "- handbook-beta allows safety training 3 days. [Source 2]",
  ].join("\n");
  const check = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: { ok: true, value: { text: answerText, citations } },
  });
  const finalized = finalizeAgentAnswer({ answerText, citations });

  assert.equal(check.passed, false);
  assert.equal(finalized.changed, true);
  assert.doesNotMatch(finalized.text, /remote work 2 days/i);
  assert.doesNotMatch(finalized.text, /safety training 3 days/i);
});

test("fact direction cannot be reversed outside a predicate whitelist", () => {
  for (const [answer, excerpt] of [
    ["Alpha supervises Beta. [Source 1]", "Beta supervises Alpha."],
    ["Alpha requires Beta approval. [Source 1]", "Beta requires Alpha approval."],
    ["Alpha reports to Beta. [Source 1]", "Beta reports to Alpha."],
    ["Alpha acquired Beta. [Source 1]", "Beta acquired Alpha."],
    ["Alpha allocates Beta 2 licenses. [Source 1]", "Beta allocates Alpha 2 licenses."],
    ["Alpha lends Beta 2 laptops. [Source 1]", "Beta lends Alpha 2 laptops."],
    [
      "Alpha requires Beta approval within 2 days. [Source 1]",
      "Beta requires Alpha approval within 2 days.",
    ],
    ["Alpha is above Beta. [Source 1]", "Beta is above Alpha."],
    ["Alpha is greater than Beta. [Source 1]", "Beta is greater than Alpha."],
    ["Alpha > Beta. [Source 1]", "Beta > Alpha."],
    [
      "Alpha requires Beta approval within 2 days and 3 signatures. [Source 1]",
      "Beta requires Alpha approval within 2 days and 3 signatures.",
    ],
    ["Alpha supervises Beta. [Source 1]", "Supervises: Beta supervises Alpha."],
    ["Alpha reports to Beta. [Source 1]", "Reports means that Beta reports to Alpha."],
    ["Alpha allocates Beta 2 licenses. [Source 1]", "Allocates: Beta allocates Alpha 2 licenses."],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("unconsumed numeric qualifiers fail closed", () => {
  for (const [answer, excerpt] of [
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days or greater."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days and over."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days or longer."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days approximately."],
    ["Remote work is allowed more than about 2 days. [Source 1]", "Remote work is allowed about 2 days."],
    ["Remote work is allowed within about 2 days. [Source 1]", "Remote work is allowed about 2 days."],
    ["远程办公允许2天。[来源 1]", "远程办公允许2天内。"],
    ["远程办公允许2天。[来源 1]", "远程办公允许2天起。"],
    ["远程办公允许至少约2天。[来源 1]", "远程办公允许约2天。"],
    ["Remote work is allowed up to **about 2** days. [Source 1]", "Remote work is allowed about 2 days."],
    ["Remote work is allowed more than (about 2) days. [Source 1]", "Remote work is allowed about 2 days."],
    ["Remote work is allowed 2 days. [Source 1]", "Remote work is allowed 2 days (**at least**)."],
    ["远程办公允许至少（约2天）。[来源 1]", "远程办公允许约2天。"],
    ["远程办公允许2天。[来源 1]", "远程办公允许2天（以上）。"],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("formatted and nested labels remain structural inside Differences", () => {
  const variants = [
    "**Differences**",
    "__Differences__",
    "### **Differences**",
    "Differences —",
  ];
  const citations = [
    {
      rank: 1,
      docId: "doc-alpha",
      fileName: "handbook-alpha.pdf",
      excerpt: "Differences are documented. Remote work is allowed 2 days.",
    },
    {
      rank: 2,
      docId: "doc-beta",
      fileName: "handbook-beta.pdf",
      excerpt: "Safety training is allowed 3 days.",
    },
  ];

  for (const heading of variants) {
    const answerText = [
      `${heading} [Source 1]`,
      "- handbook-alpha allows remote work 2 days. [Source 1]",
      "- handbook-beta allows safety training 3 days. [Source 2]",
    ].join("\n");
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: { ok: true, value: { text: answerText, citations } },
    });

    assert.equal(check.passed, false, heading);
  }

  for (const nestedLabel of ["- Key Findings:", "* Key Findings:"]) {
    const answerText = [
      "## Differences",
      nestedLabel,
      "- handbook-alpha allows remote work 2 days. [Source 1]",
      "- handbook-beta allows safety training 3 days. [Source 2]",
    ].join("\n");
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: { ok: true, value: { text: answerText, citations } },
    });

    assert.equal(check.passed, false, nestedLabel);
  }
});

test("numeric facts bind currency and local measurement", () => {
  const supported = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "The equipment budget is $500. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: "The equipment budget is 500 dollars.",
          },
        ],
      },
    },
  });

  assert.equal(supported.passed, true);

  for (const [answer, excerpt] of [
    ["The travel budget is €500. [Source 1]", "The travel budget is $500."],
    ["The travel budget is £500. [Source 1]", "The travel budget is ¥500."],
    ["The equipment budget is $500. [Source 1]", "The equipment budget covers 500 vendors."],
    ["Alpha pays Beta $500. [Source 1]", "Alpha pays Beta invoices to 500 vendors."],
    ["Remote work is allowed 1 day. [Source 1]", "A remote work day request is allowed 1 at a time."],
    ["The equipment budget is $500. [Source 1]", "The equipment budget covers 500 vendors in USD markets."],
    ["The equipment budget is $500. [Source 1]", "The equipment budget covers 500 USD vendors."],
    ["The travel budget is € 500. [Source 1]", "The travel budget is $ 500."],
    ["The travel budget is € **500**. [Source 1]", "The travel budget is £ **500**."],
    ["Remote work is allowed 1 day. [Source 1]", "A remote work request is allowed for 1 employee per day."],
    ["The rate is 5 percent. [Source 1]", "The rate covers 5 requests per percent category."],
    ["Payment is due within 2 days. [Source 1]", "Payment is due within 2 business days."],
    ["Payment is due within 2 days. [Source 1]", "Payment is due within 2 working days."],
    ["远程办公允许7天。[来源 1]", "第7章说明远程办公天数允许。"],
    ["远程办公允许7天。[来源 1]", "在第7天，远程办公申请被允许。"],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("Differences does not report equivalent converted quantities or reordered roles", () => {
  for (const [alphaClaim, betaClaim, alphaEvidence, betaEvidence] of [
    [
      "handbook-alpha allows remote work 2 days.",
      "handbook-beta allows remote work 48 hours.",
      "Remote work is allowed 2 days.",
      "Remote work is allowed 48 hours.",
    ],
    [
      "handbook-alpha requires retention for 1 year.",
      "handbook-beta requires retention for 12 months.",
      "Retention is required for 1 year.",
      "Retention is required for 12 months.",
    ],
    [
      "handbook-alpha requires training for 1 week.",
      "handbook-beta requires training for 7 days.",
      "Training is required for 1 week.",
      "Training is required for 7 days.",
    ],
    [
      "handbook-alpha requires manager approval within 2 days for employee travel.",
      "handbook-beta requires employee approval within 3 days for manager travel.",
      "Manager approval is required within 2 days for employee travel.",
      "Employee approval is required within 3 days for manager travel.",
    ],
  ]) {
    const answerText = [
      "Differences:",
      `- ${alphaClaim} [Source 1]`,
      `- ${betaClaim} [Source 2]`,
    ].join("\n");
    const citations = [
      { rank: 1, docId: "doc-alpha", fileName: "handbook-alpha.pdf", excerpt: alphaEvidence },
      { rank: 2, docId: "doc-beta", fileName: "handbook-beta.pdf", excerpt: betaEvidence },
    ];
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: { ok: true, value: { text: answerText, citations } },
    });

    assert.equal(check.passed, false, `${alphaClaim} <> ${betaClaim}`);
  }

  for (const [alphaClaim, betaClaim, alphaEvidence, betaEvidence] of [
    [
      "handbook-alpha allows remote work 2 days.",
      "handbook-beta allows remote work 2 hours.",
      "Remote work is allowed 2 days.",
      "Remote work is allowed 2 hours.",
    ],
    [
      "handbook-alpha requires retention for 1 year.",
      "handbook-beta requires retention for 1 month.",
      "Retention is required for 1 year.",
      "Retention is required for 1 month.",
    ],
  ]) {
    const answerText = [
      "Differences:",
      `- ${alphaClaim} [Source 1]`,
      `- ${betaClaim} [Source 2]`,
    ].join("\n");
    const citations = [
      { rank: 1, docId: "doc-alpha", fileName: "handbook-alpha.pdf", excerpt: alphaEvidence },
      { rank: 2, docId: "doc-beta", fileName: "handbook-beta.pdf", excerpt: betaEvidence },
    ];
    const check = evaluateDocumentEvidence({
      docIds: ["doc-alpha", "doc-beta"],
      ragResult: { ok: true, value: { text: answerText, citations } },
    });

    assert.equal(check.passed, true, `${alphaClaim} <> ${betaClaim}`);
  }
});

test("repeated numeric anchors are checked once per semantic key", () => {
  const repeatedClaim = Array.from({ length: 150 }, () => "1").join(" and ");
  const repeatedSupport = `${Array.from({ length: 149 }, () => "1").join(" and ")} and 2`;
  const startedAt = performance.now();
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: `The sequence is ${repeatedClaim}. [Source 1]`,
        citations: [{ rank: 1, docId: "doc-1", excerpt: `The sequence is ${repeatedSupport}.` }],
      },
    },
  });
  const durationMs = performance.now() - startedAt;

  assert.equal(check.passed, false);
  assert.ok(durationMs < 1_000, `numeric check took ${durationMs.toFixed(1)}ms`);

  const repeatedConstraints = Array.from(
    { length: 250 },
    () => "at least 1 item"
  ).join(" and ");
  const constraintStartedAt = performance.now();
  const constraintCheck = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: `The sequence contains ${repeatedConstraints}. [Source 1]`,
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt: `The sequence contains ${repeatedConstraints}.`,
          },
        ],
      },
    },
  });
  const constraintDurationMs = performance.now() - constraintStartedAt;

  assert.equal(constraintCheck.passed, false);
  assert.ok(
    constraintDurationMs < 1_000,
    `constraint check took ${constraintDurationMs.toFixed(1)}ms`
  );
});

test("unicode digits and curly contractions preserve semantic checks", () => {
  for (const [answer, excerpt] of [
    ["Remote work is allowed ２ days. [Source 1]", "Remote work is allowed 3 days."],
    ["Remote work is allowed １２ days. [Source 1]", "Remote work is allowed 2 days."],
    ["Remote work is allowed ٢ days. [Source 1]", "Remote work is allowed 3 days."],
    ["预算为５００元。[来源 1]", "预算为600元。"],
    ["The rate is ５０%. [Source 1]", "The rate is 60%."],
    ["Remote work is allowed. [Source 1]", "Remote work isn’t allowed."],
    ["Remote work is required. [Source 1]", "Remote work isn’t required."],
    ["Travel is allowed. [Source 1]", "Travel can’t be allowed."],
    ["Approval is required. [Source 1]", "Approval mustn’t be required."],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: { text: answer, citations: [{ rank: 1, docId: "doc-1", excerpt }] },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("modality support cannot cross independent evidence clauses", () => {
  for (const [answer, excerpt] of [
    [
      "Remote work is not allowed. [Source 1]",
      "Remote work is allowed and travel is not allowed.",
    ],
    [
      "Remote work is required. [Source 1]",
      "Remote work is optional and travel is required.",
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, false, `${answer} <- ${excerpt}`);
  }
});

test("copular relationship frames preserve actor and object direction", () => {
  for (const [answer, excerpt, expected] of [
    ["Alice is Bob's manager. [Source 1]", "Alice is Bob's manager.", true],
    ["Alice is Bob's manager. [Source 1]", "Bob is Alice's manager.", false],
    ["Alpha is the parent of Beta. [Source 1]", "Alpha is the parent of Beta.", true],
    ["Alpha is the parent of Beta. [Source 1]", "Beta is the parent of Alpha.", false],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, expected, `${answer} <- ${excerpt}`);
  }
});

test("Differences supports grounded open-vocabulary value slots", () => {
  const accepted = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha states the governing law is California. [Source 1]",
          "- handbook-beta states the governing law is New York. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "The governing law is California.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "The governing law is New York.",
          },
        ],
      },
    },
  });
  const rejected = evaluateDocumentEvidence({
    docIds: ["doc-alpha", "doc-beta"],
    ragResult: {
      ok: true,
      value: {
        text: [
          "Differences:",
          "- handbook-alpha states the governing law is California. [Source 1]",
          "- handbook-beta states the office location is New York. [Source 2]",
        ].join("\n"),
        citations: [
          {
            rank: 1,
            docId: "doc-alpha",
            fileName: "handbook-alpha.pdf",
            excerpt: "The governing law is California.",
          },
          {
            rank: 2,
            docId: "doc-beta",
            fileName: "handbook-beta.pdf",
            excerpt: "The office location is New York.",
          },
        ],
      },
    },
  });

  assert.equal(accepted.passed, true);
  assert.equal(rejected.passed, false);
});

test("date anchors fail closed when evidence contains a transition", () => {
  for (const [answer, excerpt, expected] of [
    ["The deadline is 2025-01-02. [Source 1]", "The deadline is 2025-01-02.", true],
    [
      "The deadline is 2025-01-02. [Source 1]",
      "The deadline was moved from 2025-01-02 to 2025-02-01.",
      false,
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, expected, `${answer} <- ${excerpt}`);
  }
});

test("mixed-currency ranges fail closed", () => {
  for (const [answer, excerpt, expected] of [
    ["Values of $2-$3 are allowed. [Source 1]", "Values of $2-$3 are allowed.", true],
    ["Values of $2-$3 are allowed. [Source 1]", "Values of $2-€3 are allowed.", false],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, expected, `${answer} <- ${excerpt}`);
  }
});

test("numeric parent scopes cannot lend semantics across independent clauses", () => {
  for (const [answer, excerpt, expected] of [
    [
      "Remote work is allowed and the handbook contains 2 appendices. [Source 1]",
      "Remote work is prohibited, the handbook contains 2 appendices, and travel is allowed.",
      false,
    ],
    [
      "Remote work is not active for 2 days. [Source 1]",
      "Remote work is active for 2 days, and travel is not active.",
      false,
    ],
    [
      "Remote work is not active for 2 days. [Source 1]",
      "Remote work is not active for 2 days.",
      true,
    ],
  ]) {
    const check = evaluateDocumentEvidence({
      docIds: ["doc-1"],
      ragResult: {
        ok: true,
        value: {
          text: answer,
          citations: [{ rank: 1, docId: "doc-1", excerpt }],
        },
      },
    });

    assert.equal(check.passed, expected, `${answer} <- ${excerpt}`);
  }
});

test("quoted refutations are mentions rather than supporting assertions", () => {
  const check = evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text: "Remote work is allowed. [Source 1]",
        citations: [
          {
            rank: 1,
            docId: "doc-1",
            excerpt:
              "The statement \u201cRemote work is allowed\u201d is false, and travel is allowed.",
          },
        ],
      },
    },
  });

  assert.equal(check.passed, false);
});

const vendorLiabilityCitations = [
  {
    rank: 1,
    docId: "doc-vendor-a",
    fileName: "vendor-a.pdf",
    excerpt:
      "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim.",
  },
  {
    rank: 2,
    docId: "doc-vendor-b",
    fileName: "vendor-b.pdf",
    excerpt:
      "The total liability of Vendor B shall not exceed the fees paid in the six (6) months preceding the claim.",
  },
];

const checkVendorDifferences = (lines, citations = vendorLiabilityCitations) =>
  evaluateDocumentEvidence({
    docIds: ["doc-vendor-a", "doc-vendor-b"],
    ragResult: {
      ok: true,
      value: { text: ["Differences:", ...lines].join("\n"), citations },
    },
  });

test("document evidence check pairs Differences bullets for variant file names like vendor-a", () => {
  // The real DocCompare fixture shape. Before variant names counted as document
  // labels, "vendor a" was read as the fact subject, the two bullets looked like
  // facts about different subjects, and every grounded comparison abstained.
  const check = checkVendorDifferences([
    "- vendor-a states The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim. [Source 1]",
    "- vendor-b states The total liability of Vendor B shall not exceed the fees paid in the six (6) months preceding the claim. [Source 2]",
  ]);

  assert.equal(check.passed, true);
  assert.equal(check.claimSupport.unsupportedClaimCount, 0);
});

test("document evidence check still rejects identical facts under variant file names", () => {
  const sameRule = "Remote work requires manager approval.";
  const check = checkVendorDifferences(
    [
      "- vendor-a requires manager approval. [Source 1]",
      "- vendor-b requires manager approval. [Source 2]",
    ],
    vendorLiabilityCitations.map((citation) => ({ ...citation, excerpt: sameRule }))
  );

  assert.equal(check.passed, false);
  assert.equal(check.claimSupport.unsupportedClaimCount, 2);
});

test("variant file names never share their stem as a document alias", () => {
  const vendorA = getCitationDocumentAliases({ docId: "doc-vendor-a", fileName: "vendor-a.pdf" });
  const vendorB = getCitationDocumentAliases({ docId: "doc-vendor-b", fileName: "vendor-b.pdf" });

  // "vendor" would attribute a claim about either document to both of them.
  assert.equal(vendorA.includes("vendor"), false);
  assert.equal(vendorB.includes("vendor"), false);
  assert.ok(vendorA.includes("vendor a"));
  // A suffix that is itself meaningful stays a short alias.
  assert.ok(
    getCitationDocumentAliases({ docId: "doc-alpha", fileName: "handbook-alpha.pdf" }).includes("alpha")
  );
});

// Contracts write numbers twice: "twelve (12) months". Counted as two numbers,
// no natural restatement ("twelve months", "12 months") could match, and correct
// answers were rejected; on the verify:quality contracts the agent asked for
// clarification instead of answering.
const contractCitation = {
  docId: "vendor-a",
  excerpt:
    "Section 7. Limitation of Liability. The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim. Section 8. Termination. Either party may terminate this agreement on thirty (30) days written notice.",
  fileName: "vendor-a.pdf",
  pageNumber: 2,
};

const isSupported = (claim, citations = [contractCitation]) =>
  evaluateClaimSupport({ answerText: `${claim} [Source 1]`, citations }).claims[0].supported;

test("a number stated in words and digits supports either restatement of it", () => {
  for (const claim of [
    "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim.",
    "The total liability of Vendor A shall not exceed the fees paid in the twelve months preceding the claim.",
    "Vendor A total liability shall not exceed the fees paid in the 12 months preceding the claim.",
    "Either party may terminate this agreement on 30 days written notice.",
  ]) {
    assert.equal(isSupported(claim), true, claim);
  }
});

test("the collapse never makes a different number match", () => {
  assert.equal(
    isSupported("Vendor A total liability shall not exceed the fees paid in the 13 months preceding the claim."),
    false
  );
  assert.equal(isSupported("Either party may terminate this agreement on 60 days written notice."), false);

  // A source that contradicts itself keeps both numbers, so neither claim passes.
  const contradictory = [{ ...contractCitation, excerpt: "Either party may terminate this agreement on thirty (60) days written notice." }];
  assert.equal(isSupported("Either party may terminate this agreement on 30 days written notice.", contradictory), false);
  assert.equal(isSupported("Either party may terminate this agreement on 60 days written notice.", contradictory), false);
});

test("only a number restated in the other form collapses", () => {
  const cases = [
    ["the twelve (12) months", "the 12 months"],
    ["a 5 (five) day cure period", "a 5 day cure period"],
    ["1,000 (one thousand) units", "1,000 units"],
    ["twenty-four (24) hours", "24 hours"],
    ["十二（12）个月".normalize("NFKC"), "12个月"],
    ["twelve (13) months", "twelve (13) months"],
    ["Section 7 (a)", "Section 7 (a)"],
    ["version 1.2 (12)", "version 1.2 (12)"],
  ];

  for (const [input, expected] of cases) {
    assert.equal(collapseParenthesizedNumberRestatements(input), expected, input);
  }
});


// PDF text keeps its line wraps. Split at every line break, the notice sentence
// below becomes two halves and a claim restating it matched neither; the check
// then fell back to the 220-character preview, which had cut it off.
test("a sentence wrapped across PDF lines supports a claim that restates it", () => {
  const wrapped = [{
    ...contractCitation,
    evidenceText:
      "Section 8. Termination.\n\nEither party may terminate this agreement on thirty (30) days\n\nwritten notice to the other party.",
    excerpt: "Section 8. Termination. Either party may terminate this agreement on thirt",
  }];

  assert.equal(
    isSupported("Either party may terminate this agreement on thirty (30) days written notice to the other party.", wrapped),
    true
  );
  assert.equal(
    isSupported("Either party may terminate this agreement on 30 days written notice to the other party.", wrapped),
    true
  );
  assert.equal(
    isSupported("Either party may terminate this agreement on 60 days written notice to the other party.", wrapped),
    false
  );
  // Dropping the qualifier that scopes the number still fails, by design: the
  // numeric check keeps a number bound to the words around it.
  assert.equal(isSupported("Either party may terminate this agreement on 30 days written notice.", wrapped), false);
});

test("rejoining wrapped lines never merges list items or labelled values", () => {
  const listed = [{
    ...contractCitation,
    evidenceText: "Fees:\n- Setup fee 500 dollars\n- Monthly fee 100 dollars",
    excerpt: "Fees: - Setup fee 500 dollars - Monthly fee 100 dollars",
  }];

  assert.equal(isSupported("The monthly fee is 100 dollars.", listed), true);
  // Joining the items would have put both values in one sentence; each item
  // must still be checked on its own.
  assert.equal(isSupported("The monthly fee is 500 dollars.", listed), false);
});

// pdf.js breaks a Chinese text at the end of every line of the page, also inside a word ("办" / "公用途").
const chinesePage = `第一条 房屋概况
甲方将位于上海市浦东新区世纪大道100号3号楼1502室的房屋出租给乙方作为办
公用途使用，房屋建筑面积为一百二十平方米，乙方在签订本合同之前已经对房屋
进行了实地查看并确认房屋状况符合约定的使用要求。
第二条 押金
押金为人民币24000元，合同终止并且乙方结清全部费用后，甲方应当在三十日
内将押金无息退还给乙方，甲方不得以任何与房屋损坏无关的理由扣留押金。`;
const isStated = (claim, page) =>
  isSupported(claim, [{ ...contractCitation, evidenceText: page, excerpt: page.replace(/\s+/g, " ").slice(0, 220) }]);

test("a Chinese sentence cut by the lines of a PDF supports a claim that restates it", () => {
  const [house, deposit] = chinesePage.replaceAll("\n", "").match(/甲方将位于.*?。|押金为.*?。/g);

  for (const [claim, expected] of [
    [house, true],
    [deposit, true],
    ["乙方在签订本合同之前已经对房屋进行了实地查看。", true],
    [house.replace("一百二十", "一百三十"), false],
    [house.replace("办公用途", "居住用途"), false],
    [deposit.replace("24000", "25000"), false],
    [deposit.replace("三十日", "六十日"), false],
    [deposit.replace("不得", "可以"), false],
  ]) {
    assert.equal(isStated(claim, chinesePage), expected, claim);
  }
});

test("Chinese headings, points that begin alike or differ in length, parties, footnotes and the rows of a table stay apart", () => {
  const lines = (page) => joinWrappedLines(page).split("\n");
  const apart = [
    "甲方负责提供施工所需的全部图纸和技术资料，并承担审查费用\n乙方负责按照图纸组织现场的施工作业，并承担安全生产责任\n双方均应遵守国家的规定。",
    "采购部门负责审核供应商资质并且在每个季度结束之后更新名录\n财务部门负责核对发票金额与合同金额并在月底之前完成付款\n法务部门负责保管合同原件。",
    "降低整体的运营成本并且提高华东地区客户的满意度和复购率\n完成新一代支付系统的上线工作以及全部旧系统的下线和归档\n上述事项由办公室负责解释，自发布之日起施行。",
    "物业管理费由乙方承担，标准为每平方米8元，按季度支付，逾期加收\n第五条 违约责任\n乙方逾期付款的，应当支付违约金。",
    "乙方应当提供下列材料，并对其真实性负责，材料不全的不予受理\n（一）营业执照复印件。\n（二）法定代表人身份证明。",
    "物业管理费 按照每平方米8元的标准支付，每季度结算一次 乙方\n停车费 按照每个车位每月600元的标准支付，每月结算一次 乙方\n以上由乙方承担。",
    "年度预算为人民币五百万元，其中设备采购费用为三百万元，合计 2024\n2025 年的预算另行通知。",
    "婚假为十个工作日，需要提前两周向部门负责人提交书面申请和证明\n病假超过三天应当提供医院证明，工资按照百分之八十发放\n事假期间不发放工资。",
    "原告王小明，男，1980年3月5日出生，汉族，住上海市浦东新区世纪大道100号\n被告李四，男，1975年6月8日出生，汉族，无固定职业，住北京市朝阳区。",
    "受访者中有百分之六十二的人表示支持该项政策，百分之二十的人表示反对，\n1 受访者均为城镇居民，农村居民的支持率为百分之四十五。",
    "备用泵与主泵采用相同的安装方式，并且每月至少试运行一次，由厂方负责\n图5 备用泵的额定流量为每小时三十立方米，出水压力为零点六兆帕。",
    "正社員は年間二十日の有給休暇を取得することができ、翌年度への繰越も認められる\nパート社員は賞与の対象外とする。",
    "建设方负责办理施工许可手续，提供施工场地以及水电的接驳点\n施工方应当编制专项施工方案，设置安全警示标志和防护设施。",
    "原债权人应当在三日内通知债务人，说明债权已经转让的事实和日期\n债务人应当向受让方偿还本金和利息，还款账户以通知书为准。",
    "教学楼的门窗和课桌椅损坏的，由后勤处的维修班负责维修\n多媒体教室的投影仪和电脑出现故障，由信息中心负责维修\n学生宿舍的水管和电路出现故障，由物业公司负责维修。",
    "3 设备的大修由厂家的技术人员完成，每两年一次，费用由用户承担\n4 日常保养由操作人员负责，每班进行一次，费用由车间承担。",
  ];

  for (const page of apart) {
    assert.deepEqual(lines(page), page.split("\n"));
  }
  for (const [heading, first, second] of [
    ["（二）严格禁止向未成年人出售烟草制品和电子烟以及含酒精饮料", "经营者应当在店内显著位置设置警示标志，对难以判明年龄的顾客", "应当要求其出示身份证件，拒不出示的不得出售。"],
    ["关于禁止在办公楼内使用大功率电器以及私拉电线的管理规定", "行政部负责统一采购空调和饮水机，各部门应当在每月二十五", "日前提交采购申请，逾期不予受理。"],
  ]) {
    assert.deepEqual(lines([heading, first, second].join("\n")), [heading, first + second]);
  }
  // A line that goes on with a clause number, a figure or a party is no new point.
  for (const page of [
    "依照本法第三十六条的规定解除劳动合同的，用人单位应当按照本法\n第四十七条规定的标准向劳动者支付经济补偿，并且在解除劳动合同时办\n结工作交接手续。",
    "合同终止并且乙方结清全部费用以后，甲方应当在收到乙方书面申请后\n30 日内将押金退还给乙方，不计利息，乙方应当提供收款账户以及押金的\n收据。",
    "乙方应当按照甲方提供的需求说明书完成软件系统的设计开发，甲方应\n当指定专人配合乙方开展需求调研，并在乙方提交阶段性的成果后五个工作\n日内完成确认。",
    // Word lets a mark stand outside the margin.
    "乙方应当在签订本合同时向甲方支付押金人民币五万元，押金\n应当在合同终止后十个工作日内退还给乙方，不计利息。乙方\n拖欠租金或者损坏房屋的，甲方可以从押金中扣除相应的金额，\n剩余的部分退还给乙方，并且向乙方出具扣款的明细。",
  ]) {
    assert.equal(lines(page).length, 1, page);
  }
  // The space behind the number of a clause is no gap between two cells.
  assert.deepEqual(
    lines("第八条 承租人应当在租赁期限届满之后十五日内将房屋内的全部物品搬离，并\n将钥匙交还给出租人，逾期搬离的，应当按照日租金的两倍支付占用费，直至实\n际搬离之日为止。"),
    ["第八条 承租人应当在租赁期限届满之后十五日内将房屋内的全部物品搬离，并将钥匙交还给出租人，逾期搬离的，应当按照日租金的两倍支付占用费，直至实际搬离之日为止。"]
  );
  assert.deepEqual(lines(chinesePage), chinesePage.replace("办\n公", "办公").replace("房屋\n进", "房屋进").replace("日\n内", "日内").split("\n"));
  // Two words of a Latin script keep the space the line break stood for.
  assert.equal(
    lines("本次实验采用公开的数据集进行训练，编码器为预训练的语言模型 BERT\nLarge，学习率设为0.001，其余的参数与原论文保持一致，不再调整。")[0].includes("BERT Large"),
    true
  );
});

// Whether two lines are one sentence is a guess, also for a point of a list that is as long as the lines are wide.
test("a claim does not mix the two lines that a Chinese sentence was joined from", () => {
  const rules = `年休假按照工龄计算，工龄满一年不满十年的员工每年享受五天
婚假为十个工作日，员工应当在领取结婚证后一年内休完
病假需要提供医院证明，病假期间按照基本工资的百分之六十发放
加班费按照基本工资计算，工作日加班按照一点五倍支付，休息日加班
按照两倍支付，加班应当提前经部门负责人批准。`;

  assert.ok(joinWrappedLines(rules).includes("发放加班费"));
  for (const [claim, expected] of [
    ["加班费按照基本工资计算。", true],
    ["病假期间按照基本工资的百分之六十发放。", true],
    ["休息日加班按照两倍支付。", true],
    ["加班费按照基本工资的百分之六十发放。", false],
    ["病假期间按照基本工资的两倍支付。", false],
  ]) {
    assert.equal(isStated(claim, rules), expected, claim);
  }
  // Two lines can meet between two English words.
  assert.equal(
    isStated(
      "函数可以接收 connectors、connectorRegistry 和 connectorExecutors。",
      `${"运行日志用于排查系统问题，日志按天保存，保存期限为三十天，到期自动删除。\n".repeat(7)}创建默认登记表的函数在启动时执行一次，可以显式接收 connectors、\nconnectorRegistry 和 connectorExecutors，再和内置的能力合并到同一个登记表\n中，由管理员维护。`
    ),
    true
  );
});

test("a claim does not mix two points of a Chinese list that is narrower than the page", () => {
  const intro = "本手册由总经理办公会讨论通过，自发布之日起施行，适用于公司的全体员工以及长期驻场的外包人员。各部门负责人应当组织员工学习，并且在日常工作中检查执行的情况，发现问题的，应当及时向办公室反映，由办公室汇总以后提出修改意见，报总经理批准。员工对本手册有疑问的，可以向办公室咨询，办公室应当在五个工作日内给予书面答复，并且把常见的问题整理成册，供全体员工随时查阅，内容有变化的应当及时更新，每年年底统一归档保存。员工离职的，应当把领取的手册交还办公室。";
  const page = (...points) => [...intro.match(/.{1,38}/gu), "具体的安排如下", ...points].join("\n");

  for (const [text, right, wrong] of [
    [
      page(
        "实习生由所在部门的主管进行评价，实习结束时提交一份实习报告",
        "劳务派遣人员由用工部门进行评价，评价结果每半年反馈给派遣公司",
        "试用期员工由部门指定的导师进行带教，每月提交一份书面的工作总结",
        "正式员工由部门经理进行考核，每季度提交一份述职报告并参加答辩。"
      ),
      ["试用期员工由部门指定的导师进行带教。", "正式员工由部门经理进行考核。"],
      ["试用期员工由部门经理进行考核。", "试用期员工每季度提交一份述职报告并参加答辩。"],
    ],
    [
      page(
        "购买特价机票的旅客不享受免费托运额度，托运行李须按照重量付费",
        "持有学生证的旅客在寒暑假期间可以额外免费托运一件行李",
        "乘坐国内航班的旅客可以免费托运一件行李，重量限额为二十公斤",
        "国际航班的旅客可以免费托运两件行李，每件重量限额为三十二公斤。"
      ),
      ["国际航班的旅客可以免费托运两件行李。"],
      ["国内航班的旅客可以免费托运两件行李。"],
    ],
    [
      page(
        "一期工程已经完成主体施工。装修方案由设计部负责修改",
        "二期工程正在办理规划许可。征地工作由外联部负责推进",
        "配套道路计划年底前通车。绿化工程由市政公司负责施工",
        "地下车库已经通过消防验收。车位销售由营销部负责组织"
      ),
      ["绿化工程由市政公司负责施工。"],
      ["市政公司负责施工地下车库。"],
    ],
  ]) {
    right.forEach((claim) => assert.equal(isStated(claim, text), true, claim));
    wrong.forEach((claim) => assert.equal(isStated(claim, text), false, claim));
  }
});

test("a Chinese sentence on one line is no joined one, also where it repeats the words around a joint", () => {
  const page = `质保期内设备出现故障并且影响甲方正常使用的，乙方应当在
收到甲方书面通知后二十四小时内派技术人员到达现场进行维修，
因此发生的交通、住宿费用由乙方承担。
乙方应当在收到甲方书面通知后三日内更换不合格的设备。`;

  assert.ok(joinWrappedLines(page).includes("应当在收到甲方书面通知后二十四小时"));
  assert.equal(isStated("收到甲方书面通知后三日内，乙方应当更换不合格的设备。", page), true);
  assert.equal(isStated("收到甲方书面通知后三十日内，乙方应当更换不合格的设备。", page), false);
});

// Chrome writes 方, 用 and 长 into a PDF as the radicals ⽅ (U+2F45), ⽤ (U+2F64) and ⻓ (U+2ED3).
test("a claim is supported by a PDF that stores characters as radicals", () => {
  const page = "⼄⽅应当在每⽉5⽇前⽀付租⾦。最⻓租期为⼗年。";

  assert.equal(isStated("乙方应当在每月5日前支付租金。", page), true);
  assert.equal(isStated("最长租期为十年。", page), true);
  assert.equal(isStated("甲方应当在每月5日前支付租金。", page), false);
  assert.equal(isStated("最短租期为十年。", page), false);
  // NFKC alone would write 戶 and 靑.
  assert.equal(isStated("用户应当在三十日内支付费用。", "⽤⼾应当在三⼗⽇内⽀付费⽤。"), true);
  assert.equal(isStated("青年员工每年享受5天年假。", "⾭年员⼯每年享受5天年假。"), true);
});

// A sentence quoted as it stands from the evidence must pass the lexical
// check: the claim side and the evidence side read the same words the same
// way. The cited chunk holds another sentence too, so the claim is checked
// against the sentence (and its clauses), never as a whole-field match. Each
// test pairs the quoted form with a control that changes the fact, so the
// symmetry never widens what a paraphrase can claim.
const quotedSentenceCitation = (sentence) => [
  {
    docId: "doc-1",
    fileName: "paper.pdf",
    pageNumber: 3,
    excerpt: `The paper reports the following. ${sentence}`,
  },
];

const checkQuotedSentence = (answerText, sentence) =>
  evaluateClaimSupport({ answerText, citations: quotedSentenceCitation(sentence) });

test("claim check symmetry: a word with digits inside it is one term on both sides", () => {
  const sentence = "The decoder follows seq2seq training as described in BIBREF20 with word2vec inputs.";
  const supported = checkQuotedSentence(`${sentence} [Source 1]`, sentence);

  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));

  const otherReference = checkQuotedSentence(
    "The decoder follows seq2seq training as described in BIBREF21 with word2vec inputs. [Source 1]",
    sentence
  );

  assert.equal(otherReference.unsupportedClaimCount, 1);
  assert.deepEqual(otherReference.claims[0].missingAnchors, ["term:bibref21"]);
});

// A claim in a script the tokenizer did not read (it knew ASCII and
// U+4E00-U+9FFF only) had no terms, so any claim citing a source passed.
test("claim check reads Cyrillic: a fabricated Russian claim is refused, a quoted one kept", () => {
  const sentence = "Любая сторона может расторгнуть договор с письменным уведомлением за 30 дней.";

  assert.equal(checkQuotedSentence(`${sentence} [Source 1]`, sentence).unsupportedClaimCount, 0);
  assert.equal(
    checkQuotedSentence("Только генеральный директор может расторгнуть договор. [Source 1]", sentence)
      .unsupportedClaimCount,
    1
  );

  // A number inside a word of another script is one term on both sides too.
  for (const quoted of [
    "직원은 연간 15일의 유급 휴가를 받는다.",
    "Le locataire paie le loyer avant le 5ème jour du mois.",
  ]) {
    const result = checkQuotedSentence(`${quoted} [Source 1]`, quoted);

    assert.equal(result.unsupportedClaimCount, 0, JSON.stringify(result.claims));
  }
});

test("claim check symmetry: a connective the evidence clause split consumes is no claim term", () => {
  const sentence = "The largest knowledge bases are often incomplete.";
  const supported = checkQuotedSentence(
    "However, the largest knowledge bases are often incomplete. [Source 1]",
    sentence
  );

  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));

  const otherFact = checkQuotedSentence(
    "However, the smallest knowledge bases are often incomplete. [Source 1]",
    sentence
  );

  assert.equal(otherFact.unsupportedClaimCount, 1);
});

test("claim check symmetry: additive detail reads its words as the evidence does", () => {
  const sentence = "The scores are computed with the help of hand-written references.";
  const supported = checkQuotedSentence(`${sentence} [Source 1]`, sentence);

  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));

  const otherDetail = checkQuotedSentence(
    "The scores are computed with the help of hand-written summaries. [Source 1]",
    sentence
  );

  assert.equal(otherDetail.unsupportedClaimCount, 1);
});

test("claim check symmetry: a clause quoted as it stands is never refused for an ambiguity its evidence shares", () => {
  const sentence =
    "We introduce the Taskmaster-1 dataset which includes 13,215 task-based dialogs comprising six domains.";
  const supported = checkQuotedSentence(`${sentence} [Source 1]`, sentence);

  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));

  const otherCount = checkQuotedSentence(
    "We introduce the Taskmaster-1 dataset which includes 13,215 task-based dialogs comprising seven domains. [Source 1]",
    sentence
  );

  assert.equal(otherCount.unsupportedClaimCount, 1);
  assert.ok(otherCount.claims[0].missingAnchors.includes("7"), JSON.stringify(otherCount.claims));

  const enumeration =
    "Experimental results reveal that (1) near human-like dialogue policies can be induced, (2) generalisation to unseen data is a difficult problem, and (3) training an ensemble of agents is essential for improved performance.";
  const enumerated = checkQuotedSentence(`${enumeration} [Source 1]`, enumeration);

  assert.equal(enumerated.unsupportedClaimCount, 0, JSON.stringify(enumerated.claims));
});

test("claim check symmetry: a sentence quoted in part is checked against the whole sentence", () => {
  const sentence =
    "First, the records have many medical terminologies, so only annotators with medical backgrounds are qualified to label them, and labelling is slow.";
  const supported = checkQuotedSentence(
    "The records have many medical terminologies, so only annotators with medical backgrounds are qualified to label them. [Source 1]",
    sentence
  );

  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));

  const reworded = checkQuotedSentence(
    "The records have many medical terminologies, so only annotators with legal backgrounds are qualified to label them. [Source 1]",
    sentence
  );

  assert.equal(reworded.unsupportedClaimCount, 1);
});

test("claim check symmetry: a sentence copied whole holds in every part it is cut into", () => {
  const sentence =
    "The supplier is liable, but only for damage that it caused itself, and it is not liable for loss of profit.";
  const supported = checkQuotedSentence(`${sentence} [Source 1]`, sentence);

  assert.equal(supported.claims.length, 2);
  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));
  // Cut at a semicolon, on both sides: only in a comparison, whose quotes are
  // cut there. The words that open the list can say the opposite.
  const listed = `This agreement does not mean that: the fee covers support; ${sentence.replace(".", "; and")}`;
  const checkPart = (comparisonAnalysisSummary) =>
    evaluateClaimSupport({
      answerText: `${sentence.slice(0, -1)} [Source 1];`,
      citations: quotedSentenceCitation(listed),
      comparisonAnalysisSummary,
    }).unsupportedClaimCount;

  assert.equal(checkPart({}), 0);
  assert.equal(checkPart(null), 1);

  for (const other of [
    sentence.replace("it caused itself", "the buyer caused"),
    "The supplier is liable for loss of profit.",
    "The supplier is liable, but only for damage that it caused itself.",
  ]) {
    assert.ok(checkQuotedSentence(`${other} [Source 1]`, sentence).unsupportedClaimCount > 0, other);
  }

  // Copied, but not from the source it names.
  const citations = [
    ...quotedSentenceCitation(sentence),
    { docId: "doc-2", fileName: "other.pdf", excerpt: "The supplier delivers the goods within 10 days." },
  ];

  assert.ok(evaluateClaimSupport({ answerText: `${sentence} [Source 2]`, citations }).unsupportedClaimCount > 0);
});

test("claim check symmetry: the period of an abbreviation ends no sentence of the evidence", () => {
  const sentence = "The goods are listed in Annex No. 1 and the prices in Annex No. 2.";
  const supported = checkQuotedSentence(`${sentence} [Source 1]`, sentence);

  assert.equal(supported.unsupportedClaimCount, 0, JSON.stringify(supported.claims));

  const exchanged = "The goods are listed in Annex No. 2 and the prices in Annex No. 1.";

  assert.equal(checkQuotedSentence(`${exchanged} [Source 1]`, sentence).unsupportedClaimCount, 1);
});

test("claim check symmetry: a copied sentence holds whatever it names or relates", () => {
  const cite = (sentence) => [
    { rank: 1, docId: "a", fileName: "policy-2025.pdf", excerpt: `The fee is 300 euros.\n${sentence}\nCalls are not answered on Sundays.` },
    { rank: 2, docId: "b", fileName: "policy-2026.pdf", excerpt: "The fee is 500 euros." },
  ];
  const refused = (answerText, sentence) =>
    evaluateClaimSupport({ answerText, citations: cite(sentence) }).unsupportedClaimCount;

  for (const sentence of [
    "All contracts above 10,000 euros must be signed by the finance director.",
    "Each policy is reviewed by both parties once a year.",
    "The next review takes place in 2026.",
    "Deadline: 30 June 2026",
    "- The supplier is liable for damage that it caused, but not for loss of profit.",
    "The office is open from 8 a.m. to 6 p.m.",
  ]) {
    const quote = sentence.replace(/^- /, "");

    assert.equal(refused(`- ${quote} [Source 1]`, sentence), 0, sentence);
    assert.ok(refused(`- ${quote} [Source 2]`, sentence) > 0, sentence);
  }

  // The words before the copy say whose sentence it is.
  const sentence = "The buyer pays each invoice within 30 days.";

  assert.equal(refused(`policy-2025 states ${sentence} [Source 1]`, sentence), 0);
  assert.equal(refused(`policy-2026 states ${sentence} [Source 1]`, sentence), 1);
  // "p.m." ends this sentence, and a check that reads on takes the next one with it.
  const hours = "The office is open from 8 a.m. to 6 p.m.";

  assert.equal(refused(`${hours} [Source 1]`, `${hours} It is not open on Sundays.`), 0);
  // Not the words of two sentences as one.
  assert.equal(
    refused("The night shift has 2 breaks and ends at 2 p.m. [Source 1]", "The day shift ends at 2 p.m. The night shift has 2 breaks."),
    1
  );
});

// Chinese prose puts no space after 。！？. A split that waited for whitespace
// read a multi-sentence Chinese answer as one claim and a multi-sentence chunk
// as one bag of characters: a right sentence failed on its neighbour's number,
// and a claim mixing two sentences passed.
const checkChinese = (text, ...excerpts) =>
  evaluateDocumentEvidence({
    docIds: ["doc-1"],
    ragResult: {
      ok: true,
      value: {
        text,
        citations: excerpts.map((excerpt, index) => ({
          rank: index + 1,
          docId: "doc-1",
          fileName: "handbook.pdf",
          excerpt,
        })),
      },
    },
  });

const chineseVerdicts = (text, ...excerpts) =>
  checkChinese(text, ...excerpts).claimSupport.claims.map((claim) => claim.supported);

const claimTexts = (text, inheritSourceLabels = true) =>
  splitAnswerStructure(text, [], { inheritSourceLabels }).claims.map((claim) => [
    claim.text,
    claim.sourceRanks,
  ]);

const LEAVE_CHUNK = "年假为 15 天。病假为 10 天。";

test("Chinese evidence sentences end at 。！？ without a following space", () => {
  for (const chunk of [
    LEAVE_CHUNK,
    "年假为 15 天！病假为 10 天！",
    "年假是多少？年假为 15 天。病假为 10 天。",
    // A closing quote belongs to the sentence it closes.
    "“年假为 15 天。”病假为 10 天。",
  ]) {
    assert.deepEqual(chineseVerdicts("年假为 15 天 [来源 1]。", chunk), [true], chunk);
  }

  // A wrong number and the neighbour's number are still refused.
  assert.deepEqual(chineseVerdicts("年假为 20 天 [来源 1]。", LEAVE_CHUNK), [false]);
  assert.deepEqual(chineseVerdicts("年假为 10 天 [来源 1]。", LEAVE_CHUNK), [false]);
});

test("a Chinese claim that mixes two evidence sentences is refused", () => {
  const parties = "甲方负责运输。乙方负责保险。";

  assert.deepEqual(chineseVerdicts("甲方负责保险 [来源 1]。", parties), [false]);
  assert.deepEqual(chineseVerdicts("乙方负责保险 [来源 1]。", parties), [true]);
  assert.deepEqual(
    chineseVerdicts("员工不可以远程办公 [来源 1]。", "员工可以远程办公。实习生不可以加班。"),
    [false]
  );
});

test("Chinese answer sentences are separate claims without a following space", () => {
  assert.deepEqual(
    chineseVerdicts("年假为 15 天 [来源 1]。病假为 10 天 [来源 1]。", LEAVE_CHUNK),
    [true, true]
  );
  // One wrong sentence no longer takes the right one with it.
  assert.deepEqual(
    chineseVerdicts("年假为 15 天 [来源 1]。病假为 20 天 [来源 1]。", LEAVE_CHUNK),
    [true, false]
  );
  assert.deepEqual(
    chineseVerdicts("年假为 10 天 [来源 1]。病假为 15 天 [来源 1]。", LEAVE_CHUNK),
    [false, false]
  );

  // A decimal point and a version stay whole; a run of terminators is one end.
  assert.deepEqual(claimTexts("费率为 3.5%。版本为 v1.2 [来源 1]。"), [
    ["费率为 3.5%", [1]],
    ["版本为 v1.2", [1]],
  ]);
  assert.deepEqual(claimTexts("真的吗？！病假为 10 天 [来源 1]。"), [
    ["真的吗", [1]],
    ["病假为 10 天", [1]],
  ]);
});

test("closing quotes and emphasis stay with the Chinese sentence they close, with its source label", () => {
  assert.deepEqual(claimTexts("合同写明：“通知期为 30 天。”[来源 1]试用期为 3 个月 [来源 2]。"), [
    ["合同写明：“通知期为 30 天。”", [1]],
    ["试用期为 3 个月", [2]],
  ]);
  // Markdown emphasis closes a sentence before a space and opens the next before a word.
  assert.deepEqual(claimTexts("**通知期为 30 天。** 试用期为 3 个月 [来源 1]。"), [
    ["**通知期为 30 天。**", [1]],
    ["试用期为 3 个月", [1]],
  ]);
  assert.deepEqual(claimTexts("通知期为 30 天。**注意**：试用期为 3 个月 [来源 1]。"), [
    ["通知期为 30 天", [1]],
    ["**注意**：试用期为 3 个月", [1]],
  ]);
  assert.deepEqual(
    chineseVerdicts(
      "“通知期为 30 天。”[来源 1]试用期为 3 个月 [来源 2]。",
      "通知期为 30 天。",
      "试用期为 3 个月。"
    ),
    [true, true]
  );
});

// Split after the closer, "一节规定最多结转 5 天" was a claim of its own and
// matched the other section's sentence, itself cut off from its subject.
test("a quote or a title that holds ？ or ！ does not end the Chinese sentence around it", () => {
  const sections =
    "“病假可以结转吗？”一节规定最多结转 5 天。“年假可以结转吗？”一节规定不得结转。";
  const notice =
    "合同写明“通知期为 30 天。”，适用于甲方。合同写明“通知期为 60 天。”，适用于乙方。";

  for (const [wrong, right, chunk] of [
    [
      "“年假可以结转吗？”一节规定最多结转 5 天 [来源 1]。",
      "“年假可以结转吗？”一节规定不得结转 [来源 1]。",
      sections,
    ],
    [
      "《为什么要睡觉？》认为久坐有害 [来源 1]。",
      "《为什么要睡觉？》认为睡眠不足有害 [来源 1]。",
      "《为什么要睡觉？》认为睡眠不足有害。《为什么要运动？》认为久坐有害。",
    ],
    [
      "公告写着“禁止吸烟！”的区域是大门 [来源 1]。",
      "公告写着“禁止吸烟！”的区域是仓库 [来源 1]。",
      "公告写着“禁止吸烟！”的区域是仓库。公告写着“禁止停车！”的区域是大门。",
    ],
    // The same where the quote does end a sentence: an answer stays with its question.
    [
      "经理问：“能报销吗？”财务回答可以 [来源 1]。",
      "经理问：“能报销吗？”财务回答不能 [来源 1]。",
      "经理问：“能报销吗？”财务回答不能。经理问：“能请假吗？”财务回答可以。",
    ],
    // No sentence starts with a comma, whatever closes before it.
    [
      "合同写明“通知期为 30 天。”，适用于乙方 [来源 1]。",
      "合同写明“通知期为 30 天。”，适用于甲方 [来源 1]。",
      notice,
    ],
  ]) {
    assert.deepEqual(chineseVerdicts(wrong, chunk), [false], wrong);
    assert.deepEqual(chineseVerdicts(right, chunk), [true], right);
  }

  // A source label or a space after the closer changes nothing, in the answer or in the chunk.
  for (const [text, chunk, supported] of [
    ["“年假可以结转吗？”[来源 1]一节规定最多结转 5 天。", sections, false],
    ["“年假可以结转吗？” 一节规定不得结转 [来源 1]。", sections, true],
    ["“年假可以结转吗？”一节规定不得结转 [来源 1]。", sections.replaceAll("”", "” "), true],
    ["合同写明“通知期为 30 天。”[来源 1]，适用于乙方。", notice, false],
  ]) {
    assert.deepEqual(chineseVerdicts(text, chunk), [supported], text);
  }
});

test("a Chinese verdict before a supported fact passes the document check", () => {
  const check = checkChinese("是的。通知期为 12 天 [来源 1]。", "通知期为 12 天。试用期为 3 个月。");

  assert.equal(check.passed, true);
  assert.deepEqual(
    check.claimSupport.claims.map((claim) => [claim.text, claim.supported]),
    [
      ["是的", false],
      ["通知期为 12 天", true],
    ]
  );
  assert.equal(
    checkChinese("是的。通知期为 30 天 [来源 1]。", "通知期为 12 天。试用期为 3 个月。").passed,
    false
  );
});

test("Latin sentence ends and the separators after a Chinese one split as before", () => {
  assert.deepEqual(
    claimTexts("The rate is 3.5% under rule No. 12 of v1.2.3 in the U.S. market [Source 1]."),
    [["The rate is 3.5% under rule No. 12 of v1.2.3 in the U.S. market", [1]]]
  );
  assert.deepEqual(claimTexts("The rate is 3.5%. The U.S. office follows rule No. 12 [Source 1]."), [
    ["The rate is 3.5%", [1]],
    ["The U.S. office follows rule No. 12", [1]],
  ]);

  // The Chinese sentence end can match nothing, so it is tried last: a
  // connective or semicolon right after 。 is still consumed.
  assert.deepEqual(splitModalityClauses("甲方负责运输。然而乙方负责保险。"), [
    "甲方负责运输。",
    "乙方负责保险。",
  ]);
  assert.deepEqual(
    claimTexts("甲方负责运输。；乙方负责保险。").map(([text]) => text),
    ["甲方负责运输", "乙方负责保险"]
  );

  // A label written after closing emphasis or after a run of terminators
  // is still that sentence's own label.
  for (const [text, claimText] of [
    ["**通知期为 30 天。** [来源 1]", "**通知期为 30 天。**"],
    ["通知期为 30 天！！[来源 1]", "通知期为 30 天"],
  ]) {
    assert.deepEqual(claimTexts(text, false), [[claimText, [1]]], text);
  }
});

test("a long run of closing quotes after 。 is split in linear time", () => {
  const text = `通知期为 30 天。${"”".repeat(120_000)}`;
  const startedAt = performance.now();

  splitAnswerStructure(text);
  splitModalityClauses(text);
  buildCitationSupportSentences([{ excerpt: text }]);

  const durationMs = performance.now() - startedAt;

  assert.ok(durationMs < 1_000, `split took ${durationMs.toFixed(1)}ms`);
});

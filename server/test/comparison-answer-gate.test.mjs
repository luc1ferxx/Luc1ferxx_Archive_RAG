import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { configureRagDataDirectory, getRagDataDirectory } from "../rag/storage.js";
import {
  prepareComparisonSourceBundle,
  writeComparisonAnswer,
} from "../rag/answer-writer.js";
import { buildComparisonAnalysisSummary } from "../rag/comparison-analysis-summary.js";
import { analyzeComparison } from "../rag/comparison-engine.js";
import { alignComparisonEvidence } from "../rag/evidence-aligner.js";
import { evaluateClaimSupport } from "../rag/agent-self-check.js";
import { attachRetrievedEvidence } from "../rag/citations.js";
import { resetClaimJudgeCache } from "../rag/self-check/claim-judge.js";

const QUERY = "Compare the remote work policy.";
const originalDataDirectory = getRagDataDirectory();
const originalNearDuplicateGuard = process.env.RAG_NEAR_DUPLICATE_GUARD_ENABLED;
let tempRoot = null;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "comparison-answer-gate-"));
  configureRagDataDirectory(path.join(tempRoot, "rag-data"));
  delete process.env.RAG_NEAR_DUPLICATE_GUARD_ENABLED;
});

afterEach(async () => {
  resetOpenAIProvider();
  configureRagDataDirectory(originalDataDirectory);

  if (originalNearDuplicateGuard === undefined) {
    delete process.env.RAG_NEAR_DUPLICATE_GUARD_ENABLED;
  } else {
    process.env.RAG_NEAR_DUPLICATE_GUARD_ENABLED = originalNearDuplicateGuard;
  }

  await rm(tempRoot, { recursive: true, force: true });
});

const buildComparison = (pagesByDoc) => {
  const documents = pagesByDoc.map(({ docId, fileName }) => ({ docId, fileName }));
  const alignment = alignComparisonEvidence({
    query: QUERY,
    documents,
    perDocumentResults: new Map(
      pagesByDoc.map(({ docId, fileName, pageContent }) => [
        docId,
        [
          {
            document: {
              id: `${docId}:0`,
              pageContent,
              metadata: { docId, fileName, pageNumber: 1, chunkIndex: 0 },
            },
            score: 0.99,
          },
        ],
      ])
    ),
  });

  return {
    analysis: analyzeComparison({ alignment }),
    bundle: prepareComparisonSourceBundle({ alignment }),
  };
};

const NUMERIC_CONFLICT = [
  {
    docId: "alpha",
    fileName: "handbook-alpha.pdf",
    pageContent: "Employees may work remotely 2 days per week with manager approval.",
  },
  {
    docId: "gamma",
    fileName: "handbook-gamma.pdf",
    pageContent: "Employees may work remotely 3 days per week with manager approval.",
  },
];

const writeWithModelAnswer = async ({ analysis, bundle }, modelAnswer) => {
  configureOpenAIProvider({
    embedTexts: async (texts) => texts.map(() => [1]),
    embedQuery: async () => [1],
    completeText: async () => modelAnswer,
  });

  return writeComparisonAnswer({
    query: QUERY,
    resolvedQuery: QUERY,
    bundle,
    analysis,
  });
};

const buildDifferenceAnswer = (heading, { alphaDays = 2 } = {}) =>
  [
    heading,
    `- handbook-alpha states employees may work remotely ${alphaDays} days per week with manager approval. [Source 1]`,
    "- handbook-gamma states employees may work remotely 3 days per week with manager approval. [Source 2]",
  ].join("\n");

// A reject reason is written to the trace, so it may carry codes and counts
// only: never the question, the answer or the evidence.
const assertCodesAndCountsOnly = (reason) => {
  assert.ok(reason && typeof reason === "object");

  for (const [key, value] of Object.entries(reason)) {
    if (key === "code" || key === "fallback") {
      assert.match(value, /^[a-z_]+$/, `${key} is a code`);
    } else {
      assert.equal(Number.isInteger(value), true, `${key} is a count`);
    }
  }

  assert.doesNotMatch(JSON.stringify(reason), /remote|employees|manager|alpha|gamma/i);
};

for (const heading of ["## Differences", "**Differences**", "差异："]) {
  test(`comparison gate accepts a ${JSON.stringify(heading)} section and claim-checks it`, async () => {
    const comparison = buildComparison(NUMERIC_CONFLICT);

    assert.equal(comparison.analysis.shouldShortCircuitNoMaterialDifference, false);

    const accepted = await writeWithModelAnswer(comparison, buildDifferenceAnswer(heading));

    assert.equal(accepted.text, buildDifferenceAnswer(heading));
    assert.equal(accepted.abstained, undefined);
    assert.equal(accepted.trace?.modelRejectReason, undefined);

    // The same heading with a number the evidence does not state is still
    // claim-checked: the model answer is replaced and the reason recorded.
    const wrong = await writeWithModelAnswer(
      comparison,
      buildDifferenceAnswer(heading, { alphaDays: 4 })
    );

    assert.doesNotMatch(wrong.text, /\b4 days\b/);
    assert.equal(wrong.trace?.modelRejectReason.code, "unsupported_claims");
    assert.ok(wrong.trace?.modelRejectReason.unsupportedClaimCount >= 1);
    assert.equal(wrong.trace?.modelRejectReason.differenceClaimCount, 2);
    assert.equal(wrong.trace?.modelRejectReason.fallback, "grounded_template");
    assertCodesAndCountsOnly(wrong.trace?.modelRejectReason);
    assert.match(wrong.text, /2 days per week/);
    assert.match(wrong.text, /3 days per week/);
  });
}

test("comparison gate records why an answer without a differences section was replaced", async () => {
  const response = await writeWithModelAnswer(
    buildComparison(NUMERIC_CONFLICT),
    [
      "Summary:",
      "- handbook-alpha states employees may work remotely 2 days per week with manager approval. [Source 1]",
    ].join("\n")
  );

  assert.deepEqual(response.trace?.modelRejectReason, {
    code: "no_differences_section",
    fallback: "grounded_template",
  });
  assert.match(response.text, /^Differences:$/m);
});

test("comparison gate records an empty model answer and an abstaining fallback", async () => {
  const response = await writeWithModelAnswer(
    buildComparison([
      { docId: "alpha", fileName: "handbook-alpha.pdf", pageContent: "Remote Work Policy" },
      { docId: "gamma", fileName: "handbook-gamma.pdf", pageContent: "Travel Policy" },
    ]),
    ""
  );

  assert.equal(response.abstained, true);
  assert.deepEqual(response.trace?.modelRejectReason, {
    code: "empty_answer",
    fallback: "abstained",
  });
});

test("comparison gate requires the differences section to bind every document", async () => {
  const comparison = buildComparison([
    ...NUMERIC_CONFLICT,
    {
      docId: "beta",
      fileName: "handbook-beta.pdf",
      pageContent: "Employees may work remotely 2 days per week with manager approval.",
    },
  ]);
  const betaRank = comparison.bundle.citations.find(
    (citation) => citation.docId === "beta"
  ).rank;
  const gammaRank = comparison.bundle.citations.find(
    (citation) => citation.docId === "gamma"
  ).rank;
  const alphaRank = comparison.bundle.citations.find(
    (citation) => citation.docId === "alpha"
  ).rank;
  // Every claim is supported, but the section never names handbook-beta.
  const response = await writeWithModelAnswer(
    comparison,
    [
      "## Differences",
      `- handbook-alpha states employees may work remotely 2 days per week with manager approval. [Source ${alphaRank}]`,
      `- handbook-gamma states employees may work remotely 3 days per week with manager approval. [Source ${gammaRank}]`,
    ].join("\n")
  );

  assert.notEqual(betaRank, undefined);
  assert.equal(
    response.trace?.modelRejectReason.code,
    "differences_not_bound_to_every_document"
  );
  assert.equal(response.trace?.modelRejectReason.unsupportedClaimCount, 0);
  assert.equal(response.trace?.modelRejectReason.documentCount, 3);
  assert.equal(response.trace?.modelRejectReason.coveredDocumentCount, 2);
  assertCodesAndCountsOnly(response.trace?.modelRejectReason);
});

const SOFT_WRAPPED_CONFLICT = [
  {
    docId: "alpha",
    fileName: "handbook-alpha.pdf",
    pageContent: [
      "Remote Work Policy",
      "Employees may work remotely 2 days per week",
      "with written approval from their",
      "direct manager.",
      "Eligibility:",
      "- Full-time staff only.",
    ].join("\n"),
  },
  {
    docId: "gamma",
    fileName: "handbook-gamma.pdf",
    pageContent: [
      "Remote Work Policy",
      "Employees may work remotely 3 days per week",
      "with written approval from their",
      "direct manager.",
      "Eligibility:",
      "- Full-time staff only.",
    ].join("\n"),
  },
];

test("comparison fallback quotes whole sentences from a soft-wrapped PDF paragraph", async () => {
  const comparison = buildComparison(SOFT_WRAPPED_CONFLICT);
  const response = await writeWithModelAnswer(comparison, "Summary:\n- Not structured.");
  const quote = (docId, days) =>
    `Employees may work remotely ${days} days per week with written approval from their direct manager. [Source ${docId === "alpha" ? 1 : 2}]`;

  assert.equal(response.trace?.modelRejectReason.code, "no_differences_section");
  // Every quoted sentence is whole, and the heading keeps its own line.
  assert.equal(
    response.text,
    [
      "Summary:",
      "- The cited evidence is worded the same except for the passages below, which may change its meaning. [Source 1] [Source 2]",
      "Per document:",
      "handbook-alpha.pdf:",
      "- Remote Work Policy [Source 1]",
      `- ${quote("alpha", 2)}`,
      "handbook-gamma.pdf:",
      "- Remote Work Policy [Source 2]",
      `- ${quote("gamma", 3)}`,
      "Differences:",
      `- handbook-alpha states ${quote("alpha", 2)}`,
      `- handbook-gamma states ${quote("gamma", 3)}`,
      "Gaps or uncertainty:",
    ].join("\n")
  );
  assert.equal(response.trace?.modelRejectReason.fallback, "grounded_template");

  // The rebuilt answer passes the same claim check the gate applies.
  const claimSupport = evaluateClaimSupport({
    answerText: response.text,
    citations: attachRetrievedEvidence({
      citations: comparison.bundle.citations,
      retrievedContexts: comparison.bundle.retrievedContexts,
    }),
    comparisonAnalysisSummary: buildComparisonAnalysisSummary(comparison.analysis),
  });

  assert.equal(claimSupport.unsupportedClaimCount, 0);
});

test("comparison fallback quotes one sentence of a Chinese paragraph, not all of it", async () => {
  const buildPage = (docId, days) => ({
    docId,
    fileName: `handbook-${docId}.pdf`,
    pageContent: `员工经经理批准每周可以远程工作 ${days} 天。付款期限为 45 天。违约金为 5%。`,
  });
  const response = await writeWithModelAnswer(
    buildComparison([buildPage("alpha", 2), buildPage("gamma", 3)]),
    "Summary:\n- Not structured."
  );

  assert.equal(response.trace?.modelRejectReason.fallback, "grounded_template");
  assert.deepEqual(response.text.match(/^- .*$/gm).slice(1), [
    "- 员工经经理批准每周可以远程工作 2 天。 [Source 1]",
    "- 员工经经理批准每周可以远程工作 3 天。 [Source 2]",
    "- handbook-alpha states 员工经经理批准每周可以远程工作 2 天。 [Source 1]",
    "- handbook-gamma states 员工经经理批准每周可以远程工作 3 天。 [Source 2]",
  ]);
});

test("no-material-difference fallback rejoins soft wraps and drops bare headings", async () => {
  const sameText = SOFT_WRAPPED_CONFLICT[0].pageContent;
  const comparison = buildComparison([
    { docId: "alpha", fileName: "handbook-alpha.pdf", pageContent: sameText },
    { docId: "beta", fileName: "handbook-beta.pdf", pageContent: sameText },
  ]);

  assert.equal(comparison.analysis.shouldShortCircuitNoMaterialDifference, true);

  const response = await writeWithModelAnswer(comparison, "unused");
  const bulletLines = response.text
    .split("\n")
    .filter((line) => line.startsWith("- "));

  assert.equal(response.trace?.modelRejectReason, undefined);
  assert.ok(
    bulletLines.some((line) =>
      line.startsWith(
        "- Employees may work remotely 2 days per week with written approval from their direct manager."
      )
    )
  );
  // The list item stays its own sentence and is never merged into the label.
  assert.ok(bulletLines.some((line) => line.startsWith("- - Full-time staff only.") || line.startsWith("- Full-time staff only.")));

  for (const line of bulletLines) {
    assert.doesNotMatch(line, /^- (?:Remote Work Policy|Eligibility:?|with written|direct manager)\b/, line);
  }
});

// A table row read out of a PDF ("Notice Period 30 Days") is Title Case with
// no predicate, like a heading, but its number is the fact being compared.
test("comparison fallback keeps a Title Case evidence line that states a number", async () => {
  const response = await writeWithModelAnswer(
    buildComparison([
      { docId: "alpha", fileName: "vendor-alpha.pdf", pageContent: "Notice Period 30 Days" },
      { docId: "gamma", fileName: "vendor-gamma.pdf", pageContent: "Notice Period 60 Days" },
    ]),
    "Summary:\n- Not structured."
  );

  assert.equal(response.abstained, undefined);
  assert.equal(response.trace?.modelRejectReason.fallback, "grounded_template");
  assert.match(response.text, /vendor-alpha states Notice Period 30 Days \[Source \d+\]/);
  assert.match(response.text, /vendor-gamma states Notice Period 60 Days \[Source \d+\]/);
});

// joinWrappedLines joins any line that starts in lowercase onto a previous line
// without final punctuation, a heading included. The fallback must not glue a
// heading onto the sentence under it, nor drop that sentence with the heading.
// The heading is quoted as a line of its own: it says what the sentence is about.
for (const heading of ["Notice Period", "## Notice Period"]) {
  test(`comparison fallback keeps the ${JSON.stringify(heading)} heading off the sentence under it`, async () => {
    const response = await writeWithModelAnswer(
      buildComparison([
        {
          docId: "alpha",
          fileName: "vendor-alpha.pdf",
          pageContent: `${heading}\nthe supplier must give 30 days written notice.`,
        },
        {
          docId: "gamma",
          fileName: "vendor-gamma.pdf",
          pageContent: `${heading}\nthe supplier must give 60 days written notice.`,
        },
      ]),
      "Summary:\n- Not structured."
    );

    assert.equal(response.abstained, undefined);
    assert.equal(response.trace?.modelRejectReason.fallback, "grounded_template");
    assert.match(
      response.text,
      /vendor-alpha states the supplier must give 30 days written notice\. \[Source \d+\]/
    );
    assert.match(
      response.text,
      /vendor-gamma states the supplier must give 60 days written notice\. \[Source \d+\]/
    );
    assert.deepEqual(response.text.match(/^.*Notice Period.*$/gm), [
      "- Notice Period [Source 1]",
      "- Notice Period [Source 2]",
    ]);
  });
}

// Two papers, each about its own system: no sentence of one stands in the other.
const OWN_TEXTS = [
  { docId: "alpha", fileName: "alpha.pdf", pageContent: "The language model inserts a calculator call where the result lowers its loss." },
  { docId: "gamma", fileName: "gamma.pdf", pageContent: "Between two reasoning steps the agent searches Wikipedia for a page." },
];

// `isTrue` reads "(cites Source 1): <claim>".
const writeJudged = async (modelAnswer, isTrue) => {
  resetClaimJudgeCache();
  configureOpenAIProvider({
    completeText: async (prompt) => {
      const claims = [...String(prompt).matchAll(/^Claim (\d+) (.*)$/gm)];

      return claims.length > 0
        ? JSON.stringify({ verdicts: claims.map(([, claim, text]) => ({ claim: Number(claim), supported: isTrue(text) })) })
        : modelAnswer;
    },
  });

  return writeComparisonAnswer({ query: QUERY, resolvedQuery: QUERY, ...buildComparison(OWN_TEXTS) });
};

test("a comparison that fails as a whole keeps the whole sentences the judge confirms, below their document", async () => {
  const modelAnswer = [
    "Summary:",
    "- Both systems use a tool. [Source 1, Source 2]",
    "Differences:",
    "- The first system places calls to a calculator by itself and keeps the useful ones [Source 1: alpha.pdf].",
    "- The other system looks things up in an encyclopedia while it reasons. (Source 2)",
    "Gaps or uncertainty:",
    "- Neither excerpt says how much it costs. [Source 1, Source 2]",
  ].join("\n");
  const write = (isTrue) => writeJudged(modelAnswer, isTrue);

  const { text, trace } = await write((claim) => !/Both|Neither/.test(claim));

  assert.equal(
    text,
    [
      "Per document:",
      "alpha.pdf:",
      "- The first system places calls to a calculator by itself and keeps the useful ones. [Source 1]",
      "gamma.pdf:",
      "- The other system looks things up in an encyclopedia while it reasons. [Source 2]",
    ].join("\n")
  );
  assert.equal(trace.modelRejectReason.fallback, "confirmed_statements");
  assertCodesAndCountsOnly(trace.modelRejectReason);

  assert.equal((await write((claim) => /Both/.test(claim))).text, "Summary:\n- Both systems use a tool. [Source 1] [Source 2]");

  // One document alone is no comparison.
  for (const isTrue of [(claim) => /first system/.test(claim), () => false]) {
    assert.equal((await write(isTrue)).abstained, true);
  }
});

test("a statement without a source, or with the wrong one, is read against the source it seems to come from", async () => {
  const own = [
    "- The language model decides by its loss where a calculator call helps. [Source 1]",
    "- The agent looks for a page of Wikipedia between two steps. [Source 2]",
  ];
  const kept = (alpha, gamma) => ["Per document:", "alpha.pdf:", ...alpha, "gamma.pdf:", ...gamma].join("\n");
  const write = async (lines, isTrue) => (await writeJudged(["Differences:", ...lines].join("\n"), isTrue)).text;
  const isTrue = (claim) => /^\(cites Source 1\): .*calculator|^\(cites Source 2\): .*(?:Wikipedia|searches|agent.pdf|None|Source)/.test(claim);

  assert.equal(
    await write(
      [
        own[0].replace("Source 1", "Source 2"),
        own[1].replace(" [Source 2]", ""),
        // No statements, but a judge can take them for true.
        "- **What the agent searches:**",
        "- ### Agent searches between steps",
        "- Document the-agent.pdf",
        "- Source 2 [Source 2]",
        "- None identified. [Source 2]",
      ],
      isTrue
    ),
    kept([own[0]], [own[1]])
  );

  // What is refused with a source of each document is not asked again with one of them, however it is worded.
  for (const several of ["Both systems search between two steps.", "The documents say that the agent searches.", "两者都让 agent 搜索 Wikipedia。"]) {
    assert.equal(
      await write([...own, `- ${several} [Source 1] [Source 2]`], (claim) => isTrue(claim) || /^\(cites Source 2\): .*(?:Both|The documents|两者)/.test(claim)),
      kept([own[0]], [own[1]]),
      several
    );
  }

  // Nor taken for true because its words are those of the source: here the condition is gone.
  assert.equal(await write([...own, "- The language model inserts a calculator call. [Source 1]"], (claim) => isTrue(claim) && !/inserts/.test(claim)), kept([own[0]], [own[1]]));

  // One sentence said of each document, and a short one with its source.
  const same = "- It works without a person";
  assert.equal(
    await write([`${same}. [Source 1]`, "- It is free. [Source 1]", `${same}. [Source 2]`], () => true),
    kept([`${same}. [Source 1]`, "- It is free. [Source 1]"], [`${same}. [Source 2]`])
  );
});

test("texts of their own keep the order of the search, not the page with the most numbers", () => {
  const document = (docId, texts) => [
    docId,
    texts.map((pageContent, index) => ({
      document: { id: `${docId}:${index}`, metadata: { chunkIndex: index * 5, docId, fileName: `${docId}.pdf`, pageNumber: index + 1 }, pageContent },
      score: 0.9 - index / 10,
    })),
  ];
  const alignment = alignComparisonEvidence({
    documents: [{ docId: "a", fileName: "a.pdf" }, { docId: "b", fileName: "b.pdf" }],
    perDocumentResults: new Map([
      document("a", ["The model calls a tool.", "A call is kept when it helps.", "Tools have limits.", "[1] 2019. 2:14. [2] 2020. 3:15. [3] 2021. 4:16."]),
      document("b", ["The agent acts.", "It reasons first.", "It can fail.", "It asks a person."]),
    ]),
    query: QUERY,
  });
  const pagesOfA = (options) =>
    prepareComparisonSourceBundle({ alignment, ...options }).citations.filter(({ docId }) => docId === "a").map(({ pageNumber }) => pageNumber);

  assert.deepEqual(pagesOfA({ inSearchOrder: true }).slice(0, 3).sort(), [1, 2, 3]);
  // Versions of one text differ in a number.
  assert.ok(pagesOfA({}).includes(4));
});

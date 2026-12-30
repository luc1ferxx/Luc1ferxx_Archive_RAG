import assert from "node:assert/strict";
import test from "node:test";

import { finalizeAgentAnswer } from "../rag/agent-finalizer.js";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";

test("grounded answer finalization preserves the legacy agent contract", () => {
  const input = {
    answerText: [
      "Remote work requires manager approval. [Source 1]",
      "A satellite stipend is provided. [Source 1]",
    ].join("\n"),
    citations: [
      {
        rank: 1,
        docId: "policy",
        excerpt: "Remote work requires manager approval.",
      },
    ],
  };

  const grounded = finalizeGroundedAnswer(input);

  assert.equal(grounded.changed, true);
  assert.equal(grounded.abstained, false);
  assert.equal(
    grounded.text,
    "Remote work requires manager approval. [Source 1]"
  );
  assert.deepEqual(finalizeAgentAnswer(input), grounded);
});

// The claim the source does not hold makes the finalizer write the others again.
test("a rewritten sentence ends with the full stop of its own language", () => {
  const { text } = finalizeGroundedAnswer({
    answerText: [
      "- 解约通知期为 30 天 [来源 1]",
      "- 违约金为 5% [来源 1]",
      "- Payment is due in 45 days [Source 1]",
      "- 合同由双方在巴黎签署 [来源 1]",
    ].join("\n"),
    citations: [
      {
        rank: 1,
        docId: "contract",
        excerpt: "解约通知期为 30 天。违约金为 5%。Payment is due in 45 days.",
      },
    ],
  });

  assert.equal(
    text,
    [
      "解约通知期为 30 天。 [Source 1]",
      "违约金为 5%。 [Source 1]",
      "Payment is due in 45 days. [Source 1]",
    ].join("\n")
  );
});

test("a document's name stays above the claims that are kept, and goes with the ones that are not", () => {
  const { text } = finalizeGroundedAnswer({
    answerText: [
      "Per document:",
      "alpha.pdf:",
      "- The fee is waived. [Source 1]",
      "- Payment is due in 45 days. [Source 1]",
      "gamma.pdf:",
      "- Payment is due in 30 days. [Source 2]",
      "delta.pdf:",
      "- The fee is waived. [Source 3]",
      "Gaps or uncertainty:",
    ].join("\n"),
    citations: [
      { rank: 1, docId: "alpha", fileName: "alpha.pdf", excerpt: "Payment is due in 45 days." },
      { rank: 2, docId: "gamma", fileName: "gamma.pdf", excerpt: "Payment is due in 30 days." },
      { rank: 3, docId: "delta", fileName: "delta.pdf", excerpt: "Payment is due in 60 days." },
    ],
  });

  assert.equal(
    text,
    [
      "Per document",
      "alpha.pdf:",
      "Payment is due in 45 days. [Source 1]",
      "gamma.pdf:",
      "Payment is due in 30 days. [Source 2]",
    ].join("\n")
  );
});

test("a document's name is not printed above a claim about another document", () => {
  const { text } = finalizeGroundedAnswer({
    answerText: [
      "These contracts have a penalty:",
      "- alpha.pdf",
      "- gamma.pdf",
      "The penalty is 5% of the price. [Source 1]",
      "gamma.pdf:",
      "- The fee is waived. [Source 2]",
      "Payment is due in 45 days. [Source 1]",
    ].join("\n"),
    citations: [
      { rank: 1, docId: "alpha", fileName: "alpha.pdf", excerpt: "The penalty is 5% of the price. Payment is due in 45 days." },
      { rank: 2, docId: "gamma", fileName: "gamma.pdf", excerpt: "Payment is due in 30 days." },
    ],
  });

  assert.equal(text, "The penalty is 5% of the price. [Source 1]\nPayment is due in 45 days. [Source 1]");
});

test("a sentence checked in two parts is written whole when both hold, else only the part that does", () => {
  const sentence = "The supplier must deliver in 5 days, and the buyer must pay in 30 days.";
  const citations = [{ rank: 1, docId: "alpha", fileName: "alpha.pdf", excerpt: sentence }];
  const write = (answer) => finalizeGroundedAnswer({ answerText: `${answer} [Source 1]\nThe goods are blue. [Source 1]`, citations }).text;

  assert.equal(write(sentence), `${sentence} [Source 1]`);
  assert.equal(write(sentence.replace("30", "90")), "The supplier must deliver in 5 days. [Source 1]");
});

test("an answer of headings and document names alone states nothing", () => {
  const finalized = finalizeGroundedAnswer({
    answerText: "Summary:\nPer document:\nalpha.pdf:\nDifferences:",
    citations: [{ rank: 1, docId: "alpha", fileName: "alpha.pdf", excerpt: "Payment is due in 45 days." }],
  });

  assert.equal(finalized.abstained, true);
});

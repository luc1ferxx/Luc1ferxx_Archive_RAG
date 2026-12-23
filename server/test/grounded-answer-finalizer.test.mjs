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

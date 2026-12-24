import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { evaluateClaimSupport } from "../rag/agent-self-check.js";
import { writeComparisonAnswer } from "../rag/answer-writer.js";
import { chunkDocument } from "../rag/chunker.js";
import { attachRetrievedEvidence } from "../rag/citations.js";
import { selectComparisonSources } from "../rag/comparison-sources.js";
import { alignComparisonEvidence } from "../rag/evidence-aligner.js";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { buildEvidenceRequirements } from "../rag/query-decomposer.js";
import { configureRagDataDirectory, getRagDataDirectory } from "../rag/storage.js";

const NO_DIFFERENCE = /No evidence-backed material differences were found/;
const originalDataDirectory = getRagDataDirectory();
let tempRoot = null;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "comparison-same-text-"));
  configureRagDataDirectory(path.join(tempRoot, "rag-data"));
});

afterEach(() => resetOpenAIProvider());

after(async () => {
  configureRagDataDirectory(originalDataDirectory);
  await rm(tempRoot, { recursive: true, force: true });
});

// The steps of a comparison after retrieval, with a model whose answer never
// passes. texts: { docId: text | [text of page 1, ...] }.
const compare = async (texts, { query = "Compare the two contracts.", retrieved = 3 } = {}) => {
  const perDocumentResults = new Map();
  const documents = Object.entries(texts).map(([docId, text]) => {
    const fileName = `contract-${docId}.pdf`;
    const chunks = chunkDocument({
      docId,
      fileName,
      pages: [text].flat().map((page, index) => ({ pageNumber: index + 1, text: page })),
    });

    perDocumentResults.set(
      docId,
      chunks.slice(0, retrieved).map((document, index) => ({ document, score: 0.9 - index * 0.01 }))
    );
    return { docId, fileName, chunkCount: chunks.length };
  });
  const { analysis, bundle, summary } = selectComparisonSources({
    documents,
    query,
    requirements: buildEvidenceRequirements({ query, mode: "compare" }),
    retrievalAlignment: alignComparisonEvidence({ query, documents, perDocumentResults }),
  });
  let modelCalls = 0;

  configureOpenAIProvider({
    completeText: async () => {
      modelCalls += 1;
      return "Summary:\n- Not structured.";
    },
  });

  const response = await writeComparisonAnswer({ query, resolvedQuery: query, bundle, analysis });

  return {
    evidenceCitations: attachRetrievedEvidence({
      citations: response.citations,
      retrievedContexts: bundle.retrievedContexts,
    }),
    modelCalls,
    response,
    summary,
  };
};

// Every line of the answer passes the claim check against the full excerpts,
// so the finalizer has nothing to remove.
const assertEveryLineSupported = ({ evidenceCitations, response, summary }) => {
  const finalized = finalizeGroundedAnswer({
    answerText: response.text,
    citations: response.citations,
    evidenceCitations,
    comparisonAnalysisSummary: summary,
  });

  assert.equal(finalized.claimSupport.checked, true);
  assert.deepEqual(finalized.removedClaims, []);
  assert.equal(finalized.text, response.text);
};

const enContract = (clauses) =>
  `This agreement starts on the date of the last signature.\nThe total price is 1,200,000 euros without value added tax.\n${clauses}\nNotices are given in writing to the address of the other party.\nEach party keeps one signed copy of this agreement.`;
const zhContract = (clauses) =>
  `本合同自双方签字盖章之日起生效。\n合同总价为 1,200,000 元，含增值税。\n${clauses}\n双方协商不成的，向合同签订地人民法院起诉。\n本合同一式两份，双方各执一份。`;

// Every pair was once answered with "no material differences".
const NOT_THE_SAME = {
  "figures exchanged between two sentences": [
    enContract,
    "If the buyer pays late, it owes a penalty. The penalty is 5% of the price. If the supplier delivers late, it owes a penalty. The penalty is 10% of the price.",
    "If the buyer pays late, it owes a penalty. The penalty is 10% of the price. If the supplier delivers late, it owes a penalty. The penalty is 5% of the price.",
  ],
  "parties exchanged": [zhContract, "甲方承担 30%，乙方承担 70%。", "乙方承担 30%，甲方承担 70%。"],
  "who owes whom": [
    zhContract,
    "甲方应当向乙方支付合同金额 5% 的违约金。",
    "乙方应当向甲方支付合同金额 5% 的违约金。",
  ],
  "figures in words": [zhContract, "违约金为合同金额的百分之五十。", "违约金为合同金额的百分之十五。"],
  "Party A or Party B": [enContract, "Party A shall bear all transport costs.", "Party B shall bear all transport costs."],
  "by or to": [enContract, "The deposit is payable by the supplier.", "The deposit is payable to the supplier."],
  "another currency": [enContract, "The monthly fee is 500 €.", "The monthly fee is 500 £."],
  "with or without not": [
    enContract,
    "The supplier is not liable if the buyer has not inspected the goods.",
    "The supplier is not liable if the buyer has inspected the goods.",
  ],
  "may and must not exchanged": [zhContract, "乙方可以分批交货，不得转包。", "乙方不得分批交货，可以转包。"],
  "only": [
    enContract,
    "Only the buyer may terminate this agreement with at least 30 days notice.",
    "The buyer may terminate this agreement with at least 30 days notice.",
  ],
  "one sentence more": [
    enContract,
    "The buyer may terminate the agreement. The buyer may terminate the agreement if the supplier is in breach.",
    "The buyer may terminate the agreement if the supplier is in breach.",
  ],
  "headings exchanged": [
    enContract,
    "Buyer Obligations\nArrange the insurance of the goods.\nSupplier Obligations\nArrange the transport of the goods.",
    "Supplier Obligations\nArrange the insurance of the goods.\nBuyer Obligations\nArrange the transport of the goods.",
  ],
  "a table cell": [enContract, "Governing Law\nEngland", "Governing Law\nFrance"],
  "clauses of one sentence": [
    zhContract,
    "甲方负责办理保险；提供场地；乙方负责运输货物；安装设备。",
    "甲方负责办理保险；安装设备；乙方负责运输货物；提供场地。",
  ],
  "annex numbers exchanged": [
    enContract,
    "The duties of the buyer are listed in Annex No. 1. The duties of the supplier are listed in Annex No. 2.",
    "The duties of the buyer are listed in Annex No. 2. The duties of the supplier are listed in Annex No. 1.",
  ],
  "clause 7.1 or 7.10": [
    enContract,
    "The buyer may terminate this agreement for the reasons in clause 7.1 only.",
    "The buyer may terminate this agreement for the reasons in clause 7.10 only.",
  ],
  "a decimal comma": [enContract, "Der Verzugszins beträgt 2,5 % pro Jahr.", "Der Verzugszins beträgt 25 % pro Jahr."],
  "a condition that moved to the other duty": [
    enContract,
    "Before 1 May, the buyer must ask the supplier to deliver.",
    "The buyer must ask the supplier to deliver before 1 May.",
  ],
};

for (const [name, [contract, left, right]] of Object.entries(NOT_THE_SAME)) {
  test(`contracts that are not worded the same are quoted, not called the same: ${name}`, async () => {
    const result = await compare({ alpha: contract(left), gamma: contract(right) });
    const quoted = (docId) => {
      const answer = result.response.text;
      const from = answer.indexOf(`contract-${docId}.pdf:`);

      assert.notEqual(from, -1, answer);
      return answer
        .slice(from)
        .split(/\n(?:contract-\w+\.pdf|Differences|Gaps or uncertainty):/)[0]
        .replace(/ ?\[Source \d+\]|^- /gm, "")
        .replace(/\s+/g, "");
    };
    // The sentence or line of each side that the other side does not have, or
    // all of them when only their order is another.
    const pieces = (text) => text.split(/\n|(?<=[。；])|(?<=[.](?<!No\.)) /);
    const only = (one, other) => {
      const missing = pieces(one).filter((piece) => !pieces(other).includes(piece));
      return missing.length > 0 ? missing : pieces(one).slice(1, 2);
    };

    assert.equal(result.modelCalls, 1);
    assert.doesNotMatch(result.response.text, NO_DIFFERENCE);
    for (const [docId, own, other] of [["alpha", left, right], ["gamma", right, left]]) {
      for (const piece of only(own, other)) {
        assert.ok(quoted(docId).includes(piece.replace(/\s+/g, "")), `${docId}: ${piece}\n${result.response.text}`);
      }
    }
    assertEveryLineSupported(result);
  });
}

const EN_CLAUSES =
  "Penalties\nIf the buyer pays late, it owes the supplier a penalty. The penalty is 5% of the price for each week of delay. If the supplier delivers late, it owes the buyer a penalty. The penalty is 10% of the price for each week of delay.";
const ZH_CLAUSES =
  "第七条 违约责任\n甲方逾期付款的，应当向乙方支付违约金。违约金为合同总价的 5%。\n乙方逾期交货的，应当向甲方支付违约金。违约金为合同总价的 10%。";
const pagesBefore = (text, needle) => [text.slice(0, text.indexOf(needle)), text.slice(text.indexOf(needle))];

for (const [name, left, right] of [
  ["line breaks", enContract(EN_CLAUSES), enContract(EN_CLAUSES).replace(/ (?=the supplier a|for each week|owes the buyer)/g, "\n")],
  ["line breaks inside a Chinese word and number", zhContract(ZH_CLAUSES), zhContract(ZH_CLAUSES).replace("应当向乙方", "应当向\n乙方").replace(" 10%", "\n10%")],
  ["page breaks", pagesBefore(enContract(EN_CLAUSES), "If the supplier"), pagesBefore(enContract(EN_CLAUSES), "Notices")],
  ["page breaks in Chinese", pagesBefore(zhContract(ZH_CLAUSES), "乙方逾期"), pagesBefore(zhContract(ZH_CLAUSES), "双方协商")],
  [".0 at the end of a figure", enContract("The interest is 5.0% per year."), enContract("The interest is 5% per year.")],
]) {
  test(`one text is the same text with other ${name}`, async () => {
    const result = await compare({ alpha: left, gamma: right }, { retrieved: 99 });

    assert.equal(result.modelCalls, 0);
    assert.match(result.response.text, NO_DIFFERENCE);
    assertEveryLineSupported(result);
  });
}

test("a sentence that only starts with its other half is the same, and the answer shows both", async () => {
  const result = await compare({
    alpha: enContract("With written approval, staff may travel by plane."),
    gamma: enContract("Staff may travel by plane with written approval."),
  });

  assert.equal(result.modelCalls, 0);
  assert.match(result.response.text, NO_DIFFERENCE);
  assert.match(result.response.text, /- With written approval, staff may travel by plane\. \[Source 1\]/);
  assert.match(result.response.text, /- Staff may travel by plane with written approval\. \[Source 2\]/);
  assertEveryLineSupported(result);
});

test("the passages that are not the same are quoted with what they are about, under their document", async () => {
  const contract = (late, delivery) =>
    `Purchase Agreement\nThe goods are listed in the annex.\nIf the buyer pays late, it owes a penalty. The penalty is ${late}% of the price. If the supplier delivers late, it owes a penalty. The penalty is ${delivery}% of the price.\nThe parties sign two copies.`;
  const result = await compare({ alpha: contract(5, 10), gamma: contract(10, 5) });
  const passages = (rank, late, delivery) => [
    `- Purchase Agreement [Source ${rank}]`,
    "- …",
    `- If the buyer pays late, it owes a penalty. [Source ${rank}]`,
    `- The penalty is ${late}% of the price. [Source ${rank}]`,
    `- If the supplier delivers late, it owes a penalty. [Source ${rank}]`,
    `- The penalty is ${delivery}% of the price. [Source ${rank}]`,
  ];

  assert.equal(
    result.response.text.split("\nDifferences:")[0],
    [
      "Summary:",
      "- The cited evidence has the same sentences in another order, which may change its meaning. [Source 1] [Source 2]",
      "Per document:",
      "contract-alpha.pdf:",
      ...passages(1, 5, 10),
      "contract-gamma.pdf:",
      ...passages(2, 10, 5),
    ].join("\n")
  );
  assertEveryLineSupported(result);
});

test("a long list is quoted with its first line and one source label for every item", async () => {
  const contract = (days) =>
    enContract(
      `The supplier shall:\n(a) pack the goods;\n(b) insure the goods;\n(c) load the goods;\n(d) label the goods;\n(e) store the goods;\n(f) deliver the goods within ${days} days; and\n(g) train the staff of the buyer.`
    );
  const result = await compare({ alpha: contract(10), gamma: contract(15) });
  const [, alpha] = result.response.text.split("contract-alpha.pdf:\n");

  assert.match(
    alpha,
    /- The supplier shall: (\[Source \d\])\n- …\n- \(b\) insure the goods \1;\n- \(c\) load the goods \1;\n- \(d\) label the goods \1;\n- \(e\) store the goods \1;\n- \(f\) deliver the goods within 10 days \1;\n- and \(g\) train the staff of the buyer\. \1\n/
  );
  assertEveryLineSupported(result);
});

// Three excerpts; only the last one holds the figure.
const longContract = (figure) => {
  const notes = (topic) =>
    Array.from(
      { length: 9 },
      (_, index) => `The parties keep a written record number ${index + 1} of the ${topic} on the site of the buyer.`
    ).join(" ");

  return `Notice Period\nThe notice period is 30 days for both parties. ${notes("notices")}\nPenalty For Late Delivery\nThe penalty for late delivery is owed from the first day of the delay. ${notes("deliveries")}\nAmount Of The Penalty\nThe penalty for late delivery is ${figure}% of the price for each week. ${notes("payments")}`;
};
const TWO_ITEMS = "Compare the notice period and the penalty for late delivery.";

test("a difference that only the third excerpt holds becomes a source", async () => {
  const differs = await compare({ alpha: longContract(5), gamma: longContract(10) }, { query: TWO_ITEMS });

  assert.equal(differs.modelCalls, 1);
  assert.match(differs.response.text, /The penalty for late delivery is 5% of the price for each week\. \[Source \d\]/);
  assert.match(differs.response.text, /The penalty for late delivery is 10% of the price for each week\. \[Source \d\]/);
  assertEveryLineSupported(differs);

  const same = await compare({ alpha: longContract(5), gamma: longContract(5) }, { query: TWO_ITEMS });

  assert.equal(same.modelCalls, 0);
  assert.match(same.response.text, NO_DIFFERENCE);
});

test("more documents than sources to show the difference with are not called the same", async () => {
  const ids = ["alpha", "gamma", "delta", "kappa", "omega", "sigma", "theta", "zeta"];
  const contracts = (first, others) =>
    Object.fromEntries(ids.map((docId, index) => [docId, longContract(index === 0 ? first : others)]));
  const differs = await compare(contracts(5, 10));

  assert.equal(differs.modelCalls, 0);
  assert.equal(differs.response.abstained, true);
  assert.match(differs.response.text, /are not all the same, but the ones that differ exceed the comparison source limit/);
  assert.equal(differs.summary.shouldShortCircuitNoMaterialDifference, false);

  const same = await compare(contracts(5, 5));

  assert.match(same.response.text, NO_DIFFERENCE);
});

test("the server's sentence above the passages holds only while the documents are not shown to be the same", async () => {
  const { evidenceCitations, response, summary } = await compare({
    alpha: enContract("Party A shall bear all transport costs."),
    gamma: enContract("Party B shall bear all transport costs."),
  });
  const check = (comparisonAnalysisSummary, answerText = response.text) =>
    evaluateClaimSupport({ answerText, citations: evidenceCitations, comparisonAnalysisSummary }).unsupportedClaimCount;

  assert.equal(check(summary), 0);
  assert.equal(check({ ...summary, shouldShortCircuitNoMaterialDifference: true }), 1);
  assert.equal(check(null), 1);
  // One of the two documents is not cited.
  assert.equal(check(summary, response.text.replace("its meaning. [Source 1] [Source 2]", "its meaning. [Source 1]")), 1);
});

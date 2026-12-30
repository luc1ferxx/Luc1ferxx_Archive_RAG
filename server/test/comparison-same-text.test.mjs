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
// passes. texts: { docId: text | [text of page 1, ...] }. retrieved: how many
// excerpts of each document, or which, or which by docId.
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
      [retrieved[docId] ?? (typeof retrieved === "number" ? [...chunks.keys()].slice(0, retrieved) : retrieved)]
        .flat()
        .flatMap((index) => chunks[index] ?? [])
        .map((document, index) => ({ document, score: 0.9 - index * 0.01 }))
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

const quotedLines = (answer, docId) =>
  (answer.split(`contract-${docId}.pdf:\n`)[1] ?? "")
    .split(/\n(?:contract-\w+\.pdf|Differences|Gaps or uncertainty):/)[0]
    .replace(/ ?\[Source \d+\]|^- /gm, "")
    .split("\n")
    .filter(Boolean);

// A line that is quoted for one document only is not in the other.
const assertNothingOneSided = (answer, texts) => {
  const withoutSpace = (text) => [text].flat().join("").replace(/\s+/g, "");
  const docIds = Object.keys(texts);

  for (const docId of docIds) {
    for (const other of docIds) {
      for (const line of quotedLines(answer, docId).filter((quoted) => !quotedLines(answer, other).includes(quoted))) {
        assert.ok(!withoutSpace(texts[other]).includes(withoutSpace(line)), `only for ${docId}: ${line}\n${answer}`);
      }
    }
  }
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
  "another initial": [enContract, "The guarantee was signed by J. Smith.", "The guarantee was signed by K. Smith."],
  "another company form": [enContract, "Acme Inc. is liable for all damage.", "Acme Ltd. is liable for all damage."],
  "names exchanged": [zhContract, "合同由 J. Smith 签署，由 K. Jones 见证。", "合同由 K. Jones 签署，由 J. Smith 见证。"],
  "an amount after approx.": [enContract, "The deposit is approx. EUR 500.", "The deposit is approx. EUR 300."],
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
    const quoted = (docId) => quotedLines(result.response.text, docId).join("").replace(/\s+/g, "");
    // The sentence or line of each side that the other side does not have, or
    // all of them when only their order is another.
    const pieces = (text) => text.split(/\n|(?<=[。；])|(?<=[.](?<!(?:No|Inc|Ltd|approx| [JK])\.)) /);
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
    assertNothingOneSided(result.response.text, { alpha: contract(left), gamma: contract(right) });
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
  [
    "line breaks after an abbreviation",
    enContract("Acme Inc. is the supplier. The guarantee was signed by J. Smith."),
    enContract("Acme Inc.\nis the supplier. The guarantee was signed by J.\nSmith."),
  ],
  [".0 at the end of a figure", enContract("The interest is 5.0% per year."), enContract("The interest is 5% per year.")],
]) {
  test(`one text is the same text with other ${name}`, async () => {
    const result = await compare({ alpha: left, gamma: right }, { retrieved: 99 });

    assert.equal(result.modelCalls, 0);
    assert.match(result.response.text, NO_DIFFERENCE);
    assertEveryLineSupported(result);
  });
}

test("a sentence with an abbreviation is quoted on one line", async () => {
  const contract = (days) =>
    enContract(`Acme Inc. shall pay J. Smith approx. EUR 500 within ${days} days. No refund is due.`);
  const { response } = await compare({ alpha: contract(10), gamma: contract(15) });

  assert.match(response.text, /^- Acme Inc\. shall pay J\. Smith approx\. EUR 500 within 10 days\. \[Source 1\]$/m);
  assert.match(response.text, /^- Acme Inc\. shall pay J\. Smith approx\. EUR 500 within 15 days\. \[Source 2\]$/m);
});

// Which Chinese lines are one sentence is a guess, and nothing checks a quote.
test("a quote of Chinese lines shows where they meet", async () => {
  const contract = (rate) =>
    `合同签订后七日内，买方支付合同总价百分之三十的预付款给卖方\n全部设备安装调试完毕并通过最终验收后，支付百分之${rate}的验收款\n剩余百分之五作为质保金，质保期满无质量问题后一次性无息付清。`;
  const { response } = await compare({ alpha: contract("二十五"), gamma: contract("三十五") });

  assert.match(response.text, /支付百分之二十五的验收款(?: | \[Source 1\]\n- )剩余百分之五作为质保金/);
  assert.match(response.text, /支付百分之三十五的验收款(?: | \[Source 2\]\n- )剩余百分之五作为质保金/);
});

test("the line that a later excerpt repeats as its heading is not quoted as the beginning of its first sentence", async () => {
  const leaves = "婚假 产假 丧假 年假 事假 探亲假 陪产假 育儿假 哺乳假 调休假 学习假 护理假 公假 工伤假 节育假 隔离假 搬家假 志愿假".split(" ");
  const rules = (years) =>
    [
      "员工请假应当提前三天在OA系统中提交申请，经部门负责人批准以后方可离岗，未经批准离岗的按照旷工处理。",
      ...leaves.map((leave, index) => `${leave}的申请应当附上相应的证明材料，由人力资源部负责审核并且保存${index + years}年，材料不齐全的退回本人补充，补充以后重新计算审批的时间。`),
    ].join("").match(/.{1,34}/gu).join("\n");
  const { evidenceCitations, response } = await compare({ alpha: rules(10), gamma: rules(20) }, { retrieved: [1] });

  const [heading] = evidenceCitations[0].evidenceText.split("\n");

  assert.match(heading, /^员工请假.+方可离$/);
  assert.match(response.text, new RegExp(`^- ${heading} \\[Source 1\\]$`, "m"));
  assert.doesNotMatch(response.text, new RegExp(`${heading}(?! \\[Source)`));
});

test("clauses that end in Inc. or Ltd. are quoted apart, each with its own number", async () => {
  for (const [one, two, three] of [["1.", "2.", "3."], ["(a)", "(b)", "(c)"], ["a.", "b.", "c."], ["A.", "B.", "C."]]) {
    const contract = (seller) =>
      enContract(`${one} The buyer is Acme Inc.\n${two} The seller is ${seller}\n${three} Payment is due in 30 days.`);
    const { response } = await compare({ alpha: contract("Beta Ltd."), gamma: contract("Gamma Ltd.") });

    assert.match(response.text, /^- (?:\S+ )?The seller is Beta Ltd\. \[Source 1\]$/m);
    assert.match(response.text, /^- (?:\S+ )?The seller is Gamma Ltd\. \[Source 2\]$/m);
    assert.doesNotMatch(response.text, /Inc\. (?:2\.|\(b\)|b\.|B\.)/);
    assert.match(response.text, /^- contract-alpha states (?:\S+ )?The seller is Beta Ltd\. \[Source 1\]$/m);
    assert.match(response.text, /^- contract-gamma states (?:\S+ )?The seller is Gamma Ltd\. \[Source 2\]$/m);
  }
});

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

// Made-up words, all different: with many of them, two texts that differ in a
// few sentences are versions of one text.
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const words = (seed, count) =>
  Array.from({ length: count }, (_, index) => seed + LETTERS[Math.floor(index / 26)] + LETTERS[index % 26]).join(" ");
const sentences = Array.from(
  { length: 45 },
  (_, index) => `The ${words(LETTERS[index % 26] + LETTERS[index % 25], 8)} of the Buyer.`
);
const notes = (topic, count = 9) =>
  Array.from(
    { length: count },
    (_, index) => `The parties keep a written record number ${index + 1} of the ${topic} on the site of the buyer.`
  ).join(" ");
// Three excerpts; only the last one holds the figure.
const longContract = (figure) =>
  `Notice Period\nThe notice period is 30 days for both parties. ${notes("notices")}\nPenalty For Late Delivery\nThe penalty for late delivery is owed from the first day of the delay. ${notes("deliveries")}\nAmount Of The Penalty\nThe parties agree on one amount. The penalty for late delivery is ${figure}% of the price for each week. ${notes("payments")}`;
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

  // Also when the documents are no versions of one text.
  const other = (closing) => longContract(5).replace(/Amount Of The Penalty[^]*/, `Final Provisions\n${closing}`);
  const { modelCalls, response } = await compare(
    {
      alpha: other("The courts of Hamburg decide all disputes about this contract, and German law applies to it without any exception."),
      gamma: other("Neither side may transfer its claims to somebody else unless the other one has agreed beforehand by registered letter."),
    },
    { query: TWO_ITEMS }
  );

  assert.equal(modelCalls, 1);
  assert.doesNotMatch(response.text, NO_DIFFERENCE);
});

test("more documents than sources to show the difference with are not called the same", async () => {
  const ids = ["alpha", "gamma", "delta", "kappa", "omega", "sigma", "theta", "zeta"];
  const contracts = (first, others) =>
    Object.fromEntries(ids.map((docId, index) => [docId, longContract(index === 0 ? first : others)]));
  const differs = await compare(contracts(5, 10));

  assert.equal(differs.modelCalls, 0);
  assert.equal(differs.response.abstained, true);
  assert.match(differs.response.text, /are not all the same, but the ones that differ exceed the comparison source limit/);
  // With a source, the finalizer would put its own sentence in place of the advice.
  assert.deepEqual(differs.response.citations, []);
  assert.equal(differs.summary.shouldShortCircuitNoMaterialDifference, false);
  assert.equal(differs.summary.differenceOutsideSources, true);

  const same = await compare(contracts(5, 5));

  assert.match(same.response.text, NO_DIFFERENCE);
  assert.ok(!same.summary.differenceOutsideSources);
});

const WORSE_THAN_COMPLETE = /worded in another way at least in the passages below/;

test("text that the other document has outside its retrieved excerpts is not quoted as if it were missing there", async () => {
  // The longer clause pushes the sentences after it into later excerpts.
  const grown = (condition, rest = notes("deliveries", 20)) =>
    `Fees And Payment\nThe contractor cleans the offices on every working day. The contractor may raise the fee by up to 3%${condition}. ${rest}`;
  const condition =
    ", provided that the buyer of the site has the written record of the deliveries on every working day of the parties";
  const texts = { alpha: grown(""), gamma: grown(condition) };

  for (const retrieved of [1, [0, 2]]) {
    const result = await compare(texts, { retrieved });

    assert.match(result.response.text, /raise the fee by up to 3%\. \[Source 1\]/);
    assert.match(result.response.text, /working day of the parties\. \[Source 2\]/);
    assertNothingOneSided(result.response.text, texts);
    assertEveryLineSupported(result);
  }

  // The excerpt of one of them ends with the changed clause: what comes after it
  // in the other is quoted for neither.
  const closing = (clause) =>
    `Fees And Payment\n${sentences.slice(0, 12).join(" ")} The penalty is ${clause}. ${sentences.slice(12, 20).join(" ")}`;
  const last = { alpha: closing("5% of the price"), gamma: closing(`10% of the price${condition}`) };
  const atTheEnd = await compare(last, { retrieved: 1 });

  assert.deepEqual(quotedLines(atTheEnd.response.text, "alpha").slice(-1), ["The penalty is 5% of the price."]);
  assertNothingOneSided(atTheEnd.response.text, last);

  // Of three documents, two show another clause; the quotes of the third one
  // say that something is missing there.
  const rest = (figure) => `${notes("deliveries", 8)} The penalty is ${figure}% of the price. ${notes("payments", 5)}`;
  const { response } = await compare(
    { alpha: grown("", rest(5)), gamma: grown(condition, rest(5)), delta: grown("", rest(10)) },
    { retrieved: 1 }
  );

  assert.ok(quotedLines(response.text, "alpha").includes("The penalty is 5% of the price."), response.text);
  assert.ok(quotedLines(response.text, "delta").includes("The penalty is 10% of the price."), response.text);
  assert.equal(quotedLines(response.text, "gamma").at(-1), "…", response.text);

  // Without the excerpt that holds the clause there is nothing to quote.
  for (const retrieved of [[1], [1, 2], [2, 3]]) {
    assert.doesNotMatch((await compare(texts, { retrieved })).response.text, /worded/, String(retrieved));
  }
});

test("a clause that one document lacks is quoted with the sentences around it in both", async () => {
  const contract = (clause) =>
    `Price And Payment\nThe buyer pays by bank transfer. ${clause}The supplier may raise its prices once a year. The parties sign two copies.`;
  const discount = "The buyer may deduct 2% of the price when it pays within 10 days. ";
  const around = ["The buyer pays by bank transfer.", "The supplier may raise its prices once a year."];

  for (const [left, right] of [[discount, ""], ["", discount]]) {
    const { response } = await compare({ alpha: contract(left), gamma: contract(right) });
    const [alpha, gamma] = ["alpha", "gamma"].map((docId) => quotedLines(response.text, docId));

    for (const line of around) assert.ok(alpha.includes(line) && gamma.includes(line), response.text);
    assert.equal(alpha.includes(discount.trim()), left !== "", response.text);
    assert.equal(gamma.includes(discount.trim()), right !== "", response.text);
  }
});

test("three versions get the same excerpts as sources, and the answer does not claim to show every change", async () => {
  const texts = { alpha: longContract(5), gamma: longContract(5), delta: longContract(10) };
  // Nine excerpts for eight sources; the one that differs fits the question best.
  const result = await compare(texts, { retrieved: [2, 0, 1] });

  for (const [docId, figure] of [["alpha", 5], ["gamma", 5], ["delta", 10]]) {
    assert.ok(
      quotedLines(result.response.text, docId).includes(`The penalty for late delivery is ${figure}% of the price for each week.`),
      result.response.text
    );
  }
  assert.match(result.response.text, WORSE_THAN_COMPLETE);
  assertNothingOneSided(result.response.text, texts);
  assertEveryLineSupported(result);

  // Without the third version, every excerpt is a source and every change is shown.
  const { alpha, delta } = texts;
  const two = await compare({ alpha, delta }, { retrieved: [2, 0, 1] });

  assert.match(two.response.text, /worded the same except for the passages below/);
});

test("versions are recognized by all their excerpts, not only by those that become a source", async () => {
  const contract = (condition) =>
    `Delivery Terms\nThe goods are ${words("mo", 80)}.\nPayment Terms\nThe price is ${words("ka", 80)}.\nPenalty Terms\nThe parties agree on one amount. The penalty is 5% of the price${condition}. The order is ${words("ru", 80)}.`;
  const { response } = await compare(
    { alpha: contract(""), gamma: contract(""), delta: contract(` if ${words("ze", 60)}`) },
    { retrieved: [2, 0, 1] }
  );

  assert.match(response.text, WORSE_THAN_COMPLETE);
});

test("the first sentence of the answer says so when not every change is shown", async () => {
  const contract = (offset, count) =>
    Array.from({ length: count }, (_, index) =>
      `The price of article ${index + 1} is ${100 + index * 10 + offset} euros. The order number of article ${index + 1} is printed on the box.`
    ).join(" ");
  const few = await compare({ alpha: contract(0, 6), gamma: contract(5, 6) });
  const many = await compare({ alpha: contract(0, 7), gamma: contract(5, 7) });

  assert.match(few.response.text, /worded the same except for the passages below/);
  assert.equal(quotedLines(few.response.text, "gamma").filter((line) => /price of article/.test(line)).length, 6);
  assert.match(many.response.text, WORSE_THAN_COMPLETE);

  // The places in the excerpt that fits the question best come first.
  const pages = (offset, days) => [contract(offset, 7), `Notice Period\nThe period is agreed. The notice period is ${days} days.`];
  const ranked = await compare({ alpha: pages(0, 30), gamma: pages(5, 60) }, { retrieved: [1, 0] });

  assert.ok(quotedLines(ranked.response.text, "gamma").includes("The notice period is 60 days."), ranked.response.text);
});

test("a quote says where text before it was not retrieved", async () => {
  const signed =
    "Every record is signed by the driver who brings the goods and by the member of the staff of the buyer who takes the goods at the gate.";
  const contract = (figure) =>
    `Delivery Records\n${notes("deliveries", 8)} ${signed} The penalty is ${figure}% of the price for each week of the delay. ${notes("payments", 5)}`;
  const { response } = await compare({ alpha: contract(5), gamma: contract(10) }, { retrieved: [1] });

  assert.deepEqual(quotedLines(response.text, "alpha"), [
    "Delivery Records",
    "…",
    signed,
    "The penalty is 5% of the price for each week of the delay.",
  ]);
});

test("a line that a document repeats is not taken for the overlap of two excerpts", async () => {
  const line = "The consultant runs one workshop of six hours with up to twelve members of the staff at the main office of the client in London.";

  for (let before = 0; before < 12; before += 1) {
    const invoice = (count) =>
      [
        "Statement Of Work",
        ...Array.from({ length: before }, (_, index) => `The consultant prepares report ${index + 1} for the steering committee of the client.`),
        ...Array(count).fill(line),
        "The invoice is payable within 30 days.",
      ].join("\n");
    const { response } = await compare({ alpha: invoice(5), gamma: invoice(6) }, { retrieved: 99 });

    assert.doesNotMatch(response.text, NO_DIFFERENCE, String(before));
  }
});

test("a change that cannot be quoted is not hidden behind the same line for both documents", async () => {
  const contract = (reply, days) =>
    `Staff Handbook\nIs smoking allowed on the terrace?\n${reply}\nLeave is requested ${days} days in advance.\nThe handbook is reviewed once a year.`;

  assert.equal((await compare({ alpha: contract("Yes.", 5), gamma: contract("No.", 5) })).response.abstained, true);
  assert.match(
    (await compare({ alpha: contract("Yes.", 5), gamma: contract("No.", 8) })).response.text,
    WORSE_THAN_COMPLETE
  );
  // A line that is another document's file name would read as the start of its quotes.
  const named = await compare({
    alpha: contract("Yes, see the plan.\ncontract-gamma.pdf", 5),
    gamma: contract("Yes, see the plan.\ncontract-gamma.pdf", 8),
  });

  assert.equal(named.response.text.match(/contract-gamma\.pdf/g).length, 1, named.response.text);
  assertEveryLineSupported(named);
});

test("a changed cell or list item is quoted with its row or the line that opens the list", async () => {
  const table = (price) =>
    [["1001", "Desk", 320], ["1002", "Office chair", price], ["1003", "Lamp", 38]]
      .map(([article, item, net]) =>
        `Article: ${article}; Item: ${item}; Colour: grey; Size: 60 cm; Pack: 1 piece; Unit: EUR; Discount: 5%; Net price: ${net}.00 EUR`)
      .join("\n");
  const row = await compare({ alpha: table(171), gamma: table(162) });

  assert.deepEqual(quotedLines(row.response.text, "alpha").slice(0, 2), ["Article: 1002;", "Item: Office chair;"], row.response.text);
  assert.ok(quotedLines(row.response.text, "gamma").includes("Net price: 162.00 EUR"), row.response.text);
  assert.doesNotMatch(row.response.text, /Lamp|Desk/);
  assertEveryLineSupported(row);

  const list = (days) =>
    enContract(
      `The supplier shall not be liable to the buyer for any of the following:\n1. Loss of profit.\n2. Loss of data.\n3. Loss of business.\n4. Loss of interest.\n5. Damage to the packaging.\n6. Delays of up to ${days} days.`
    );
  const item = await compare({ alpha: list(10), gamma: list(20) });

  for (const [docId, days] of [["alpha", 10], ["gamma", 20]]) {
    const lines = quotedLines(item.response.text, docId);

    assert.ok(lines.includes("The supplier shall not be liable to the buyer for any of the following:"), item.response.text);
    assert.ok(lines.includes(`Delays of up to ${days} days.`), item.response.text);
    assert.ok(!lines.some((line) => /^\d+\.$/.test(line)), item.response.text);
  }
  assertEveryLineSupported(item);
});

test("one text in two page layouts is not quoted as two texts when some of its excerpts are missing", async () => {
  const text = longContract(5).replaceAll("the buyer", "the Buyer");
  const layouts = [
    text,
    text.replace(/(.{70}\S*) /g, "$1\n"),
    // A line that starts with a capital letter reads like a new sentence.
    text.replace(/ (?=Buyer)/g, "\n"),
    pagesBefore(text, "The parties keep a written record number 4 of the deliveries"),
    pagesBefore(text, "The penalty for late delivery is owed"),
  ];

  for (const gamma of layouts) {
    for (const retrieved of [1, 2, [0, 2], [1, 2], [2, 3], [1, 3]]) {
      const { response } = await compare({ alpha: text, gamma }, { retrieved });

      assert.doesNotMatch(response.text, /worded/, `${JSON.stringify(retrieved)}\n${response.text}`);
    }
  }

  // The excerpts end at other sentences, and no line is the same.
  const alpha = `Delivery Records\n${sentences.join(" ")}`;
  const gamma = pagesBefore(alpha.replaceAll(" Buyer", "\nBuyer"), sentences[16].replace(" Buyer", "\nBuyer"));

  for (const alphaLast of [2, 3]) {
    for (const gammaLast of [2, 3, 4]) {
      const { response } = await compare({ alpha, gamma }, { retrieved: { alpha: [0, alphaLast], gamma: [0, gammaLast] } });

      assert.doesNotMatch(response.text, /worded/, `${alphaLast} ${gammaLast}\n${response.text}`);
    }
  }
});

test("equal documents are called the same for every number of documents the sources can show", async () => {
  for (const count of [2, 3, 5, 7, 8]) {
    const texts = Object.fromEntries(Array.from({ length: count }, (_, index) => [`doc${index}`, enContract("The fee is 500 euros.")]));
    const { modelCalls, response } = await compare(texts, { query: "Compare the fee and the price and the notices." });

    assert.equal(modelCalls, 0, String(count));
    assert.match(response.text, NO_DIFFERENCE, String(count));

    // The same number of excerpts for each, however many items are asked about.
    const long = await compare(Object.fromEntries(Object.keys(texts).map((docId) => [docId, longContract(5)])), { query: TWO_ITEMS });
    const perDocument = Object.values(Object.groupBy(long.response.citations, ({ docId }) => docId)).map(({ length }) => length);

    assert.match(long.response.text, NO_DIFFERENCE, String(count));
    assert.deepEqual(perDocument, Array(count).fill(Math.min(2, Math.floor(8 / count))));
  }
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

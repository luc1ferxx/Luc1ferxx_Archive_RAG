import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { runFinalAnswerVerification } from "../rag/agent-answer-verification.js";
import { runWithAgentEventSink } from "../rag/agent-event-stream.js";
import { evaluateDocumentEvidenceWithJudge } from "../rag/agent-self-check.js";
import { createAnswerDraftReleaser, runWithAnswerDraftChannel } from "../rag/answer-drafts.js";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { resetClaimJudgeCache } from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport, evaluateWrittenClaims, judgeAnswerClaims } from "../rag/self-check/evaluate.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";
import { readListsOut } from "../rag/self-check/list-reading.js";

// An answer that fails as it is written gets a second check with its lists read
// out (self-check/list-reading.js): the numbers of the items are left out, and
// nothing else. A list with no line above it is then checked like one with
// dashes. The line above a list is said of every item, and whether that holds is
// for the claim judge alone. A list that can be read in two ways is refused as
// before.

const FLAGS = ["RAG_CLAIM_JUDGE", "RAG_CLAIM_SOURCE_INHERITANCE"];
const saved = FLAGS.map((name) => process.env[name]);

before(() => {
  process.env.RAG_CLAIM_JUDGE = "off";
  process.env.RAG_CLAIM_SOURCE_INHERITANCE = "true";
});

afterEach(() => {
  process.env.RAG_CLAIM_JUDGE = "off";
  resetOpenAIProvider();
  resetClaimJudgeCache();
});

after(() => {
  FLAGS.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name];
    else process.env[name] = saved[index];
  });
});

const cite = (rank, fileName, excerpt) => ({ docId: fileName, excerpt, fileName, pageNumber: 1, rank });
const POLICY = [
  cite(
    1,
    "policy.pdf",
    "Either party may terminate this agreement by giving 12 days written notice. The supplier pays 5% of the price for each week of delay. The buyer pays within 45 days after receipt of the invoice. The supplier is liable for delays and defects. The supplier is not liable for loss of profit."
  ),
];
const CONTRACT = [
  cite(
    1,
    "采购合同.pdf",
    "第八条 任何一方可提前30天书面通知对方解除本合同。供应商逾期交货的，每周按合同总价的5%支付违约金。买方应在收到发票后45天内付款。买方承担运费。"
  ),
];
const PAPER = [
  cite(
    1,
    "paper.pdf",
    "We propose BERT, a new model. The baselines used are SVM and Naive Bayes. The office opened in 2019. The office has two floors."
  ),
];
const LEASES = [
  cite(1, "租赁合同.pdf", "租金为每月100元。"),
  cite(2, "采购合同.pdf", "价款为每月200元。"),
];
// Two passages of one document.
const PASSAGES = [
  ...PAPER,
  { ...cite(2, "paper.pdf", "The office opened in 2019. The office has two floors and a garden. The garden is open to visitors."), pageNumber: 2 },
];
const TEAMS = [cite(1, "league.pdf", "The top teams are Lions and Bears. Lions came first.")];
const WARRANTY = [
  cite(
    1,
    "warranty.pdf",
    "Water damage and battery defects are not covered by the warranty. Screen defects are covered by the warranty. The warranty has two exclusions. The warranty lasts 2 years."
  ),
];
const EXPENSES = [
  cite(1, "报销制度.pdf", "差旅费可以报销，须提供发票。培训费可以报销，须经审批。娱乐费不可以报销。礼品费不可以报销。餐费不可以报销。"),
];

const holds = (answerText, citations) => {
  const { checked, claims } = evaluateClaimSupport({ answerText, citations });

  return checked && getBlockingClaims(claims).length === 0;
};
const assertHolds = (citations, answers) => {
  for (const answer of answers) assert.ok(holds(answer, citations), `refused: ${answer}`);
};
const assertRefused = (citations, answers) => {
  for (const answer of answers) assert.ok(!holds(answer, citations), `accepted: ${answer}`);
};

const numberedBy = (mark) => (items) => items.map((item, index) => mark(index) + item).join("\n");
const LAYOUTS = [
  numberedBy(() => "- "),
  numberedBy(() => "• "),
  numberedBy((index) => `${index + 1}. `),
  numberedBy((index) => `${index + 1}) `),
  numberedBy((index) => `(${index + 1}) `),
  numberedBy((index) => `**${index + 1}.** `),
  numberedBy((index) => `${"abc"[index]}. `),
  numberedBy((index) => `${index + 1}、`),
  numberedBy((index) => `（${index + 1}）`),
  numberedBy((index) => `${index + 1}．`),
  numberedBy((index) => `${"一二三"[index]}、`),
  numberedBy((index) => `（${"一二三"[index]}）`),
  numberedBy((index) => "①②③"[index]),
  (items) => items.map((item, index) => `${index + 1}. ${item}`).join("\n\n"),
];
const ON_ONE_LINE = [
  (items) => items.map((item, index) => `${index + 1}. ${item}`).join(" "),
  (items) => items.map((item, index) => `（${index + 1}）${item}`).join("；"),
];
const LISTS = [
  {
    citations: POLICY,
    // The source has no "main terms".
    above: "The main terms are",
    colon: ":",
    right: [
      "Either party may terminate this agreement by giving 12 days written notice. [Source 1]",
      "The supplier pays 5% of the price for each week of delay. [Source 1]",
      "The buyer pays within 45 days after receipt of the invoice. [Source 1]",
    ],
    wrong: [
      "Either party may terminate this agreement by giving 21 days written notice. [Source 1]",
      "The buyer pays 5% of the price for each week of delay. [Source 1]",
      "The supplier is liable for loss of profit. [Source 1]",
    ],
  },
  {
    citations: CONTRACT,
    above: "根据合同，主要条款如下",
    colon: "：",
    right: [
      "任何一方可提前30天书面通知对方解除本合同。[来源 1]",
      "供应商逾期交货的，每周按合同总价的5%支付违约金。[来源 1]",
      "买方应在收到发票后45天内付款。[来源 1]",
    ],
    wrong: [
      "任何一方可提前60天书面通知对方解除本合同。[来源 1]",
      "买方逾期交货的，每周按合同总价的5%支付违约金。[来源 1]",
      "任何一方不可提前30天书面通知对方解除本合同。[来源 1]",
    ],
  },
];
/** The claims of a reading: "line above: item [Source 1]", or "- item [Source 1]" for a list with no such line. */
const read = (answerText, citations = PAPER) =>
  readListsOut({ answerText, citations, shareLabels: true })?.claims.map(({ sourceRanks, text }) =>
    [text, ...sourceRanks.map((rank) => `[Source ${rank}]`)].join(" ")
  ) ?? null;
/** The check with a claim judge that goes by `isSupported`, what the judge was asked in each call, and the text delivered. */
const judgeWith = async (isSupported, text, citations) => {
  const asked = [];

  resetClaimJudgeCache();
  process.env.RAG_CLAIM_JUDGE = "llm";
  configureOpenAIProvider({
    completeText: async (prompt) => {
      const claims = [...prompt.matchAll(/^Claim (\d+) \(.*?\): (?:- )?(.*)$/gm)];

      asked.push(claims.map(([, , claim]) => claim));
      return JSON.stringify({
        verdicts: claims.map(([, index, claim]) => ({ claim: Number(index), reason: "", supported: isSupported(claim) })),
      });
    },
  });

  const { claimSupport, passed } = await evaluateDocumentEvidenceWithJudge({
    docIds: [citations[0].docId],
    maxRequiredDocCoverage: 1,
    ragResult: { ok: true, value: { citations, text } },
  });
  const calls = [...asked];
  const final = finalizeGroundedAnswer({
    answerText: text,
    citations,
    claimSupport: await judgeAnswerClaims({ answerText: text, citations }),
  });

  process.env.RAG_CLAIM_JUDGE = "off";
  return { asked: calls, claimSupport, final, passed };
};
/** Refused by the word check alone. The judge is asked for exactly these statements, once, and has the last word on each. */
const assertJudged = async (citations, answer, statements) => {
  assertRefused(citations, [answer]);

  const { asked, claimSupport, passed } = await judgeWith(() => true, answer, citations);

  assert.deepEqual([passed, asked], [true, [statements]], answer);
  assert.equal(claimSupport.supportedClaimCount, claimSupport.claims.length, answer);
  for (const statement of statements) {
    assert.equal((await judgeWith((claim) => claim !== statement, answer, citations)).passed, false, answer);
  }
};

/** Refused whatever the judge says. */
const assertNeverHolds = async (citations, answers) => {
  assertRefused(citations, answers);
  for (const answer of answers) {
    assert.equal((await judgeWith(() => true, answer, citations)).passed, false, `accepted: ${answer}`);
  }
};

test("the layout of a list does not change what holds", async () => {
  for (const { above, citations, colon, right, wrong } of LISTS) {
    const statements = right.map((item) => `${above}: ${item.replace(/[.。] ?\[.*/, "")}`);

    for (const layOut of [...LAYOUTS, ...ON_ONE_LINE]) {
      assertHolds(citations, [layOut(right)]);
      assertRefused(citations, wrong.map((item) => layOut([right[0], item, right[2]])));
      await assertJudged(citations, `${above}${colon}\n${layOut(right)}`, statements);
    }
    for (const layOut of ON_ONE_LINE) {
      await assertJudged(citations, `${above}${colon}${layOut(right)}`, statements);
    }
  }
});

test("a reading leaves out the numbers of the items and nothing else", () => {
  for (const [answerText, ...claims] of [
    // However little it seems to say.
    ["According to the paper, the three main baselines are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]", "According to the paper, the three main baselines are: SVM [Source 1]", "According to the paper, the three main baselines are: Naive Bayes [Source 1]"],
    ["《论文》主要包括以下两点：\n（一）模型[Source 1]\n（二）数据[Source 1]", "《论文》主要包括以下两点: 模型 [Source 1]", "《论文》主要包括以下两点: 数据 [Source 1]"],
    ["## **Baselines**\n- SVM [Source 1]\n- Naive Bayes [Source 1]", "Baselines: SVM [Source 1]", "Baselines: Naive Bayes [Source 1]"],
    // The whole line above, with the whole item.
    ["We compare two models. They are:\n1. SVM. It is old. [Source 1]\n2. BERT [Source 1]", "We compare two models. They are: SVM. It is old [Source 1]", "We compare two models. They are: BERT [Source 1]"],
    ["They cover:\n1. Screens and hinges are covered. [Source 1]\n2. Batteries [Source 1]", "They cover: Screens and hinges are covered [Source 1]", "They cover: Batteries [Source 1]"],
    ["The models are:\n1. SVM is old [Source 1]. It is fast [Source 2]. It is small.\n2. BERT [Source 1]", "The models are: SVM is old [Source 1]", "The models are: It is fast [Source 2]", "The models are: It is small [Source 2]", "The models are: BERT [Source 1]"],
    // The headings that the check knows are no words of an item, and a verdict is a claim of its own.
    ["**Summary**\n1. SVM [Source 1]\n2. BERT [Source 1]", "- SVM [Source 1]", "- BERT [Source 1]"],
    ["Yes. It is. The baselines are:\n1. SVM [Source 1]\n2. BERT [Source 1]", "Yes", "It is", "The baselines are: SVM [Source 1]", "The baselines are: BERT [Source 1]"],
    // What an item counts in a style of its own, and what stands below the list.
    ["1. The baselines used are: (a) SVM and (b) Naive Bayes. [Source 1]\n2. The office has two floors. [Source 1]\n\nIt opened in 2019. [Source 1]", "- The baselines used are: (a) SVM and (b) Naive Bayes [Source 1]", "- The office has two floors [Source 1]", "It opened in 2019 [Source 1]"],
    ["- The baselines used are: (1) SVM and (2) BERT [Source 1]", "- The baselines used are: (1) SVM and (2) BERT [Source 1]"],
    ["---\n1. SVM [Source 1]\n2. BERT [Source 1]", "- SVM [Source 1]", "- BERT [Source 1]"],
    ["The pairs are:\n\n1. SVM vs. BERT [Source 1]; and\n2. Naive Bayes [Source 1]", "The pairs are: SVM vs. BERT [Source 1]", "The pairs are: Naive Bayes [Source 1]"],
    ["费用包括：\n1. 各项费用的总和[Source 1]\n2. 税费[Source 1]", "费用包括: 各项费用的总和 [Source 1]", "费用包括: 税费 [Source 1]"],
  ]) {
    assert.deepEqual(read(answerText), claims, answerText);
  }
});

test("whether an item belongs below its line is for the claim judge alone", async () => {
  // Both halves of the last statement stand in the source, and the whole is wrong.
  for (const [source, answer, ...statements] of [
    ["Fees are due in March, fines are due in May.", "Due in March:\n- fees [Source 1]\n- fines [Source 1]", "Due in March: fees", "Due in March: fines"],
    ["Water damage is not covered. Screens are covered.", "Not covered:\n1. Water damage [Source 1]\n2. Screens [Source 1]", "Not covered: Water damage", "Not covered: Screens"],
    ["Screens are not covered. Batteries are not covered.", "No, they are not:\n1. Batteries [Source 1]\n2. Screens are covered. [Source 1]", "No, they are not: Batteries", "No, they are not: Screens are covered"],
    ["This contract is made between Alpha and Beta. Alpha provides the training. Beta provides the machines.", "The duties under the contract are:\n1. Alpha provides the training. [Source 1]\n2. Alpha provides the machines. [Source 1]", "The duties under the contract are: Alpha provides the training", "The duties under the contract are: Alpha provides the machines"],
    ["Hinges are covered for one year. Screens are covered for one year. Batteries are covered for two years.", "What is covered:\n1. Hinges are covered for one year. [Source 1]\n2. Screens and batteries are covered for two years. [Source 1]", "What is covered: Hinges are covered for one year", "What is covered: Screens and batteries are covered for two years"],
    ["Screens are covered. \"Batteries are covered\" is false.", "What is covered:\n1. Screens are covered. [Source 1]\n2. Batteries are covered. [Source 1]", "What is covered: Screens are covered", "What is covered: Batteries are covered"],
    ["In practice the buyer takes a discount and pays within 60 days. The contract gives 45 days to pay.", "According to the contract, the buyer\n1. takes a discount [Source 1]\n2. pays within 60 days [Source 1]", "According to the contract, the buyer: takes a discount", "According to the contract, the buyer: pays within 60 days"],
    ["电池不在保修范围内。屏幕在保修范围内。", "不在保修范围内：\n- 电池[来源 1]\n- 屏幕在保修范围内[来源 1]", "不在保修范围内: 电池", "不在保修范围内: 屏幕在保修范围内"],
  ]) {
    await assertJudged([cite(1, "guide.pdf", source)], answer, statements);
  }
  await assertJudged(EXPENSES, "不可以报销：（1）娱乐费；（2）礼品费。餐费可以报销。[来源 1]", ["不可以报销: 娱乐费", "不可以报销: 礼品费。餐费可以报销"]);

  // Two lists: each goes with the line right above it.
  await assertJudged(EXPENSES, "可以报销的费用：\n1. 差旅费[来源 1]\n2. 培训费[来源 1]\n不可以报销的费用：\n1. 礼品费[来源 1]\n2. 餐费[来源 1]", [
    "可以报销的费用: 差旅费",
    "可以报销的费用: 培训费",
    "不可以报销的费用: 礼品费",
    "不可以报销的费用: 餐费",
  ]);
});

test("a list whose items go on with a comma is one sentence", async () => {
  for (const list of ["(1) SVM and (2) Naive Bayes.", "(1) SVM, and (2) Naive Bayes.", "\n1. SVM,\n2. Naive Bayes", "\n1. SVM and\n2. Naive Bayes"]) {
    const [claim, ...others] = read(`The baselines used are: ${list} [Source 1]`);

    assert.match(claim, /^The baselines used are: SVM.* Naive Bayes \[Source 1\]$/);
    assert.equal(others.length, 0);
  }

  // What is said after the last item is said of all of them.
  const PARTS = [cite(1, "warranty.pdf", "The warranty covers parts such as screens and hinges. Batteries are not covered.")];

  await assertJudged(PARTS, "The following parts: (1) screens, (2) hinges and (3) batteries are not covered. [Source 1]", [
    "The following parts: screens, hinges and batteries are not covered",
  ]);
  await assertJudged(PARTS, "以下部件：（1）屏幕、（2）铰链和（3）电池不在保修范围内。[来源 1]", ["以下部件: 屏幕、 铰链 和 电池不在保修范围内"]);
  assertRefused(PARTS, ["(1) screens, (2) hinges, and (3) batteries are not covered. [Source 1]"]);
  // A clause of its own inside an item: what do the items after it belong to?
  assert.equal(read("Covered: (1) screens; (2) batteries; not covered; (3) water damage. [Source 1]"), null);
});

test("a number that counts no items is no list number", () => {
  assertRefused(
    [cite(1, "rebate.pdf", "The buyer pays within 45 days. The discount applies to sites 1 and 5. The fees are set out in section 7. The supplier pays the transport.")],
    [
      "1. The buyer pays within 45 days.\n2. The discount applies to sites 1, 2, and 3. The supplier pays the transport.\n\n[Source 1]",
      "1. The buyer pays within 45 days. [Source 1]\n2. The fees are set out in section 1.2. The supplier pays the transport. [Source 1]",
    ]
  );

  const NUMBERED = [cite(1, "制度.pdf", "（1）差旅费不可以报销；（2）培训费和（3）餐费可以报销。①班上午上课，②班下午上课。")];

  for (const [answer, citations] of [
    ["1.5% is the weekly fee. [Source 1]\n2.5% is the weekly fee. [Source 1]"],
    ["1．5% is the weekly fee. [Source 1]\n2．5% is the weekly fee. [Source 1]"],
    ["The applicable paragraphs are: 1. and 2. of Annex A. [Source 1]"],
    ["The applicable paragraphs are: 1., 2. and 3. of Annex A. [Source 1]"],
    ["The discount applies to: sites 1, 2, and 3. The supplier pays the transport. [Source 1]"],
    ["1. 2. 2020 is the first day of the lease. [Source 1]"],
    ["1.\n2. 2020 is the first day of the lease. [Source 1]"],
    // Names of quarters, buildings, classes.
    ["一、三季度盈利；二、四季度亏损。[来源 1]"],
    ["1、3、5号楼上午停水；2、4、6号楼下午停水。[来源 1]"],
    ["1、3月盈利；2、4月亏损。[来源 1]"],
    ["①③正确；②④错误。[来源 1]"],
    ["(1) and (2) are refunded; (3) is not refunded. [Source 1]"],
    ["该标准适用于：\n一、二线城市[来源 1]\n二、三线城市[来源 1]"],
    ["已封闭的楼栋：1、2、3号楼。[来源 1]"],
    ["停课班级：（1）班、（2）班。[来源 1]"],
    // The source uses the number too, and not for the words of the item.
    ["（1）可以报销；（2）不可以报销。[来源 1]", NUMBERED],
    ["上课安排：①班下午上课；②班上午上课。[来源 1]", NUMBERED],
    // The place in a ranking, and who of the two pays when.
    ["The top teams are:\n1. Bears [Source 1]\n2. Lions [Source 1]"],
    ["球队排名：\n1. 熊队[来源 1]\n2. 狮队[来源 1]"],
    ["The prices of A and B are respectively:\n1. 45 [Source 1]\n2. 30 [Source 1]"],
    ["甲乙双方的付款期限分别为：\n1. 45天[来源 1]\n2. 30天[来源 1]"],
    ["甲方和乙方的付款期限分别为：\n1. 45天[来源 1]\n2. 30天[来源 1]"],
  ]) {
    assert.equal(read(answer, citations), null, answer);
  }
  for (const [answer, citations] of [
    ["The top teams are:\n- Bears [Source 1]\n- Lions [Source 1]"],
    ["基线模型分别为：\n1. SVM [Source 1]\n2. BERT [Source 1]"],
    ["1. 3 screens [Source 1]\n2. 5 hinges [Source 1]"],
    ["1、3年质保[来源 1]\n2、30日内交货[来源 1]"],
    ["一、三十天内付款[来源 1]\n二、5%违约金[来源 1]"],
    // Quoted together with its number.
    ["上课安排：①班上午上课；②班下午上课。[来源 1]", NUMBERED],
  ]) {
    assert.equal(read(answer, citations)?.length, 2, answer);
  }
  assertHolds(CONTRACT, ["1、45天内付款[来源 1]\n2、30天书面通知[来源 1]"]);
});

test("a layout that can be read in two ways is not read", () => {
  for (const answerText of [
    // Numbers that do not count from one on, in one style.
    "1. The office opened in 2019. [Source 1]",
    "2. The office opened in 2019. [Source 1]\n3. The office has two floors. [Source 1]",
    "1. The office opened in 2019. [Source 1]\n3. The office has two floors. [Source 1]",
    "1. The office opened in 2019. [Source 1]\n(2) The office has two floors. [Source 1]",
    "The baselines used are:\n1.\nSVM [Source 1]\n2.\nNaive Bayes [Source 1]",
    "The baselines used are: (1) SVM; (3) Naive Bayes. [Source 1]",
    "The baselines used are: (1) SVM; 2) Naive Bayes. [Source 1]",
    // Without a colon "1." may end a sentence.
    "Team A won 3, 1. Team B won 4, 2. Both played at home. [Source 1]",
    "Floor: 1. Office: 2. The office opened in 2019. [Source 1]",
    "The fees are set out in paragraphs 4, (1) and 4, (2) of the annex. [Source 1]",
    "1. The discount applies to sites 1, 2. The supplier pays the transport. [Source 1]",
    // A list inside a list.
    "- The baselines used are:\n  - SVM [Source 1]\n  - Naive Bayes [Source 1]\n- The office has two floors. [Source 1]",
    "1. The baselines used are:\n(1) SVM [Source 1]\n(2) Naive Bayes [Source 1]\n2. The office has two floors. [Source 1]",
    "- The baselines used are:\n- SVM [Source 1]\n- BERT [Source 1]",
    "1. The baselines used are: [Source 1]\n2. SVM [Source 1]\n3. BERT [Source 1]",
    "The baselines used are:\n- SVM\n  - BERT [Source 1]\n- Naive Bayes [Source 1]",
    // Text between the items, or right below one.
    "1. The office opened in 2019. [Source 1]\n\nIt has two floors. [Source 1]\n\n2. We propose BERT. [Source 1]",
    "1. SVM [Source 1]\n2. Naive Bayes [Source 1]\nBERT [Source 1]",
    "1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\n   BERT [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\nare not new. [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\n   The office has two floors. [Source 1]",
    "- SVM\n\n[Source 1]\n\n- Naive Bayes\n\n[Source 1]",
    // A line with a colon and no list right below it.
    "The baselines used are:\n\nSVM and Naive Bayes. [Source 1]",
    "The baselines used are [Source 1]:\n\n**paper.pdf**\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]\n\nThe baselines used are [Source 1]:",
    // Names after a list: more of its items?
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\nBERT [Source 1]",
    // A "Yes." that cannot be left out of the answer without its source, its item or the rest of its line.
    "Yes [Source 1]. The baselines used are:\n1. SVM\n2. Naive Bayes",
    "**Yes. The baselines used are:**\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "The office has two floors. It is. The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "1. The office has two floors. [Source 1]\n2. The office opened in 2019. [Source 1]\n\nWe propose BERT. It is. [Source 1]",
    "1. The office has two floors. [Source 1]\n2. The office opened in 2019. [Source 1]\n\nThe baselines used are SVM and Naive Bayes and it is. [Source 1]",
    "Yes.\n\n1. No. The office has two floors. [Source 1]\n2. The office opened in 2019. [Source 1]",
    "The answers are:\n1. Is the office new? No. [Source 1]\n2. Has it two floors? Yes. [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. yes [Source 1]",
  ]) {
    assert.equal(readListsOut({ answerText, citations: PAPER, shareLabels: true }), null, answerText);
    assertRefused(PAPER, [answerText]);
  }
});

test("a source given once for a list is the source of its items", async () => {
  const given = [
    "The baselines used are:\n1. SVM\n2. Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\n[Source 1]",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nSource: [Source 1]",
    "The baselines used are [Source 1]:\n1. SVM\n2. Naive Bayes",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office has two floors. [Source 1]",
  ];

  for (const answer of given) {
    await assertJudged(PAPER, answer, ["The baselines used are: SVM", "The baselines used are: Naive Bayes"]);
  }
  await assertNeverHolds(PAPER, [
    // Not when another item has one.
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes\n\nThe office has two floors. [Source 1]",
    "1. The office opened in 2019.\n2. The office has two floors. [Source 1]\n3. We propose BERT, a new model. [Source 1]",
    // Not from another list or sentence.
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nBaselines are used [Source 1]:\n1. SVM\n2. Naive Bayes",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office has two floors. [Source 1]\n- The baselines used are SVM and Naive Bayes. [Source 1]",
    "The office has two floors.\n\nThe office opened in 2019. [Source 1]\n\n1. The office opened in 2019. [Source 1]\n2. The baselines used are SVM and Naive Bayes. [Source 1]",
  ]);

  // An item with a source of its own keeps to it, beside the one of the line above it.
  assertHolds(PASSAGES, [
    "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1]\n[Source 2]",
    "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1, Source 2]",
    "1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The garden is open to visitors.\n\n[Source 2]",
  ]);
  assertRefused(PASSAGES, [
    "1. The office opened in 2019.\n2. The garden is open to visitors.\n\n[Source 1]\n[Source 2]",
    "1. The garden is open to visitors. [Source 1]\n2. The office opened in 2019.\n\n[Source 2]",
  ]);
  assert.deepEqual(read("The baselines used are [Source 2]:\n1. SVM\n2. Naive Bayes [Source 1]"), [
    "The baselines used are: SVM [Source 2]",
    "The baselines used are: Naive Bayes [Source 2] [Source 1]",
  ]);

  process.env.RAG_CLAIM_SOURCE_INHERITANCE = "false";
  try {
    const own = ["1. SVM [Source 1]", "2. Naive Bayes [Source 1]"].join("\n");

    await assertNeverHolds(PAPER, [...given, "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1]"]);
    await assertJudged(PAPER, `The baselines used are:\n${own}`, ["The baselines used are: SVM", "The baselines used are: Naive Bayes"]);
    // Nobody would check the source of the line above.
    assert.equal(readListsOut({ answerText: `The baselines used are [Source 2]:\n${own}`, citations: PASSAGES }), null);
  } finally {
    process.env.RAG_CLAIM_SOURCE_INHERITANCE = "true";
  }
});

test("the answer as it is written comes first, and stays the result when the reading fails too", async () => {
  const written = (answerText, citations, options) => evaluateWrittenClaims({ answerText, citations, ...options });
  const numbered = "1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]";

  for (const [answerText, citations] of [
    // Holds as it is written, numbers and all.
    ["The parts are: 1. an encoder; 2. a decoder. [Source 1]", [cite(1, "parts.pdf", "The parts are: 1. an encoder; 2. a decoder. The parts are an encoder and a decoder.")]],
    [numbered.replace(/^\d\. /gm, "- "), PAPER],
    ["The policy states that leave is paid. [Source 1]", [cite(1, "policy.pdf", "The policy states that leave is paid.")]],
    // Fails both ways.
    ["The baselines used are:\n1. SVM [Source 1]\n2. BERT [Source 1]", PAPER],
  ]) {
    assert.deepEqual(evaluateClaimSupport({ answerText, citations }), written(answerText, citations));
  }

  // A comparison answer, and a section of differences, have checks of their own.
  const comparison = {
    comparisonAnalysisSummary: { comparedDocIds: ["paper.pdf"], explicitConflictPairs: [] },
  };

  assertHolds(PAPER, [numbered]);
  assert.deepEqual(
    evaluateClaimSupport({ answerText: numbered, citations: PAPER, ...comparison }),
    written(numbered, PAPER, comparison)
  );
  assert.ok(written(numbered, PAPER, comparison).unsupportedClaimCount > 0);
  await assertNeverHolds(PAPER, [`## Differences\n${numbered}`]);

  // Nothing to read out, and what is no answer at all.
  for (const answerText of ["", null, undefined, "One line. [Source 1]", "One line.\n\n\n  Another. [Source 1]"]) {
    assert.equal(readListsOut({ answerText, citations: PAPER }), null);
  }
});

test("reading takes no longer when the answer is made of marks, spaces or repeats", () => {
  // Without its limits: 38 s for the first, minutes for the second, no end for the third.
  const started = performance.now();

  for (const answerText of [
    "a:1. b;2. c;".repeat(1300),
    `; ${" ".repeat(200_000)}x`,
    `- a${"; ".repeat(8000)}x`,
    ":1、".repeat(5000),
    "1. a\n".repeat(8000),
    "terms are:\n\nfoo bar\n\n".repeat(4000),
    `${"Yes. ".repeat(4000)}\n1. a\n2. b`,
  ]) {
    readListsOut({ answerText, citations: PAPER });
  }

  // Too much to check once for each item, and more than a string can hold.
  for (const [length, words] of [[200, 100], [9000, 20_000]]) {
    const items = Array.from({ length }, (_, index) => `- item ${index}`).join("\n");

    assert.equal(readListsOut({ answerText: `${"long ".repeat(words)}:\n${items}`, citations: PAPER }), null);
  }
  assert.ok(performance.now() - started < 5000);
});

test("an answer that holds is delivered as the model wrote it, without its bare verdict", async () => {
  const list = "The baselines used are:\n\n1. **SVM** [Source 1]\n2. Naive Bayes [Source 1]";
  const office = "The office opened in 2019; the office has two floors.  [Source 1]";
  const onOneLine = "The baselines used are: (1) SVM; (2) Naive Bayes. [Source 1]";

  for (const [answerText, delivered, ...removed] of [
    [list, list],
    [`Yes, ${list}`, `Yes, ${list}`],
    [`Yes. ${list}`, list, "Yes"],
    [`**Yes.** ${list}`, list, "**Yes.**"],
    [`**是的。**${list}`, list, "**是的。**"],
    [`**Yes.** It is.\n\n${list}\n\nNo. ${office}`, `${list}\n\n${office}`, "**Yes.**", "It is", "No"],
    [`Yes. ${onOneLine}`, onOneLine, "Yes"],
  ]) {
    const { abstained, changed, claimSupport, removedClaims, text } = (await judgeWith(() => true, answerText, PAPER)).final;

    assert.deepEqual(
      { abstained, changed, removedClaims, text },
      { abstained: false, changed: removed.length > 0, removedClaims: removed, text: delivered }
    );
    assert.equal(claimSupport.unsupportedClaimCount, removed.length);
    assert.equal("listText" in claimSupport, false);
  }
});

test("a list that ends one finding of a research brief does not run into the next", () => {
  const verify = (second) =>
    runFinalAnswerVerification({
      agentMode: "research_brief",
      citations: PAPER,
      docIds: ["paper.pdf"],
      researchBrief: {
        findings: ["1. The office opened in 2019. [Source 1]\n2. We propose BERT, a new model. [Source 1]", second].map((text) => ({
          status: "completed",
          text,
        })),
      },
    });

  assert.equal(verify("The office has two floors. [Source 1]").check.passed, true);
  assert.equal(verify("The office has three floors. [Source 1]").check.passed, false);
});

test("drafts of a streamed answer go by what is written", async () => {
  const events = [];
  const sentences = ["The office opened in 2019. [Source 1]", "The office has two floors. [Source 1]"];
  const answer = sentences.map((sentence, index) => `${index + 1}. ${sentence}\n`).join("");

  await runWithAgentEventSink(
    (event) => events.push(event),
    () =>
      runWithAnswerDraftChannel(async () => {
        const drafts = createAnswerDraftReleaser({ citations: PAPER });

        drafts.completionOptions.onAttemptStart();
        for (const line of answer.split(/(?<=\n)/)) {
          drafts.completionOptions.onTextDelta(line);
        }
        drafts.finish(answer);
      })
  );

  assert.deepEqual(events.filter(({ type }) => type === "answer_draft").map(({ draft }) => draft.text), sentences);
});

test("the claim judge is asked about the reading first, and about the answer as written when that fails", async () => {
  const list = (days) =>
    `The main terms are:\n1. **Notice**: Both sides can end the deal with ${days} days of notice. [Source 1]\n**2. Payment**: Invoices fall due after 45 days. [Source 1]`;
  const statements = [
    "The main terms are: **Notice**: Both sides can end the deal with 12 days of notice",
    "The main terms are: **Payment**: Invoices fall due after 45 days",
  ];
  const { asked, claimSupport, passed } = await judgeWith(() => true, list(12), POLICY);

  assert.deepEqual([passed, asked, "listText" in claimSupport], [true, [statements], false]);

  // One refused: the answer as it is written is judged as before.
  const asWritten = statements.map((statement) => statement.replace("The main terms are: ", "").replace("**P", "P"));
  const refused = await judgeWith((claim) => !claim.includes("Notice"), list(12), POLICY);

  assert.deepEqual([refused.passed, refused.asked], [false, [statements, asWritten]]);

  // A number that is not in the evidence, above a list or in it: no verdict could save the list.
  for (const answer of [list(21), list(12).replace("main", "two main")]) {
    const { asked: calls, passed: held } = await judgeWith(() => true, answer, POLICY);

    assert.equal(held, false);
    assert.ok(!calls.flat().some((claim) => claim.startsWith("The")), answer);
  }

  // A bare verdict is not for the judge, and keeps no list from it.
  const withVerdict = await judgeWith(() => true, `Yes.\n\n${list(12)}`, POLICY);

  assert.deepEqual([withVerdict.passed, withVerdict.asked], [true, [statements]]);

  // Nothing to judge, and no second text to ask about without a list.
  for (const [answer, claims] of [
    ["1. The supplier is liable for delays and defects. [Source 1]\n2. The supplier is not liable for loss of profit. [Source 1]", []],
    ["According to the policy, invoices fall due after 45 days. [Source 1]", [["According to the policy, invoices fall due after 45 days"]]],
  ]) {
    assert.deepEqual((await judgeWith(() => true, answer, POLICY)).asked, claims);
  }

  // The trace names the call that was made, also when only the reading had claims to judge, and counts no upgrade of it.
  const once = await judgeWith(
    (claim) => claim.includes("Invoices"),
    "The main terms are:\n1. Both sides can end the deal.\n2. Invoices fall due.\n\n[Source 1]",
    POLICY
  );
  const { judgedClaimCount, status, upgradedClaimCount } = once.claimSupport.judge;

  assert.deepEqual([once.asked.length, status, judgedClaimCount, upgradedClaimCount], [1, "judged", 2, 0]);
  assert.equal(once.claimSupport.supportedClaimCount, 0);

  // A judge that is down is not asked about both texts.
  const down = async (text) => {
    let calls = 0;
    const result = await judgeWith(() => {
      calls += 1;
      throw new Error("down");
    }, text, POLICY);

    assert.deepEqual([result.passed, result.claimSupport.judge.status], [false, "failed"]);
    return calls;
  };

  assert.equal(await down(list(12)), await down("Invoices fall due. [Source 1]"));
});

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
// for the claim judge alone. It is asked about each item, and about the whole
// answer, which shows what the items say of each other. A list that is not laid
// out plainly is refused as before.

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
// The claim that holds the whole answer is the only one of several lines.
const isWhole = (claim) => claim.includes("\n");
/** The claims of a reading but for the whole answer: "line above: item [Source 1]", or "- item [Source 1]" for a list with no such line. */
const read = (answerText, citations = PAPER) =>
  readListsOut({ answerText, citations, shareLabels: true })
    ?.claims.filter(({ text }) => !isWhole(text))
    .map(({ sourceRanks, text }) => [text, ...sourceRanks.map((rank) => `[Source ${rank}]`)].join(" ")) ?? null;
/** The check with a claim judge that goes by `isSupported`, what the judge was asked in each call, and the text delivered. */
const judgeWith = async (isSupported, text, citations) => {
  const asked = [];

  resetClaimJudgeCache();
  process.env.RAG_CLAIM_JUDGE = "llm";
  configureOpenAIProvider({
    completeText: async (prompt) => {
      const claims = [...prompt.matchAll(/^Claim (\d+) \(.*?\): (?:- )?(.*(?:\n {2}.*)*)/gm)].map(([, index, claim]) => [
        Number(index),
        claim.replaceAll("\n  ", "\n"),
      ]);

      asked.push(claims.map(([, claim]) => claim));
      return JSON.stringify({
        verdicts: claims.map(([index, claim]) => ({ claim: index, reason: "", supported: isSupported(claim) })),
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
/**
 * Refused by the word check alone. The judge is asked once, for exactly these
 * statements and, if there is more than one, for the whole answer, and has the
 * last word on each.
 */
const assertJudged = async (citations, answer, statements) => {
  assertRefused(citations, [answer]);

  const { asked, claimSupport, passed } = await judgeWith(() => true, answer, citations);
  const [claims] = asked;
  const wholes = claims.filter(isWhole);

  assert.deepEqual([passed, asked.length, claims.filter((claim) => !isWhole(claim))], [true, 1, statements], answer);
  assert.equal(wholes.length, statements.length > 1 ? 1 : 0, answer);
  for (const whole of wholes) {
    for (const statement of statements) assert.ok(whole.includes(statement.slice(statement.indexOf(": ") + 2)), whole);
  }
  assert.equal(claimSupport.supportedClaimCount, claimSupport.claims.length, answer);
  for (const denied of claims) {
    assert.equal((await judgeWith((claim) => claim !== denied, answer, citations)).passed, false, answer);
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
    ["E. coli resists ampicillin. S. aureus resists penicillin.", "E. coli resists:\n1. ampicillin [Source 1]\n2. penicillin [Source 1]", "E. coli resists: ampicillin", "E. coli resists: penicillin"],
    ["电池不在保修范围内。屏幕在保修范围内。", "不在保修范围内：\n- 电池[来源 1]\n- 屏幕在保修范围内[来源 1]", "不在保修范围内: 电池", "不在保修范围内: 屏幕在保修范围内"],
  ]) {
    await assertJudged([cite(1, "guide.pdf", source)], answer, statements);
  }
  await assertJudged(EXPENSES, "不可以报销：（1）娱乐费；（2）礼品费。餐费可以报销。[来源 1]", ["不可以报销: 娱乐费", "不可以报销: 礼品费。餐费可以报销"]);
  // Nor for the check that knows what "both documents" means.
  await assertJudged(
    ["a.pdf", "b.pdf"].map((name, index) => cite(index + 1, name, "The policy allows remote work. The policy allows part-time work.")),
    "Both policies allow:\n1. remote work [Source 1] [Source 2]\n2. part-time work [Source 1] [Source 2]",
    ["Both policies allow: remote work", "Both policies allow: part-time work"]
  );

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

  assert.equal(read("The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1],\n\nIt is old. [Source 1]").length, 3);

  // What is said after the last item is said of all of them.
  const PARTS = [cite(1, "warranty.pdf", "The warranty covers parts such as screens and hinges. Batteries are not covered.")];

  await assertJudged(PARTS, "The following parts: (1) screens, (2) hinges and (3) batteries are not covered. [Source 1]", [
    "The following parts: screens, hinges and batteries are not covered",
  ]);
  await assertJudged(PARTS, "以下部件：（1）屏幕、（2）铰链和（3）电池不在保修范围内。[来源 1]", ["以下部件: 屏幕、 铰链 和 电池不在保修范围内"]);
  assertRefused(PARTS, ["(1) screens, (2) hinges, and (3) batteries are not covered. [Source 1]"]);
  // With no line above the list, nothing else would hold the "or" between its items.
  const both = [cite(1, "制度.pdf", "报销差旅费须提供发票，并经部门负责人审批。")];
  const either = [cite(1, "制度.pdf", "提供发票或者经部门负责人审批的，可以报销差旅费。")];

  for (const list of [
    "1. 提供发票；或\n2. 经部门负责人审批。[来源 1]",
    "**摘要**\n（1）提供发票[来源 1]；或（2）经部门负责人审批[来源 1]。",
    "- 提供发票；\n- 经部门负责人审批；或\n\n[来源 1]",
  ]) {
    assert.equal((await judgeWith((claim) => !claim.includes("或"), list, both)).passed, false, list);
  }
  assertHolds(either, ["1. 提供发票；或\n2. 经部门负责人审批。[来源 1]"]);
  assertHolds(PASSAGES, ["1. The office opened in 2019 [Source 1]; and\n2. The garden is open to visitors [Source 2]."]);
  assertRefused(PASSAGES, ["1. The office opened in 2019 [Source 2]; and\n2. The garden is open to visitors [Source 1]."]);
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
    // The place in a ranking.
    ["The top teams are:\n1. Bears [Source 1]\n2. Lions [Source 1]"],
    ["球队排名：\n1. 熊队[来源 1]\n2. 狮队[来源 1]"],
  ]) {
    assert.equal(read(answer, citations), null, answer);
  }
  for (const [answer, citations] of [
    ["The top teams are:\n- Bears [Source 1]\n- Lions [Source 1]"],
    ["基线模型分别为：\n1. SVM [Source 1]\n2. BERT [Source 1]"],
    ["1. 3 screens [Source 1]\n2. 5 hinges [Source 1]"],
    ["1、3年质保[来源 1]\n2、30日内交货[来源 1]"],
    ["一、三十天内付款[来源 1]\n二、5%违约金[来源 1]"],
  ]) {
    assert.equal(read(answer, citations)?.length, 2, answer);
  }
  assertHolds(CONTRACT, ["1、45天内付款[来源 1]\n2、30天书面通知[来源 1]"]);

  // The clauses that an item names, the last of them with the next number of the list.
  for (const [answer, ...claims] of [
    ["（一）甲方依照第三条解除；（二）乙方依照第四条第（一）、（三）项解除。[来源 1]", "- 甲方依照第三条解除", "- 乙方依照第四条第（一）、（三）项解除"],
    ["情形：1）甲方依照第三条解除；2）乙方依照第四条第1）项、3）项解除。[来源 1]", "情形: 甲方依照第三条解除", "情形: 乙方依照第四条第1）项、3）项解除"],
    ["These survive: (a) clause 3; (b) clause 7(b) and (c). [Source 1]", "These survive: clause 3", "These survive: clause 7(b) and (c)"],
    // The end of a year is none, nor what an aside closes with.
    ["The facts are: (1) It opened in 2019. (2) It has two floors. [Source 1]", "The facts are: It opened in 2019", "The facts are: It has two floors"],
    ["They are: 1) SVM (Table 1), 2) BERT (2019), and 3) Naive Bayes. [Source 1]", "They are: SVM (Table 1), BERT (2019), and Naive Bayes"],
  ]) {
    assert.deepEqual(read(answer), claims.map((claim) => `${claim} [Source 1]`), answer);
  }
});

test("a number that the source uses too stays with its item", async () => {
  const CLASSES = "初一年级：（1）班由王老师代课，（2）班由李老师代课。初二年级：（1）班由李老师代课，（2）班由王老师代课。";
  const swapped = "（1）班由王老师代课；（2）班由李老师代课。[来源 1]";

  for (const [source, answer, ...claims] of [
    // Right in the source for the other year.
    [CLASSES, `初二年级：${swapped}`, "初二年级: （1）班由王老师代课", "初二年级: （2）班由李老师代课"],
    ["①班上午上课，②班下午上课。", "上课安排：①班上午上课；②班下午上课。[来源 1]", "上课安排: ①班上午上课", "上课安排: ②班下午上课"],
    ["（1）差旅费不可以报销；（2）培训费可以报销。", "（1）可以报销；（2）不可以报销。[来源 1]", "- （1）可以报销", "- （2）不可以报销"],
    // Other numbers in the source, and numbers of another kind.
    ["第1条：屏幕保修10年。", "（1）屏幕；（2）铰链。[来源 1]", "- 屏幕", "- 铰链"],
    ["1. SVM 2. BERT", "1. SVM [Source 1]\n2. BERT [Source 1]", "- SVM", "- BERT"],
  ]) {
    assert.deepEqual(read(answer, [cite(1, "guide.pdf", source)]), claims.map((claim) => `${claim} [Source 1]`), source);
  }

  // Written in another way, and by one of the items only.
  for (const name of ["（１）班", "(1) 班", "1班", "1 班", "一班", "①班", "（一）班"]) {
    await assertNeverHolds([cite(1, "guide.pdf", `${name}由李老师代课，其余由王老师代课。`)], [swapped]);
  }
});

test("the judge also sees the whole answer, and with it what the items say of each other", async () => {
  // Every other statement it is asked for holds.
  for (const [source, answer, whole] of [
    // A sentence behind the last item that speaks of all of them.
    [
      "The buyer pays the transport and the insurance. The supplier pays the customs duties.",
      "The contract names these costs: (1) the transport; (2) the insurance; and (3) the customs duties. All of these are paid by the supplier. [Source 1]",
      "The contract names these costs:\n- the transport;\n- the insurance; and\n- the customs duties. All of these are paid by the supplier.",
    ],
    ["差旅费可以报销，无需审批。培训费可以报销，须经审批。", "可以报销的费用包括：\n1. 差旅费[来源 1]\n2. 培训费。报销前须经审批。[来源 1]", "可以报销的费用包括：\n- 差旅费\n- 培训费。报销前须经审批。"],
    // Who of the two asks what.
    ["甲公司报价100元。乙公司报价200元。", "甲公司和乙公司的报价分别为：\n1. 200元[来源 1]\n2. 100元[来源 1]", "甲公司和乙公司的报价分别为：\n- 200元\n- 100元"],
    // Text between the items, the end of the sentence below them, an item that is not seen as one, and a point below an item.
    [
      "Parental leave is paid. Study leave is not paid. Both must be requested in writing.",
      "Paid leave:\n\n- Parental leave [Source 1]\n\nIt must be requested in writing. [Source 1]\n\n- Study leave [Source 1]",
      "Paid leave:\n- Parental leave\nIt must be requested in writing.\n- Study leave",
    ],
    [
      "The supplier trains the staff and installs the machines within 30 days of the order. The spare parts arrive within 10 days of the order.",
      "The supplier has to:\n1. train the staff [Source 1]\n2. install the machines [Source 1]\n\nwithin 10 days of the order. [Source 1]",
      "The supplier has to:\n- train the staff\n- install the machines\nwithin 10 days of the order.",
    ],
    ["投标单位：1.华为 2.中兴。未投标单位：3.IBM", "投标的公司有：\n\n1.华为[来源 1]\n\n2.中兴[来源 1]\n\n3.IBM[来源 1]", "投标的公司有：\n- 华为\n- 中兴\n3.IBM"],
    [
      "The buyer trains the staff. The supplier pays the transport.",
      "The contract names:\n- the supplier [Source 1]\n - training [Source 1]\n- the buyer [Source 1]\n - transport [Source 1]",
      "The contract names:\n- the supplier\n - training\n- the buyer\n - transport",
    ],
    // Without the names of documents, the sources and the bare verdicts.
    [
      "The baselines used are SVM and Naive Bayes.",
      "Yes.\n\n**Summary**\n\nguide.pdf\n\nThe baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\nSource: [Source 1]",
      "**Summary**\nThe baselines used are:\n- SVM\n- Naive Bayes",
    ],
    ["Screens and hinges are covered.", "**Exceptions**\n\nCovered: (1) screens and (2) hinges. [Source 1]", "**Exceptions**\nCovered:\n- screens and\n- hinges."],
  ]) {
    const citations = [cite(1, "guide.pdf", source)];
    const { asked, passed } = await judgeWith((claim) => claim !== whole, answer, citations);

    assert.deepEqual([passed, asked[0].at(-1)], [false, whole]);
    assert.equal((await judgeWith(() => true, answer, citations)).passed, true, answer);
  }

  // With all the sources that it names.
  const { claims } = readListsOut({ answerText: "The plans are:\n- one [Source 2]\n- two [Source 1]\n\nBoth are old. [Source 3]", shareLabels: true });

  assert.deepEqual(claims.at(-1).sourceRanks, [2, 1, 3]);
});

test("a list that is not laid out plainly is not read", () => {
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
    "The baselines used are:\n- SVM\n\t- BERT [Source 1]\n- Naive Bayes [Source 1]",
    "The baselines used are:\n- SVM\n\u3000- BERT [Source 1]\n- Naive Bayes [Source 1]",
    // Text between numbered items, or right below an item.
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
    // No bare verdict, though the check knows none of its words.
    "**What not to do**\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "**可以**\n- SVM\n- BERT\n\n**不可以**\n- Naive Bayes\n\n[Source 1]",
    "A。The baselines used are:\n1. SVM [Source 1]\n2. BERT [Source 1]",
    // A "Yes." that cannot be left out of the answer without its source, its item or the rest of its line.
    "Yes [Source 1]. The baselines used are:\n1. SVM\n2. Naive Bayes",
    "**Yes. The baselines used are:**\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "The office has two floors. It is. The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "1. The office has two floors. [Source 1]\n2. The office opened in 2019. [Source 1]\n\nWe propose BERT. It is. [Source 1]",
    "1. The office has two floors. [Source 1]\n2. The office opened in 2019. [Source 1]\n\nThe baselines used are SVM and Naive Bayes and it is. [Source 1]",
    "Yes.\n\n1. No. The office has two floors. [Source 1]\n2. The office opened in 2019. [Source 1]",
    "- Yes. The office has two floors. [Source 1]\n\nThe baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "The answers are:\n1. Is the office new? No. [Source 1]\n2. Has it two floors? Yes. [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. yes [Source 1]",
  ]) {
    assert.equal(readListsOut({ answerText, citations: PAPER, shareLabels: true }), null, answerText);
    assertRefused(PAPER, [answerText]);
  }
});

test("for the judge a list inside a list is read with all lines above it", async () => {
  const readForJudge = (answerText) => {
    const claims = readListsOut({ answerText, citations: PAPER, isJudged: true, shareLabels: true })?.claims;

    for (const { sourceRanks } of claims ?? []) assert.deepEqual(sourceRanks, [1], answerText);
    return claims?.map(({ text }) => text) ?? null;
  };

  for (const [answer, ...claims] of [
    [
      "The paper uses:\n- Baselines:\n  - SVM [Source 1]\n  - Naive Bayes [Source 1]\n- A new model [Source 1]",
      "The paper uses: Baselines: SVM",
      "The paper uses: Baselines: Naive Bayes",
      "The paper uses: A new model",
      "The paper uses:\n- Baselines:\n  - SVM\n  - Naive Bayes\n- A new model",
    ],
    ["1. The baselines used are:\n   - SVM [Source 1]\n   - Naive Bayes [Source 1]\n2. The office has two floors. [Source 1]", "- The baselines used are: SVM", "- The baselines used are: Naive Bayes", "- The office has two floors"],
    // A line with a source is a statement too, and gives it to those below it.
    ["- We propose BERT [Source 1]\n  - a new model\n- The office has two floors. [Source 1]", "- We propose BERT", "- We propose BERT: a new model", "- The office has two floors"],
    ["- Models:\n  - Baselines:\n    - SVM [Source 1]\n    - Naive Bayes [Source 1]", "- Models: Baselines: SVM", "- Models: Baselines: Naive Bayes"],
    // An item over two lines, with its number where the source has that too.
    ["- SVM and\n  Naive Bayes [Source 1]\n- BERT [Source 1]", "- SVM and Naive Bayes", "- BERT"],
    // Text right below a list, which is no item of it.
    ["The baselines used are:\n- SVM [Source 1]\nThe office opened in 2019. [Source 1]", "The baselines used are: SVM", "The office opened in 2019", "The baselines used are:\n- SVM\nThe office opened in 2019."],
  ]) {
    assert.deepEqual(readForJudge(answer), claims, answer);
  }
  for (const answer of [
    "The baselines used are:\n- SVM [Source 1]\nBERT [Source 1]",
    "- The baselines used are:\n- SVM [Source 1]\n- BERT [Source 1]",
    "The baselines used are:\n- SVM\n  1. BERT [Source 1]\n- Naive Bayes [Source 1]",
    "1. The baselines used are:\n   - SVM [Source 1]\n3. The office has two floors. [Source 1]",
    "The baselines used are:\n1.\n   - SVM [Source 1]\n2. BERT [Source 1]",
  ]) {
    assert.equal(readForJudge(answer), null, answer);
  }

  const classes = [cite(1, "classes.pdf", "(1) Class One is taught by Wang and never by Li. (2) Class Two is taught by Li.")];
  const { claims } = readListsOut({ answerText: "(1) Class One is taught by Wang\n    and never by Li. [Source 1]\n(2) Class Two is taught by Li. [Source 1]", citations: classes, isJudged: true });

  assert.equal(claims[0].text, "- (1) Class One is taught by Wang and never by Li");

  // Without a judge a statement keeps no heading, which the trace would show.
  assert.equal(readListsOut({ answerText: "## Key Terms\n- SVM [Source 1]\n- BERT [Source 1]", citations: PAPER }).claims[0].sectionLabel, "");

  // What the judge refuses is wrong below both lines.
  const nested = "The paper uses:\n- Baselines:\n  - SVM [Source 1]\n  - BERT [Source 1]";
  const { final } = await judgeWith((claim) => !claim.includes("BERT"), nested, PAPER);

  assert.equal(final.text, "The paper uses: Baselines: SVM. [Source 1]");
  assert.equal((await judgeWith(() => true, nested, PAPER)).final.text, nested);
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
    "- Naive Bayes [Source 1]",
    "The baselines used are: SVM [Source 2]",
    "The baselines used are: Naive Bayes [Source 2] [Source 1]",
  ]);
  // ... and has to stand in it: here the garden is in the source of the line above only.
  assert.equal((await judgeWith((claim) => claim !== "the garden is open", "The parts are [Source 2]:\n1. the garden is open [Source 1]\n2. the office has two floors [Source 1]", PASSAGES)).passed, false);
  // A sentence before the one that introduces the items has to stand in its own source.
  for (const above of ["We propose BERT. [Source 2] The models are:", "We propose BERT. The models are [Source 2]:"]) {
    assert.deepEqual(read(`${above}\n1. SVM [Source 1]\n2. BERT [Source 1]`), [
      "We propose BERT [Source 2]",
      "- SVM [Source 1]",
      "- BERT [Source 1]",
      "We propose BERT. The models are: SVM [Source 2] [Source 1]",
      "We propose BERT. The models are: BERT [Source 2] [Source 1]",
    ]);
  }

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
  await assertNeverHolds(PAPER, [
    `## Differences\n${numbered}`,
    `- Differences\n${numbered.replace(/^\d\. /gm, "- ")}`,
    ...["Differences:", "**差异**：", "差异："].map((heading) => `${heading} (1) The office opened in 2019; (2) the office has two floors. [Source 1]`),
  ]);
  assert.equal(read(`The main differences are:\n${numbered}`).length, 2);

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
    `：（1）见（1）${"、（2）".repeat(16_000)}`,
    "1. a\n".repeat(8000),
    "terms are:\n\nfoo bar\n\n".repeat(4000),
    `${"Yes. ".repeat(4000)}\n1. a\n2. b`,
    "source 1, ".repeat(50_000),
  ]) {
    readListsOut({ answerText, citations: PAPER });
  }

  // Too much to check once for each item, and more than a string can hold.
  for (const [length, words] of [[200, 100], [9000, 20_000]]) {
    const items = Array.from({ length }, (_, index) => `- item ${index}`).join("\n");

    assert.equal(readListsOut({ answerText: `${"long ".repeat(words)}:\n${items}`, citations: PAPER }), null);
  }
  assert.ok(performance.now() - started < 5000);

  // Without a line above it: once for each item and each source given for all of them.
  for (const [length, isRead] of [[12, true], [13, false]]) {
    const items = Array.from({ length }, (_, index) => `- item ${index}`).join("\n");
    const isListRead = (list) => Boolean(readListsOut({ answerText: list, shareLabels: true }));

    assert.equal(isListRead(`${items}\n\n[Sources 1, 2, 3, 4, 5]`), isRead);
    assert.equal(isListRead(`${items.replace(/\n/g, "; and\n")}\n\n[Sources 1, 2, 3, 4, 5]`), isRead);
    assert.equal(isListRead(`The items are:\n${items}\n\n[Sources 1, 2, 3, 4, 5]`), true);
    assert.equal(isListRead(`${items.replace(/$/gm, " [Source 1]")}\n\n[Sources 1, 2, 3, 4, 5]`), true);
  }
});

test("an answer that holds is delivered as the model wrote it, without its bare verdict", async () => {
  const list = "The baselines used are:\n\n1. **SVM** [Source 1]\n2. Naive Bayes [Source 1]";
  const office = "The office opened in 2019; the office has two floors.  [Source 1]";
  const onOneLine = "The baselines used are: (1) SVM; (2) Naive Bayes. [Source 1]";

  for (const [answerText, delivered, ...removed] of [
    [list, list],
    [`Yes, ${list}`, `Yes, ${list}`],
    [`Yes. ${list}`, list, "Yes"],
    // One sentence for the check of an answer without a list, too.
    [`**Yes.** ${list}`, `**Yes.** ${list}`],
    [`**Yes.**\n\n${list}`, list, "**Yes.**"],
    [`**是的。**${list}`, list, "**是的。**"],
    [`是。${list}`, list, "是"],
    [`**Yes.** It is.\n\n${list}\n\nNo. ${office}`, `${list}\n\n${office}`, "**Yes.** It is", "No"],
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

test("the name of a document stands only above what this document says", async () => {
  const list = "1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The office has two floors. [Source 1]";
  const below = [list, `The main points are:\n${list}`, `It is new. [Source 1]\n\n${list}`];
  const other = [...PAPER, cite(2, "lease.pdf", "The rent is 100 euros.")];

  for (const text of below) {
    assert.ok(read(`paper.pdf\n\n${text}`, other), text);
    assert.equal(read(`lease.pdf\n\n${text}`, other), null, text);
    assert.equal(read(`lease.pdf\n\n${text.replaceAll("[Source 1]", "[Source 1] [Source 2]")}`, other), null, text);
    assert.ok(read(`lease.pdf\n\n- The rent is 100 euros. [Source 2]\n\n**Summary**\n\n${text}`, other), text);
  }

  // So main's way of delivering the answer stays, which leaves such a name out.
  const { final } = await judgeWith(() => true, "Yes.\n\nlease.pdf\n- SVM is a baseline [Source 1]", other);

  assert.equal(final.text, "SVM is a baseline. [Source 1]");
});

test("a list that ends one finding of a research brief does not run into the next", async () => {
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

  assert.equal((await verify("The office has two floors. [Source 1]")).check.passed, true);
  assert.equal((await verify("The office has three floors. [Source 1]")).check.passed, false);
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

test("the claim judge is asked once, about the reading, and what it refuses is not kept", async () => {
  const list = (days) =>
    `The main terms are:\n1. **Notice**: Both sides can end the deal with ${days} days of notice. [Source 1]\n**2. Payment**: Invoices fall due after 45 days. [Source 1]`;
  const statements = [
    "The main terms are: **Notice**: Both sides can end the deal with 12 days of notice",
    "The main terms are: **Payment**: Invoices fall due after 45 days",
  ];
  const whole = `The main terms are:\n${statements.map((statement) => `${statement.replace("The main terms are: ", "- ")}.`).join("\n")}`;
  const { asked, claimSupport, passed } = await judgeWith(() => true, list(12), POLICY);

  assert.deepEqual([passed, asked, "listText" in claimSupport], [true, [[...statements, whole]], false]);

  // Not the whole answer when a part of it falls, whatever the judge says of the whole, and no item without its line.
  for (const [isSupported, kept] of [
    [(claim) => !claim.includes("Notice"), [statements[1]]],
    [(claim) => isWhole(claim) || !claim.includes("Notice"), [statements[1]]],
    [(claim) => !isWhole(claim), []],
    [() => false, []],
  ]) {
    const refused = await judgeWith(isSupported, list(12), POLICY);

    assert.deepEqual([refused.passed, refused.asked], [false, [[...statements, whole]]]);
    assert.equal(refused.final.abstained, kept.length === 0);
    if (kept.length > 0) {
      assert.equal(refused.final.text, kept.map((statement) => `${statement}. [Source 1]`).join("\n"));
    }
  }

  // All of its words stand in the source, and nobody but the judge can say that it is wrong.
  const mentioned = "The baselines used are: [Source 1]\n- SVM [Source 1]\n- BERT [Source 1]";
  const belongs = await judgeWith((claim) => !claim.includes("BERT"), mentioned, PAPER);

  assert.deepEqual([belongs.passed, belongs.final.text], [false, "The baselines used are: SVM. [Source 1]"]);

  // A number that is not in the evidence, above a list or in it: no verdict could save the list. The list itself counts its items.
  for (const [answer, claims] of [
    [list(21), [[statements[1]]]],
    [list(12).replace("main", "three main"), []],
  ]) {
    const { asked: calls, passed: held } = await judgeWith(() => true, answer, POLICY);

    assert.deepEqual([held, calls], [false, claims], answer);
  }

  // A bare verdict is not for the judge, and keeps no list from it.
  const withVerdict = await judgeWith(() => true, `Yes.\n\n${list(12)}`, POLICY);

  assert.deepEqual([withVerdict.passed, withVerdict.asked], [true, [[...statements, whole]]]);

  // Nothing to judge, and no list.
  for (const [answer, claims] of [
    ["1. The supplier is liable for delays and defects. [Source 1]\n2. The supplier is not liable for loss of profit. [Source 1]", []],
    ["According to the policy, invoices fall due after 45 days. [Source 1]", [["According to the document, invoices fall due after 45 days"]]],
  ]) {
    assert.deepEqual((await judgeWith(() => true, answer, POLICY)).asked, claims);
  }

  // No call was made, and the record says so.
  for (const [answer, numberGuardRejectedCount] of [
    ["1. policy.pdf [Source 1]\n2. policy.pdf [Source 1]", 0],
    ["The three main points are:\n- The supplier is liable for delays and defects. [Source 1]\n- The supplier is not liable for loss of profit. [Source 1]", 3],
  ]) {
    const { asked: calls, claimSupport: record } = await judgeWith(() => true, answer, POLICY);

    assert.deepEqual([calls.length, record.judge.status, record.judge.judgedClaimCount], [0, "not_needed", 0], answer);
    assert.equal(record.judge.numberGuardRejectedCount, numberGuardRejectedCount, answer);
  }

  // A judge that is down is not asked again.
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

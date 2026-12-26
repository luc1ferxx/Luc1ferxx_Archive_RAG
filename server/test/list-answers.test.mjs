import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { runFinalAnswerVerification } from "../rag/agent-answer-verification.js";
import { runWithAgentEventSink } from "../rag/agent-event-stream.js";
import { evaluateDocumentEvidenceWithJudge } from "../rag/agent-self-check.js";
import { createAnswerDraftReleaser, runWithAnswerDraftChannel } from "../rag/answer-drafts.js";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { resetClaimJudgeCache } from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport, evaluateWrittenClaims } from "../rag/self-check/evaluate.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";
import { readListsOut } from "../rag/self-check/list-reading.js";

// An answer that fails as it is written gets a second check with its lists read
// out as sentences (self-check/list-reading.js): the numbers of the items are
// left out, and the line above a list is said of every item. Nothing else is
// left out, so a word that the source does not have is for the claim judge. A
// list that can be read in two ways is refused as before.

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
const TWO = [
  cite(1, "lease.pdf", "The rent is 100 euros per month. The tenant pays a deposit of 300 euros."),
  cite(2, "purchase.pdf", "The price is 200 euros. The buyer pays within 45 days."),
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
  cite(1, "报销制度.pdf", "可以报销的费用：差旅费、培训费、餐费。不可以报销的费用：娱乐费、礼品费、罚款。"),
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
const read = (answerText, citations = PAPER) =>
  readListsOut({ answerText, citations, shareLabels: true })?.split("\n") ?? null;
/** The check with a claim judge that goes by `isSupported`, and what the judge was asked in each call. */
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

  process.env.RAG_CLAIM_JUDGE = "off";
  return { asked, claimSupport, passed };
};

test("the layout of a list does not change what holds", async () => {
  for (const { above, citations, colon, right, wrong } of LISTS) {
    const sentences = right.map((item) => `${above}: ${item.replace(/[.。] ?\[.*/, "")}`);

    for (const layOut of [...LAYOUTS, ...ON_ONE_LINE]) {
      assertHolds(citations, [layOut(right)]);
      assertRefused(citations, wrong.map((item) => layOut([right[0], item, right[2]])));
    }
    for (const answer of [
      ...[...LAYOUTS, ...ON_ONE_LINE].map((layOut) => `${above}${colon}\n${layOut(right)}`),
      ...ON_ONE_LINE.map((layOut) => `${above}${colon}${layOut(right)}`),
    ]) {
      assertRefused(citations, [answer]);
      assert.deepEqual(await judgeWith(() => true, answer, citations).then(({ asked, passed }) => [passed, asked]), [true, [sentences]], answer);
      assert.equal((await judgeWith((claim) => claim !== sentences[1], answer, citations)).passed, false, answer);
    }
  }
});

test("a reading leaves out the numbers of the items and nothing else", () => {
  for (const [answerText, ...reading] of [
    // However little it seems to say.
    ["According to the paper, the three main baselines are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]", "According to the paper, the three main baselines are: SVM [Source 1]", "According to the paper, the three main baselines are: Naive Bayes [Source 1]"],
    ["《论文》主要包括以下两点：\n（一）模型[Source 1]\n（二）数据[Source 1]", "《论文》主要包括以下两点: 模型[Source 1]", "《论文》主要包括以下两点: 数据[Source 1]"],
    ["## **Baselines**\n- SVM [Source 1]\n- Naive Bayes [Source 1]", "- Baselines: SVM [Source 1]", "- Baselines: Naive Bayes [Source 1]"],
    // Every sentence above the list, and with every sentence of an item.
    ["We compare two models. They are:\n1. SVM. It is old. [Source 1]\n2. BERT [Source 1]", "We compare two models, They are: SVM.; We compare two models, They are: It is old[Source 1].", "We compare two models, They are: BERT [Source 1]"],
    // A heading keeps the line that the check knows it by, and a verdict its own.
    ["**Summary**\n1. SVM [Source 1]\n2. BERT [Source 1]", "**Summary**", "Summary: SVM [Source 1]", "Summary: BERT [Source 1]"],
    ["Yes. The baselines are:\n1. SVM [Source 1]\n2. BERT [Source 1]", "Yes.", "The baselines are: SVM [Source 1]", "The baselines are: BERT [Source 1]"],
    // What an item counts in a style of its own, and what stands below the list.
    ["1. The baselines used are: (a) SVM and (b) Naive Bayes. [Source 1]\n2. The office has two floors. [Source 1]\n\nIt opened in 2019. [Source 1]", "The baselines used are: (a) SVM and (b) Naive Bayes. [Source 1]", "The office has two floors. [Source 1]", "It opened in 2019. [Source 1]"],
    ["The pairs are:\n\n1. SVM vs. BERT [Source 1]; and\n2. Naive Bayes [Source 1]", "The pairs are: SVM vs. BERT [Source 1]", "The pairs are: Naive Bayes [Source 1]"],
    ["费用包括：\n1. 各项费用的总和[Source 1]\n2. 税费[Source 1]", "费用包括: 各项费用的总和[Source 1]", "费用包括: 税费[Source 1]"],
  ]) {
    assert.deepEqual(read(answerText), reading, answerText);
  }
});

test("the line above a list belongs to every item", () => {
  assertHolds(PAPER, [
    "The baselines used are:\n- SVM [Source 1]\n- Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM; 2. Naive Bayes. [Source 1]",
    "The baselines used are\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Baselines are used.\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Yes. The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Yes.\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]",
    // The headings that the check knows are no words of an item.
    "**Key terms**\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]\n\n### Key findings\n\nThe baselines used are SVM and Naive Bayes. [Source 1]",
  ]);
  assertRefused(PAPER, [
    "The baselines used are:\n- SVM [Source 1]\n- BERT [Source 1]",
    "The baselines used are:\n1. SVM; 2. BERT. [Source 1]",
    "The baselines used are: (1) SVM; (2) BERT. [Source 1]",
    "The baselines used are\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are [Source 1]:\n1. SVM [Source 1]\n2. BERT [Source 1]",
    // The rest of an item.
    "The baselines used are:\n1. SVM; BERT [Source 1]\n2. Naive Bayes [Source 1]",
    "The baselines used are SVM and Naive Bayes. [Source 1]\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Deadlines [Source 1]",
  ]);

  // Every word above is checked: a count, the document, what the items are.
  for (const [fileName, source, answer] of [
    ["insurance.pdf", "The policy has three key exclusions: fire damage, water damage and theft.", "The policy has two key exclusions:\n1. Fire damage\n2. Water damage"],
    ["manual.pdf", "Within the following five minutes the operator shuts the valve and calls the supervisor.", "Within the following two minutes the operator:\n1. shuts the valve\n2. calls the supervisor"],
    ["plan.pdf", "Phase 1 key deliverables are a design and a prototype. Phase 2 key deliverables are a report and a training.", "Phase 2 key deliverables are: (1) a design, (2) a prototype."],
    ["采购合同.pdf", "买方有以下五项义务：付款、验收、保密、提供场地和办理进口手续。", "买方有以下三项义务：\n1. 付款\n2. 验收\n3. 保密"],
    ["采购合同.pdf", "第四条 甲方分三次付款。第五条 乙方应在交货时提供发票，并在验收前支付保证金。", "根据合同第四条，乙方应：\n1. 在交货时提供发票\n2. 在验收前支付保证金"],
    ["audit.pdf", "合同约定的付款期限为45天。实际付款期限为60天。", "根据合同：\n1. 付款期限为60天"],
    ["audit.pdf", "The contract gives 45 days to pay. In practice the buyer pays within 60 days and takes a discount.", "According to the contract, the buyer:\n1. pays within 60 days\n2. takes a discount"],
    ["rules.pdf", "The following acts are prohibited. Smoking is prohibited. Members may park in the yard. The prohibited acts are listed.", "Prohibited acts\n1. Members may park in the yard.\n2. Smoking is prohibited."],
  ]) {
    assertRefused([cite(1, fileName, source)], [answer.replace(/$|\n(?=\d)/g, (end) => ` [Source 1]${end}`)]);
  }

  // Which of the two contracts?
  assertRefused(LEASES, ["合同的条款如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]"]);

  // Nothing vouches for a bare verdict, so it stays a line that is not supported.
  const { claims } = evaluateClaimSupport({
    answerText: "Yes.\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]",
    citations: PAPER,
  });

  assert.deepEqual(claims.map(({ supported }) => supported), [false, true, true]);
});

test("a list whose items go on with a comma is one sentence", async () => {
  for (const list of ["(1) SVM and (2) Naive Bayes.", "(1) SVM, and (2) Naive Bayes.", "\n1. SVM,\n2. Naive Bayes", "\n1. SVM and\n2. Naive Bayes"]) {
    const answer = `The baselines used are: ${list} [Source 1]`;

    assert.equal(read(answer).length, 1, answer);
    assertHolds(PAPER, [answer]);
    assertRefused(PAPER, [answer.replace("Naive Bayes", "BERT")]);
  }

  // What is said after the last item is said of all of them.
  const PARTS = [cite(1, "warranty.pdf", "The warranty covers parts such as screens and hinges. Batteries are not covered.")];
  const PARTS_ZH = [cite(1, "保修.pdf", "保修部件包括屏幕和铰链。电池不在保修范围内。")];

  for (const [answer, citations, sentence] of [
    ["The following parts: (1) screens, (2) hinges and (3) batteries are not covered. [Source 1]", PARTS, "The following parts: screens, hinges and batteries are not covered"],
    ["以下部件：（1）屏幕、（2）铰链和（3）电池不在保修范围内。[来源 1]", PARTS_ZH, "以下部件: 屏幕、 铰链 和 电池不在保修范围内"],
  ]) {
    const { asked, passed } = await judgeWith(() => false, answer, citations);

    assert.deepEqual([passed, asked[0]], [false, [sentence]]);
  }
  assertRefused(PARTS, ["(1) screens, (2) hinges, and (3) batteries are not covered. [Source 1]"]);
  // A clause of its own inside an item: what do the items after it belong to?
  assert.equal(read("Covered: (1) screens; (2) batteries; not covered; (3) water damage. [Source 1]"), null);
});

test("an item is no part of the clause next to it", () => {
  for (const [source, above, right, wrong] of [
    ["Water is paid by the tenant; parking is paid by the landlord.", "Paid by the tenant:", "water", "parking"],
    ["Fees are due in March, fines are due in May.", "Due in March:", "fees", "fines"],
    ["Fees are due in March – fines are due in May.", "Due in March:", "fees", "fines"],
  ]) {
    const citations = [cite(1, "lease.pdf", source)];

    assertHolds(citations, [`${above}\n- ${right} [Source 1]`]);
    assertRefused(citations, [`${above}\n1. ${right} [Source 1]\n2. ${wrong} [Source 1]`]);
  }
});

test("a 'not' above a list is said of its items and of nothing else", () => {
  const sides = (first, second, layOut) =>
    layOut(["Water damage", first], ["Screen defects", second]);
  const layouts = [
    ([a, b], [c, d]) => `Not covered:\n1. ${a} [Source 1]\n2. ${b} [Source 1]\n\nCovered:\n1. ${c} [Source 1]\n2. ${d} [Source 1]`,
    ([, b], [c]) => `**Not covered:**\n- ${b}. [Source 1]\n\n**Covered:**\n- ${c}. [Source 1]`,
    ([a], [, d]) => `**Not covered:**\n- ${a}. [Source 1]\n\n**Covered:**\n- ${d}. [Source 1]`,
  ];

  for (const layOut of layouts.slice(1)) {
    assertHolds(WARRANTY, [sides("Battery defects", "Screen defects", layOut)]);
  }
  for (const layOut of layouts) {
    assertRefused(WARRANTY, [
      sides("Screen defects", "Battery defects", layOut),
    ]);
  }

  assertRefused(WARRANTY, [
    // The item says the opposite of the source, and the "not" stands above it.
    "- Water damage is not covered by the warranty [Source 1]\n  - Battery defects are covered by the warranty [Source 1]\n- The warranty lasts 2 years [Source 1]",
    "No, they are not:\n- Battery defects are covered by the warranty. [Source 1]",
    "Not covered by the warranty:\n1. Battery defects are covered by the warranty. [Source 1]\n2. Water damage is covered. [Source 1]",
    // The line above the names has no colon.
    "The warranty does not cover\n- Screen defects [Source 1]",
    "The warranty has two exclusions. [Source 1]\n1. Water damage [Source 1]\n2. Screen defects [Source 1]",
  ]);
  assertHolds(WARRANTY, [
    "Not covered by the warranty:\n1. Battery defects are not covered. [Source 1]\n2. Water damage is not covered. [Source 1]",
  ]);
  // It goes on in the items here.
  assertHolds(
    [cite(1, "guide.pdf", "The warranty does not apply if the seal is broken or the device was opened. The warranty does not cover damage that is caused by misuse. The warranty does not cover wear that was reported late.")],
    [
      "The warranty does not apply if:\n1. the seal is broken [Source 1]\n2. the device was opened [Source 1]",
      "The warranty does not cover:\n1. damage that is caused by misuse [Source 1]\n2. wear that was reported late [Source 1]",
    ]
  );
  // Two sentences above would be one claim, with one "not".
  assertRefused(
    [cite(1, "warranty.pdf", "The warranty does not cover wear or screens. The warranty covers hinges.")],
    ["The warranty does not cover wear. The warranty covers:\n1. screens [Source 1]\n2. hinges [Source 1]"]
  );
  assertRefused(
    [cite(1, "保修.pdf", "保修不包括磨损和屏幕。")],
    ["保修不包括磨损。保修包括：\n1. 屏幕[来源 1]\n2. 磨损[来源 1]"]
  );
  assertHolds(EXPENSES, [
    "可以报销的费用：\n1. 差旅费[来源 1]\n2. 餐费[来源 1]\n\n不可以报销的费用：\n1. 礼品费[来源 1]\n2. 罚款[来源 1]",
    "### 可以报销的费用\n- 差旅费[来源 1]\n\n### 不可以报销的费用\n- 礼品费[来源 1]",
    "可以报销的费用：\n1. 差旅费[来源 1]\n2. 餐费[来源 1]\n不可以报销的费用：\n1. 礼品费[来源 1]\n2. 罚款[来源 1]",
  ]);
  assertRefused(EXPENSES, [
    "可以报销的费用：\n1. 差旅费[来源 1]\n2. 娱乐费[来源 1]\n\n不可以报销的费用：\n1. 礼品费[来源 1]\n2. 罚款[来源 1]",
    "### 可以报销的费用\n- 餐费[来源 1]\n\n### 不可以报销的费用\n- 差旅费[来源 1]",
    "不可以报销的费用\n- 餐费[来源 1]",
    // The list ends where the next line begins.
    "不可以报销的费用：\n1. 礼品费[来源 1]\n2. 罚款[来源 1]\n娱乐费可以报销。[来源 1]",
    "可以报销的费用：\n1. 差旅费[来源 1]\n不可以报销的费用：\n1. 餐费[来源 1]",
    "不可以报销的费用：\n\n礼品费、罚款。[来源 1]\n\n娱乐费可以报销。[来源 1]",
  ]);
});

test("a number that counts no items is still checked", () => {
  assertRefused(
    [cite(1, "fees.pdf", "5% is the weekly fee. It is due at once.")],
    [
      "1.5% is the weekly fee. [Source 1]\n2.5% is the weekly fee. [Source 1]",
      "1．5% is the weekly fee. [Source 1]\n2．5% is the weekly fee. [Source 1]",
    ]
  );
  assertRefused(
    [cite(1, "annex.pdf", "The applicable paragraphs are named in Annex A.")],
    [
      "The applicable paragraphs are: 1. and 2. of Annex A. [Source 1]",
      "The applicable paragraphs are: 1., 2. and 3. of Annex A. [Source 1]",
    ]
  );
  assertRefused(
    [cite(1, "lease.pdf", "3. 4. 2020 is the first day of the lease.")],
    ["1. 2. 2020 is the first day of the lease. [Source 1]", "1.\n2. 2020 is the first day of the lease. [Source 1]"]
  );
  // "sites 1, 2, and 3." and "section 4.2." end a sentence of an item.
  assertRefused(
    [cite(1, "rebate.pdf", "The buyer pays within 45 days. The discount applies to sites 1 and 5. The fees are set out in section 7. The supplier pays the transport.")],
    [
      "1. The buyer pays within 45 days.\n2. The discount applies to sites 1, 2, and 3. The supplier pays the transport.\n\n[Source 1]",
      "1. The buyer pays within 45 days. [Source 1]\n2. The fees are set out in section 1.2. The supplier pays the transport. [Source 1]",
      "The discount applies to: sites 1, 2, and 3. The supplier pays the transport. [Source 1]",
    ]
  );
  for (const [document, answer] of [
    ["该标准适用于：二线城市、三线城市。一线城市除外。", "该标准适用于：\n一、二线城市[来源 1]\n二、三线城市[来源 1]"],
    ["已封闭的楼：2号楼。", "已封闭的楼：\n1、2号楼[来源 1]"],
    ["已封闭的楼栋：2、3号楼。1号楼照常开放。", "已封闭的楼栋：1、2、3号楼。[来源 1]"],
    ["亏损的季度：三季度。一季度盈利。", "亏损的季度：\n一、三季度[来源 1]"],
    ["本次设置的奖项为：二、三等奖。", "本次设置的奖项为：一、二、三等奖。[来源 1]"],
    ["停课班级：（3）班、（4）班。（1）班、（2）班正常上课。", "停课班级：（1）班、（2）班。[来源 1]"],
  ]) {
    assertRefused([cite(1, "通知.pdf", document)], [answer]);
  }
  assertHolds(CONTRACT, ["1、45天内付款[来源 1]\n2、30天书面通知[来源 1]"]);

  // The place in a ranking.
  assertRefused(TEAMS, ["The top teams are:\n1. Bears [Source 1]\n2. Lions [Source 1]"]);
  assertHolds(TEAMS, ["The top teams are:\n- Bears [Source 1]\n- Lions [Source 1]"]);
  assertRefused(
    [cite(1, "联赛.pdf", "球队排名：狮队、熊队。狮队是第一名。")],
    ["球队排名：\n1. 熊队[来源 1]\n2. 狮队[来源 1]"]
  );
  // Who of the two pays when.
  for (const above of ["The prices of A and B are respectively:", "甲方和乙方的付款期限分别为："]) {
    assert.equal(read(`${above}\n1. 45 [Source 1]\n2. 30 [Source 1]`), null);
  }
  assert.equal(read("基线模型分别为：\n1. SVM [Source 1]\n2. BERT [Source 1]").length, 2);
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
    "- The baselines used are: (1) SVM; (2) BERT. [Source 1]",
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
    // The sentences above say opposite things, or call the items unsupported.
    "The following is not true. The main points are:\n1. The office has two floors. [Source 1]\n2. The baselines are SVM and Naive Bayes. [Source 1]",
    "Unsupported:\n1. The office has two floors. [Source 1]\n2. The baselines are SVM and Naive Bayes. [Source 1]",
    // An item that says something to a reader and nothing to the check.
    "The baselines used are:\n1. SVM [Source 1]\n2. yes [Source 1]",
  ]) {
    assert.equal(readListsOut({ answerText, citations: PAPER, shareLabels: true }), null, answerText);
    assertRefused(PAPER, [answerText]);
  }
});

test("a source given once for a list is the source of its items", () => {
  const given = [
    "The baselines used are:\n1. SVM\n2. Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\n[Source 1]",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nSource: [Source 1]",
    "The baselines used are [Source 1]:\n1. SVM\n2. Naive Bayes",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office has two floors. [Source 1]",
  ];

  assertHolds(PAPER, given);
  assertRefused(PAPER, given.map((answer) => answer.replace("Naive Bayes", "BERT")));
  assertRefused(PAPER, [
    // Not when another item has one.
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes\n\nThe office has two floors. [Source 1]",
    "1. The office opened in 2019.\n2. The office has two floors. [Source 1]\n3. We propose BERT, a new model. [Source 1]",
    // Not from another list or sentence.
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nBaselines are used [Source 1]:\n1. SVM\n2. Naive Bayes",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office has two floors. [Source 1]\n- The baselines used are SVM and Naive Bayes. [Source 1]",
    "The office has two floors. [Source 1]\n- The baselines used are SVM and Naive Bayes.",
    "The office has two floors.\n\nThe office opened in 2019. [Source 1]\n\n1. The office opened in 2019. [Source 1]\n2. The baselines used are SVM and Naive Bayes. [Source 1]",
  ]);

  // An item with a source of its own keeps to it.
  assertHolds(PASSAGES, [
    "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1]\n[Source 2]",
    "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1, Source 2]",
    "1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The garden is open to visitors.\n\n[Source 2]",
  ]);
  assertRefused(PASSAGES, [
    "1. The office opened in 2019.\n2. The garden is open to visitors.\n\n[Source 1]\n[Source 2]",
    "1. The garden is open to visitors. [Source 1]\n2. The office opened in 2019.\n\n[Source 2]",
    // The words that open the list are not in the source they are given.
    "The baselines used are [Source 2]:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
  ]);

  process.env.RAG_CLAIM_SOURCE_INHERITANCE = "false";
  try {
    assertRefused(PAPER, given);
    assertHolds(PAPER, ["The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]"]);
  } finally {
    process.env.RAG_CLAIM_SOURCE_INHERITANCE = "true";
  }
});

test("the answer as it is written comes first, and stays the result when the reading fails too", () => {
  const written = (answerText, citations, options) => evaluateWrittenClaims({ answerText, citations, ...options });
  const unchanged = [
    // Holds as it is written, numbers and all.
    ["The parts are: 1. an encoder; 2. a decoder. [Source 1]", [cite(1, "parts.pdf", "The parts are: 1. an encoder; 2. a decoder. The parts are an encoder and a decoder.")]],
    ["- The office opened in 2019. [Source 1]\n- The office has two floors. [Source 1]", PAPER],
    ["The policy states that leave is paid. [Source 1]", [cite(1, "policy.pdf", "The policy states that leave is paid.")]],
    // Fails both ways.
    ["The baselines used are:\n1. SVM [Source 1]\n2. BERT [Source 1]", PAPER],
  ];

  for (const [answerText, citations] of unchanged) {
    assert.deepEqual(evaluateClaimSupport({ answerText, citations }), written(answerText, citations));
  }

  // A comparison answer has checks of its own.
  const comparison = {
    comparisonAnalysisSummary: { comparedDocIds: ["paper.pdf"], explicitConflictPairs: [] },
  };
  const numbered = "1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]";

  assertHolds(PAPER, [numbered]);
  assert.deepEqual(
    evaluateClaimSupport({ answerText: numbered, citations: PAPER, ...comparison }),
    written(numbered, PAPER, comparison)
  );
  assert.ok(written(numbered, PAPER, comparison).unsupportedClaimCount > 0);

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
  ]) {
    readListsOut({ answerText, citations: PAPER });
  }

  // Too much to check once for each item, and more than a string can hold.
  const items = Array.from({ length: 9000 }, (_, index) => `- item ${index}`).join("\n");

  for (const above of ["long ".repeat(400), "long ".repeat(20_000)]) {
    assert.equal(readListsOut({ answerText: `${above}:\n${items}`, citations: PAPER }), null);
  }
  assert.ok(performance.now() - started < 5000);
});

test("an answer that holds is delivered as the model wrote it, without its bare verdict", () => {
  const list = "The baselines used are:\n\n1. **SVM** [Source 1]\n2. Naive Bayes [Source 1]";

  for (const [answerText, delivered] of [
    [list, list],
    [`Yes. ${list}`, list],
    [`**Yes.**\n\n${list}\n\nThe office has two floors.  [Source 1]`, `${list}\n\nThe office has two floors.  [Source 1]`],
    [`Yes, ${list}`, `Yes, ${list}`],
  ]) {
    const { abstained, changed, claimSupport, text } = finalizeGroundedAnswer({ answerText, citations: PAPER });

    assert.deepEqual({ abstained, changed, text }, { abstained: false, changed: text !== answerText, text: delivered });
    assert.equal("reading" in claimSupport, false);
  }
  // The verdict stands inside a sentence here: the sentences of the reading, without it.
  assert.equal(
    finalizeGroundedAnswer({ answerText: `**Yes.** ${list}\n\n**Summary**\n\nThe office has two floors. [Source 1]`, citations: PAPER }).text,
    "The baselines used are: **SVM**. [Source 1]\nThe baselines used are: Naive Bayes. [Source 1]\nSummary\nThe office has two floors. [Source 1]"
  );
});

test("a list that ends one finding of a research brief does not run into the next", () => {
  const verify = (second) =>
    runFinalAnswerVerification({
      agentMode: "research_brief",
      citations: PAPER,
      docIds: ["paper.pdf"],
      researchBrief: {
        findings: ["The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]", second].map((text) => ({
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
  const answer = "The supplier is not liable for loss of profit. [Source 1]\n\nThe supplier is liable for:\n1. delays [Source 1]\n2. defects [Source 1]\n";

  await runWithAgentEventSink(
    (event) => events.push(event),
    () =>
      runWithAnswerDraftChannel(async () => {
        const drafts = createAnswerDraftReleaser({ citations: POLICY });

        drafts.completionOptions.onAttemptStart();
        drafts.completionOptions.onTextDelta(answer);
        drafts.finish(answer);
      })
  );

  assert.ok(holds(answer, POLICY));
  assert.deepEqual(
    events.filter(({ type }) => type === "answer_draft").map(({ draft }) => draft.text),
    ["The supplier is not liable for loss of profit. [Source 1]", "delays. [Source 1]", "defects. [Source 1]"]
  );
});

test("the claim judge is asked about the sentences of a list, not about its numbers", async () => {
  const list = (days) =>
    `The main terms are:\n1. **Notice**: Both sides can end the deal with ${days} days of notice. [Source 1]\n**2. Payment**: Invoices fall due after 45 days. [Source 1]`;
  const sentences = [
    "The main terms are: **Notice**: Both sides can end the deal with 12 days of notice",
    "The main terms are: **Payment**: Invoices fall due after 45 days",
  ];
  const { asked, claimSupport, passed } = await judgeWith(() => true, list(12), POLICY);

  assert.deepEqual([passed, asked, "reading" in claimSupport], [true, [sentences], false]);

  // One refused: the answer as it is written is judged as before.
  const asWritten = sentences.map((sentence) => sentence.replace("The main terms are: ", "").replace("**P", "P"));
  const refused = await judgeWith((claim) => !claim.includes("Notice"), list(12), POLICY);

  assert.deepEqual([refused.passed, refused.asked], [false, [sentences, asWritten]]);

  // A number that is not in the evidence, above a list or in it: no verdict could save the list.
  for (const answer of [list(21), list(12).replace("main", "two main")]) {
    const { asked: calls, passed: held } = await judgeWith(() => true, answer, POLICY);

    assert.equal(held, false);
    assert.ok(!calls.flat().some((claim) => claim.startsWith("The")), answer);
  }

  // A bare verdict is not for the judge, and keeps no list from it.
  const withVerdict = await judgeWith(() => true, `Yes.\n\n${list(12)}`, POLICY);

  assert.deepEqual([withVerdict.passed, withVerdict.asked], [true, [sentences]]);

  // Nothing to judge, and no second text to ask about without a list.
  for (const [answer, claims] of [
    ["1. The supplier is liable for delays and defects. [Source 1]\n2. The supplier is not liable for loss of profit. [Source 1]", []],
    ["According to the policy, invoices fall due after 45 days. [Source 1]", [["According to the policy, invoices fall due after 45 days"]]],
  ]) {
    assert.deepEqual((await judgeWith(() => true, answer, POLICY)).asked, claims);
  }

  // The trace names the call that was made, also when only the reading had claims to judge.
  const once = await judgeWith(() => false, "The main terms are:\n1. Both sides can end the deal.\n2. Invoices fall due.\n\n[Source 1]", POLICY);

  assert.deepEqual([once.claimSupport.judge.status, once.asked.length], ["judged", 1]);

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

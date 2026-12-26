import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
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
// out as sentences (self-check/list-reading.js): the numbers that count the
// items are no facts, and the line above a list belongs to every item. A list
// that can be read in two ways is refused as before.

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
    openers: ["", "The main terms are:\n", "Here's a summary of the policy:\n\n", "The three main terms are:\n"],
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
    openers: ["", "合同的主要条款如下：\n", "根据合同，主要约定了以下三点：\n\n"],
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

test("the layout of a list does not change what holds", () => {
  for (const { citations, openers, right, wrong } of LISTS) {
    for (const opener of openers) {
      const answers = [
        ...[...LAYOUTS, ...ON_ONE_LINE].map((layOut) => (items) => opener + layOut(items)),
        ...ON_ONE_LINE.map((layOut) => (items) => opener.trimEnd() + layOut(items)),
      ];

      for (const answer of answers) {
        assertHolds(citations, [answer(right)]);
        assertRefused(citations, wrong.map((item) => answer([right[0], item, right[2]])));
      }
    }
  }
});

test("the words between two items belong to neither", () => {
  assertHolds(CONTRACT, [
    "1. 任何一方可提前30天书面通知对方解除本合同[来源 1]；\n2. 买方应在收到发票后45天内付款[来源 1]；以及\n3. 买方承担运费。[来源 1]",
    "1. 任何一方可提前30天书面通知对方解除本合同[来源 1]；\n2. 买方承担运费。[来源 1]",
  ]);
  assertHolds(PAPER, [
    "The baselines used are:\n1. SVM [Source 1]; and\n2. Naive Bayes [Source 1]",
    "The baselines used are: (1) SVM, and (2) Naive Bayes. [Source 1]",
  ]);
});

test("the line above a list belongs to every item", () => {
  assertHolds(PAPER, [
    "The baselines used are:\n- SVM [Source 1]\n- Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM; 2. Naive Bayes. [Source 1]",
    "The baselines used are\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Baselines are used.\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Yes. The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Yes.\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]",
    // What follows the list is a statement of its own.
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\nThe office has two floors. [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\nIt opened in 2019. [Source 1]",
  ]);
  assertRefused(PAPER, [
    "The baselines used are:\n- SVM [Source 1]\n- BERT [Source 1]",
    "The baselines used are:\n1. SVM; 2. BERT. [Source 1]",
    "The baselines used are: (1) SVM; (2) BERT. [Source 1]",
    "The baselines used are\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are [Source 1]:\n1. SVM [Source 1]\n2. BERT [Source 1]",
    // The rest of an item, or one more item below the list.
    "The baselines used are:\n1. SVM; BERT [Source 1]\n2. Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\nBERT [Source 1]",
    // A sentence with a source above a list opens it when the items are names.
    "The baselines used are SVM and Naive Bayes. [Source 1]\n1. SVM [Source 1]\n2. BERT [Source 1]",
    // A verdict, a heading and the name of a document say something as items.
    "The baselines used are:\n1. SVM [Source 1]\n2. yes [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Deadlines [Source 1]",
    "1. The office opened in 2019. [Source 1]\n2. paper.pdf [Source 1]",
  ]);
  assertHolds(POLICY, [
    "The supplier is liable for:\n1. delays. Either party may terminate this agreement by giving 12 days written notice. [Source 1]\n2. defects [Source 1]",
  ]);
  assertRefused(POLICY, ["The supplier is not liable for:\n1. delays [Source 1]\n2. loss of profit [Source 1]"]);

  // A line opens a list without a colon as well.
  assertRefused(
    [cite(1, "rules.pdf", "The following acts are prohibited. Smoking is prohibited. Members may park in the yard. The prohibited acts are listed.")],
    ["The following acts are prohibited. [Source 1]", "Prohibited acts"].map(
      (line) => `${line}\n1. Members may park in the yard. [Source 1]\n2. Smoking is prohibited. [Source 1]`
    )
  );

  // Nothing vouches for a bare verdict, so it stays a line that is not supported.
  const { claims } = evaluateClaimSupport({
    answerText: "Yes.\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]",
    citations: PAPER,
  });

  assert.deepEqual(claims.map(({ supported }) => supported), [false, true, true]);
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
  assertHolds(EXPENSES, [
    "可以报销的费用：\n1. 差旅费[来源 1]\n2. 餐费[来源 1]\n\n不可以报销的费用：\n1. 礼品费[来源 1]\n2. 罚款[来源 1]",
    "### 可以报销的费用\n- 差旅费[来源 1]\n\n### 不可以报销的费用\n- 礼品费[来源 1]",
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

test("a line is left out only when it says no more than that a list follows", () => {
  const underEnglish = (opener) =>
    `${opener}\n1. The buyer pays within 45 days after receipt of the invoice. [Source 1]\n2. The supplier is liable for delays and defects. [Source 1]`;
  const underChinese = (opener) =>
    `${opener}\n1. 买方应在收到发票后45天内付款。[来源 1]\n2. 买方承担运费 [来源 1]`;

  assertHolds(
    POLICY,
    [
      "Here are the key points:",
      "**Main terms**:",
      "The policy's two main terms are:",
      "There are two key policy terms:",
      "The policy states the following two points:",
      "According to the policy, the terms are as follows:",
      "Based on the provided documents, here is a summary of the main provisions:",
      "The policy states the following:",
      "The document contains these terms:",
      "In summary:",
    ].map(underEnglish)
  );
  assertHolds(
    CONTRACT,
    [
      "《采购合同》的主要条款如下：",
      "合同中的关键条款有：",
      "合同主要约定了以下两点：",
      "文中提到以下几点：",
      "主要包括以下几个方面：",
      "以下是合同的关键要点：",
      "根据合同约定：",
      "答案如下：",
    ].map(underChinese)
  );
  assertRefused(
    POLICY,
    [
      "The policy does not contain the following terms:",
      "The policy excludes the following:",
      "The policy may include these terms:",
      "The most important terms are:",
      "The four main terms are:",
      "The policy lists two terms:",
      "The buyer agrees within the following 2 weeks:",
      "The two documents state the following:",
      "Policy 2 states the following:",
      "Terms of policy-a:",
      "The first policy states the following:",
      "The following items are included:",
      "The policy covers:",
      "The policy is based on the following documents:",
      // The cited document is no contract.
      "The contract states the following:",
    ].map(underEnglish)
  );
  assertRefused(
    CONTRACT,
    [
      "合同没有约定以下内容：",
      "合同不包括以下内容：",
      "其他条款如下：",
      "合同的基本条款如下：",
      "合同主要约定了以下四点：",
      "以下2个月内：",
      "两份合同约定如下：",
      "合同二条款如下：",
      "合同第二条约定：",
      "主要材料包括：",
      "《租赁合同》的主要条款如下：",
      "审计报告的内容如下：",
    ].map(underChinese)
  );

  // A length of time counts no items.
  assertRefused(
    [cite(1, "terms.pdf", "Within the following three weeks the buyer pays the invoice and returns the goods.")],
    ["Within the following two weeks the buyer:\n1. pays the invoice [Source 1]\n2. returns the goods [Source 1]"]
  );
  assertRefused(
    [cite(1, "合同.pdf", "买方应在以下3个月内完成：付款、验收。")],
    ["买方应在以下2个月内完成：\n1. 付款[来源 1]\n2. 验收[来源 1]"]
  );

  // Above names it is what the answer says about them, also when one item is a sentence.
  assertRefused(POLICY, [
    "The policy contains the following clauses:\n1. Delays [Source 1]\n2. Defects. [Source 1]",
    "The policy includes the following terms:\n1. 12 days written notice [Source 1]\n2. The supplier is liable for delays and defects. [Source 1]",
    "The policy includes the following terms:\n1. Use of subcontractors that is allowed [Source 1]\n2. Delays [Source 1]",
  ]);
  assertRefused(CONTRACT, [
    "合同包括以下条款：\n1. 违约金[来源 1]\n2. 运费[来源 1]",
    "合同包括以下条款：\n1. 5%违约金条款[来源 1]\n2. 45天账期[来源 1]",
    "合同的主要条款如下：\n1. 采购合同.pdf。[来源 1]\n2. 买方承担运费 [来源 1]",
  ]);

  const isLeftOutAbove = (opener, item) =>
    readListsOut({ answerText: `${opener}\n- ${item}\n- ${item}`, citations: PAPER }) === `- ${item}\n- ${item}`;

  for (const [opener, sentences, names] of [
    [
      "The main terms are:",
      ["The buyer pays within 45 days", "Damage is covered", "The seal may break when the device is opened"],
      ["60 days payment term", "Use of subcontractors", "Damage that is caused by misuse", "Terms and conditions", "Freedom to apply for leave"],
    ],
    [
      "主要条款如下：",
      ["买方应在45天内付款", "供应商承担运费", "付款期限为45天"],
      ["45天账期", "禁止转包条款", "供应商承担的运费", "买方应支付的费用", "供应商提供担保的义务"],
    ],
  ]) {
    for (const item of sentences) assert.ok(isLeftOutAbove(opener, item), item);
    for (const item of names) assert.ok(!isLeftOutAbove(opener, item), item);
  }

  // Which of the two contracts, or what each document says, is for the judge.
  assertRefused(LEASES, [
    "合同的条款如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]",
    "文档的内容如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]",
  ]);
  assertHolds(LEASES, ["主要内容如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]"]);
  assertRefused(TWO, ["These documents say:\n1. The rent is 100 euros per month. [Source 1]\n2. The price is 200 euros. [Source 2]"]);
});

test("a list below the name of a document is checked under that name", () => {
  const answer = (rent, price, name = (text) => `**${text}**`) =>
    [
      name("lease.pdf"),
      `1. The rent is ${rent} euros per month. [Source 1]`,
      "2. The tenant pays a deposit of 300 euros. [Source 1]",
      "",
      name("purchase.pdf"),
      `1. The price is ${price} euros. [Source 2]`,
      "2. The buyer pays within 45 days. [Source 2]",
    ].join("\n");

  assertHolds(TWO, [answer(100, 200), answer(100, 200, (text) => `### ${text}:`)]);
  assertRefused(TWO, [answer(100, 100)]);

  for (const [lease, contract] of [["### 租赁合同.pdf", "### 采购合同.pdf"], ["《租赁合同》：", "《采购合同》："]]) {
    const below = (rent) => `${lease}\n1. ${rent}[来源 1]\n2. 租金为每月100元。[来源 1]\n\n${contract}\n- 价款为每月200元。[来源 2]`;

    assertHolds(LEASES, [below("租金为每月100元。")]);
    assertRefused(LEASES, [below("租金为每月200元。")]);
  }

  // A heading inside a section is no way out of it.
  assertRefused(TWO, [
    "## Differences\n* Key findings:\n- The rent is 100 euros per month. [Source 1]\n- The buyer pays within 45 days. [Source 2]",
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
    "The baselines used are:\n- SVM\n  - BERT [Source 1]\n- Naive Bayes [Source 1]",
    // Text between the items, or right below one.
    "1. The office opened in 2019. [Source 1]\n\nIt has two floors. [Source 1]\n\n2. We propose BERT. [Source 1]",
    "1. SVM [Source 1]\n2. Naive Bayes [Source 1]\nBERT [Source 1]",
    "1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\n   BERT [Source 1]",
    "- SVM\n\n[Source 1]\n\n- Naive Bayes\n\n[Source 1]",
    // A line with a colon and no list right below it.
    "The baselines used are:\n\nSVM and Naive Bayes. [Source 1]",
    "The baselines used are [Source 1]:\n\n**paper.pdf**\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]\n\nThe baselines used are [Source 1]:",
    // Two sentences above: the first may be the one that says what the items are.
    "There are two baselines. The names are:\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The following is not true. The main points are:\n1. The office has two floors. [Source 1]\n2. The baselines are SVM and Naive Bayes. [Source 1]",
    // Names after a list that a line opens: more of its items?
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\n**paper.pdf**\n1. BERT [Source 1]\n2. SVM [Source 1]",
  ]) {
    assert.equal(readListsOut({ answerText, citations: PAPER, shareLabels: true }), null, answerText);
    assertRefused(PAPER, [answerText]);
  }
  // What an item counts in a style of its own stays in the item.
  const items = ["The baselines used are: (a) SVM and (b) Naive Bayes. [Source 1]", "The office has two floors. [Source 1]"];

  assert.equal(
    readListsOut({ answerText: `1. ${items[0]}\n2. ${items[1]}`, citations: PAPER }),
    items.join("\n")
  );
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
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office has two floors. [Source 1]\n- The baselines used are SVM and Naive Bayes. [Source 1]",
    "The office has two floors. [Source 1]\n- The baselines used are SVM and Naive Bayes.",
    "The office has two floors.\n\nThe office opened in 2019. [Source 1]\n\n1. The office opened in 2019. [Source 1]\n2. The baselines used are SVM and Naive Bayes. [Source 1]",
  ]);

  // The sentence right above a list goes with its first item.
  assertHolds(PAPER, ["The office has two floors.\n1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The office has two floors. [Source 1]"]);
  assertRefused(PAPER, ["The office has three floors.\n1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The office has two floors. [Source 1]"]);

  // An item with a source of its own keeps to it.
  assertHolds(PASSAGES, [
    "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1]\n[Source 2]",
    "1. The office opened in 2019.\n2. The office has two floors.\n\n[Source 1, Source 2]",
    "1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The garden is open to visitors.\n\n[Source 2]",
    "The main findings are [Source 2]:\n1. The baselines used are SVM and Naive Bayes. [Source 1]\n2. The garden is open to visitors.",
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

test("words that only point at the only document need no evidence", () => {
  assertHolds(POLICY, [
    "According to the policy, the supplier is liable for delays and defects. [Source 1]",
    "Based on the provided documents, the supplier is liable for delays and defects. [Source 1]",
    "The policy states that the supplier is liable for delays and defects. [Source 1]",
  ]);
  assertHolds(CONTRACT, [
    "根据合同，买方应在收到发票后45天内付款。[来源 1]",
    "合同规定：买方应在收到发票后45天内付款。[来源 1]",
    "根据《采购合同》第八条的约定，任何一方可提前30天书面通知对方解除本合同。[来源 1]",
  ]);
  assertRefused(POLICY, [
    "According to the policy, the supplier is liable for loss of profit. [Source 1]",
    // The cited document is another one.
    "According to the contract, the supplier is liable for delays and defects. [Source 1]",
  ]);
  assertRefused(CONTRACT, [
    "根据合同，买方应在收到发票后60天内付款。[来源 1]",
    "根据合同第九条，任何一方可提前30天书面通知对方解除本合同。[来源 1]",
    "根据《租赁合同》，买方应在收到发票后45天内付款。[来源 1]",
  ]);
  for (const [fileName, answer] of [
    // What an audit says was done is not what the contract says.
    ["审计报告.pdf", "根据合同，付款期限为60天。[来源 1]"],
    ["audit.pdf", "根据合同，付款期限为60天。[来源 1]"],
    ["采购合同补充协议.pdf", "根据《采购合同》，付款期限为60天。[来源 1]"],
  ]) {
    assertRefused([cite(1, fileName, "合同约定的付款期限为45天。实际付款期限为60天。")], [answer]);
  }
  // A name that says nothing about its kind may be the contract.
  assertHolds([cite(1, "2024-001.pdf", "付款期限为45天。")], ["根据合同，付款期限为45天。[来源 1]"]);
  // "By source" and "by content" are criteria here.
  assertRefused(
    [cite(1, "数据规范.pdf", "按照来源，数据分为内部数据和外部数据。按照格式，数据分为结构化数据和非结构化数据。")],
    ["按照来源，数据分为结构化数据和非结构化数据。[来源 1]", "按照内容，数据分为结构化数据和非结构化数据。[来源 1]"]
  );
  // Which of the two, or both?
  assertRefused(LEASES, ["根据合同，价款为每月200元。[来源 2]", "根据《租赁合同》，价款为每月200元。[来源 2]"]);
  assertRefused(TWO, ["These documents say that the price is 200 euros. [Source 2]"]);
});

test("the answer as it is written comes first, and stays the result when the reading fails too", () => {
  const written = (answerText, citations, options) => evaluateWrittenClaims({ answerText, citations, ...options });
  const unchanged = [
    // Holds as it is written, numbers and all.
    ["The parts are: 1. an encoder; 2. a decoder. [Source 1]", [cite(1, "parts.pdf", "The parts are: 1. an encoder; 2. a decoder.")]],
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

  // Nothing to read out, too much of it, and what is no answer at all.
  for (const answerText of ["", null, undefined, "One line. [Source 1]", "One line.\n\n\n  Another. [Source 1]"]) {
    assert.equal(readListsOut({ answerText, citations: PAPER }), null);
  }
  assert.equal(readListsOut({ answerText: `${"long ".repeat(400)}:\n${"- one more item\n".repeat(400)}`, citations: PAPER }), null);
  assert.equal(
    readListsOut({ answerText: "The pairs are:\n\n1. SVM vs. BERT [Source 1]\n2. Naive Bayes [Source 1]", citations: PAPER }),
    "The pairs are: SVM vs. BERT [Source 1]\nThe pairs are: Naive Bayes [Source 1]"
  );
});

test("reading takes no longer when the answer is made of marks or spaces", () => {
  // Without its limits: 38 s for the first, minutes for the second, no end for the last.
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

  assert.ok(performance.now() - started < 5000);
});

test("an answer that holds is delivered as the model wrote it", () => {
  const answerText = "According to the policy, the main terms are:\n1. The supplier is liable for delays and defects. [Source 1]\n2. The buyer pays within 45 days after receipt of the invoice. [Source 1]";
  const { abstained, changed, text } = finalizeGroundedAnswer({ answerText, citations: POLICY });

  assert.deepEqual({ abstained, changed, text }, { abstained: false, changed: false, text: answerText });
});

test("without its bare verdict an answer keeps its headings and what is below them", () => {
  const answerText = [
    "Yes.",
    "",
    "**lease.pdf**",
    "1. The rent is 100 euros per month. [Source 1]",
    "2. The tenant pays a deposit of 300 euros. [Source 1]",
    "",
    "**purchase.pdf**",
    "- The price is 200 euros. [Source 2]",
  ].join("\n");
  const { changed, claimSupport, text } = finalizeGroundedAnswer({ answerText, citations: TWO });

  assert.equal(changed, true);
  assert.equal(
    text,
    [
      "**lease.pdf**",
      "The rent is 100 euros per month. [Source 1]",
      "The tenant pays a deposit of 300 euros. [Source 1]",
      "**purchase.pdf**",
      "The price is 200 euros. [Source 2]",
    ].join("\n")
  );
  assert.equal("reading" in claimSupport, false);
});

test("drafts of a streamed answer go by what is written", async () => {
  const events = [];
  const answer = "According to the policy, the supplier is liable for delays and defects. [Source 1]\nThe supplier is not liable for loss of profit. [Source 1]\n";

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
    ["The supplier is not liable for loss of profit. [Source 1]"]
  );
});

test("the claim judge is asked about the sentences of a list, not about its numbers", async () => {
  const asked = [];
  const judgeWith = (isSupported) => {
    asked.length = 0;
    resetClaimJudgeCache();
    process.env.RAG_CLAIM_JUDGE = "llm";
    configureOpenAIProvider({
      completeText: async (prompt) => {
        const claims = [...prompt.matchAll(/^Claim (\d+) \(.*?\): (?:- )?(.*)$/gm)];

        asked.push(claims.map(([, , text]) => text));
        return JSON.stringify({
          verdicts: claims.map(([, index, text]) => ({ claim: Number(index), reason: "", supported: isSupported(text) })),
        });
      },
    });
  };
  const check = (text, citations = POLICY) =>
    evaluateDocumentEvidenceWithJudge({
      docIds: [citations[0].docId],
      maxRequiredDocCoverage: 1,
      ragResult: { ok: true, value: { citations, text } },
    });
  const list = (days) =>
    `The main terms are:\n1. **Notice**: Both sides can end the deal with ${days} days of notice. [Source 1]\n**2. Payment**: Invoices fall due after 45 days. [Source 1]`;
  // "fall due" is no verb the reader knows: the line above stays with it.
  const sentences = [
    "**Notice**: Both sides can end the deal with 12 days of notice",
    "The main terms are: **Payment**: Invoices fall due after 45 days",
  ];

  judgeWith(() => true);
  const { claimSupport, passed } = await check(list(12));

  assert.equal(passed, true);
  assert.deepEqual(asked, [sentences]);
  assert.equal("reading" in claimSupport, false);

  // One refused: the answer as it is written is judged as before.
  const asWritten = ["Payment**: Invoices fall due after 45 days"];

  judgeWith((text) => !text.includes("Notice"));
  assert.equal((await check(list(12))).passed, false);
  assert.deepEqual(asked, [sentences, asWritten]);

  // A number that is not in the evidence: no verdict could save the list.
  judgeWith(() => true);
  assert.equal((await check(list(21))).passed, false);
  assert.deepEqual(asked, [asWritten]);

  // Which contract is meant is for the judge to say, and what it says of names.
  for (const [answer, citations, claims] of [
    [
      "合同的条款如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]",
      LEASES,
      ["合同的条款如下: 租金为每月100元", "合同的条款如下: 价款为每月200元"],
    ],
    [
      "合同包括以下条款：\n1. 45天账期[来源 1]\n2. 5%违约金[来源 1]",
      CONTRACT,
      ["合同包括以下条款: 45天账期", "合同包括以下条款: 5%违约金"],
    ],
  ]) {
    judgeWith(() => true);
    assert.equal((await check(answer, citations)).passed, true);
    assert.deepEqual(asked, [claims]);
  }

  // Nothing to judge.
  judgeWith(() => true);
  assert.equal((await check("1. The supplier is liable for delays and defects. [Source 1]\n2. The supplier is not liable for loss of profit. [Source 1]")).passed, true);
  assert.deepEqual(asked, []);

  // Without a list there is no second text to ask about.
  judgeWith(() => false);
  assert.equal((await check("According to the policy, invoices fall due after 45 days. [Source 1]")).passed, false);
  assert.deepEqual(asked, [["According to the policy, invoices fall due after 45 days"]]);

  // The trace names the call that was made, also when only the reading had claims to judge.
  const once = "The main terms are:\n1. Both sides can end the deal.\n2. Invoices fall due.\n\n[Source 1]";

  judgeWith(() => false);
  assert.equal((await check(once)).claimSupport.judge.status, "judged");
  assert.equal(asked.length, 1);

  // A judge that is down is not asked about both texts.
  let calls = 0;
  configureOpenAIProvider({
    completeText: async () => {
      calls += 1;
      throw new Error("down");
    },
  });
  const down = async (text) => {
    calls = 0;
    const { claimSupport: result, passed: held } = await check(text);

    assert.deepEqual([held, result.judge.status], [false, "failed"]);
    return calls;
  };

  resetClaimJudgeCache();
  assert.equal(await down(list(12)), await down("Invoices fall due. [Source 1]"));
});

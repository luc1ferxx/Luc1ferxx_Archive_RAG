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
// items are no facts, and the line above a list belongs to every item.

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
    "The baselines used are: 1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "1. The office opened in 2019. 2. The office has two floors. [Source 1]",
    "The baselines used are\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "The baselines used are:\n1.\nSVM [Source 1]\n2.\nNaive Bayes [Source 1]",
    "Baselines are used.\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Yes. The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
    "Yes.\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]",
    // And to what is below it when no list is.
    "The baselines used are:\n\nSVM and Naive Bayes. [Source 1]",
    // Only to the items of its own list.
    "- The baselines used are:\n  - SVM [Source 1]\n  - Naive Bayes [Source 1]\n- The office opened in 2019. [Source 1]",
    "1. The baselines used are:\n(1) SVM [Source 1]\n(2) Naive Bayes [Source 1]\n2. The office opened in 2019. [Source 1]",
    "1. The baselines used are: (1) SVM; (2) Naive Bayes. [Source 1]\n2. The office opened in 2019. [Source 1]",
    "1. The baselines used are: (1) SVM; (2) Naive Bayes. [Source 1] 2. The office opened in 2019. [Source 1]",
    "1. The office opened in 2019. [Source 1]\n2. The baselines used are: 1. SVM; 2. Naive Bayes. [Source 1]\n3. The office has two floors. [Source 1]",
    "1. The baselines used are:\n- SVM [Source 1]\n- Naive Bayes [Source 1]\n2. The office opened in 2019. [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\nThe office opened in 2019. [Source 1]",
    // A sentence of its own above a list, or beside the line that opens it.
    "The office opened in 2019. [Source 1]\n\n1. The office has two floors. [Source 1]\n2. We propose BERT, a new model. [Source 1]",
    "The office opened in 2019. The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]",
  ]);
  assertRefused(PAPER, [
    "The baselines used are:\n- SVM [Source 1]\n- BERT [Source 1]",
    "The baselines used are:\n1. SVM; 2. BERT. [Source 1]",
    "The baselines used are: (1) SVM; (2) BERT. [Source 1]",
    "The baselines used are: 1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are [Source 1]\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are [Source 1]:\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "1. The baselines used are:\n   (a) SVM [Source 1]\n   (b) BERT [Source 1]\n2. The office opened in 2019. [Source 1]",
    // The rest of an item: behind a semicolon, on the next line, below a blank one.
    "The baselines used are:\n1. SVM; BERT [Source 1]\n2. Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\nBERT [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes [Source 1]\n\n   BERT [Source 1]",
    // A sentence with a source above a list is the opener of its bare names only.
    "The baselines used are SVM and Naive Bayes. [Source 1]\n1. SVM [Source 1]\n2. BERT [Source 1]",
    // The line is above a heading that the list is below.
    "The baselines used are:\n- Key findings:\n  - SVM [Source 1]\n  - BERT [Source 1]",
    "The baselines used are:\n\n**paper.pdf**\n1. SVM [Source 1]\n2. BERT [Source 1]",
    "The baselines used are [Source 1]:\n\n**paper.pdf**\n1. SVM [Source 1]\n2. BERT [Source 1]",
    // A verdict, a heading and the name of a document say something as items.
    "The baselines used are:\n1. SVM [Source 1]\n2. yes [Source 1]",
    "The baselines used are:\n1. SVM [Source 1]\n2. Deadlines [Source 1]",
    "1. The office opened in 2019. [Source 1]\n2. paper.pdf [Source 1]",
    // Opens nothing.
    ...["The baselines used are [Source 1]:", "We propose SVM:", "We propose SVM:\n\n**paper.pdf**"].map(
      (line) => `1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]\n\n${line}`
    ),
  ]);
  assertRefused(POLICY, [
    "The supplier is not liable for:\n1. delays [Source 1]\n2. loss of profit [Source 1]",
    "The supplier is liable for:\n1. delays [Source 1]\n2. defects [Source 1]\nDeadlines [Source 1]",
    "Not covered:\n\nThe supplier is liable for:\n\ndelays and defects. [Source 1]",
  ]);
  assertHolds(POLICY, [
    "The supplier is liable for:\n1. delays. Either party may terminate this agreement by giving 12 days written notice. [Source 1]\n2. defects [Source 1]",
  ]);

  const rules = [
    cite(1, "rules.pdf", "The following acts are prohibited. Smoking is prohibited. Members may park in the yard."),
  ];

  assertRefused(rules, [
    "The following acts are prohibited. [Source 1]\n1. Smoking is prohibited. [Source 1]\n2. Members may park in the yard. [Source 1]",
  ]);

  // Nothing vouches for a bare verdict, so it stays a line that is not supported.
  const { claims } = evaluateClaimSupport({
    answerText: "Yes.\n1. The office opened in 2019. [Source 1]\n2. The office has two floors. [Source 1]",
    citations: PAPER,
  });

  assert.deepEqual(claims.map(({ supported }) => supported), [false, true, true]);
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
      "The two documents state the following:",
      "Policy 2 states the following:",
      "Terms of policy-a:",
      "The first policy states the following:",
      "The following items are included:",
      "The policy contains:",
      "The policy is based on the following documents:",
    ].map(underEnglish)
  );
  assertRefused(
    CONTRACT,
    [
      "合同没有约定以下内容：",
      "合同不包括以下内容：",
      "其他条款如下：",
      "合同主要约定了以下四点：",
      "两份合同约定如下：",
      "合同二条款如下：",
      "合同第二条约定：",
      "主要材料包括：",
      "《租赁合同》的主要条款如下：",
    ].map(underChinese)
  );

  assertHolds(POLICY, [
    "According to the policy, the main terms are:\n\n**policy.pdf**\n1. The supplier is liable for delays and defects. [Source 1]\n2. 12 days written notice [Source 1]",
    "The main terms are:\n1. 12 days written notice [Source 1]\n2. The supplier is liable for delays and defects. [Source 1]",
  ]);

  // Above names alone it is what the answer says about them.
  assertRefused(POLICY, [
    "The policy contains the following clauses:\n1. Delays [Source 1]\n2. Defects. [Source 1]",
    "The policy contains the following clauses:\n\n**policy.pdf**\n1. Delays [Source 1]\n2. Defects [Source 1]",
  ]);
  assertRefused(CONTRACT, [
    "合同包括以下条款：\n1. 违约金[来源 1]\n2. 运费[来源 1]",
    "合同的主要条款如下：\n1. 采购合同.pdf。[来源 1]\n2. 买方承担运费 [来源 1]",
  ]);
  // A kind of document says which one is meant.
  assertRefused(LEASES, ["合同的条款如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]"]);
  assertHolds(LEASES, ["文档的内容如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]"]);
});

test("a list below the name of a document is checked under that name", () => {
  const answer = (rent, price, name = (text) => `**${text}**`) =>
    [
      "Here is a summary of the documents:",
      "",
      name("lease.pdf", 1),
      `   1. The rent is ${rent} euros per month. [Source 1]`,
      "   2. The tenant pays a deposit of 300 euros. [Source 1]",
      name("purchase.pdf", 2),
      `   1. The price is ${price} euros. [Source 2]`,
      "   2. The buyer pays within 45 days. [Source 2]",
    ].join("\n");
  const numbered = (text, number) => `${number}. **${text}**:`;

  assertHolds(TWO, [answer(100, 200), answer(100, 200, numbered)]);
  assertRefused(TWO, [
    answer(100, 100),
    answer(100, 100, numbered),
    answer(100, 200, (text, number) => numbered(["purchase.pdf", "lease.pdf"][number - 1], number)),
  ]);

  for (const [lease, contract] of [["### 租赁合同.pdf", "### 采购合同.pdf"], ["《租赁合同》：", "《采购合同》："]]) {
    const below = (rent) => `各文档的主要内容如下：\n\n${lease}\n- ${rent}[来源 1]\n${contract}\n- 价款为每月200元。[来源 2]`;

    assertHolds(LEASES, [below("租金为每月100元。")]);
    assertRefused(LEASES, [below("租金为每月200元。")]);
  }

  const remote = (rank, name) =>
    cite(rank, `policy-${name}.pdf`, `Policy ${name}: employees may work remotely 3 days a week.`);

  // Under this heading the same term is no difference.
  assertRefused([remote(1, "A"), remote(2, "B")], [
    "Here is a summary:\n- **Difference:**\n  - Policy A: employees may work remotely 3 days a week. [Source 1]\n  - Policy B: employees may work remotely 3 days a week. [Source 2]",
  ]);
  // A heading inside a section is no way out of it.
  assertRefused(TWO, [
    "## Differences\n* Key findings:\n- The rent is 100 euros per month. [Source 1]\n- The buyer pays within 45 days. [Source 2]",
  ]);
});

test("a number that counts no items is still checked", () => {
  assertRefused(PAPER, [
    "1. The office opened in 2019. [Source 1]",
    "2. The office opened in 2019. [Source 1]",
    "1. The office opened in 2019. [Source 1]\n3. The office has two floors. [Source 1]",
    "2. The office opened in 2019. [Source 1]\n3. The office has two floors. [Source 1]",
    "1. The office opened in 2019. [Source 1]\n(2) The office has two floors. [Source 1]",
    "Floor: 1. Office: 2. The office opened in 2019. [Source 1]",
  ]);
  // The only item of a list that a line announces.
  assertHolds(PAPER, ["The baselines used are:\n1. SVM [Source 1]"]);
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
  assertRefused([cite(1, "楼宇.pdf", "已封闭的楼：2号楼。")], ["已封闭的楼：\n1、2号楼[来源 1]"]);
  assertHolds(CONTRACT, ["1、45天内付款[来源 1]\n2、30天书面通知[来源 1]"]);
  // Without a colon "1." may end a sentence, and the judge would not see it.
  assert.equal(
    readListsOut({ answerText: "Team A won 3, 1. Team B won 4, 2. Both played at home. [Source 1]", citations: TEAMS }),
    null
  );
  // The place in a ranking.
  assertRefused(TEAMS, ["The top teams are:\n1. Bears [Source 1]\n2. Lions [Source 1]"]);
  assertHolds(TEAMS, ["The top teams are:\n- Bears [Source 1]\n- Lions [Source 1]"]);
});

test("a source given once for a list is the source of its items", () => {
  const given = [
    "The baselines used are:\n1. SVM\n2. Naive Bayes [Source 1]",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\n[Source 1]",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nSource: [Source 1]",
    "The baselines used are [Source 1]:\n1. SVM\n2. Naive Bayes",
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office opened in 2019. [Source 1]",
  ];

  assertHolds(PAPER, given);
  assertRefused(PAPER, given.map((answer) => answer.replace("Naive Bayes", "BERT")));
  assertRefused(PAPER, [
    // Not when another item has one.
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes",
    "The baselines used are:\n1. SVM [Source 1]\n2. Naive Bayes\n\nThe office opened in 2019. [Source 1]",
    "1. The office opened in 2019.\n2. The office has two floors. [Source 1]\n3. We propose BERT, a new model. [Source 1]",
    // Not from another list or sentence.
    "The baselines used are:\n1. SVM\n2. Naive Bayes\n\nThe office opened in 2019. [Source 1]\n- The office has two floors. [Source 1]",
    "The office opened in 2019. [Source 1]\n- The office has two floors.",
    "The office has two floors.\n\nThe office opened in 2019. [Source 1]\n\nThe office has two floors. [Source 1]\n\n1. We propose BERT, a new model. [Source 1]\n2. The baselines used are SVM and Naive Bayes. [Source 1]",
    "The main findings are [Source 1]:\n\nThe office opened in 2019.\n\nThe office has two floors.",
    // The place of a source inside a list says whose it is.
    "The baselines used are:\n- SVM\n\n[Source 1]\n\n- Naive Bayes\n\n[Source 1]",
  ]);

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
  assertHolds(LEASES, ["根据文档，价款为每月200元。[来源 2]"]);
  assertRefused(POLICY, ["According to the policy, the supplier is liable for loss of profit. [Source 1]"]);
  assertRefused(CONTRACT, [
    "根据合同，买方应在收到发票后60天内付款。[来源 1]",
    "根据合同第九条，任何一方可提前30天书面通知对方解除本合同。[来源 1]",
    "根据《租赁合同》，买方应在收到发票后45天内付款。[来源 1]",
  ]);
  // Which of the two?
  assertRefused(LEASES, ["根据合同，价款为每月200元。[来源 2]", "根据《租赁合同》，价款为每月200元。[来源 2]"]);
});

test("the answer as it is written comes first, and stays the result when the reading fails too", () => {
  const written = (answerText, citations, options) => evaluateWrittenClaims({ answerText, citations, ...options });
  const unchanged = [
    // Holds as it is written, numbers and all.
    ["The parts are: 1. an encoder; 2. a decoder. [Source 1]", [cite(1, "parts.pdf", "The parts are: 1. an encoder; 2. a decoder.")]],
    ["- The office opened in 2019. [Source 1]\n- The office has two floors. [Source 1]", PAPER],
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
  assert.equal(
    readListsOut({ answerText: "The baseline is:\n\nBERT [Source 1]", citations: PAPER }),
    "The baseline is: BERT [Source 1]"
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
        const claims = [...prompt.matchAll(/^Claim (\d+) \(.*?\): (.*)$/gm)];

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
  const sentences = [
    "**Notice**: Both sides can end the deal with 12 days of notice",
    "**Payment**: Invoices fall due after 45 days",
  ];

  judgeWith(() => true);
  assert.equal((await check(list(12))).passed, true);
  assert.deepEqual(asked, [sentences]);

  // One refused: the answer as it is written is judged as before.
  const asWritten = ["Payment**: Invoices fall due after 45 days"];

  judgeWith((text) => !text.includes("Notice"));
  assert.equal((await check(list(12))).passed, false);
  assert.deepEqual(asked, [sentences, asWritten]);

  // A number that is not in the evidence: no verdict could save the list.
  judgeWith(() => true);
  assert.equal((await check(list(21))).passed, false);
  assert.deepEqual(asked, [asWritten]);

  // Which contract is meant is for the judge to say.
  judgeWith(() => true);
  assert.equal(
    (await check("合同的条款如下：\n1. 租金为每月100元。[来源 1]\n2. 价款为每月200元。[来源 2]", LEASES)).passed,
    true
  );
  assert.deepEqual(asked, [["合同的条款如下: 租金为每月100元", "合同的条款如下: 价款为每月200元"]]);

  // Nothing to judge.
  judgeWith(() => true);
  assert.equal((await check("1. The supplier is liable for delays and defects. [Source 1]\n2. The supplier is not liable for loss of profit. [Source 1]")).passed, true);
  assert.deepEqual(asked, []);
});

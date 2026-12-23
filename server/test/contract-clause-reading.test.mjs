import assert from "node:assert/strict";
import test from "node:test";
import { bindContractEvidence, createContractTaskPlan, evaluateContractTask } from "../rag/contract-task-plan.js";

// One contract, one clause field: the value read, or the status that says why not.
const read = (field, ...texts) => {
  const row = { field, docId: "A", fileName: "a.pdf" };
  bindContractEvidence({ evidence: [row] }, texts.map((text, i) => ({ docId: "A", pageNumber: i + 1, text })), []);
  return row.status === "verified" ? row.value : row.status;
};

test("ordinary clause wordings are read with their figure, or left unread on purpose", () => {
  for (const [field, expected, text] of [
    ["notice_days", 30, "Either party may terminate this agreement on thirty (30) days written notice to the other party."],
    ["notice_days", 90, "Either party may terminate this Agreement upon ninety (90) days' prior written notice."],
    ["notice_days", 30, "Either party may terminate this Agreement with 30 days' advance notice."],
    ["notice_days", 60, "This Agreement may be terminated by either party on 60 calendar days' written notice."],
    ["notice_days", 30, "Termination notice period: thirty (30) days."],
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 (thirty) days' written notice."],
    ["notice_days", 45, "The termination notice period shall be 45 calendar days."],
    ["notice_days", 30, "任何一方解除本合同，应提前30日书面通知对方。"],
    ["notice_days", 30, "解约须提前 30 天以书面形式通知对方。"],
    ["notice_days", 30, "任何一方终止本协议，须提前30天书面通知对方。"],
    ["notice_days", 60, "本合同期满前，任一方如需解约，应至少提前60个自然日以书面形式通知对方。"],
    ["notice_days", 30, "任何一方可提前三十（30）日书面通知对方解除本合同。"],
    ["notice_days", 60, "任何一方均可提前60个自然日以书面形式通知对方终止本合同。"],
    ["notice_days", 30, "通知期限为30日。"],
    ["notice_days", 30, "任何一方拟终止本合同的，应于终止日前30日书面通知对方。"],
    ["payment_days", 30, "Customer shall pay each invoice within thirty (30) days of receipt."],
    ["payment_days", 30, "Customer shall pay each invoice within 30 (thirty) days of receipt."],
    ["payment_days", 45, "Invoices are due net 45."],
    ["payment_days", 30, "All fees are due net thirty (30) days from the invoice date."],
    ["payment_days", 30, "Payment terms: net 30 days."],
    ["payment_days", 60, "All amounts are due and payable within 60 days after the invoice date."],
    ["payment_days", 30, "甲方应在收到发票后30日内付款。"],
    ["payment_days", 30, "甲方应在收到发票后30天内支付全部款项。"],
    ["payment_days", 30, "乙方应在收到甲方发票后三十（30）日内支付。"],
    ["payment_days", 30, "账期为30日。"],
    ["liability_months", 12, "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim."],
    ["liability_months", 12, "In no event shall either party's liability exceed the amounts paid or payable in the 12 months before the event giving rise to liability."],
    ["liability_months", 3, "Supplier's liability for data loss is capped at 3 months of fees."],
    ["liability_months", 12, "乙方的赔偿责任以本合同项下已付服务费的12个月为限。"],
    ["liability_months", 12, "乙方的赔偿责任上限为合同签订前十二（12）个月内甲方已支付的服务费总额。"],
    // Another unit is not a count of days or months, and a figure in words is not converted.
    ["notice_days", "missing", "Either party may terminate this Agreement on not less than 3 months' written notice."],
    ["notice_days", "missing", "Either party may terminate this Agreement upon ten (10) business days' written notice."],
    ["notice_days", "missing", "任何一方欲终止本协议，须提前30个工作日书面通知对方。"],
    ["notice_days", "missing", "Either party may terminate this Agreement upon thirty days' written notice."],
    ["payment_days", "missing", "Invoices are payable within 10 business days of receipt."],
    ["liability_months", "missing", "Each party's liability is limited to the fees paid in the one (1) year preceding the claim."],
    // No pattern's clause shape holds the figure: it belongs to something else, or the wording is not known.
    ["notice_days", "missing", "A party wishing to end this Agreement must notify the other party in writing 45 days beforehand."],
    ["notice_days", "missing", "Notice of termination must be given at least 30 days before the intended termination date."],
    ["notice_days", "missing", "The determination of fees requires 30 days written notice."],
    ["notice_days", "missing", "Customer may terminate this Agreement upon written notice if Supplier fails to cure within thirty (30) days after written notice of the breach."],
    // A sentence about a breach states a cure period, wherever the breach stands; the general clause beside it is read.
    ["notice_days", "missing", "Customer may terminate this Agreement immediately if Supplier fails to remedy a material breach after receiving 30 days written notice."],
    ["notice_days", "missing", "If the breach is not cured, the other party may terminate this Agreement upon 30 days' written notice."],
    ["notice_days", 60, "Either party may terminate this Agreement upon 60 days' written notice. Customer may terminate this Agreement immediately if Supplier fails to remedy a material breach after receiving 30 days written notice."],
    ["notice_days", "missing", "Upon a material breach by either party, the other party may terminate this Agreement on 10 days' written notice."],
    ["notice_days", "missing", "Either party may terminate this Agreement upon thirty (30) days' written notice if the other party materially breaches this Agreement."],
    ["notice_days", "missing", "If Supplier fails to pay then, without prejudice to any other remedy, Customer may terminate this Agreement on 10 days' written notice."],
    ["notice_days", "missing", "The non-breaching Party may terminate this Agreement upon ten (10) days' written notice."],
    ["notice_days", "missing", "Either party may terminate this Agreement upon 15 days' written notice of a material breach."],
    ["notice_days", "missing", "If Customer does not pay an invoice when due, Supplier may terminate this Agreement upon 10 days' written notice."],
    ["notice_days", "missing", "If Customer is in arrears, Supplier may terminate this Agreement upon 10 days' written notice."],
    ["notice_days", "missing", "甲方不付款的，乙方可提前10日书面通知解除合同。"],
    ["notice_days", "missing", "Either party may terminate this Agreement upon 10 days' written notice if the other party becomes or is declared insolvent."],
    ["notice_days", "missing", "Either party may terminate this Agreement for cause upon thirty (30) days' written notice."],
    ["notice_days", "missing", "甲方欠款的，乙方可提前10日书面通知解除合同。"],
    ["notice_days", "missing", "乙方有下列情形之一的，甲方有权提前10日书面通知乙方解除本合同：（一）破产或清算；（二）逾期交货超过15日。"],
    // The same words where they state no breach.
    ["notice_days", 30, "Customer may terminate this Agreement upon 30 days' prior written notice and shall not pay any early termination fee."],
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' written notice, and immediately if the other party becomes insolvent."],
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' written notice to the other party or, in the event of a breach, immediately."],
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' prior written notice, and may terminate this Agreement immediately if the other party becomes bankrupt."],
    ["notice_days", 30, "This Agreement may be terminated (a) by either party upon 30 days' written notice, (b) immediately upon the bankruptcy of either party."],
    ["notice_days", 60, "Tenant may terminate this Lease upon sixty (60) days' prior written notice, provided that Tenant is not in arrears of Rent."],
    ["notice_days", 30, "After the Initial Term, the Services will be invoiced monthly in arrears and either party may terminate this Agreement upon 30 days' written notice."],
    ["notice_days", 90, "Supplier may terminate this Agreement for any reason other than Customer's non-payment by giving 90 days' written notice."],
    ["notice_days", 30, "甲方有权在不支付任何违约金的情况下，提前30日书面通知乙方解除本合同。"],
    ["notice_days", 30, "乙方在结清全部欠款的前提下，可提前30日书面通知甲方解除本合同。"],
    ["notice_days", 30, "除一方破产外，任何一方均可提前30日书面通知对方解除本合同。"],
    ["notice_days", "missing", "Either party may terminate this Agreement upon 15 days' written notice, if the other party materially breaches this Agreement."],
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' written notice. Customer may terminate this Agreement upon 90 days' written notice following a material breach by Supplier."],
    ["notice_days", "missing", "甲方逾期付款的，乙方有权提前7日书面通知甲方解除本合同。"],
    ["notice_days", "missing", "乙方未按约定交付的，甲方有权解除本合同，但应提前5日书面通知乙方。"],
    ["payment_days", "missing", "逾期付款的，甲方应在收到发票催告后5日内支付违约金。"],
    // A breach word that states no condition is boilerplate: the general clause is read.
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' written notice even if the other party is not in breach."],
    ["notice_days", 30, "任何一方如需提前终止本合同，应提前30日书面通知对方，否则应承担违约责任。"],
    ["notice_days", 30, "Without prejudice to any other rights or remedies, the Customer may terminate this Agreement at any time by giving 30 days' written notice to the Supplier."],
    ["notice_days", 30, "Either party may terminate this Agreement, without prejudice to its other remedies, upon 30 days' written notice."],
    ["notice_days", 60, "Except in the case of a material breach, either party may terminate this Agreement upon sixty (60) days' prior written notice."],
    ["notice_days", 45, "12 Default and Termination Either party may terminate this Agreement for any reason upon 45 days' written notice."],
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' written notice, or immediately if the other party breaches this Agreement."],
    // "the last day notice may be given" is no period beside the real one.
    ["notice_days", 30, "Either party may terminate this Agreement upon 30 days' written notice. Termination takes effect on the last day notice may be given."],
    ["notice_days", "missing", "本合同终止后30日内，乙方应以书面形式通知甲方账户余额。"],
    ["notice_days", "missing", "本协议终止之日书面通知对方。"],
    ["notice_days", "missing", "如需解除合同，应在当月15日前书面通知对方。"],
    ["notice_days", "missing", "如需终止本协议，应于每月15日书面通知对方。"],
    // The same day of the month as extracted text often has it: a space, 的 or 第 before the figure.
    ["notice_days", "missing", "如需解除合同，应在当月 15 日前书面通知对方。"],
    ["notice_days", "missing", "如需解除合同，应在每月的15日前书面通知对方。"],
    ["notice_days", "missing", "解除合同应于次月第 15 日前书面通知对方。"],
    ["payment_days", "missing", "乙方应在收到发票后的次月10日内完成付款。"],
    ["payment_days", "missing", "乙方应在收到发票后的次月（10）日内完成付款。"],
    // The day in numerals: no period either, and no second clause beside a real period.
    ["notice_days", "missing", "如需解除合同，应在每月十五（15）日前书面通知对方。"],
    ["payment_days", "missing", "乙方应在收到发票后的次月十（10）日内完成付款。"],
    ["notice_days", 30, "如需解除合同，应在当月十五日前书面通知对方。任何一方可提前30日书面通知对方解除本合同。"],
    ["payment_days", "missing", "Fees are payable every 30 days in arrears."],
    ["liability_months", "missing", "乙方承担赔偿责任，并在3个月内支付违约金及相关费用。"],
    ["liability_months", 12, "The Supplier's total liability shall be limited to the contract value for the preceding 12 months."],
    ["liability_months", 12, "乙方承担的赔偿责任以前十二（12）个月的合同金额为限。"],
    ["liability_months", 12, "Supplier's liability is limited to the fees paid in the first 12 months following the Effective Date."],
    ["liability_months", 12, "Supplier's liability is limited to 12 months' payments."],
    // Months after an event are a duration, and insurance is no cap.
    ["liability_months", "missing", "Customer's liability to pay the amounts due shall survive for 12 months after termination."],
    ["liability_months", "missing", "Supplier shall maintain public liability insurance in an amount of not less than five million pounds for 12 months."],
    ["liability_months", "missing", "乙方的赔偿责任以合同金额为限，质保期为12个月，以验收为限。"],
    ["liability_months", "missing", "Supplier shall maintain general liability coverage in amounts customary in the industry for at least 24 months."],
    // A warranty period names no fees.
    ["liability_months", "missing", "Supplier's liability for defective Goods is limited to repair or replacement within 24 months or refund of the price."],
    ["liability_months", "missing", "Warranty liability is limited to 12 months from delivery."],
    ["liability_months", "missing", "保修责任以交付后12个月为限。"],
    ["liability_months", "missing", "保修责任以交付后12个月为限，维修费用由乙方承担。"],
    // Two clauses side by side, read or only seen: neither gives the contract's value.
    ["notice_days", "conflict", "Either party may terminate this Agreement upon ten (10) business days' written notice. Customer may terminate any order on 5 days written notice."],
    ["notice_days", "conflict", "Either party may terminate this Agreement on not less than 3 months' written notice. Customer may terminate any order on 5 days written notice."],
    ["notice_days", "conflict", "Either party may terminate this Agreement upon 30 (thirty) days' written notice. Customer may terminate any order on 5 days written notice."],
    ["notice_days", "conflict", "Either party may terminate this Agreement on two (2) weeks' written notice. Customer may terminate any order on 5 days written notice."],
    ["notice_days", "conflict", "Either party may terminate at any time on one (1) month's written notice. Customer may terminate any order on 5 days written notice."],
    ["notice_days", "conflict", "The termination notice period is 3 months. Customer may terminate any order on 5 days written notice."],
    ["notice_days", "conflict", "任何一方欲终止本协议，须提前30个工作日书面通知对方。试用期内终止合作的，应提前3天书面通知对方。"],
    ["notice_days", "conflict", "任何一方终止本协议，须提前三十天书面通知对方。试用期内终止合作的，应提前3天书面通知对方。"],
    ["notice_days", "conflict", "本合同期满前，任一方如需解约，应至少提前60个自然日以书面形式通知对方。试用期内终止合作的，应提前3天书面通知对方。"],
    ["payment_days", "conflict", "Customer shall pay each invoice within thirty (30) days of receipt. The deposit is payable within 5 days of signature."],
    ["payment_days", "conflict", "Invoices are payable within 10 business days of receipt. The deposit is payable within 5 days of signature."],
    ["payment_days", "conflict", "甲方应在收到发票后10个工作日内付款。定金应在收票后3天内付款。"],
    ["liability_months", "conflict", "Each party's liability is limited to the fees paid in the one (1) year preceding the claim. Supplier's liability for data loss is capped at 3 months of fees."],
    ["liability_months", "conflict", "乙方的责任上限为1年的服务费。数据丢失的赔偿上限为3个月的服务费。"],
    ["liability_months", "conflict", "乙方的赔偿责任以前1年内已付服务费为限。数据丢失的赔偿上限为3个月的服务费。"],
    // Known limit (the shortcut in bindContractEvidence): a main clause in an unknown wording is not seen, so the side clause gives the value.
    ["notice_days", 5, "A party wishing to end this Agreement must notify the other party in writing 45 days beforehand. Customer may terminate any Statement of Work on 5 days written notice."],
  ]) assert.equal(read(field, text), expected, text);
});

// The rule was widened and narrowed by single sentences, and each time broke others: cross them in both directions.
test("a breach that is the condition hides the figure wherever it stands; beside a right to end at will it hides nothing", () => {
  const conditional = [
    ...["fails to pay any invoice", "is in material breach", "is in arrears", "becomes insolvent", "does not pay the fees when due", "is not performing its duties"].flatMap(breach => [
      `If the other party ${breach}, a party may terminate this Agreement upon 10 days' written notice.`,
      ...["", " to the other party", ", without liability"].flatMap(middle => ["if", "where", "provided that"].map(word =>
        `Either party may terminate this Agreement upon 10 days' written notice${middle}, ${word} the other party ${breach}.`)),
    ]),
    ...["逾期付款", "不支付任何一期租金", "不支付利息", "欠付租金", "未付清款项", "破产", "违约"].flatMap(breach => [
      `如乙方${breach}，甲方可提前10日书面通知乙方解除本合同。`,
      `乙方${breach}的，除承担违约责任外，甲方可提前10日书面通知乙方解除本合同。`,
      `乙方${breach}的，甲方可要求支付违约金，也可提前10日书面通知乙方解除本合同。`,
    ]),
  ];
  const atWill = [
    ...["", "Other than in the event of insolvency, ", "The Services are invoiced monthly in arrears and "].flatMap(head =>
      ["", " without paying any termination fee", ", and immediately if the other party becomes insolvent", ", and may terminate immediately if the other party fails to pay", ", or immediately if the other party is in breach", ", provided that it is not in arrears"]
        .map(tail => `${head}either party may terminate this Agreement upon 30 days' written notice${tail}.`)),
    ...["", "除一方破产外，", "在不支付任何违约金的情况下，", "在结清全部欠款的前提下，", "无论对方是否违约，"].flatMap(head =>
      ["", "，双方互不支付违约金", "，一方破产的，另一方可立即解除合同"].map(tail => `${head}任何一方可提前30日书面通知对方解除本合同${tail}。`)),
  ];
  assert.deepEqual(conditional.filter(text => read("notice_days", text) !== "missing"), []);
  assert.deepEqual(atWill.filter(text => read("notice_days", text) !== 30), []);
});

test("two different values in one contract are a conflict that cites both quotes and blocks the to-do", () => {
  const other = "Either party may terminate this agreement on ninety (90) days written notice to the other party.";
  const main = "Either party may terminate this Agreement on not less than sixty (60) days' notice in writing.";
  const side = "Customer may terminate any Statement of Work on 5 days written notice.";
  const mainQuote = /on not less than sixty \(60\) days' notice$/;
  const sideQuote = /^terminate any Statement of Work on 5 days written notice$/;
  for (const [text, quotes] of [
    // Either order: the quotes follow the document, and neither clause is chosen.
    [main + " " + side, [mainQuote, sideQuote]],
    [side + " " + main, [sideQuote, mainQuote]],
    // The main clause stands 107 characters after "terminate". It was unread, and the side clause gave "相差 85 天".
    ["Either party may terminate this Agreement, in whole or in part, for any reason or for no reason, at its sole discretion, upon sixty (60) days' prior written notice. Customer may terminate any Statement of Work on 5 days written notice.",
      [/upon sixty \(60\) days' prior written notice$/, /^terminate any Statement of Work on 5 days written notice$/]],
    // The main clause spells its figure. It is seen, so the side clause cannot stand in for it ("相差 0 天").
    ["Either party may terminate this Agreement upon twenty days' written notice. Termination of a pilot order requires 90 days written notice.",
      [/upon twenty days' written notice$/, /^Termination of a pilot order requires 90 days written notice$/]],
  ]) {
    const plan = createContractTaskPlan({ fields: ["notice_days"], risk: false, write: true,
      condition: { field: "notice_days", operator: "gt", threshold: 60, actual: null, met: null } },
    [{ docId: "A", fileName: "a.pdf" }, { docId: "B", fileName: "b.pdf" }]);
    const sources = [];
    bindContractEvidence(plan, [{ docId: "A", pageNumber: 3, text }, { docId: "B", pageNumber: 3, text: other }], sources);
    assert.equal(evaluateContractTask(plan, { canApprove: true }),
      "解约通知期 — 「a.pdf」 原文存在冲突 [Source 1] [Source 2]，「b.pdf」 90 天 [Source 3]。\n证据不完整，未提交待办审批。");
    assert.deepEqual(plan.evidence.map(row => [row.status, row.value]), [["conflict", null], ["verified", 90]]);
    assert.deepEqual(sources.map(source => [source.rank, source.docId, source.pageNumber]), [[1, "A", 3], [2, "A", 3], [3, "B", 3]]);
    quotes.forEach((quote, i) => assert.match(sources[i].excerpt, quote));
    assert.equal(plan.goals.at(-1).status, "blocked");
    assert.equal(plan.condition.met, null);
  }
});

test("the same value twice is one value, the same unread clause twice is missing, and a later read can clear a conflict", () => {
  assert.equal(read("notice_days", "Either party may terminate this Agreement on 30 days written notice.", "Termination notice period: 30 days."), 30);
  assert.equal(read("notice_days", "Either party may terminate upon thirty days' notice.", "Either party may terminate upon thirty days' notice."), "missing");
  // The evidence is rebuilt on every read: a row that was a conflict keeps no stale ranks.
  const row = { field: "notice_days", docId: "A", fileName: "a.pdf" };
  const page = text => [{ docId: "A", pageNumber: 1, text }];
  bindContractEvidence({ evidence: [row] }, page("Terminate on 30 days notice. Terminate on 60 days notice."), []);
  assert.deepEqual(row.conflictRanks, [1, 2]);
  bindContractEvidence({ evidence: [row] }, page("Terminate on 30 days notice."), []);
  assert.deepEqual([row.status, row.value, row.sourceRank, "conflictRanks" in row], ["verified", 30, 1, false]);
});

test("a page that is one long run of numerals does not hold the event loop", () => {
  const page = "终止".repeat(60) + "十".repeat(400_000);
  const startedAt = performance.now();
  assert.equal(read("notice_days", page), "missing");
  // Milliseconds; more than 5 s when the runs were unbounded.
  assert.ok(performance.now() - startedAt < 2000);
});

test("a page of termination words costs a few times what ordinary clause text costs", () => {
  const cost = (words) => {
    const page = words.repeat(Math.ceil(5000 / words.length));
    return Math.min(...Array.from({ length: 5 }, () => {
      const startedAt = performance.now();
      assert.equal(read("notice_days", page), "missing");
      return performance.now() - startedAt;
    }));
  };
  // A ratio, so a slow machine changes nothing: about 7, and 30 when a lookbehind ran at every character.
  const ratio = cost("终止") / cost("甲方有权终止本合同并解除相关附件，乙方应在解约后配合办理交接手续、退还全部资料及设备，");
  assert.ok(ratio < 15, `ratio ${ratio}`);
});

test("a contract that lists figure after figure is a conflict with five quotes, not a source per figure", () => {
  const row = { field: "notice_days", docId: "A", fileName: "a.pdf" };
  const sources = [];
  const text = Array.from({ length: 40 }, (_, i) => `Customer may terminate order ${"x".repeat(i)} on ${i + 1} days notice.`).join(" ");
  bindContractEvidence({ evidence: [row] }, [{ docId: "A", pageNumber: 1, text }], sources);
  assert.deepEqual([row.status, row.conflictRanks, sources.length], ["conflict", [1, 2, 3, 4, 5], 5]);
});

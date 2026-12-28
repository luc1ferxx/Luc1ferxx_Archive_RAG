import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { claimNumbersAppearInEvidence } from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport } from "../rag/self-check/evaluate.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";

// A right answer was refused for "5 percent" where the source has "5%", for "8 AM" and "8 a.m.", for a
// "Specifically," before the sentence. In the tables below the right statement stands beside the wrong one
// that differs from it as little: the first is delivered, the second is not.

const FLAGS = ["RAG_CLAIM_JUDGE", "RAG_CLAIM_SOURCE_INHERITANCE"];
const saved = FLAGS.map((name) => process.env[name]);

before(() => {
  process.env.RAG_CLAIM_JUDGE = "off";
  process.env.RAG_CLAIM_SOURCE_INHERITANCE = "true";
});

after(() => {
  FLAGS.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name];
    else process.env[name] = saved[index];
  });
});

// Whether the answer is delivered as it is. Checked twice: the server also cites the
// beginning of the text on one line.
const isDelivered = (answerText, ...sources) => {
  const [text, textWithExcerpt] = [
    (source) => ({ evidenceText: source }),
    (source) => ({ evidenceText: source, excerpt: source.replace(/\s+/g, " ").slice(0, 220) }),
  ].map((cite) => {
    const citations = sources.map((source, index) => ({
      rank: index + 1,
      docId: `doc-${index + 1}`,
      fileName: `report-${index + 1}.pdf`,
      pageNumber: 1,
      ...cite(source),
    }));
    const claimSupport = evaluateClaimSupport({ answerText, citations });

    return claimSupport.checked && getBlockingClaims(claimSupport.claims).length === 0
      ? finalizeGroundedAnswer({ answerText, citations, claimSupport }).text
      : null;
  });

  assert.equal(textWithExcerpt, text, `${answerText} <- ${sources}`);
  assert.ok(text === null || text === answerText, `${answerText} -> ${text}`);
  return text !== null;
};
const cite = (statement) => statement.replace(/([.。])$/, " [Source 1]$1");
/** Each line: a source, statements it supports, "|", statements it does not. */
const checkTable = (table) => {
  for (const [source, right, wrong] of table) {
    for (const [statements, expected] of [[right, true], [wrong, false]]) {
      for (const statement of statements) {
        assert.equal(isDelivered(cite(statement), source), expected, `${statement} <- ${source}`);
      }
    }
  }
};

test("an amount, a share or a measure is the same in every notation, and only that one", () => {
  checkTable([
    ["The interest is 5% per year.",
      ["The interest is 5 percent per year.", "The interest is five percent a year.", "The interest is 5 per cent per year."],
      ["The interest is 6 percent per year.", "The interest is 5 percent per month.", "The interest is 5 percentage points per year."]],
    ["The budget is $5,000,000.",
      ["The budget is 5 million dollars.", "The budget is $5m.", "The budget is five million US dollars.", "The budget is USD 5,000,000."],
      ["The budget is 5 million euros.", "The budget is $5 billion.", "The budget is $500,000.", "The budget is 5 million Canadian dollars."]],
    ["The profit was 5 million euros.", ["The profit was €5m."], ["The profit was -5 million euros."]],
    ["The parcel weighs 5 kg.", ["The parcel weighs five kilograms."], ["The parcel weighs five pounds."]],
    ["The room has 20 m².", ["The room has 20 square meters."], ["The room has 20 meters."]],
    ["The gain is $2.2\\%$ over BERT.", ["The gain is 2.2% over BERT."], ["The gain is 2.3% over BERT."]],
    ["The term is 5-7 years.", ["The term is 5 to 7 years."], ["The term is 5 to 8 years.", "The term is 7 years."]],
    ["The rate is not less than 5%.", ["The rate is at least five percent."], ["The rate is five percent.", "The rate is at most five percent."]],
    ["The rate is approximately 5%.", ["The rate is about 5 percent."], ["The rate is 5 percent."]],
    ["费用为50万元。", ["费用为五十万元。", "费用为500,000元。", "费用为人民币50万元。"], ["费用为五百万元。", "费用为五十万美元。"]],
    ["违约金为合同总额的5%。", ["违约金为合同总额的百分之五。"], ["违约金为合同总额的百分之十五。"]],
    ["租金为三万元整（¥30,000）。", ["租金为30000元。"], ["租金为13000元。"]],
    ["利率不低于5%。", ["利率不少于百分之五。"], ["利率不超过百分之五。", "利率为百分之五。"]],
  ]);
});

test("a date or a time is the same in every notation, and only that one", () => {
  checkTable([
    ["The office opens at 8 AM.", ["The office opens at 8 a.m.", "The office opens at 8:00 a.m."], ["The office opens at 8 PM.", "The office opens at 8:30 a.m."]],
    ["The office is open from 9:00 to 17:30.",
      ["The office is open from 9 a.m. to 5:30 p.m."],
      ["The office is open from 9 p.m. to 5:30 a.m.", "The office is open from 9 a.m. to 5 p.m."]],
    ["The contract ends on 5 March 2024.",
      ["The contract ends on March 5, 2024.", "The contract ends on 2024-03-05.", "The contract ends in March 2024.", "The contract ends on March 5."],
      ["The contract ends on 3 May 2024.", "The contract ends in May 2024.", "The contract ends before March 5, 2024."]],
    ["The contract ends before 5 March 2024.", [], ["The contract ends in March 2024.", "The contract ends on March 5, 2024."]],
    ["The tenant may 5 days later leave the flat.", [], ["The tenant leaves the flat on May 5."]],
    ["合同自2024年3月5日起生效。", ["合同自2024-03-05起生效。", "合同自二〇二四年三月五日起生效。"], ["合同自2024年5月3日起生效。"]],
    ["合同于2024年3月5日前终止。", [], ["合同于2024年3月5日终止。", "合同于2024-03-05终止。"]],
    ["会议在下午3点开始。", ["会议在下午3:00开始。"], ["会议在上午3点开始。", "会议在下午3:30开始。"]],
  ]);
});

test("words may differ in form and spelling, not in number, time or meaning", () => {
  checkTable([
    ["Every employee gets 10 days of leave.",
      ["Employees get 10 days of leave.", "An employee gets ten days of leave.", "All employees get 10 days of leave."],
      ["Some employees get ten days of leave.", "The employees got ten days of leave."]],
    ["The contract requires 30 days of notice.", [], ["The contracts require 30 days of notice."]],
    ["Not all employees get 10 days of leave.", [], ["Employees get ten days of leave."]],
    ["The organisation licences 5 programmes.", ["The organization licenses 5 programs."], ["The organization licensed 5 programs."]],
    ["The care is included in the fee of 5 euros.", [], ["The car is included in the fee of five euros."]],
    ["Group B got 5 mg.", ["Group B got five milligrams."], ["Group A got five milligrams.", "Group C got five milligrams.", "The group got five milligrams."]],
    ["Tasks such as parsing and tagging take 5 hours.", ["Tasks like parsing and tagging take five hours."], ["Tasks unlike parsing and tagging take five hours."]],
    ["No subletting is allowed for 5% of the rooms.", ["No, no subletting is allowed for five percent of the rooms."], ["No, subletting is allowed for five percent of the rooms."]],
    ["The fee is A$500.", [], ["The fee is 500 dollars."]],
  ]);
});

test("what an answer says of the authors, the paper says with \"we\"", () => {
  checkTable([
    ["We use a dropout of 0.5 for the encoder.",
      ["The authors use a dropout of 0.5 for the encoder.", "They use a dropout of 0.5 for the encoder.", "A dropout of 0.5 is used for the encoder.", "A dropout of 0.5 was used for the encoder."],
      ["The authors use an encoder for a dropout of 0.5.", "A dropout of 0.5 is rarely used for the encoder.", "The authors must use a dropout of 0.5 for the encoder."]],
    ["We do not use dropout for the encoder.", ["The authors do not use dropout for the encoder."], ["Dropout is used for the encoder.", "The authors use dropout for the encoder."]],
    ["We rarely use dropout for the encoder.", [], ["Dropout is used for the encoder."]],
    ["Our annotators were paid 15 euros per hour.", ["The authors' annotators were paid €15 an hour."], ["The authors were paid 15 euros per hour."]],
    ["We compare our model with BERT, which others use.", [], ["The authors use BERT."]],
  ]);
});

test("the one who does it stays the one who does it", () => {
  checkTable([
    ["The buyer pays the seller 5% interest.",
      ["The buyer pays the seller five percent interest.", "Specifically, the buyer pays the seller 5% interest."],
      ["The seller pays the buyer five percent interest.", "Specifically, the seller pays the buyer 5% interest."]],
    ["The fee of 5 euros is paid by the buyer.", ["The buyer pays the fee of five euros."], ["The seller pays the fee of five euros."]],
    ["The landlord notified the tenant at 8 a.m.", ["The tenant was notified by the landlord at 8 AM."], ["The landlord was notified by the tenant at 8 AM."]],
    ["40% of the women are users.", [], ["40 percent of the users are women."]],
    ["甲方向乙方支付5%的租金。", ["甲方向乙方支付百分之五的租金。"], ["乙方向甲方支付百分之五的租金。"]],
  ]);
});

test("a duty, a ban, a right and a freedom are not taken for each other", () => {
  checkTable([
    ["The tenant must return the 5 keys.",
      ["The tenant shall return the five keys.", "The tenant is required to return the five keys.", "The tenant returns the five keys."],
      ["The tenant may return the five keys.", "The tenant must not return the five keys.", "The tenant need not return the five keys."]],
    ["The tenant may return the 5 keys.",
      ["The tenant is allowed to return the five keys.", "The tenant has the right to return the five keys."],
      ["The tenant must return the five keys.", "The tenant may not return the five keys.", "The tenant returns the five keys."]],
    ["The tenant shall not return the 5 keys.",
      ["The tenant must not return the five keys.", "The tenant may not return the five keys.", "The tenant is not allowed to return the five keys."],
      ["The tenant shall return the five keys.", "The tenant is allowed to return the five keys."]],
    ["The tenant is not required to return the 5 keys.",
      ["The tenant does not have to return the five keys.", "The tenant need not return the five keys."],
      ["The tenant is required to return the five keys.", "The tenant is not allowed to return the five keys."]],
    ["乙方应当返还5把钥匙。", ["乙方必须返还五把钥匙。", "乙方需要返还5把钥匙。", "乙方返还五把钥匙。"], ["乙方可以返还五把钥匙。", "乙方不得返还五把钥匙。", "乙方无需返还五把钥匙。"]],
    ["乙方有权返还5把钥匙。", ["乙方可以返还五把钥匙。"], ["乙方应当返还五把钥匙。", "乙方无权返还五把钥匙。", "乙方返还五把钥匙。"]],
    ["乙方不得返还5把钥匙。", ["乙方不可以返还五把钥匙。", "不可以，乙方不得返还五把钥匙。"], ["乙方可以返还五把钥匙。", "是的，乙方不得返还五把钥匙。", "乙方不必返还五把钥匙。"]],
  ]);
});

test("a part of a sentence holds alone only if the rest does not limit it", () => {
  checkTable([
    ["The seller pays 10% of the tax, and the buyer pays the transport of 500 euros.",
      ["The seller pays ten percent of the tax.", "The buyer pays the transport of five hundred euros."],
      ["The buyer pays ten percent of the tax.", "The seller pays the transport of five hundred euros."]],
    ["The tenant may sublet 2 rooms, which are on the first floor.", ["The tenant may sublet two rooms."], []],
    ["We found 56 types (e.g., person) in 5 texts (see Table 3).", ["The authors found fifty-six types in five texts."], ["The authors found fifty-six texts in five types."]],
    ["2.1 The buyer shall pay 5 euros.", ["The buyer pays five euros."], []],
    ["For late payments, the buyer pays 5% interest.", ["The buyer pays five percent interest for late payments."], ["The buyer pays five percent interest."]],
    ["Given written consent, the tenant may sublet 2 rooms, and the landlord gets 5% of the rent.",
      [], ["The landlord gets five percent of the rent."]],
    ["While on leave, an employee gets 50% of the salary.", [], ["An employee gets 50 percent of the salary."]],
    ["The buyer pays 5% interest, starting on the 31st day.", [], ["The buyer pays five percent interest."]],
    ["The buyer pays 5% interest, where the payment is late.", [], ["The buyer pays five percent interest."]],
    ["The remote days are 2 days (or more).", [], ["The remote days are two days."]],
    ["The rent is 5000 euros, which is no longer correct.", [], ["Specifically, the rent is 5000 euros."]],
    ["The supplier is liable for 5 years, and it is not liable for loss.", [], ["Specifically, the supplier is liable for 5 years."]],
    ["甲方支付50元，乙方支付30元。", ["甲方支付五十元。", "乙方支付三十元。"], ["甲方支付三十元。", "乙方支付五十元。"]],
    ["第三条 租金为每月5000元。", ["租金为每月五千元。"], ["租金为每年五千元。"]],
    ["逾期付款的，乙方应支付5%的违约金。", [], ["乙方应支付百分之五的违约金。"]],
    ["除周末外，乙方每天工作8小时，每周工作40小时。", [], ["乙方每天工作八小时。", "乙方每周工作8小时。"]],
    ["乙方应支付5%的违约金，但不可抗力除外。", [], ["乙方应支付百分之五的违约金。"]],
    ["租金为营业额的5%，该约定已作废。", [], ["租金为营业额的百分之五。"]],
  ]);
});

test("a source that does not say it still refuses the statement", () => {
  const statement = "The fee is five euros [Source 1][Source 2].";

  assert.equal(isDelivered(statement, "The fee is 5 euros.", "The fee is €5."), true);
  assert.equal(isDelivered(statement, "The fee is 5 euros.", "The deposit is 9 euros."), false);
  assert.equal(isDelivered("The fee is five euros [Source 2].", "The fee is 5 euros.", "The deposit is 9 euros."), false);
});

test("a name behind \"the Customer\" is no letter that names the customer", () => {
  checkTable([
    ["The Customer Y. Tanaka signed the contract in 2019.", ["The contract was signed by the Customer Y. Tanaka in 2019."], ["The contract was signed by the Customer K. Tanaka in 2019."]],
    ["The fee is paid by the Customer A. Payment is due in 10 days.", ["The fee is paid by the Customer A."], ["The fee is paid by the Customer A in 10 days."]],
  ]);
});

test("the judge is asked about a number in another notation, not about another number", () => {
  for (const [claim, evidence, expected] of [
    ["The contract ends on March 5, 2024.", "合同于2024年3月5日终止。", true],
    ["The contract ends on March 6, 2024.", "合同于2024年3月5日终止。", false],
    ["The cost is 5,000,000 euros.", "费用为500万欧元。", true],
    ["The cost is 50,000 euros.", "费用为500万欧元。", false],
    ["Twelve users took part.", "There were 12 users.", true],
  ]) {
    assert.equal(claimNumbersAppearInEvidence(claim, evidence), expected, `${claim} <- ${evidence}`);
  }
});

test("a long text of one repeated piece is read in time", () => {
  for (const piece of ["3万亿", "甲方应付款，", "5k ", "5 March ", "(e.g. ", "1,000,", "and the fee is 5 euros, ", "is paid by the buyer ", "根据文件，", "A. "]) {
    const text = piece.repeat(Math.ceil(3000 / piece.length));
    const startedAt = performance.now();

    for (const statement of ["Specifically, the fee is five euros", text.slice(0, 700)]) {
      evaluateClaimSupport({ answerText: `${statement} [Source 1].`, citations: [{ rank: 1, docId: "doc-1", fileName: "report.pdf", evidenceText: text }] });
    }
    // The time of a quadratic pattern is a multiple of this, also on a slow computer.
    assert.ok(performance.now() - startedAt < 5_000, piece);
  }
});

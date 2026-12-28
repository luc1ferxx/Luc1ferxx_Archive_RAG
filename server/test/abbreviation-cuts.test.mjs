import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { joinWrappedLines } from "../rag/self-check/attribution.js";
import { evaluateClaimSupport } from "../rag/self-check/evaluate.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";

// The period of "E. coli" or "Acme Inc." was once taken for the end of a
// sentence, in the answer and in the source. "E." has nothing to check, so it
// was deleted: "No E. coli was found" was delivered as "coli was found". And the
// words after "Inc." were checked without the company they are about.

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

// The text that is delivered, or null for an answer that is refused. Checked twice:
// the server also cites the beginning of the text on one line, without its line breaks.
const deliver = (answerText, ...sources) => {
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
  return text;
};

test("a sentence with an abbreviation is delivered whole, with and without a verdict before it", () => {
  for (const [sentence, source = sentence] of [
    ["E. coli is resistant to penicillin."],
    ["E. coli is resistant to penicillin.", "Escherichia coli is resistant to penicillin."],
    ["E. coli is resistant to penicillin.", "The E.coli is resistant to penicillin."],
    ["No E. coli was found in the samples."],
    ["Not E. coli but S. aureus was found in the samples."],
    ["The samples contained E. coli.", "The river samples contained E. coli and other bacteria."],
    ["J. Smith signed the contract."],
    ["J. Smith signed the contract.", "John Smith signed the contract."],
    ["J. Smith signed the contract.", "JOHN SMITH signed the contract."],
    ["By J. Smith, the contract was signed in 2019."],
    ["J. K. Smith signed the contract."],
    ["George W. Bush signed the act."],
    ["The act was signed by George W. Bush."],
    ["Dr. J. Smith signed the contract."],
    ["The contract was signed by J. Smith.", "The contract was signed by J. Smith on Monday."],
    ["The contract was signed by J. Smith in 2020.", "J. Smith signed the contract in 2020. The contract was kept."],
    ["Acme Inc. signed the contract."],
    ["Acme Ltd. is the supplier."],
    ["Acme Co. Ltd. signed the contract."],
    ["Rev. Smith signed the contract."],
    ["The U.S. Army pays the fee every month.", "Every month the U.S. Army pays the fee."],
    ["J.K. Rowling wrote the book in 1997.", "In 1997 J.K. Rowling wrote the book."],
    ["The contract was signed by S.A. Miller.", "The contract was signed by S.A. Miller in 2019."],
    ["A. $500 is the fee.", "$500 is the fee."],
    ["The notice period is approx. 30 days."],
    ["The fee is approx. EUR 500."],
    ["The fee is approx. $500."],
    ["The office closes at 5 p.m. CET."],
    ["The office closes on Mon. 5 May."],
    ["Approx. 30 days of notice are required."],
    ["Fig. 2 shows the results."],
    ["Art. 5 applies to consumers."],
    ["No. of employees is 30."],
    ["Smith et al. (2020) proposed the method."],
    ["The fee covers parts, labour, etc. and is paid monthly."],
    ["Smith signed the contract on Jan. 5, 2020."],
    ["合同由 J. Smith 签署。"],
    ["大肠杆菌（E. coli）对青霉素耐药。"],
  ]) {
    for (const verdict of ["", "Yes. "]) {
      const text = deliver(`${verdict}${sentence} [Source 1]`, source);

      assert.ok([`${sentence} [Source 1]`, `${verdict}${sentence} [Source 1]`].includes(text), `${sentence} -> ${text}`);
    }
  }
});

// Whatever the answer looks like, right or wrong, "E. coli" is one word like "Mould".
test("an answer about a name with a period is checked like one about a plain word", () => {
  const verdicts = ([name, other]) =>
    [
      [`${name} is resistant to penicillin. The dose is 5 mg.`, [
        `${name} is resistant to penicillin. [Source 1]`,
        `${name} is resistant to alcohol. [Source 1]`,
        `${other} is resistant to penicillin. [Source 1]`,
        `The dose is 5 mg. ${name} is resistant to penicillin. [Source 1]`,
        `- **${name}** is resistant to penicillin [Source 1]`,
        `**${name}** is resistant to penicillin. [Source 1]`,
        `1. ${name} is resistant to penicillin. [Source 1]\n2. The dose is 5 mg. [Source 1]`,
        `${name}:\n- The dose is 5 mg. [Source 1]`,
      ]],
      [`No ${name} was found in the river samples. The dose is 5 mg.`, [
        `No ${name} was found in the river samples. [Source 1]`,
        `${name} was found in the river samples. [Source 1]`,
        `The river samples contained ${name}. [Source 1]`,
      ]],
      [`${name} causes the damage to the lake. ${other} was sold in 2019.`, [
        `${name} causes the damage to the lake. [Source 1]`,
        `${other} causes the damage to the lake. [Source 1]`,
        `${name} was sold in 2019. [Source 1]`,
      ]],
      [`The river samples contained ${name}.\nThe lake samples contained ${other}.`, [
        `The river samples contained ${name}. [Source 1]`,
        `The river samples contained ${other}. [Source 1]`,
      ]],
      [`In 2019, ${name} agreed that the supplier delivers the goods to the buyer with ${other} and with a driver.`, [
        `In 2019, ${name} agreed that the supplier delivers the goods to the buyer with ${other} and with a driver. [Source 1]`,
        `In 2019, ${name} agreed that the buyer delivers the goods to the supplier with ${other} and with a driver. [Source 1]`,
        `The supplier delivers the goods to the buyer with ${other}. [Source 1]`,
        `The buyer delivers the goods to the supplier with ${other}. [Source 1]`,
      ]],
    ].flatMap(([source, answers]) =>
      answers.map((answer) => deliver(answer, source)?.replaceAll(name, "<name>").replaceAll(other, "<other>") ?? null)
    );
  const plain = verdicts(["Mould", "Yeast"]);

  assert.deepEqual(new Set(plain.map((text) => text === null)), new Set([true, false]));

  for (const names of [
    ["E. coli", "S. aureus"],
    ["J. Smith", "K. Jones"],
    ["J. K. Smith", "George W. Bush"],
    ["Acme Inc.", "Beta Ltd."],
    ["Dr. Smith", "Prof. Jones"],
    ["Smith et al.", "Jones et al."],
  ]) {
    assert.deepEqual(verdicts(names), plain, names.join(" / "));
  }
});

test("the initials of a name are compared, a letter that ends a sentence or counts a line is not", () => {
  const terms = "A. Payment is due in 30 days. B. Delivery takes 5 days.";

  for (const [answer, sources, holds] of [
    ["The samples contained C. coli.", ["The samples contained E. coli."], false],
    ["C. coli is resistant to penicillin.", ["Escherichia coli is resistant to penicillin."], false],
    ["E. coli is resistant to penicillin.", ["The coli bacteria are resistant to penicillin. E. coli is common."], true],
    ["The contract was signed by K. Smith.", ["The contract was signed by J. Smith."], false],
    ["The contract was signed by K. Jones.", ["The contract was signed by J. Smith. K. Jones is a witness."], false],
    ["The contract was signed by the buyer K. Smith.", ["The contract was signed by the buyer J. Smith."], false],
    ["The contract was signed by the client K. Smith.", ["The contract was signed by the client J. Smith."], false],
    ["The contract was signed by the buyer: K. Smith.", ["The contract was signed by the buyer: J. Smith."], false],
    ["The contract was signed by the buyer - K. Smith.", ["The contract was signed by the buyer - J. Smith."], false],
    ["合同由K. Smith签署。", ["合同由J. Smith签署。"], false],
    ["J. Smith signed the contract.", ["K. SMITH signed the contract."], false],
    // There are two of that name: the sentence it is said of counts.
    ["J. Smith signed the contract.", ["K. Smith signed the contract. J. Smith is a witness."], false],
    ["J. Smith signed the contract.", ["Mr. Smith signed the contract. The buyer is K. Smith."], false],
    ["J. Smith signed the contract.", ["Mr. Smith signed the contract. The buyer is J. Smith."], true],
    ["J. Smith signed the contract.", ["The contract was signed by CEO John K. Smith."], true],
    ["J. Smith signed the contract.", ["The contract was signed by Smith, J. on Monday."], true],
    ["J. Smith and K. Jones signed the contract.", ["The contract was signed by the buyer J. Smith and the seller K. Jones."], true],
    ["合同由J. Smith签署。", ["合同由J. Smith签署。费用为5欧元。"], true],
    ["The contract was signed by J. and K. Smith.", ["The contract was signed by J. and K. Smith in 2019."], true],
    ["In the U.S. Smith signed the contract.", ["J. Smith signed the contract in the U.S. on Monday."], true],
    ["The prices are listed in Schedule A. Payment is due in 30 days.", ["The prices are listed in Schedule A. Payment is due in 30 days."], true],
    ["Payment is due in 30 days. The prices are listed in Schedule A.", ["The prices are listed in Schedule A. Payment is due in 30 days."], true],
    ["Patients were put in groups A and B. Treatment took 30 days.", ["Treatment took 30 days. Patients were put in groups A and B."], true],
    ["The current is 5 A. Payment is due in 30 days.", ["Payment is due in 30 days. The current is 5 A."], true],
    ["The samples were heated to 90 °C. Cells were counted.", ["Cells were counted. The samples were heated to 90 °C."], true],
    ["A. The office opened in 2019.", ["The office opened in 2019."], true],
    ["A. The fee is 5 euros.", ["The prices are listed in Schedule B. The fee is 5 euros."], true],
    // "S.A. is" and "M. pays" are no names like "E. coli".
    ["Acme S.A. is the buyer.", ["The buyer is Acme S.A. The seller is Beta GmbH. Mr. Miller is the notary."], true],
    ["Acme S.A. shares are listed in Paris.", ["The shares of Acme S.A. are listed in Paris. The Beta shares are listed in Madrid."], true],
    ["The tenant M. pays the costs.", ["The tenant M. also pays the costs. The Seller pays the taxes."], true],
    ["The tenant M. has a garden.", ["The tenant M. also has a garden. The Seller has a shed."], true],
    ["The tenant M. paid the fine in May.", ["The tenant M. (Berlin office) paid the fine in May. The judge is Miller."], true],
    ["The tenant M. does not pay the rent.", ["The tenant M. (45) does not pay the rent."], true],
    ["The tenant M. left the country.", ["The tenant M. (New York) left the country in May."], true],
    ["The patient B. took aspirin.", ["The patient B. (45) took aspirin in May."], true],
    ["The tenant M. paid the rent.", ["The tenant M. also paid the rent. The Seller paid the taxes."], true],
    ["The tenant M. paid the rent.", ["The tenant M. also paid the rent. K. paid the taxes."], true],
    ["C. elegans was found in the lake.", ["D. elegans was found in the lake."], false],
    ["Acme S.A. is the Buyer.", ["The Buyer is Acme S.A. The Seller is Beta GmbH."], true],
    ["Acme S.A. sells steel.", ["Beta sells wood and Acme SA sells steel."], true],
    ["Mr. K. signed the contract.", ["Mr. K. of Paris signed the contract in May."], true],
    ["The tenant M. signed the contract.", ["The tenant M. and the buyer K. signed the contract."], true],
    ["The defendant K. paid the fine.", ["The defendant K. and Acme Corp. paid the fine in May."], true],
    ["K. signed the contract.", ["On Monday, M. signed the contract."], false],
    // All the initials of a name count, in capitals and with a hyphen too.
    ["M. K. Smith signed the contract.", ["J. K. Smith signed the contract."], false],
    ["K. SMITH signed the contract.", ["The contract was signed by J. Smith."], false],
    ["K.-P. Müller signed the contract.", ["The contract was signed by J.-P. Müller."], false],
    ["J. Müller signed the contract.", ["J.-P. Müller signed the contract in May."], true],
    ["J. Smith signed the contract.", ["J. and K. Smith signed the contract in May."], true],
    ["M. Smith signed the contract.", ["J. and K. Smith signed the contract in May."], false],
    // A list of authors: the initials stand behind the names.
    ["The report was written by A. Miller.", ["The report was written by Smith, J., Miller, A. in 2019."], true],
    ["The report was written by A. Miller.", ["The report was written by Jones, K. & Miller, A. in 2019."], true],
    ["The report was written by A. Miller.", ["The report was written by Brown, L. M., Miller, A. in 2019."], true],
    ["The defendant A.S. was fined.", ["The defendant K.L. was fined. The defendant A.S. was released."], false],
    ["S. pneumoniae was found in the lake.", ["S. aureus and Klebsiella pneumoniae were found in the lake."], false],
    ["S. aureus was found in the lake.", ["S. aureus and Klebsiella pneumoniae were found in the lake."], true],
    ["The office opens at 9 am.", ["The office opens at 9.00 am."], true],
    ["The office opens at 9 am.", ["The office opens at 9.30 am."], false],
    ["The gate opens at 8 am.", ["The gate opens at 8.00 am and closes at 8pm."], true],
    ["The gate opens at 8 A.M.", ["The gate opens at 8am and closes at 8 P.M."], true],
    ["The report was written by T. de Boer.", ["The report was written by Smith, J., Miller, A. & de Boer, T. in 2019."], true],
    // "X." behind "Customer" is a label, but not before one of the common Chinese surnames.
    ["The contract was signed by the customer X. Wang.", ["The contract was signed by the Customer X. Wang on 5 May."], true],
    ["The contract was signed by the buyer A. Wang.", ["The contract was signed by the buyer B. Wang on 5 May."], false],
    // "Mr. de Boer" can be the buyer.
    ["J. K. de Boer signed the contract.", ["The contract was signed by L. M. de Boer."], false],
    ["J. de Boer signed the contract.", ["The buyer is J. de Boer. Mr. de Boer signed the contract in May."], true],
    ["J. van Dyk drove the van.", ["K. van Dyk drove the van."], false],
    ["Acme S.A. de C.V. signed the contract.", ["Acme SA de CV signed the contract."], true],
    ["The appeal was filed in May by Mr. N.", ["The appeal was filed by Mr. N in May."], true],
    ["C. Delivery takes 5 days.", [terms], true],
    ["A. €5 is the fee. [Source 1]\nB. €6 is the deposit.", ["€5 is the fee. €6 is the deposit."], true],
    ["A. Payment is due in 30 days. [Source 1]\nB. Delivery takes 5 days.", [terms], true],
    ["A. Delivery takes 5 days. [Source 1]\nB. Payment is due in 30 days.", [terms], true],
    ["I. Delivery takes 5 days. [Source 1]\nII. Payment is due in 30 days.", [terms], true],
  ]) {
    assert.equal(deliver(`${answer} [Source 1]`, ...sources), holds ? `${answer} [Source 1]` : null, `${answer} <- ${sources}`);
  }
});

test("a sentence can still end in an abbreviation", () => {
  for (const [answer, ...sources] of [
    ["The firm moved to the U.S. [Source 1] The fee is 5 euros. [Source 2]", "The firm moved to the U.S. in 2019.", "The fee is 5 euros."],
    ["The firm moved to the U.S. The fee is 5 euros. [Source 1]", "The firm moved to the U.S. in 2019. The fee is 5 euros."],
    ["The office closes at 6 p.m. [Source 1] The fee is 5 euros. [Source 2]", "The office closes at 6 p.m. every day.", "The fee is 5 euros."],
    ["The supplier is Acme Inc. The fee is 5 euros. [Source 1]", "The supplier is Acme Inc. of Boston. Work is paid by the hour. The fee is 5 euros."],
    ["The fee covers parts, labour, etc. It is paid monthly. [Source 1]", "The fee covers parts, labour, etc. The fee is paid monthly."],
    ["The U.S. Army pays the fee. [Source 1]", "The U.S. Army pays the fee."],
  ]) {
    assert.equal(deliver(answer, ...sources), answer);
  }
});

test("two sentences stay two when the first one ends in an abbreviation or a letter", () => {
  const ends = [
    "is owned by Acme Inc.", "is owned by Acme S.A.", "is owned by Company A.", "is sold in the U.S.", "is sold in Washington, D.C.",
    "starts at 8 a.m.", "needs oil, fuel, etc.", "is kept in Building B.", "is listed in Schedule A.", "is kept at 5 Main St.",
    "was sold in Jan.", "is 6 ft.", "was built by Smith et al.", "has the colour: B.", "is of type X.",
    "is owned by Novak s.r.o.", "is owned by Citibank N.A.", "is owned by Acme S.A. de C.V.", "is known to the SEC.",
    "ran for 30 min.", "ran for 24 h.", "is listed in Exhibits A through D.", "was checked by annotator B.", "falls under Art. V.",
  ];
  const starts = ["The seller", "Customers", "Payment", "Beta Corp.", "J. Miller", "Dr. Miller"];
  const marks = [["", " "], ["", "\n"], ["(a) ", " (b) "], ["(a) ", "\n(b) "], ["a) ", "\nb) "], ["1. ", "\n2. "], ["A. ", "\nB. "], ["（一）", "\n（二）"], ["- ", "\n- "],
    ["(aa) ", "\n(bb) "], ["(1a) ", "\n(1b) "], ["a.) ", "\nb.) "], ["o ", "\no "], ["", "\n[2] "], ["", "\n4.2 "]];
  const wrong = [];

  for (const end of ends) {
    for (const start of starts) {
      for (const [mark, gap] of marks) {
        const first = `The machine ${end}`;
        const second = `${start} was closed in winter.`;
        const source = `${mark}${first}${gap}${second}`;

        for (const [answer, holds] of [
          [first, true],
          [second, true],
          ["The machine was closed in winter.", false],
          [`${start} ${end}`, false],
        ]) {
          if ((deliver(`${answer} [Source 1]`, source) === `${answer} [Source 1]`) !== holds) wrong.push([holds, answer, source]);
        }
      }
    }
  }

  assert.deepEqual(wrong, []);
});

test("where a sentence ends decides which half a claim is checked with", () => {
  for (const [answer, source, holds] of [
    // A mark or a number behind an abbreviation starts the next clause, or the sentence goes on: each row says which.
    ["The seller is Beta Ltd.", "1) The buyer is Acme Inc.\n2) The seller is Beta Ltd.\n3) The carrier is Gamma Corp.", true],
    ["The buyer is Beta Ltd.", "1) The buyer is Acme Inc.\n2) The seller is Beta Ltd.\n3) The carrier is Gamma Corp.", false],
    ["The buyer is Beta Ltd.", "4.1 The buyer is Acme Inc.\n4.2 The seller is Beta Ltd.", false],
    ["The deposit is due in May.", "(1.1) The deposit is paid to Acme Inc.\n(1.2) Rent is due in May.", false],
    ["The buyer is Beta Ltd.", "[1] The buyer is Acme Inc.\n[2] The seller is Beta Ltd.", false],
    ["乙方为Beta Ltd.", "乙方为Acme Inc.\n甲方为Beta Ltd.", false],
    ["卖方：Beta Ltd.", "卖方：Acme Inc.\n买方：Beta Ltd.", false],
    ["Acme Inc. 应支付费用。", "Acme Inc. 应：支付费用；提供培训。", true],
    ["采购商为Beta Ltd.", "供应商为Beta Ltd. 采购商：Acme Inc.", false],
    ["供应商为Beta Ltd.", `${"双方已签订合同。".repeat(30)}\n供应商为Acme Inc.\n分包商为Beta Ltd.`, false],
    ["乙方为Beta Ltd.", "一、乙方为Acme Inc. 二、甲方为Beta Ltd.", false],
    ["乙方为Beta Ltd.", "第一条 乙方为Acme Inc. 第二条 甲方为Beta Ltd.", false],
    ["The supplier is Acme Corp.", "The supplier is Acme Corp. $300 is due in May.", true],
    ["$300 is due in May.", "No supplier is as large as Acme Corp. $300 is due in May.", true],
    ["The fee covers parts, labour, etc.", "The fee covers parts, labour, etc. 10 days later the lease ends.", true],
    ["20 minutes later the bus came.", "We were not in the sun. 20 minutes later the bus came.", true],
    ["Under para. (2) of the Act, the buyer is liable.", "Under para.\n(2) of the Act, the buyer is liable.", true],
    ["In Exp. 1, the buyer pays the fee.", "In Exp. 1, the buyer pays the fee.", true],
    ["The buyer is liable under para. (b) of the Act.", "Under para. (b) of the Act, the buyer is liable.", true],
    ["In the test, the loss w.r.t. 2 parameters is small.", "The loss w.r.t. 2 parameters is small in the test.", true],
    ["2019 was the best year of Beta.", "The supplier is not Acme Inc. 2019 was the best year of Beta.", true],
    ["2019 was the best year of Beta.", "The supplier is not Novak s.r.o. 2019 was the best year of Beta.", true],
    ["Smith et al. showed that the drug works.", "Smith et al. (12) showed that the drug works.", true],
    ["Smith et al. showed that the drug works.", "Smith et al. [2] showed that the drug works.", true],
    ["According to Smith et al., the drug works.", "According to Smith et al. (12), the drug works.", true],
    ["The study was done by Smith, K. (2012).", "The study was done by Smith, K. (2015). The other was done by Miller, J. (2012).", false],
    ["12 patients were excluded.", "The protocol was not approved by Smith et al. 12 patients were excluded.", true],
    ["The LSTM uses dropout.", "(1) the LSTM was built by Smith et al. (2) the CNN uses dropout.", false],
    ["The buyer is Beta Ltd.", "[1] the buyer is Acme Inc.\n[2] the seller is Beta Ltd.", false],
    ["The deposit is due in May.", "[1]The deposit is paid to Acme Inc.\n[2]Rent is due in May.", false],
    ["The tool is based on Java.", "(REQ-1) The tool was made by Acme Inc. (REQ-2) Servers are based on Java.", false],
    ["The rent is due later.", "(1) The rent is paid to Acme Inc. (2) 30 days later the fee is due.", false],
    ["The deposit is due in May.", "(1.) The deposit is paid to Acme Inc. (2.) Rent is due in May.", false],
    ["买方为Beta Ltd.", "(1) 买方为Acme Inc. (2) 卖方为Beta Ltd.", false],
    ["The fee is paid to Acme Inc.", "[1] The deposit is paid to Acme Inc. [2] “The fee” is due in May.", false],
    ["The tool is based on Java.", "(10) The tool was made by Karl K. (11) The server is based on Java.", false],
    ["The seller pays the rent.", "The buyer is not Acme Inc. (The seller pays the rent.)", true],
    ["Acme Inc. signed the contract.", "Acme Inc. (The Company) signed the contract in May.", true],
    ["Acme Inc. sells software.", "Acme Inc. (B2B) sells software.", true],
    ["Acme Inc. and Beta Ltd. signed the agreement.", "Acme Inc. (1) and Beta Ltd. (2) signed the agreement.", true],
    ["Smith et al. showed that the drug works.", "Smith et al. (2) showed that the drug works.", true],
    ["Tenants pay for cleaning.", "(1) tenants pay for repairs, paint, etc. (2) landlords pay for cleaning.", false],
    ["Tenants pay for cleaning.", "(11) tenants pay for repairs, paint, etc. (12) landlords pay for cleaning.", false],
    ["Tenants pay for cleaning.", "(1.1) tenants pay the rent in the U.S. (1.2) landlords pay for cleaning.", false],
    ["Tenants pay for cleaning.", "(1a) tenants pay the rent in Schedule A. (1b) landlords pay for cleaning.", false],
    ["The dose was set by Smith et al. (12)", "The dose was set by Smith et al. (12)\n2. The drug works.", true],
    ["The dose was set by Smith et al. (12)", "(a) The dose was set by Smith et al. (12)\n(b) The drug works.", true],
    ["The parser uses dropout.", "(1) (a) the parser was built by Smith et al. (1) (b) the tagger uses dropout.", false],
    ["The dose was set by Smith et al. (12)", "The dose was set by Smith et al. (12)\nThe drug works.", true],
    ["The buyer is Beta Ltd.", "(1) buyer: Acme Inc. (2) seller: Beta Ltd.", false],
    ["The buyer is Beta Ltd.", "[1] buyer: Acme Inc. [2] seller: Beta Ltd.", false],
    ["The buyer is Beta Ltd.", "(1)(a) The buyer is Acme Inc. (1)(b) The seller is Beta Ltd.", false],
    ["Tenants pay for cleaning.", "(1) (a) tenants pay for repairs, paint, etc. (1) (b) landlords pay for cleaning.", false],
    ["Tenants pay for cleaning.", "(1) tenants pay for repairs (paint) and windows, etc. (2) landlords pay for cleaning.", false],
    ["Tenants pay for cleaning.", "[R1] tenants pay for repairs, paint, etc. [R2] landlords pay for cleaning.", false],
    ["Tenants pay for cleaning.", "[i] tenants pay for repairs, paint, etc. [ii] landlords pay for cleaning.", false],
    ["The drug was tested in mice.", "The drug was made by Smith et al. [VSP+17] Vaccines were tested in mice.", false],
    ["The buyer is Beta Ltd.", "(No. 1) The buyer is Acme Inc. (No. 2) The seller is Beta Ltd.", false],
    ["The buyer is Beta Ltd.", "The buyer is Acme Inc. (Section 2.1) The seller is Beta Ltd. (Section 2.2)", false],
    ["The tablets contained sugar.", "The tablets were supplied by Pfizer Inc. [12, 13] Placebos contained sugar.", false],
    ["The tablets contained sugar.", "The tablets were supplied by Pfizer Inc. [12][13] Placebos contained sugar.", false],
    ["The deposit is due in May.", "(1) The deposit is paid to Acme Inc. (2) €500 is due in May.", false],
    ["The buyer means Beta Ltd.", "(1) “buyer” means Acme Inc. (2) “seller” means Beta Ltd.", false],
    ["《采购合同》的买方为Beta Ltd.", "(1) 《采购合同》的买方为Acme Inc. (2) 《销售合同》的卖方为Beta Ltd.", false],
    ["The parser runs on a phone.", "(1) The parser beats the state of the art. (2) tagger runs on a phone.", false],
    ["The buyer is Gamma.", "The buyer is Acme Inc. (Payment goes to Gamma.) The price is 5 euros.", false],
    ["The buyer is Gamma.", "The buyer is Acme Inc. (The seller is Gamma). The rent is due in May.", false],
    ["The licensor is Beta GmbH.", "LICENSOR IS ACME INC. LICENSEE IS BETA GMBH.", false],
    ["OR was 2.5 in men.", "The drug was not tested by Smith et al. OR was 2.5 in men.", true],
    ["Acme Inc. signed the contract.", "Acme Inc. (The Service Provider) signed the contract in May.", true],
    ["Acme Inc. 签署了合同。", "Acme Inc. (The Service Provider) 签署了合同。", true],
    ["Acme Inc. signed the contract.", "Acme Inc. [the \"Company\"] signed the contract.", true],
    ["Acme Inc. shall pay the fee.", "Acme Inc. (i) shall pay the fee and (ii) shall deliver the goods.", true],
    ["The lease is between Acme Inc. and Beta Ltd.", "LEASE BETWEEN ACME INC. (LANDLORD) AND BETA LTD. (TENANT)", true],
    ["The lease is between Acme Inc. and Beta Ltd.", "Lease Between Acme Inc. (Landlord) And Beta Ltd. (Tenant)", true],
    ["The tenant M. signed the contract.", "The tenant M. (Head of Sales) signed the contract.", true],
    ["Vaswani et al. proposed the Transformer.", "Vaswani et al. [VSP+17] proposed the Transformer.", true],
    ["Vaswani et al. 提出了 Transformer。", "Vaswani et al. [12] 提出了 Transformer。", true],
    ["Acme Inc. and Beta Ltd. signed the contract.", "Acme Inc. & Beta Ltd. signed the contract.", true],
    ["Acme Inc. shall not be liable for loss of profit.", "ACME INC. SHALL NOT BE LIABLE FOR ANY LOSS OF PROFIT.", true],
    ["The max. weight is 5 kg.", "Max. Weight: 5 kg\nMin. Age: 18", true],
    ["Payment is due in May.", "The dog is not called Max. Payment is due in May.", true],
    ["The office is open Mon. to Fri. from 8 to 5.", "The office is open Mon. – Fri. from 8 to 5.", true],
    ["The deposit is due in May.", "[1] The deposit is 500 euros VAT incl. [2] The fee is due in May.", false],
    ["The method is from Smith et al. 2014.", "The method is from Smith et al. 2013. The survey was done in 2014.", false],
    ["The tests pay the rent.", "(1) The tests were done by Smith et al. (2) The tenants pay the rent.", false],
    ["Jones et al. 2013 describe the method.", "Smith et al. 2013 describe the method. Jones et al. 2015 test it.", false],
    ["The notice was sent on Jan. 5.", "The notice was sent on Jan. 5. The fee was paid on Jan. 7.", true],
    ["The notice was sent on Jan. 7.", "The notice was sent on Jan. 5. The fee was paid on Jan. 7.", false],
    ["On the island the shop sells U.S. 5-year notes.", "The shop sells U.S. 5-year notes on the island.", true],
    ["DNA was stored at 5 degrees.", "The cells were not kept for 30 min. DNA was stored at 5 degrees.", true],
    ["5 ml of buffer was added.", "The samples were not shaken for 30 min. 5 ml of buffer was added.", true],
    ["VAT is included.", "The notice period is not 30 days max. VAT is included.", true],
    ["5 visitors may come.", "The stay is not longer than 30 days max. 5 visitors may come.", true],
    ["5 visitors may come.", "The stay is not longer than 30 calendar days max. 5 visitors may come.", true],
    ["5 ml of buffer was added.", "The samples were not shaken for 30 s. 5 ml of buffer was added.", true],
    ["The office pays the rent.", "(a) The office is closed for 30 calendar days max.\n(b) The seller pays the rent.", false],
    ["The deposit is due in May.", "1. The deposit is 500 euros VAT incl.\n2. The fee is due in May.", false],
    ["The deposit is due in May.", "1.The deposit is 500 euros VAT incl.\n2.The fee is due in May.", false],
    ["The fee is 500 euros incl. 7.7 % VAT.", "The fee is 500 euros incl. 8.1 % VAT. The rent is 500 euros incl. 7.7 % VAT.", false],
    ["The mean was 5.7 v. 5.9.", "The mean was 5.7 v. 6.1. The other mean was 5.9.", false],
    // The letter behind "Art." or "Mr." does not start a sentence.
    ["The seller pays the freight.", "The seller is liable under Art. IV. The buyer pays the freight.", false],
    ["The claimant paid the fine.", "The claimant is Mr. B. The defendant paid the fine.", false],
    // A letter that is a label or a grade ends its sentence, whatever noun comes next.
    ["The machine is new.", "The machine is kept in Building A. Doors in this building are new.", false],
    ["The cells were stored in the fridge.", "The cells were washed in buffer A. Proteins were stored in the fridge.", false],
    ["The software is sold separately.", "The software is owned by Company X. Updates are sold separately.", false],
    ["The software is sold separately.", "The software is owned by Company X. Lights are sold separately.", false],
    ["The company X. Huang founded sells software.", "Today the company X. Huang founded sells software.", true],
    ["The company Z. Huang founded sells software.", "Today the company X. Huang founded sells software.", false],
    ["Nausea was reported in 5 patients.", "No fever was reported for Drug A. Nausea was reported in 5 patients.", true],
    ["Repairs cost 5 euros.", "The house does not have energy class: B. Repairs cost 5 euros.", true],
    ["Tests are run daily.", "The program is not written in C. Tests are run daily.", true],
    ["Lamps are sold in May.", "The current is not above 5 A. Lamps are sold in May.", true],
    ["The fee is 5 euros.", "The film is not about Malcolm X. The fee is 5 euros.", true],
    ["Customers pay a fee.", "The film is not about Malcolm X. Customers pay a fee.", true],
    ["Hence the fee is 5 euros.", "The film is not about Malcolm X. Hence the fee is 5 euros.", true],
    ["The seller pays the rent.", "The film is not about Malcolm X. (The seller pays the rent.)", true],
    ["Customers pay a fee.", "The film is not about Malcolm X. (Customers pay a fee.)", true],
    ["The tenant pays the rent.", "(a) The tenant is M. (b) The seller pays the rent.", false],
    ["The rent is due in May.", "The offices are not in Building A. Rent is due in May.", true],
    // A street ends one, "Dr." before a name does not.
    ["The fee is 5 euros.", "The office is not on Ocean Dr. The fee is 5 euros.", true],
    ["The fee is 5 euros.", "The column is not called Gen. The fee is 5 euros.", true],
    ["Miller signed the contract.", "There is no proof that on 3 May Dr. Miller signed the contract.", false],
    // "in the U.S." can end one, "The U.S." and "the U.S. Army" cannot.
    ["Customers in Canada pay a fee.", "The app is not free in the U.S. Customers in Canada pay a fee.", true],
    ["The U.S. pays a fee.", "The app is free in the U.S. Customers in Canada pay a fee.", false],
    ["The U.S. Department of Energy pays the fee.", "In May the U.S. Department of Energy pays the fee.", true],
    ["The U.N. Security Council pays the fee.", "The U.N. Security Council pays the fee in May.", true],
    ["The Washington D.C. Council pays the fee.", "The Washington D.C. Council pays the fee in May.", true],
    ["Operators pay a fee.", "The app is not sold by Acme S.A. Operators pay a fee.", true],
    ["Applicants without a degree pay a fee.", "Smith does not hold a B.A. Applicants without a degree pay a fee.", true],
    // Staff who work until 5 p.m. are not on "IT" time.
    ["IT staff must leave.", "The office does not close at 5 p.m. IT staff must leave.", true],
    ["PET showed a fracture.", "The patient did not sleep at 8 p.m. PET showed a fracture.", true],
    ["The fee is approx. 500 euros.", "The fee is approx. 500 euros, i.e. 20 euros less than in 2019.", true],
    // Brackets behind a name belong to it, whatever they hold; a sentence in them, or one behind them, does not.
    ["Acme Inc. signed the contract.", "Acme Inc. (New York, USA), Beta Ltd. and Gamma GmbH signed the contract.", true],
    ["Acme Ltd. agrees to buy the goods.", "Acme Ltd. (Company No. 12345678) (the “Buyer”) agrees to buy the goods.", true],
    ["Acme Inc. signed the contract.", "Acme Inc. (The Service Provider (SP)) signed the contract in May.", true],
    ["Acme Inc. shall pay the fee.", "ACME INC. (THE SERVICE PROVIDER) SHALL PAY THE FEE.", true],
    ["The lease is from Acme Inc. to Beta Ltd.", "Lease From Acme Inc. (Landlord) To Beta Ltd. (Tenant)", true],
    ["The lease is from Acme Inc. to Beta Ltd.", "Lease From Acme Inc. (The Service Provider) To Beta Ltd. (Tenant)", true],
    ["Acme Inc. agrees to pay the fee.", "Acme Inc. (i) agrees to pay the fee and (ii) agrees to deliver the goods.", true],
    ["Smith et al. showed that the drug works.", "Smith et al. (12) (13) showed that the drug works.", true],
    ["The buyer is Acme Inc.", "The buyer is Acme Inc. (USA) The seller is Beta Ltd. (UK)", true],
    ["The buyer is Beta Ltd.", "The buyer is Acme Inc. (USA) The seller is Beta Ltd. (UK)", false],
    ["The buyer is Beta Ltd.", "The buyer is Acme Inc. (USA) In winter the seller is Beta Ltd.", false],
    ["The buyer is Gamma.", "The buyer is Acme Inc. (The seller (a shop) is Gamma.) The rent is due in May.", false],
    ["The rent is paid to Beta Ltd.", "a) The rent is paid to Acme Inc. (the “Landlord”)\nb) The deposit is paid to Beta Ltd. (the “Bank”)", false],
    ["甲方为Beta Ltd.", "甲方为Acme Inc. (The First Party) 乙方为Beta Ltd. (The Second Party)", false],
    ["编码器来自 Jones et al.", "(1) 编码器来自 Smith et al.\n(2) 解码器来自 Jones et al.", false],
    ["The tablets contained sugar.", "The tablets were supplied by Pfizer Inc. [citation needed] Placebos contained sugar.", false],
    ["The tablets contained sugar.", "The tablets were supplied by Pfizer Inc. [12], [13] Placebos contained sugar.", false],
    ["Smith et al. showed that the drug works.", "Smith et al. [12], [13] showed that the drug works.", true],
    ["Vaswani et al. 提出了 Transformer。", "Vaswani et al. (12) 提出了 Transformer。", true],
    ["Users can delete files.", "[REQ-011] users can open files, folders, etc. [REQ-012] admins can delete files.", false],
    ["The buyer is Anna K.", "The buyer is Karl M. & The seller is Anna K.", false],
    ["Max. Weight: 5 kg", "(a) Max. Weight: 5 kg\n(b) Color: red", true],
    ["Smith et al. (2019) The effect of sleep.", "Smith et al. (2019) The effect of sleep on memory.", true],
    ["Acme Inc. shall pay the fee.", "Acme Inc. (USA) (i) shall pay the fee and (ii) shall deliver the goods.", true],
    ["The buyer is Beta Ltd.", "THE BUYER IS ACME INC. (USA) THE SELLER IS BETA LTD. (UK)", false],
    ["The rent is paid to Beta Ltd.", "4.1 The rent is paid to Acme Inc. (the “Landlord”) 4.2 Deposits are paid to Beta Ltd. (the “Bank”)", false],
    ["The rent is paid to Beta Ltd.", "- The rent is paid to Acme Inc. (the “Landlord”)\n- Deposits are paid to Beta Ltd. (the “Bank”)", false],
    ["Users can delete files.", "[REQ-011] Users get their files from Acme Inc. [REQ-012] admins can delete files.", false],
    ["The buyer is Beta Ltd.", "(No. 1) the buyer is Acme Inc. (No. 2) the seller is Beta Ltd.", false],
    ["The buyer is liable under Art. (2)(b) of the Act.", "Under Art. (2)(b) of the Act, the buyer is liable.", true],
    ["The buyer is Beta Ltd.", "The buyer is Acme Inc. (a company (USA)) The seller is Beta Ltd.", false],
    ["The buyer is Beta Ltd.", "The buyer is Acme Inc. (USA) (the “Buyer”) The seller is Beta Ltd. (UK) (the “Seller”)", false],
    ["The buyer is BETA LTD.", "BUYER IS ACME INC. (SEE ANNEX A) SELLER IS BETA LTD. (SEE ANNEX B)", false],
    ["Acme Inc. signed the contract.", "Acme Inc. (The Service Provider (as defined below)) signed the contract in May.", true],
    // "4.2" and "(2)" count the clauses of a contract; they are no figures of the sentence.
    ["2.5 Million people live here.", "2.5 Million people live here and work there.", true],
    ["The Seller must pay a deposit of 50 euros.", "4.2 The Seller must pay a deposit of 50 euros.", true],
    ["Acme Inc. must pay a deposit of 50 euros.", "4.2 Acme Inc. must pay a deposit of 50 euros.", true],
    ["The Seller must pay a deposit of 50 euros.", "(2) The Seller must pay a deposit of 50 euros.", true],
    ["The Seller must pay a deposit of 50 euros.", "§ 4 The Seller must pay a deposit of 50 euros.", true],
    ["卖方应支付50欧元的押金。", "2、卖方应支付50欧元的押金。", true],
    ["乙方应支付5%的违约金。", "3.1乙方应支付5%的违约金。", true],
    ["乙方应支付5%的违约金。", "⑤乙方应支付5%的违约金。", true],
    ["月租金为5000元。", "1.月租金为5000元。", true],
    ["本合同有效期为3年。", "7.2本合同有效期为3年。", true],
    ["乙方应支付3.1元的违约金。", "3.1乙方应支付5%的违约金。", false],
    ["费用为1.5万元。", "1.5万元的费用由乙方承担5%。", false],
    ["4.2 The Seller must pay a deposit of 50 euros.", "4.2 The Seller must pay a deposit of 50 euros.", true],
    ["4.3 The Seller must pay a deposit of 50 euros.", "4.2 The Seller must pay a deposit of 50 euros.", false],
    ["押金为万元。", "3.5 万元为押金。", false],
    ["The buyer's address is No.88 Keyuan Road.", "Buyer's address: No.88 Keyuan Road.", true],
  ]) {
    assert.equal(deliver(`${answer} [Source 1]`, source), holds ? `${answer} [Source 1]` : null, `${answer} <- ${source}`);
  }
});

test("lettered lines are read without their letters, with a bullet before them too", () => {
  const source = "A. Money is due in 30 days.\nB. Goods arrive in 3 days.\nC. The fee is 5 euros.";

  for (const [one, two, three] of [["A.", "B.", "C."], ["I.", "II.", "III."], ["- A.", "- B.", "- C."], ["**A.**", "**B.**", "**C.**"]]) {
    const answer = `${one} Goods arrive in 3 days. [Source 1]\n${two} Money is due in 30 days. [Source 1]\n${three} The fee is 5 euros. [Source 1]`;

    assert.equal(deliver(answer, source), answer);
    assert.equal(deliver(answer.replace("30 days", "60 days"), source), null);
  }
});

test("a source is read whole at an abbreviation, across a line break too", () => {
  for (const [answer, source, holds] of [
    ["Acme signed the contract in 2020.", "Acme Inc. signed the contract in 2020.", true],
    ["The contract was signed by Dr. Smith.", "The service contract was signed by Dr. Smith in 2020.", true],
    ["The fee is paid monthly.", "The fee covers parts, labour, etc. and is paid monthly.", true],
    ["Acme Inc. shall pay the fee.", "The parties agree that Acme Inc.\nshall pay the fee.", true],
    ["Art. 5 applies to consumers.", "Art.\n5 applies to consumers.", true],
    ["The contract was signed by Dr. Smith.", "The contract was signed by Dr.\nSmith in 2019.", true],
    ["The loss is computed w.r.t. the first token.", "In this step the loss is computed w.r.t. the first token of the text.", true],
    ["The shop closes at 7 p.m. EST.", "On the island the shop closes at 7 p.m. EST in winter.", true],
    // One half of a sentence is still enough for a claim about that half.
    ["Each of the 2,100 texts has 15 questions.", "Each of the 2,100 texts has 15 questions, i.e. more than in the other data set.", true],
    ["The fee is approx. 500 euros.", "Under Sec. 12 of the Act, the fee is approx. 500 euros.", true],
    ["The method uses 3 layers.", "The method uses 3 layers (cf. Fig. 7).", true],
    ["Beta does not pay 300 euros.", "Not later than 5 p.m. the firm Beta does not pay 300 euros.", true],
    // "No." and "without prejudice to" do not deny what follows, "without" alone does.
    ["The fee is due in June.", "According to clause No. 5, the fee is due in June.", true],
    ["The fee is not due in June.", "According to clause No. 5, the fee is due in June.", false],
    ["No. 5 is needed.", "No. 5 is not needed.", false],
    ["The buyer pays the fee.", "No. 5: The buyer pays the fee.", true],
    ["A deposit is required.", "Deposit required: No. 3 months' notice.", false],
    ["The fee is due in June.", "Without prejudice to Art. 5, the fee is due in June.", true],
    ["Without prejudice to Art. 5, the fee is due in June.", "Without prejudice to Art. 5, the fee is not due in June.", false],
    ["Acme Inc. is liable with limitation.", "Acme Inc. is liable without limitation.", false],
    // Not the end of one sentence for the start of another.
    ["Beta Inc. signed the contract in 2020.", "Acme Inc. signed the contract in 2020. Beta Inc. delivers steel.", false],
    ["Jones et al. proposed the method.", "Smith et al. proposed the method. Jones et al. tested it.", false],
    ["Art. 7 covers liability.", "Art. 5 covers liability. Art. 7 covers payment.", false],
    ["The fee is due under Art. IV of the Act.", "The fee is due under Art. III of the Act. The deposit is due under Art. IV of the Act.", false],
    ["The wall dates from c. 1900.", "The wall dates from c. 1800. The house dates from c. 1900.", false],
    ["The meeting starts at 5 p.m. Eastern Time.", "The meeting starts at 5 p.m. Pacific Time. The party starts at 8 p.m. Eastern Time.", false],
    ["由 Acme Inc. 支付费用。", "由 Beta Inc. 支付费用。由 Acme Inc. 支付押金。", false],
    ["The fee is approx. EUR 300.", "The fee is approx. EUR 500. The deposit is approx. EUR 300.", false],
    ["The fee is max. EUR 300.", "The fee is max. EUR 500. The deposit is max. EUR 300.", false],
    // Each number belongs to the word before it, each hour to its half of the day.
    ["The contract is governed by Art. 5, para. 2 of the Act.", "In Berlin, the contract is governed by Art. 5, para. 2 of the Act.", true],
    ["The contract is governed by Art. 2, para. 5 of the Act.", "In Berlin, the contract is governed by Art. 5, para. 2 of the Act.", false],
    ["The accuracy of the model was 74.40% (Fig. 9).", "However, the accuracy of the model was 74.40% (Fig. 9).", true],
    ["The gate opens at 8 a.m.", "At 8 a.m. the gate opens. At 8 p.m. the gate closes.", true],
    ["The gate opens at 8 p.m.", "At 8 a.m. the gate opens. At 8 p.m. the gate closes.", false],
    ["The gate opens at 8 p.m.", "The gate opens at 8 p. m.", true],
    ["The office is open from 9 p.m. to 5 p.m.", "The office is open from 9 a.m. to 5 p.m.", false],
    ["The fee is approx. $300.", "The fee is approx. $500. The deposit is approx. $300.", false],
    ["The fee is due on Tue. 6 May.", "The fee is due on Mon. 5 May. The rent is due on Tue. 6 May.", false],
    ["Beta Co. Ltd. signed the contract.", "Acme Co. Ltd. signed the contract. Beta Co. Ltd. is a witness.", false],
    ["E. coli was found in the samples.", "No E. coli was found in the samples.", false],
    ["Smith signed the contract.", "There is no evidence that J. Smith signed the contract.", false],
    ["Miller acted in bad faith.", "The court did not find that Dr. Miller acted in bad faith.", false],
    ["Miller acted in bad faith.", "The court found that Dr. Miller acted in bad faith.", true],
    ["No E. coli was found in the lake.", "No E. coli was found in the river. E. coli was found in the lake.", false],
  ]) {
    assert.equal(deliver(`${answer} [Source 1]`, source), holds ? `${answer} [Source 1]` : null, `${answer} <- ${source}`);
  }
});

test("a line below one that ends in U.S. can be a heading", () => {
  for (const text of ["The firm moved to the U.S.\nPayment Terms", "The firm moved to N.Y.\nPayment Terms", "U.S.\nPayment Terms"]) {
    assert.equal(joinWrappedLines(text), text);
  }
});

test("thousands of single letters and rows of numbers in brackets are read in linear time", () => {
  const startedAt = performance.now();

  deliver(`${"A. ".repeat(400)}Smith signed the contract. [Source 1]`, "J. Smith signed the contract.");
  deliver("J. K. Smith signed the contract. [Source 1]", "J. ".repeat(10_000));
  deliver("J. K. Smith signed the contract. [Source 1]", "J-".repeat(10_000));
  deliver("Acme Inc. signed the contract. [Source 1]", `Acme Inc. ${"[1]".repeat(25)}( signed the contract.`);

  const durationMs = performance.now() - startedAt;

  assert.ok(durationMs < 5_000, `took ${durationMs.toFixed(0)}ms`);
});

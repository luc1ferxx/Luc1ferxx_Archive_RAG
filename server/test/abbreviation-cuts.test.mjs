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

// The text that is delivered, or null for an answer that is refused.
const deliver = (answerText, ...excerpts) => {
  const citations = excerpts.map((excerpt, index) => ({
    rank: index + 1,
    docId: `doc-${index + 1}`,
    fileName: `report-${index + 1}.pdf`,
    pageNumber: 1,
    excerpt,
  }));
  const claimSupport = evaluateClaimSupport({ answerText, citations });

  return claimSupport.checked && getBlockingClaims(claimSupport.claims).length === 0
    ? finalizeGroundedAnswer({ answerText, citations, claimSupport }).text
    : null;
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
    ["The contract was signed by K. Smith.", ["The contract was signed by J. Smith."], false],
    ["The contract was signed by K. Jones.", ["The contract was signed by J. Smith. K. Jones is a witness."], false],
    ["The contract was signed by the buyer K. Smith.", ["The contract was signed by the buyer J. Smith."], false],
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
  const text = "The firm moved to the U.S.\nPayment Terms";

  assert.equal(joinWrappedLines(text), text);
});

test("thousands of single letters are read in linear time", () => {
  const startedAt = performance.now();

  deliver(`${"A. ".repeat(400)}Smith signed the contract. [Source 1]`, "J. Smith signed the contract.");
  deliver("J. K. Smith signed the contract. [Source 1]", "J. ".repeat(10_000));
  deliver("J. K. Smith signed the contract. [Source 1]", "J-".repeat(10_000));

  const durationMs = performance.now() - startedAt;

  assert.ok(durationMs < 5_000, `took ${durationMs.toFixed(0)}ms`);
});

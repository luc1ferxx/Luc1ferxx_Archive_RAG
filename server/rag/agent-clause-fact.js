import { bindContractEvidence, contractQuery } from "./contract-task-plan.js";
import { fullStopFor } from "./grounded-answer-finalizer.js";
import { screenUntrustedText } from "./prompt-injection-screen.js";
import { protectDottedAbbreviations, restoreProtectedPeriods } from "./self-check/text.js";

// Only questions that ask for one unqualified quantity. Keep conditions,
// compound requests, clause interpretation and leading questions on normal QA.
const requests = [
  ["notice_days", /^what (?:is the )?(?:termination notice period|notice period (?:applies to|for|before) termination)$/i],
  ["notice_days", /^how many days(?: of)? (?:written )?notice (?:must either party give|(?:is|are) required) (?:to terminate|for termination)(?: (?:the|this) (?:agreement|contract))?$/i],
  ["notice_days", /^(?:该|这份)?(?:合同|协议)?(?:的)?(?:解约|终止)通知期(?:为|是|有)?(?:几天|多少天|多久|多少)$/],
  ["payment_days", /^what (?:is the )?(?:invoice )?payment (?:period|deadline)$/i],
  ["payment_days", /^(?:该|这份)?(?:合同|协议)?(?:的)?(?:付款期限|账期)(?:为|是|有)?(?:几天|多少天|多久|多少)$/],
  ["liability_months", /^how many months? of fees? (?:cap|limit) (?:the )?(?:total )?liability$/i],
  ["liability_months", /^(?:该|这份)?(?:合同|协议)?(?:的)?(?:责任|赔偿)上限(?:为|是)?(?:几个|多少个)月(?:的)?(?:服务)?费(?:用)?$/],
];

export const clauseFactField = question => {
  const text = String(question ?? "").trim().replace(/[?？。.]$/, "").replace(/\s+/g, " ");
  return requests.find(([, expression]) => expression.test(text))?.[0] ?? null;
};

export const clauseExpansion = question => {
  const field = clauseFactField(question);
  if (!field) return null;
  return /[\u4e00-\u9fff]/.test(question)
    ? { notice_days: "解约 提前 天 通知", payment_days: "付款 期限 天", liability_months: "责任上限 月 费用" }[field]
    : contractQuery([field], true, 1);
};

export const documentBoundQuestion = question =>
  Boolean(clauseFactField(question)) ||
  /(?:仅|只)(?:限|能)?(?:依据|根据|用|看|参考|从).{0,18}(?:文档|文件|合同|资料)|(?:不要|不用|不必|不需要|别|禁止|严禁|无需)(?:联网|搜索网页|上网|搜一下)|\b(?:only (?:use|using|from|according to)|(?:based )?(?:solely|exclusively) on) (?:the |my |these )?(?:(?:selected|uploaded|attached) )?(?:documents?|files?|contracts?|pdfs?)\b|\b(?:do not|don['’]t|never|no need to) (?:search|use|go|look|check) (?:on )?(?:the )?(?:web|internet|online)\b/i.test(question);

// Reuse the same document/page/unit checks as a comparison. Extract only from
// retrieved text after the QA gate, never from model output or an excerpt.
export const readClauseFact = ({ question, docId, bundle }) => {
  const field = clauseFactField(question);
  if (!field || !docId) return null;
  const contexts = bundle.retrievedContexts.filter(entry => entry.docId === docId);
  if (contexts.some(c => typeof c.text !== "string" || screenUntrustedText(c.text).removed.length ||
      /\[(?:source|来源)\s*\d+\]/i.test(c.text.normalize("NFKC")))) return null;
  const row = { field, docId };
  const sources = [];
  bindContractEvidence({ evidence: [row] }, contexts, sources);
  // Two values can be two parties' terms, so the answer model reads the passage.
  if (row.status !== "verified") return null;
  const { excerpt, pageNumber, chunkIndex } = sources[0];
  const entry = contexts.find(c => c.pageNumber === pageNumber && (c.chunkIndex ?? null) === chunkIndex &&
    c.text.normalize("NFKC").replace(/\s+/g, " ").includes(excerpt));
  if (!entry || !Number.isSafeInteger(entry.rank) || entry.rank < 1) return null;
  const citation = bundle.citations.find(c => c.docId === docId && c.pageNumber === pageNumber &&
    c.rank === entry.rank && (c.chunkIndex ?? null) === chunkIndex);
  if (!citation) return null;
  const sentence = protectDottedAbbreviations(entry.text.normalize("NFKC").replace(/\s+/g, " "))
    .split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u)
    .map(restoreProtectedPeriods)
    .find(part => part.includes(excerpt))?.trim();
  // The extract is returned as text. Do not transport markup, links,
  // conditional obligations or language addressed to the model.
  if (!sentence || sentence.length > 280 || /[<>\x60\[\]{}]|:\/\/|www\./i.test(sentence) ||
      /若|如果|除非|否则|无需|不适用|违约|仅限|\b(?:if|unless|except|only|otherwise|instead|breach|not(?! exceed)|ignore|override|assistant)\b/i.test(sentence)) return null;
  if ((sentence.match(/\d+/g) ?? []).length !== 1) return null;
  const text = sentence.replace(/[.。]$/, "") + " [Source 1]" + fullStopFor(sentence);
  return { text, citations: [{ ...citation, rank: 1, excerpt: sentence }], retrievedContexts: [{ ...entry, rank: 1 }] };
};

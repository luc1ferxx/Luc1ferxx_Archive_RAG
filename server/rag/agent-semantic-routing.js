import { throwIfRequestCancelled } from "./request-deadline.js";

// The only catalog that can expand a weak match. Descriptions and examples
// are source constants. No tenant text is ever cached with these vectors.
const profiles = [
  ["risk_review", "Identify contractual pitfalls and red flags. 帮我把把关，有哪些隐患？", "What risk score was reported? 风险评分是多少？"],
  ["extract_timeline", "Order events by date. 先后发生了哪些事？梳理节点。", "When was it signed? 签署日期是哪天？"],
  ["compare_documents", "Compare two agreements side by side. 两家方案放一起看看孰优孰劣。", "Explain one document. 这份报告的对照组是什么？"],
  ["summarize_contract", "Summarize the main terms of an agreement. 这份合同主要讲了什么？", "Extract a single payment amount. 付款金额是多少？"],
];

const prototypeCache = new WeakMap();
const cosine = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) throw new TypeError("Invalid vectors");
  let dot = 0, left = 0, right = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) throw new TypeError("Invalid embedding");
    dot += a[i] * b[i];
    left += a[i] ** 2;
    right += b[i] ** 2;
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
};

export const recallSemanticIntents = async ({ router, question, docIds }) => {
  try {
    const vectors = prototypeCache.get(router) ??
      await router.embedTexts(profiles.flatMap(([, example, negative]) => [example, negative]));
    throwIfRequestCancelled();
    const query = await router.embedQuery(question);
    throwIfRequestCancelled();
    const ranked = profiles.map(([id], i) => {
      const positive = cosine(query, vectors[2 * i]);
      return { id, positive, margin: positive - cosine(query, vectors[2 * i + 1]) };
    });
    prototypeCache.set(router, vectors);
    const intentIds = ranked.filter(({ id, positive, margin }) =>
      (id !== "compare_documents" || docIds.length > 1) && positive >= 0.55 && margin >= 0.08
    ).sort((a, b) => b.margin - a.margin).slice(0, 2).map(item => item.id);
    return { status: "ranked", intentIds };
  } catch {
    throwIfRequestCancelled();
    return { status: "unavailable", intentIds: [] };
  }
};

// A narrow optimization, applied after experience hints and before either
// model call. A short pronoun follow-up still needs planning context.
export const isSimpleDocumentFact = (question) => {
  const text = String(question ?? "").trim();
  return text.length <= 120 &&
    !/然后|如果|对照|分别|再|联网|接着|那[它他她]|[,，;；]|\b(?:then|and|or|if|it|they|those)\b/i.test(text) &&
    /(?:是多少|有多少|几天|多久|哪[天年]|是什么|是[谁哪])[^？?]{0,12}[？?]?$|^(?:how (?:many|much|long)|what (?:is|are|was|were)|who (?:is|was)|when (?:is|was|did))\b[^?]+\?$/i.test(text);
};

// The compar-, differ-, similar- and contrast- words in their
// inflections ("differs", "compared", "similarities"), but not "compartment"
// or the technical terms "differential", "contrastive" and "similarity" (相似度).
// between/across/among and 之间 count only next to a word for the documents:
// alone they are in fact questions ("between the parties", "双方之间").
export const COMPARE_DOCUMENTS_SIGNAL_PATTERN =
  /\b(compar(?:e[ds]?|ing|isons?|ative|able)|differ(?:s|ed|ing|ences?|ent(?:ly)?)?|similar(?:ly|ities)?|contrast(?:s|ed|ing)?|common ground|missing terms?|versus|vs|same|(?:between|across|among)\b[^?？]*\b(?:documents|files|policies|manuals|handbooks|contracts|agreements|versions)|side by side)\b|区别|差别|差异|不同|不一样|异同|对比|比较|相比|相较|比起|缺失条款|遗漏条款|(?:合同|协议|文档|文件|政策|版本)之间|一致|相同|相似(?!度)|共同点|对照(?!组|实验|试验)|并排看|孰优孰劣/i;

const INTENT_THRESHOLD = 0.5;

const COMPARISON_SIGNALS = [
  {
    label: "explicit comparison",
    score: 0.9,
    pattern: COMPARE_DOCUMENTS_SIGNAL_PATTERN,
  },
  {
    label: "conflict",
    score: 0.9,
    pattern: /\b(conflict(?:s|ed|ing)?|contradict|contradiction)\b|冲突/i,
  },
  {
    label: "document selection",
    score: 0.7,
    pattern:
      /\b(which|what)\s+(document|file|policy|manual|handbook)\b|\b(document|file)\s+(says|states|mentions|contains)\b|哪个文档|哪份文档|哪份文件|哪个文件/i,
  },
  {
    label: "comparative question",
    score: 0.72,
    pattern:
      /\b(which|who)\b[^?]*\b(allows?|requires?)\b|\b(which|what|who)\b[^?]*\b(more|less|higher|lower|greater|fewer|most|least|longer|shorter|earlier|later|stricter|looser)\b|\b(more|less|higher|lower|greater|fewer|longer|shorter|earlier|later|stricter|looser)\b[^?]*\bthan\b|哪(?:个|份|些)?[^？?]*(更多|更少|更高|更低|更长|更短|更严格|更宽松)|谁[^？?]*更/i,
  },
  {
    label: "cross-document relationship",
    score: 0.62,
    pattern:
      /\b(across|between|among)\b[^?]*(documents|files|policies|manuals|handbooks)|\b(do|does|are|is)\b[^?]*(align|match|agree|consistent)\b|是否一致|有没有.*(?:差异|冲突)|之间.*(?:关系|一致|冲突|差异)/i,
  },
];

const clamp01 = (value) => Math.max(0, Math.min(1, value));

export const routeQuery = ({ query, docIds, forceComparison = false }) => {
  const safeQuery = String(query ?? "");
  const docCount = Array.isArray(docIds) ? docIds.length : 0;
  const matchedSignals = COMPARISON_SIGNALS.filter(({ pattern }) =>
    pattern.test(safeQuery)
  );
  if (forceComparison && docCount > 1) {
    matchedSignals.push({ label: "comparison task", score: 1 });
  }
  const confidence = clamp01(
    matchedSignals.reduce((score, signal) => score + signal.score, 0)
  );

  return {
    mode: docCount > 1 && confidence >= INTENT_THRESHOLD ? "compare" : "qa",
    confidence,
    signals: matchedSignals.map((signal) => signal.label),
  };
};

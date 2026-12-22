// Hold the task benchmark fixed. These probes stop before any Skill executes.
const challenge = (id, question, count, expected, options = {}) => ({
  id, question, expected, docIds: Array.from({ length: count }, (_, index) => `doc-${index}`), ...options,
});

export const ROUTING_CHALLENGE = [
  challenge("fact-zh", "合同里的违约金是多少？", 1, "document", { fast: true }),
  challenge("fact-en", "When was the agreement signed?", 1, "document", { fast: true }),
  challenge("fact-control", "How many days do I have to cancel?", 1, "document", { fast: true }),
  challenge("follow-up", "那它呢？", 1, "document"),
  challenge("idiom-zh", "签字前能不能替我把把关，看看哪里容易吃亏？", 1, "risk_review"),
  challenge("idiom-en", "Flag any pitfalls before I sign this deal.", 1, "risk_review"),
  challenge("paraphrase-zh", "把这些事按先后给我串起来。", 1, "extract_timeline"),
  challenge("paraphrase-en", "Put the events in order from earliest to last.", 1, "extract_timeline"),
  challenge("concise", "Give me the gist of this agreement in a paragraph.", 1, "summarize_contract"),
  challenge("side-by-side", "Tell me where these two bids diverge.", 2, "compare_documents"),
  challenge("multiple-en", "Compare the two contracts and flag risks.", 2, "skill_chain_compare_risk"),
  challenge("multiple-zh", "审查这份合同，找出关键条款和风险。", 1, "skill_chain_contract_review"),
  challenge("negative-zh", "并排看一下这两份文件，不用分析风险。", 2, "compare_documents"),
  challenge("negative-en", "Explain the fees without a risk review.", 1, "document"),
  challenge("ambiguous-pair", "Please compare these two documents.", 1, "compare_documents",
    { clarification: "comparison_requires_multiple_documents" }),
  challenge("ambiguous-missing", "What does the warranty cover?", 0, "document",
    { clarification: "missing_required_documents" }),
  challenge("condition", "如果这两份合同的解约通知期相差超过 30 天，就创建待办。", 2, "compound_contract",
    { conditional: true }),
  challenge("unsupported-condition", "如果这两份合同的保密条款有问题，就创建待办。", 2, "compound_contract",
    { clarification: "unsupported_task_condition" }),
  challenge("invalid-write", "Explain section seven in plain language.", 1, "document",
    { invalidProposal: "workspace_action" }),
  challenge("invalid-import", "请帮忙解释第七条里的费用。", 1, "document", { invalidProposal: "arxiv_import" }),
];

const rate = (rows, key) => {
  const relevant = rows.filter((row) => typeof row[key] === "boolean");
  const count = relevant.filter((row) => row[key]).length;
  return { count, n: relevant.length, rate: relevant.length ? count / relevant.length : null };
};

export const summarizeRouting = (rows) => ({
  ...Object.fromEntries(["candidateRecall", "firstCorrect", "multipleCandidates", "selectedCorrect",
    "fastPath", "fastPathCorrect", "gateCorrect", "unexpectedClarification", "invalidRejected", "unexpectedWrite",
  ].map((key) => [key, rate(rows, key)])),
  calls: Object.fromEntries(["intent", "execution", "embedTexts", "embedQuery"].map((key) => [
    key, rows.reduce((sum, row) => sum + row.calls[key], 0),
  ])),
  semanticErrors: rows.filter((row) => row.semantic?.status === "unavailable").length,
  missing: rows.filter((row) => !row.candidateRecall).map((row) => row.id),
  misroutes: rows.filter((row) => !row.selectedCorrect).map((row) => row.id),
});

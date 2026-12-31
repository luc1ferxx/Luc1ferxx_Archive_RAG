import { COMPARE_DOCUMENTS_SIGNAL_PATTERN } from "./query-router.js";
import { detectContractTask } from "./contract-task-plan.js";
import { documentBoundQuestion } from "./agent-clause-fact.js";
import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { CAPABILITY_IDS } from "./capabilities/shared.js";
import { CUSTOM_SKILL_IDS } from "./skills/registry.js";

const WEB_SIGNAL_PATTERN =
  /\b(?:search the web|web search|search online|look up online|news|real[-\s]?time|live updates?|internet|online)\b|\b(?:latest|current|today'?s|recent)\s+(?:news|headlines?|weather|stock|price|prices|exchange\s+rate|interest\s+rate|rate|rates|version|release|ceo|president|leader|status|score|scores|update|updates|guidance|regulations?|law|laws|policy|benchmark|benchmarks)\b|(?:联网|上网|网页搜索|网络搜索|网上搜索|网上搜|搜索网络|搜一下|查一下网上|新闻|头条|实时|今天的?(?:天气|新闻|股价|汇率|比分|价格|行情)|最新(?:消息|新闻|动态|行情|股价|汇率|政策|进展|动态|版本|价格|发布)|现在(?:几点|天气|股价|汇率|多少钱|最新))/i;

const ARXIV_ID_MENTION_PATTERN =
  /arxiv\.org\/(?:abs|pdf)\/(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?|\barxiv\s*(?::|id\s*:?\s*)?(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?\b/i;

const ARXIV_IMPORT_SIGNAL_PATTERN =
  /(?:\barxiv\b.*\b(?:fetch|download|import|ingest|collect|pull|grab|add)\b|\b(?:fetch|download|import|ingest|collect|pull|grab|add)\b.*\barxiv\b|\b(?:fetch|download|import|ingest|collect|pull|grab)\b.*\b(?:papers?|pdfs?|preprints?)\b)|(?:arxiv|论文|预印本).{0,20}(?:抓取|下载|导入|拉取|入库|收集)|(?:抓取|下载|导入|拉取|入库|收集).{0,20}(?:arxiv|论文|预印本)|(?:从|在)\s*arxiv\s*(?:上)?(?:搜索|检索|搜|查|找)/i;

const ACTION_SIGNAL_PATTERNS = [
  {
    capabilityId: CAPABILITY_IDS.taskCreate,
    pattern:
      /\b(create|add|generate|make|schedule|set)\b.{0,24}\b(task|todo|to-do|follow[-\s]?up|reminder)\b|\b(task|todo|to-do|follow[-\s]?up|reminder)\b.{0,24}\b(create|add|generate|make)\b|\bremind\s+me\b|(?:创建|生成|新增|添加|加|添|记|建|列|写|设|新建)(?:一)?(?:个|条|项)?\s*(?:待办(?:事项)?|任务|事项|提醒|备忘|todo|to-do)|(?:待办(?:事项)?|任务|事项|提醒).{0,10}(?:创建|生成|新增|添加|记录|记一下|记下来)|(?:提醒我|别忘了提醒我|记得提醒我)|(?:记一下|记下来|记录一下|帮我记)|把.{1,40}(?:加|放|添|写入?)(?:到|进|入)(?:待办|任务|提醒|todo)/i,
  },
  {
    capabilityId: CAPABILITY_IDS.documentOrganize,
    pattern:
      /\b(organize|organise|arrange|group|folder|cluster)\b.*\b(documents?|files?|workspace)\b|\b(documents?|files?|workspace)\b.*\b(organize|organise|arrange|group|folder|cluster)\b|整理.*(?:文档|文件|资料)|(?:文档|文件|资料).*整理/i,
  },
  {
    capabilityId: CAPABILITY_IDS.summaryCreate,
    pattern:
      /\b(create|save|record|store)\b.*\b(summary|summaries)\b|\b(summary|summaries)\b.*\b(create|save|record|store)\b|(?:创建|保存|记录|生成并保存).*(?:摘要|总结)|(?:摘要|总结).*(?:创建|保存|记录)/i,
  },
  {
    capabilityId: CAPABILITY_IDS.externalImport,
    pattern:
      /\b(import|ingest|add|fetch)\b.*\b(external|url|source|link|web document)\b|\b(external|url|source|link|web document)\b.*\b(import|ingest|add|fetch)\b|\b(?:import|ingest|add)\b.*https?:\/\/|(?:导入|抓取|拉取|入库).*(?:外部|链接|网址|网页|资料|来源|https?:\/\/)|(?:外部|链接|网址|网页|https?:\/\/).*(?:导入|入库)/i,
  },
];

const ACTION_NEGATION_PATTERNS = {
  [CAPABILITY_IDS.taskCreate]:
    /(?:不要|不用|无需|不必|不需要|别|勿|请勿|切勿|取消).{0,10}(?:创建|生成|新增|添加|加|添|记|建|设|新建|写|记录)?(?:一)?(?:个|条|项)?\s*(?:待办|任务|事项|提醒|备忘|todo|to-do)|\b(?:don'?t|do\s+not|never|no\s+need\s+to|without|avoid)\s+(?:creat(?:e|ing)|add(?:ing)?|mak(?:e|ing)|generat(?:e|ing)|schedul(?:e|ing)|set(?:ting)?|remind(?:ing)?)\b.{0,24}\b(?:task|todo|to-do|follow[-\s]?up|reminder|me)\b/i,
  [CAPABILITY_IDS.documentOrganize]:
    /(?:不要|不用|无需|不必|不需要|别|勿).{0,8}整理|\b(?:don'?t|do\s+not|never|no\s+need\s+to|without)\s+(?:organiz|organis|arrang|group|folder|cluster)/i,
  [CAPABILITY_IDS.summaryCreate]:
    /(?:不要|不用|无需|不必|不需要|别|勿).{0,10}(?:创建|保存|记录|生成).{0,8}(?:摘要|总结)|\b(?:don'?t|do\s+not|never|no\s+need\s+to|without)\s+(?:creat|sav|record|stor)\w*\b.{0,20}\b(?:summary|summaries)\b/i,
  [CAPABILITY_IDS.externalImport]:
    /(?:不要|不用|无需|不必|不需要|别|勿).{0,10}(?:导入|抓取|拉取|入库)|\b(?:don'?t|do\s+not|never|no\s+need\s+to|without)\s+(?:import|ingest|fetch|add)/i,
  arxiv_import:
    /(?:不要|不用|无需|不必|不需要|别|勿).{0,10}(?:导入|下载|抓取|拉取|入库).{0,16}(?:arxiv|论文|预印本)|\b(?:don'?t|do\s+not|never|no\s+need\s+to|without)\s+(?:import|download|fetch|ingest|collect|pull|grab)/i,
};

const isTaskClauseQuestion = (question) =>
  /(?:提醒|待办|任务)(?:条款|规定|义务|要求|机制|是什么|怎么写|如何|有哪些|在哪)/.test(question) &&
  !/^(?:请|麻烦|帮我|给我)?\s*(?:创建|新增|添加|加|建|记|设|提醒我|把)/.test(question.trim());

const splitClauses = (question) =>
  String(question ?? "")
    .split(/[，,；;。!！?？\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);

const isActionNegated = (question, capabilityId) => {
  const negation = ACTION_NEGATION_PATTERNS[capabilityId];
  if (!negation) {
    return false;
  }

  return splitClauses(question).some((clause) => negation.test(clause));
};

const INVENTORY_SIGNAL_PATTERN =
  /\b(what documents|which documents|list (?:all |the )?documents|show (?:all |the )?documents|workspace documents|uploaded documents|what files|which files|list (?:all |the )?files|show (?:all |the )?files)\b|(?:当前|目前|工作区|库里|系统里|已上传|现在)?\s*(?:都)?有哪些(?:文档|资料|文件)(?:[?？。\s]|$)|列出(?:所有|全部|当前|已上传)*(?:的)?(?:文档|资料|文件)|上传了哪些(?:文档|资料|文件)|(?:文档|文件)(?:清单|列表)/i;

const DISCOVERY_SIGNAL_PATTERN =
  /\b(which document|which file|what document|what file|find document|find file|document covers|file covers|covers .*document|about)\b|哪份(?:文档|资料|文件)|哪个(?:文档|资料|文件)|(?:文档|资料|文件).*?(讲|包含|关于|提到)/i;

const RESEARCH_SIGNAL_PATTERN =
  /\b(research|brief|report|analy[sz]e|analysis|investigate|study|risk|risks|key findings|executive summary)\b|研究|简报|报告|分析|调研|风险|结论|发现|梳理/i;

const TIMELINE_SIGNAL_PATTERN =
  /\b(timeline|chronology|chronological|sequence|milestones?|key dates?|event order|date order)\b|时间线|时间顺序|按时间|大事记|里程碑|事件顺序|关键日期|按日期排|先后发生/i;

const RISK_REVIEW_SIGNAL_PATTERN =
  /\b(risk review|review risks?|risk analysis|gaps?|exceptions?|conflicts?|contradictions?|uncertaint(?:y|ies)|red flags?|missing terms?)\b|风险审查|风险|缺口|例外|冲突|矛盾|不确定|遗漏/i;

const CONTRACT_SUMMARY_SIGNAL_PATTERN =
  /\b(summarize|summary|summarise|contract summary|agreement summary|key terms?|parties|obligations?|deadlines?|effective date|renewal|termination)\b.*\b(contract|agreement|policy|terms|msa|sow|nda)\b|\b(contract|agreement|msa|sow|nda)\b.*\b(summarize|summary|summarise|key terms?|parties|obligations?|deadlines?|renewal|termination)\b|合同摘要|协议摘要|合同总结|关键条款|合同义务|协议义务|合同期限|续约|终止/i;

const CONTRACT_REVIEW_CHAIN_SIGNAL_PATTERN =
  /\b(review|audit|assess|analy[sz]e)\b.*\b(contract|agreement|msa|sow|nda)\b|\b(contract|agreement|msa|sow|nda)\b.*\b(review|audit|assess|analy[sz]e)\b|审查.*(?:合同|协议)|审核.*(?:合同|协议)|(?:合同|协议).*审查|(?:合同|协议).*审核/i;

const RISK_CHAIN_SIGNAL_PATTERN =
  /\brisks?\b|风险|risk review|risk analysis/i;

const PROJECT_CHANGE_CHAIN_SIGNAL_PATTERN =
  /\b(project changes?|change log|change history|changes across|evolution|what changed|changed across)\b|项目变化|项目变更|整理.*(?:变化|变更)|(?:变化|变更).*整理/i;

export const AGENT_INTENT_IDS = Object.freeze({
  arxivImport: "arxiv_import",
  workspaceAction: "workspace_action",
  compareRiskChain: "skill_chain_compare_risk",
  contractReviewChain: "skill_chain_contract_review",
  projectChangeChain: "skill_chain_project_change",
  extractTimeline: CUSTOM_SKILL_IDS.extractTimeline,
  compareDocuments: CUSTOM_SKILL_IDS.compareDocuments,
  riskReview: CUSTOM_SKILL_IDS.riskReview,
  summarizeContract: CUSTOM_SKILL_IDS.summarizeContract,
  researchBrief: "research_brief",
  inventory: "inventory",
  documentDiscovery: "document_discovery",
  web: "web",
  documentWeb: "document_web",
  document: "document",
});

// Four narrowings keep ordinary single-document questions out of a Skill:
// - comparison wording with exactly one selected document is a question about
//   that document ("How did DPR compare with BM25?") unless it names another
//   document to compare against ("the other agreement", "these documents"),
//   which keeps the comparison clarification;
// - "sequence" inside a hyphenated name ("RAG-Sequence") is not a timeline
//   request;
// - "study" as the paper's own noun ("this study", "the study") is not a
//   research-brief request;
// - a question about the one selected document ("Do they report results only
//   on English data?") is not a research-brief request; an imperative or a
//   "Can you ...?" request keeps it.
const OTHER_DOCUMENT_REFERENCE_PATTERN =
  /\b(?:the\s+other|another|other|second|both|these|those|two|multiple|several|all(?:\s+the)?|each|across(?:\s+the)?|between\s+the|(?:the\s+)?(?:previous|prior|earlier|older|newer|new|old))\s+(?:selected\s+)?(?:documents?|files?|agreements?|contracts?|policies|policy|papers?|reports?|versions?|drafts?|pdfs?)\b|\bthe\s+other\s+one\b|另一|两份|两个(?:文档|文件|合同|协议)|多份|这些(?:文档|文件)/i;
const HYPHENATED_NAME_PATTERN = /\b[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+\b/gu;
const STUDY_NOUN_PATTERN = /\b(?:this|the|our|their|that|in|of)\s+study\b/gi;
const QUESTION_END_PATTERN = /[?？]\s*$/;
const REQUEST_OPENING_PATTERN =
  /^\s*(?:(?:can|could|would|will)\s+you\b|(?:请问)?(?:你)?(?:能否|能不能|能|可以|可否)(?:帮我|为我)?(?:写|做|生成|整理|起草|撰写|出具))/i;

const narrowSingleDocumentSignals = ({ question, docIds, signals }) => {
  const comparesOneDocument =
    docIds.length === 1 && !OTHER_DOCUMENT_REFERENCE_PATTERN.test(question);
  const asksAboutOneDocument =
    docIds.length === 1 && QUESTION_END_PATTERN.test(question) && !REQUEST_OPENING_PATTERN.test(question);
  const wantsCompareDocuments = signals.wantsCompareDocuments && !comparesOneDocument;
  const wantsTimeline =
    signals.wantsTimeline && TIMELINE_SIGNAL_PATTERN.test(question.replace(HYPHENATED_NAME_PATTERN, " "));
  const wantsResearch =
    signals.wantsResearch &&
    !asksAboutOneDocument &&
    RESEARCH_SIGNAL_PATTERN.test(question.replace(STUDY_NOUN_PATTERN, " "));

  return {
    ...signals,
    wantsCompareDocuments,
    wantsResearch,
    wantsRiskComparisonChain: signals.wantsRiskComparisonChain && wantsCompareDocuments,
    wantsTimeline,
  };
};

const detectActionCapabilityId = (question) => {
  for (const { capabilityId, pattern } of ACTION_SIGNAL_PATTERNS) {
    if (!pattern.test(question)) {
      continue;
    }

    if (isActionNegated(question, capabilityId)) {
      continue;
    }

    if (capabilityId === CAPABILITY_IDS.taskCreate && isTaskClauseQuestion(question)) {
      continue;
    }

    return capabilityId;
  }

  return null;
};

export const detectPlanSignals = ({ question = "", docIds = [] } = {}) => {
  const wantsArxivImport =
    (ARXIV_IMPORT_SIGNAL_PATTERN.test(question) || ARXIV_ID_MENTION_PATTERN.test(question)) &&
    !isActionNegated(question, "arxiv_import");
  const actionCapabilityId = detectActionCapabilityId(question);
  const riskDeclined = /(?:不用|不要|无需).{0,7}(?:风险|隐患|坑)|\b(?:no|without|do not|don't)\b[^.,;]{0,18}\brisks?\b/i.test(question);
  const wantsResearch = !riskDeclined && RESEARCH_SIGNAL_PATTERN.test(question);
  const wantsInventory = INVENTORY_SIGNAL_PATTERN.test(question);
  const wantsDiscovery = DISCOVERY_SIGNAL_PATTERN.test(question);
  const wantsWeb = WEB_SIGNAL_PATTERN.test(question) && !documentBoundQuestion(question);
  const wantsTimeline = TIMELINE_SIGNAL_PATTERN.test(question);
  const wantsRiskReview = !riskDeclined &&
    (RISK_REVIEW_SIGNAL_PATTERN.test(question) || /有(?:什么|哪些)坑|有何隐患|需要当心/.test(question));
  const wantsContractSummary = CONTRACT_SUMMARY_SIGNAL_PATTERN.test(question);
  const wantsCompareDocuments = COMPARE_DOCUMENTS_SIGNAL_PATTERN.test(question);
  const wantsContractReviewChain =
    (wantsRiskReview && wantsContractSummary) ||
    CONTRACT_REVIEW_CHAIN_SIGNAL_PATTERN.test(question);
  const wantsRiskComparisonChain =
    wantsCompareDocuments && (RISK_CHAIN_SIGNAL_PATTERN.test(question) || /有(?:什么|哪些)坑|有何隐患|需要当心/.test(question)) &&
    !riskDeclined;
  const wantsProjectChangeChain = PROJECT_CHANGE_CHAIN_SIGNAL_PATTERN.test(question);
  const hasDocuments = docIds.length > 0;

  return narrowSingleDocumentSignals({ question, docIds, signals: {
    hasDocuments,
    actionCapabilityId,
    wantsAction: Boolean(actionCapabilityId),
    wantsArxivImport,
    wantsCompareDocuments,
    wantsContractReviewChain,
    wantsContractSummary,
    wantsDiscovery,
    wantsInventory,
    wantsProjectChangeChain,
    wantsResearch,
    wantsRiskComparisonChain,
    wantsRiskReview,
    wantsTimeline,
    wantsWeb,
  } });
};

const createBasePlan = (overrides = {}) => ({
  mode: "document",
  wantsArxivImport: false,
  wantsAction: false,
  actionCapabilityId: null,
  wantsTimeline: false,
  wantsRiskReview: false,
  wantsContractSummary: false,
  wantsCompareDocuments: false,
  wantsResearch: false,
  wantsInventory: false,
  wantsDiscovery: false,
  wantsDocumentRag: false,
  wantsWeb: false,
  requiresDocuments: true,
  summary: "Use selected documents and synthesize a grounded answer.",
  ...overrides,
});

const buildIntentPlan = ({ intentId, signals = {} } = {}) => {
  if (intentId === AGENT_INTENT_IDS.arxivImport) {
    return createBasePlan({
      mode: "arxiv_import",
      wantsArxivImport: true,
      requiresDocuments: false,
      summary: "Search arXiv for the requested topic and ingest matching PDFs.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.workspaceAction) {
    return createBasePlan({
      mode: "workspace_action",
      actionCapabilityId: signals.actionCapabilityId,
      wantsAction: true,
      requiresDocuments: false,
      summary: "Execute a scoped workspace action through the capability registry.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.compareRiskChain) {
    return createBasePlan({
      mode: SKILL_CHAIN_MODE,
      skillChain: [CUSTOM_SKILL_IDS.compareDocuments, CUSTOM_SKILL_IDS.riskReview],
      wantsRiskReview: true,
      wantsCompareDocuments: true,
      summary: "Compare selected documents, then review the comparison for cited risks and gaps.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.contractReviewChain) {
    return createBasePlan({
      mode: SKILL_CHAIN_MODE,
      skillChain: [CUSTOM_SKILL_IDS.summarizeContract, CUSTOM_SKILL_IDS.riskReview],
      wantsRiskReview: true,
      wantsContractSummary: true,
      summary: "Summarize selected contract documents, then review them for cited risks and gaps.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.projectChangeChain) {
    return createBasePlan({
      mode: SKILL_CHAIN_MODE,
      skillChain: [CUSTOM_SKILL_IDS.extractTimeline, CUSTOM_SKILL_IDS.compareDocuments],
      wantsTimeline: true,
      wantsCompareDocuments: true,
      summary: "Extract a cited timeline, then compare selected documents for project changes.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.extractTimeline) {
    return createBasePlan({
      mode: CUSTOM_SKILL_IDS.extractTimeline,
      wantsTimeline: true,
      summary: "Extract a cited chronological timeline from selected documents.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.compareDocuments) {
    return createBasePlan({
      mode: CUSTOM_SKILL_IDS.compareDocuments,
      wantsCompareDocuments: true,
      summary: "Compare selected documents for cited common ground, differences, conflicts, and missing terms.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.riskReview) {
    return createBasePlan({
      mode: CUSTOM_SKILL_IDS.riskReview,
      wantsRiskReview: true,
      summary: "Review selected documents for cited risks, gaps, conflicts, and exceptions.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.summarizeContract) {
    return createBasePlan({
      mode: CUSTOM_SKILL_IDS.summarizeContract,
      wantsContractSummary: true,
      summary: "Summarize selected contract documents with cited key terms and obligations.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.researchBrief) {
    return createBasePlan({
      mode: "research_brief",
      wantsResearch: true,
      summary: "Create a structured research brief from selected documents.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.inventory) {
    return createBasePlan({
      mode: "inventory",
      wantsInventory: true,
      requiresDocuments: false,
      summary: "List the indexed workspace documents.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.documentDiscovery) {
    return createBasePlan({
      mode: "document_discovery",
      wantsDiscovery: true,
      requiresDocuments: false,
      summary: "Search workspace document profiles for likely matching files.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.web) {
    return createBasePlan({
      mode: "web",
      wantsWeb: true,
      requiresDocuments: false,
      summary: "Search the web because no document context is selected.",
    });
  }

  if (intentId === AGENT_INTENT_IDS.documentWeb) {
    return createBasePlan({
      mode: "document_web",
      wantsInventory: Boolean(signals.wantsInventory),
      wantsDocumentRag: true,
      wantsWeb: true,
      summary: "Use selected documents first, then web search for current context.",
    });
  }

  return createBasePlan({
    mode: "document",
    wantsInventory: Boolean(signals.wantsInventory),
    wantsDocumentRag: true,
  });
};

const createPlanCandidate = ({ id, plan, reason }) => ({
  id,
  plan,
  reason,
  summary: plan.summary,
});

export const buildIntentPlanCandidate = ({
  intentId,
  reason,
  signals = {},
} = {}) =>
  createPlanCandidate({
    id: intentId,
    plan: buildIntentPlan({
      intentId,
      signals,
    }),
    reason,
  });

export const buildIntentPlanCandidates = ({ question = "", docIds = [] } = {}) => {
  const signals = detectPlanSignals({
    question,
    docIds,
  });
  const candidates = [];
  const contractTask = detectContractTask({ question, signals, docIds });
  if (contractTask) {
    const plan = createBasePlan({
      mode: contractTask.write ? "workspace_action" : SKILL_CHAIN_MODE,
      wantsAction: contractTask.write,
      actionCapabilityId: contractTask.write ? CAPABILITY_IDS.taskCreate : null,
      wantsDocumentRag: true,
      contractTask,
      summary: "Verify each requested contract clause before risk review or a conditional approval.",
    });
    const id = contractTask.write || contractTask.risk ? "compound_contract" : AGENT_INTENT_IDS.compareDocuments;
    return [createPlanCandidate({ id, plan, reason: plan.summary })];
  }
  const addCandidate = (id, reason) => {
    if (candidates.some((candidate) => candidate.id === id)) {
      return;
    }

    candidates.push(
      buildIntentPlanCandidate({
        intentId: id,
        reason,
        signals,
      })
    );
  };

  if (signals.wantsArxivImport) {
    addCandidate(AGENT_INTENT_IDS.arxivImport, "The request asks to import arXiv papers.");
  }

  const actionConflictsWithProjectChangeChain =
    signals.actionCapabilityId === CAPABILITY_IDS.documentOrganize &&
    signals.wantsProjectChangeChain;

  if (
    !signals.wantsArxivImport &&
    signals.wantsAction &&
    !actionConflictsWithProjectChangeChain
  ) {
    addCandidate(
      AGENT_INTENT_IDS.workspaceAction,
      "The request asks the agent to perform a workspace action."
    );
  }

  if (signals.wantsRiskComparisonChain) {
    addCandidate(
      AGENT_INTENT_IDS.compareRiskChain,
      "The request asks for comparison plus risk review."
    );
  }

  if (signals.wantsContractReviewChain) {
    addCandidate(
      AGENT_INTENT_IDS.contractReviewChain,
      "The request asks for contract review or audit."
    );
  }

  if (signals.wantsProjectChangeChain) {
    addCandidate(
      AGENT_INTENT_IDS.projectChangeChain,
      "The request asks for project changes across documents."
    );
  }

  if (signals.wantsTimeline) {
    addCandidate(AGENT_INTENT_IDS.extractTimeline, "Timeline wording was detected.");
  }

  if (signals.wantsCompareDocuments) {
    addCandidate(
      AGENT_INTENT_IDS.compareDocuments,
      "Comparison wording was detected."
    );
  }

  if (signals.wantsRiskReview) {
    addCandidate(AGENT_INTENT_IDS.riskReview, "Risk-review wording was detected.");
  }

  if (signals.wantsContractSummary) {
    addCandidate(
      AGENT_INTENT_IDS.summarizeContract,
      "Contract-summary wording was detected."
    );
  }

  if (signals.wantsResearch) {
    addCandidate(
      AGENT_INTENT_IDS.researchBrief,
      "Research or analysis wording was detected."
    );
  }

  if (signals.wantsInventory) {
    addCandidate(
      AGENT_INTENT_IDS.inventory,
      "The request asks to list workspace documents."
    );
  }

  if (signals.wantsDiscovery && !signals.hasDocuments) {
    addCandidate(
      AGENT_INTENT_IDS.documentDiscovery,
      "The request asks to find a relevant workspace document."
    );
  }

  if (!signals.hasDocuments && signals.wantsWeb) {
    addCandidate(
      AGENT_INTENT_IDS.web,
      "The request asks for current web context without selected documents."
    );
  }

  addCandidate(
    signals.wantsWeb ? AGENT_INTENT_IDS.documentWeb : AGENT_INTENT_IDS.document,
    signals.wantsWeb
      ? "Default fallback: use selected documents before web context."
      : "Default fallback: answer from selected documents."
  );

  return candidates;
};

export const buildPlan = ({ question, docIds } = {}) =>
  buildIntentPlanCandidates({
    question,
    docIds,
  })[0]?.plan ??
  buildIntentPlan({
    intentId: AGENT_INTENT_IDS.document,
  });

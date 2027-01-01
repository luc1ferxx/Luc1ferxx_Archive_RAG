import { ARXIV_IMPORT_ACTION, readActionOrder } from "./action-request.js";
import { COMPARE_DOCUMENTS_SIGNAL_PATTERN } from "./query-router.js";
import { detectContractTask } from "./contract-task-plan.js";
import { documentBoundQuestion } from "./agent-clause-fact.js";
import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { CAPABILITY_IDS } from "./capabilities/shared.js";
import { CUSTOM_SKILL_IDS } from "./skills/registry.js";

// The Web itself: "use the web", "查询网络上的最新租金". Not what a document says of it: "can I pay online?", "网上付款".
const WEB_REQUEST_PATTERN = new RegExp(
  [
    String.raw`\b(?:search|browse|check|look(?:\s+\w+){0,3})\s+(?:on\s+)?(?:the\s+)?(?:web|internet|online)\b`,
    String.raw`\b(?:on|from|use|using|consult|via|through|with|against|does) the (?:web|internet)\b(?!\s+(?:app|application|page|site|portal|services?|hosting|server|interface|team|address|connection|access)\b)`,
    String.raw`\bweb (?:search|results?|sources?)\b|\binternet search\b|\bonline (?:search|sources?)\b|\bgo online\b|^\s*(?:google\s|web\s*:)`,
    String.raw`\b(?:find|search|look|check|compare|verify)\b(?:(?!\b(?:whether|if|pay|paid|payments?|orders?)\b)[^.?!\n]){0,60}\bonline\b`,
    String.raw`\b(?:latest|recent|any) news\b|\bnews (?:about|on|of)\b`,
    "(?:^|[\\s,，。;；]|请|帮我|再|并|先)联网|联网[^,，。]{0,3}(?:搜|查|检索|看|找|核|确认|验证|回答)",
    "(?:上网|网上|网络|网页)[^,，。]{0,3}(?:搜|查|找|检索)|(?:搜|百度|谷歌)一下",
    "(?:搜索?|查询?|检索|看看|找)(?:一下)?(?:互联网|网上|网页|网络(?=上|$|[,，。?？]))",
    "(?:互联网|网络|网)上(?:怎么说|有没有|有什么|有哪些|的?(?:说法|评价|信息|资料|消息|报道|讨论))|网络(?:资料|搜索|信息(?!安全|系统))",
    "(?:最新|最近|近期|今天|今日|相关|什么|哪些|有没有)的?新闻",
  ].join("|"),
  "i"
);

// Said of the world and of a document alike ("the current price", "当前合同").
const WEB_SIGNAL_PATTERN =
  /\b(latest|current|currently|today|now|recent|news|live|online|internet|web|search the web|real[-\s]?time)\b|最新|当前|现在|今天|近日|实时|联网|网页|网络|新闻/i;

/** Whether the question asks for the web itself, not only with a word such as "current" or "最新". */
export const asksForWeb = (question) => WEB_REQUEST_PATTERN.test(question);

const INVENTORY_SIGNAL_PATTERN =
  /\b(what documents|which documents|list documents|show documents|workspace documents|uploaded documents|what files|which files|list files)\b|有哪些(?:文档|资料|文件)|列出.*(?:文档|资料|文件)|当前.*(?:文档|资料|文件)|上传.*(?:文档|资料|文件)/i;

// With documents selected the whole request has to ask for the list: "Which documents must the tenant provide?" and
// "列出文档里的付款条款" are questions to them.
const INVENTORY_REQUEST_PATTERNS = [
  /^(?:请|帮我|给我|麻烦|你|我)*\s*(?:(?:现在|目前|当前|工作区|库|系统)(?:里|中)?\s*(?:面)?)*\s*(?:一共|总共|都|已经?)?\s*(?:有|上传(?:了|过)?|能看到)\s*(?:哪些|什么|多少[个份]?|几[个份])\s*(?:文档|资料|文件)\s*(?:可以用|可用|了)?[呢啊呀]?[?？。!！]?$/,
  /^(?:请|帮我|给我|麻烦|你)*\s*(?:列出|列一下|显示|看看|查看|展示)(?:一下)?\s*(?:我的?|所有|全部|当前|工作区|已?上传|里|的)*\s*(?:文档|资料|文件)(?:清单|列表)?[。!！]?$/,
  /^[把将]?(?:所有|全部|我的)?(?:文档|资料|文件)(?:都)?(?:清单|列表|(?:列|显示)(?:一下|出来))[?？。!！]?$/,
  /^(?:please |can you |could you )*(?:list|show)(?: me)?(?: (?:all|my|the|of|list|uploaded|workspace|indexed|available))* (?:documents?|files?)(?: (?:in (?:the|my|this) workspace|i(?:'ve| have)? uploaded))?[?.!]?$/i,
  /^(?:what|which|how many) (?:uploaded )?(?:documents?|files?) (?:(?:did|have) i upload(?:ed)?|do (?:i|you|we) have|are (?:there|uploaded|available|indexed)|(?:are )?in (?:the|my|this) workspace|are (?:there )?in (?:the|my|this) workspace)[?.!]?$/i,
  /^what (?:have i|did i) upload(?:ed)?[?.!]?$/i,
];
const asksForInventory = (question, hasDocuments) => {
  const text = question.trim().replace(/\s+/g, " ");
  return INVENTORY_REQUEST_PATTERNS.some((pattern) => pattern.test(text)) ||
    (!hasDocuments && INVENTORY_SIGNAL_PATTERN.test(question));
};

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

export const detectPlanSignals = ({ question = "", docIds = [] } = {}) => {
  const order = readActionOrder(question)?.action ?? null;
  const wantsArxivImport = order === ARXIV_IMPORT_ACTION;
  const actionCapabilityId = wantsArxivImport ? null : order;
  const riskDeclined = /(?:不用|不要|无需).{0,7}(?:风险|隐患|坑)|\b(?:no|without|do not|don't)\b[^.,;]{0,18}\brisks?\b/i.test(question);
  const wantsResearch = !riskDeclined && RESEARCH_SIGNAL_PATTERN.test(question);
  const wantsInventory = asksForInventory(question, docIds.length > 0);
  const wantsDiscovery = DISCOVERY_SIGNAL_PATTERN.test(question);
  const wantsWeb = (WEB_SIGNAL_PATTERN.test(question) || asksForWeb(question)) && !documentBoundQuestion(question);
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
      requiresDocuments: signals.actionCapabilityId === CAPABILITY_IDS.summaryCreate,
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

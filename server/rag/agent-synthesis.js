import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { CUSTOM_SKILL_IDS } from "./skills/registry.js";

const hasText = (value) => typeof value === "string" && value.trim().length > 0;

const normalizeText = (value) => (hasText(value) ? value.trim() : "");

export const buildDirectAnswerModes = ({ customSkills = [] } = {}) =>
  new Set([
    "arxiv_import",
    "workspace_action",
    "inventory",
    "document_discovery",
    "research_brief",
    SKILL_CHAIN_MODE,
    ...customSkills.map((skill) => skill.id),
  ]);

// What a request can ask for, in the words of the answer.
const PART_NAMES = {
  [CUSTOM_SKILL_IDS.compareDocuments]: { en: "comparison", zh: "比较" },
  [CUSTOM_SKILL_IDS.extractTimeline]: { en: "timeline", zh: "时间线" },
  [CUSTOM_SKILL_IDS.riskReview]: { en: "risk review", zh: "风险审查" },
  [CUSTOM_SKILL_IDS.summarizeContract]: { en: "contract summary", zh: "合同摘要" },
};
const MISSING_PART = {
  en: {
    line: (name, reason) => `The ${name} is missing: ${reason}`,
    unfinished: "this step could not be completed.",
    unverified: "I could not verify one against the selected documents.",
  },
  zh: {
    line: (name, reason) => `缺少${name}部分：${reason}`,
    unfinished: "这一步没能完成。",
    unverified: "我没能用所选文档核实这一部分。",
  },
};

/**
 * One line for each part the request asked for that the checked answer does not hold. Without it nobody could tell: no
 * source says what a step refused with, so the check removes that too. A sentence that stays cites the sources of its
 * own part, and `keptRanks` has the ranks still cited.
 * shortcut: a part done once for each document counts as there when one of them is. Tell the documents apart when a
 * planner starts to plan it so (none did in the recorded runs of the paper tasks).
 */
export const describeMissingParts = ({ customSkillResults = [], keptRanks, plan, question }) => {
  const language = /\p{Script=Han}/u.test(question) ? "zh" : "en";
  const { line, unfinished, unverified } = MISSING_PART[language];

  return (plan.skillChain?.length ? plan.skillChain : [plan.mode]).flatMap((skillId) => {
    const results = customSkillResults.filter((result) => result.ok && result.skillId === skillId);

    if (!PART_NAMES[skillId] || results.some(({ citations }) => citations?.some(({ rank }) => keptRanks.has(rank)))) {
      return [];
    }

    const refusal = results.findLast(({ abstained, text }) => abstained && hasText(text))?.text;
    // Most refusals are written in English only.
    const isReadable = refusal && /\p{Script=Han}[^\p{L}]*$/u.test(refusal) === (language === "zh");

    return [line(PART_NAMES[skillId][language], results.length === 0 ? unfinished : isReadable ? refusal : unverified)];
  }).join("\n");
};

// Synthesis reads no Web result: Web search answers only from its approved
// capability_call step, never inside the outer plan (agent-web-runner.js). A
// document_web plan whose Web search was skipped for budget answers from its
// documents.
export const shouldFinalizeAgentAnswer = ({
  agentMode,
  primaryCustomResult,
  ragSources = [],
  researchBrief,
} = {}) =>
  Boolean(
    ragSources.length > 0 &&
      (agentMode === "document" ||
        agentMode === "document_web" ||
        agentMode === "research_brief" ||
        agentMode === SKILL_CHAIN_MODE ||
        researchBrief ||
        (primaryCustomResult && agentMode === primaryCustomResult.skillId))
  );

// A refusal goes first. Below the differences of a comparison it would be read as one more of them, and the check keeps
// all of them or none.
const listResultTexts = (customSkillResults) =>
  customSkillResults
    .filter((result) => result.ok && normalizeText(result.text))
    .sort((left, right) => Boolean(right.abstained) - Boolean(left.abstained))
    .map((result) => normalizeText(result.text));

export const buildSynthesisAnswer = ({
  plan,
  customSkillGraphExecuted = false,
  actionAnswer,
  arxivImportAnswer,
  ragResult,
  customSkillResults = [],
  inventoryAnswer,
  discoveryAnswer,
  researchBrief,
}) => {
  // The DAG may select additional authorized atomic Skills beyond the single
  // V1 intent. Compose what actually ran, not just the intent's one Skill id.
  if (customSkillGraphExecuted) {
    const completedResults = listResultTexts(customSkillResults);

    if (completedResults.length > 0) {
      const researchFindings = (researchBrief?.findings ?? [])
        .filter((finding) => finding.status === "completed" && normalizeText(finding.text))
        .map((finding) => normalizeText(finding.text));

      return [
        ...completedResults,
        ...researchFindings,
        ...(ragResult?.ok ? [normalizeText(ragResult.value.text)] : []),
      ].filter(Boolean).join("\n\n");
    }
  }

  if (plan.mode === "arxiv_import") {
    return arxivImportAnswer ?? "The arXiv import could not be completed.";
  }

  if (plan.mode === "workspace_action") {
    return actionAnswer ?? "The workspace action could not be completed.";
  }

  if (plan.mode === SKILL_CHAIN_MODE) {
    const completedResults = listResultTexts(customSkillResults);

    return completedResults.length > 0
      ? completedResults.join("\n\n")
      : "The skill chain could not complete the request.";
  }

  if (Object.values(CUSTOM_SKILL_IDS).includes(plan.mode)) {
    const customResult = customSkillResults.find(
      (result) => result.ok && result.skillId === plan.mode
    );

    return customResult?.text ?? "The custom skill could not complete the request.";
  }

  if (plan.mode === "research_brief") {
    return researchBrief?.text ?? "The research brief could not be generated.";
  }

  if (plan.mode === "inventory") {
    return inventoryAnswer;
  }

  if (plan.mode === "document_discovery") {
    return discoveryAnswer;
  }

  if (ragResult?.ok) {
    return normalizeText(ragResult.value.text);
  }

  return "The agent could not complete the request because all selected tools failed.";
};

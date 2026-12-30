import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { detectScript } from "./query-translation.js";
import { splitAnswerStructure } from "./self-check/claims.js";
import { extractSourceRanks, stripSourceLabels } from "./self-check/text.js";
import { CUSTOM_SKILL_IDS } from "./skills/registry.js";
import { buildTermSet, normalizeSearchText, removeFileNames } from "./text-utils.js";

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
  research_brief: { en: "research brief", zh: "研究简报" },
  [CUSTOM_SKILL_IDS.compareDocuments]: { en: "comparison", zh: "比较" },
  [CUSTOM_SKILL_IDS.extractTimeline]: { en: "timeline", zh: "时间线" },
  [CUSTOM_SKILL_IDS.riskReview]: { en: "risk review", zh: "风险审查" },
  [CUSTOM_SKILL_IDS.summarizeContract]: { en: "contract summary", zh: "合同摘要" },
};
const MISSING_PART = {
  en: {
    line: (name, reason) => `The ${name} is missing: ${reason}`,
    unfinished: "this step could not be completed.",
    unverified: "this step gave no answer that the selected documents confirm.",
  },
  zh: {
    line: (name, reason) => `缺少${name}部分：${reason}`,
    unfinished: "这一步没能完成。",
    unverified: "这一步没有给出能用所选文档核实的答案。",
  },
};
const getLanguage = (text) =>
  (detectScript(removeFileNames(text)) ?? detectScript(text)) === "han" ? "zh" : "en";

/**
 * The parts that the request asked for and the checked answer does not hold, each with the line that says so. A part
 * is there when the answer cites one of its sources, which are numbered apart for each part, or has one of its
 * sentences: one written without a source gets that of the line above it, which can be of another part.
 * shortcut: a part done once for each document counts as there when one of them is. Tell the documents apart when a
 * planner starts to plan it so (none did in the recorded runs of the paper tasks).
 */
export const listMissingParts = ({ finalizer, plan, question, results }) => {
  // A refusal of the whole says it already.
  if (!finalizer || finalizer.abstained) {
    return [];
  }

  const language = getLanguage(question);
  const { line, unfinished, unverified } = MISSING_PART[language];
  const keptRanks = extractSourceRanks(finalizer.text);
  const keptWords = normalizeSearchText(stripSourceLabels(finalizer.text));
  const isThere = ({ abstained, citations = [], text }) =>
    !abstained &&
    (citations.some(({ rank }) => keptRanks.includes(rank)) ||
      splitAnswerStructure(text).claims.some(
        // A few words ("1.", "Not specified.") can stand in any part.
        (claim) => buildTermSet(claim.text).size > 2 && keptWords.includes(normalizeSearchText(claim.text))
      ));
  const requested = plan.skillChain?.length
    ? plan.skillChain
    // A planner can serve a request for one Skill with another.
    : [plan.mode].filter((mode) => results.some(({ skillId }) => skillId === mode));

  return requested.flatMap((skillId) => {
    const done = results.filter((result) => result.ok && result.skillId === skillId);

    if (!PART_NAMES[skillId] || done.some(isThere)) {
      return [];
    }

    const last = done.at(-1);
    // Most refusals are written in English only.
    const isReadable = last?.abstained && hasText(last.text) && getLanguage(last.text) === language;

    return [{
      message: line(PART_NAMES[skillId][language], !last ? unfinished : isReadable ? last.text : unverified),
      skillId,
    }];
  });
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

// The texts to check. No source says what a step refused with, and beside the answer of another step it would be read as
// one of its differences or as the line above its list: listMissingParts says it.
const listResultTexts = (customSkillResults) => {
  const results = customSkillResults.filter((result) => result.ok && normalizeText(result.text));
  const answered = results.filter(({ abstained }) => !abstained);

  return (answered.length > 0 ? answered : results).map(({ text }) => normalizeText(text));
};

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

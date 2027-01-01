import { readActionOrder, readLinks, readTaskText } from "./action-request.js";
import { runFinalAnswerVerification } from "./agent-answer-verification.js";
import { consumeBudget } from "./agent-budget.js";
import { runLifecycleStep } from "./agent-step-lifecycle-runner.js";
import { hasSearchableArxivTopic, translateArxivTopicToEnglish } from "./arxiv-client.js";
import { CAPABILITY_IDS } from "./capabilities/shared.js";
import { attachRetrievedEvidence } from "./citations.js";
import { projectGroundedAnswer } from "./grounded-answer-projection.js";
import { readLastExchange } from "./memory.js";
import { getLanguage } from "./query-translation.js";
import { validateExternalUrl } from "./safe-url-fetch.js";
import { isUncheckableClaimText, splitIntoSentences } from "./self-check/claims.js";
import { escapeRegExp } from "./self-check/reportive-claims.js";
import { removeSourceLabels, restoreProtectedPeriods } from "./self-check/text.js";
import { buildArxivImportSkillInput, buildWorkspaceActionSkillInput } from "./skills/built-ins.js";
import { buildSelectedDocumentsSection, executeCustomRag } from "./skills/custom/custom-skill-contract.js";

// What an action will do is ready before the user is asked to approve it: the summary is written and checked against
// its documents, "add this to my to-do list" has the text "this" stands for, an import has its address. The user
// approves what they can read, and what is missing is asked for instead of failing after the approval.

const QUESTIONS = {
  arxiv_topic_missing: {
    en: "arXiv is searched in English, and I could not turn this topic into English search words. Which English topic or arXiv ID (for example 2005.11401) should I import?",
    zh: "arXiv 只能用英文检索，这个主题没能转成英文检索词。请给出英文主题或 arXiv 编号（例如 2005.11401）。",
  },
  import_address_missing: {
    en: "Which address should I import? Send the request again with the full link, for example: Import https://example.com/report.pdf",
    zh: "要导入哪个网址？请带上完整链接再发一次，例如：导入 https://example.com/report.pdf",
  },
  import_one_address: {
    en: "I import one address per request. Which one first? Send the request again with only that link.",
    zh: "一次只能导入一个网址。先导入哪一个？请只带这一个链接再发一次。",
  },
  import_address_refused: {
    en: "This address cannot be imported: it has to be a public http or https address, not one of this machine or a private network, and without a user name or password in it. Which other address should I import?",
    zh: "这个地址不能导入：只支持公开的 http 或 https 网址，不能是本机或内网地址，也不能带用户名和密码。要换成哪个网址？",
  },
  summary_not_grounded: {
    en: "I could not write a summary that the selected documents support, so nothing was saved. Name the part you want summarized, or select other documents.",
    zh: "没能写出有所选文档依据的摘要，所以没有保存任何内容。请说明要总结哪一部分，或换一份文档。",
  },
  task_text_missing: {
    en: "What should the to-do say? Send it in one message, for example: Create a task: call Bob by Friday",
    zh: "待办的内容是什么？请写在一句话里再发一次，例如：创建待办：周五前给张伟打电话",
  },
};

const ask = (reason, language) => ({
  clarification: { reason, question: QUESTIONS[reason][language], summary: QUESTIONS[reason][language] },
});

// "把这个加到待办", "add this deadline to my to-do list": it stands in the last answer. "这份合同" is a document, and
// "这周五开会" and "this Friday, call Bob" say a day.
const WHEN = "by|on|before|until|at|for|today|tomorrow|next|this";
const ZH_DAY = "个?(?:周|星期|礼拜|月|年|季度|学期)|[天早晚次]|几(?:天|周|个月|年)";
const EN_DAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day|week(?:end|day)?|month|quarter|year|morning|afternoon|evening|time";
const NOT_IN_ANSWER = String.raw`(?:documents?|contracts?|files?|papers?|reports?|agreements?|${WHEN})\b`;
const POINTER = new RegExp(
  String.raw`^(?:(?:以上|上面|上述|刚才|刚刚|前面)[^，,:：]*|[这那](?!${ZH_DAY}|[^，,:：]{0,3}(?:合同|协议|文件|文档|论文|报告)(?:$|[，,:：]))[一二两三四五六七八九十几\d]*(?:个|些|条|件|项|点|句话?|段话?|事)?\p{Script=Han}{0,4}|它们?|(?:结论|答案|回答|结果)|(?:this|that|these|those)(?! (?:${EN_DAY})\b)(?: (?!${NOT_IN_ANSWER})[a-z]+)?|it|them|(?:the|your) (?:above|last|previous)(?: [a-z]+)?|the (?:answer|result|conclusion))(?=$|[，,:：]| (?:${WHEN})\b)`,
  "iu"
);

// The first sentence that says something: not "Yes.", not the number or the introduction of a list. The conversation
// keeps an answer on one line (memory.js), so a list has lost its line breaks.
const LIST_MARK = String.raw`(?:\d{1,3}[.)、]|[-*•#>]+)\s+`;
const readFirstStatement = (answer) => {
  const text = removeSourceLabels(answer)
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(new RegExp(String.raw`^[^.。!！?？]{0,80}[:：]\s*(?=${LIST_MARK})`), "")
    .replace(new RegExp(String.raw`(^|\s)${LIST_MARK}`, "g"), "$1");
  const statements = splitIntoSentences(text).map((sentence) => restoreProtectedPeriods(sentence).trim());

  return (statements.find((sentence) => !isUncheckableClaimText(sentence)) ?? "").replace(/[.。]$/, "");
};

const ordersTask = (question) => readActionOrder(question)?.action === CAPABILITY_IDS.taskCreate;

const draftTask = async ({ accessScope, input, language, question, sessionId }) => {
  const text = readTaskText(question);

  if (text && !POINTER.test(text)) {
    return { input };
  }

  // What is pointed at came before the orders of to-dos. A session store that is down has no last answer either.
  const last = await readLastExchange({ accessScope, passOver: ordersTask, sessionId }).catch(() => null);
  const statement = readFirstStatement(last?.answer ?? "");

  return statement
    ? { input: { description: `${question}\n\n${removeSourceLabels(last.answer)}`, title: text.replace(POINTER, () => statement) || statement } }
    : ask("task_text_missing", language);
};

// "给员工手册创建一份摘要" with three documents selected: the one whose file name the request says, not all three.
const findNamedDocuments = (documents, question) => {
  const spell = (text) => text.replace(/[\s_-]+/g, " ").trim();

  return documents.filter(({ fileName }) => {
    const name = spell(String(fileName ?? "").replace(/\.[^.]+$/, ""));

    return name.length > 1 && new RegExp(String.raw`(?<![a-z\d])${escapeRegExp(name)}(?![a-z\d])`, "i").test(spell(question));
  });
};

const buildSummaryTitle = ({ documents, language }) => {
  const [first] = documents;

  if (documents.length === 1 && first?.fileName) {
    return language === "zh" ? `${first.fileName} 摘要` : `Summary: ${first.fileName}`;
  }

  return language === "zh" ? `${documents.length} 份文档的摘要` : `Summary of ${documents.length} documents`;
};

const draftSummary = async ({ accessScope, addTraceStep, budgetState, docIds: selectedDocIds, language, question, ragService, stepLifecycle }) => {
  if (!consumeBudget(budgetState, "documentRagCalls").ok) {
    return ask("summary_not_grounded", language);
  }

  const selected = selectedDocIds.map((docId) => ({ ...ragService.getDocument?.(docId, accessScope), docId }));
  const named = findNamedDocuments(selected, question);
  const documents = named.length > 0 ? named : selected;
  const docIds = documents.map(({ docId }) => docId);
  const id = "summary:draft";
  const label = "Write summary";
  // A question without a topic of its own: the words of the request ("create a summary") stand in no document.
  const overview = "What is this document about?";
  const value = await runLifecycleStep({
    execute: () =>
      executeCustomRag({
        accessScope,
        docIds,
        forceComparison: docIds.length > 1,
        prompt: [
          "Write a concise summary of the selected documents: what each one is, then its main points, findings or terms.",
          "Use only document evidence. Every sentence says one thing and ends with its source, for example [Source 1].",
          `Write it in ${language === "zh" ? "Chinese" : "English"}.`,
          buildSelectedDocumentsSection(documents),
          `Original request: ${question}`,
        ].join("\n\n"),
        question: overview,
        ragService,
        retrievalPlan: {
          retrievalQueries: [
            { id: "overview", label: "Overview", query: overview, primary: true },
            { id: "request", label: "Request", query: question, primary: false },
          ],
        },
      }),
    id,
    input: { docIds },
    label,
    stepLifecycle,
    type: "summary_draft",
  });
  const citations = value.citations ?? [];

  addTraceStep({
    id,
    input: { docIds },
    label,
    output: { abstained: Boolean(value.abstained), citations: citations.length },
    status: value.abstained ? "failed" : "completed",
    summary: value.abstained ? "The selected documents did not support a summary." : `Wrote a summary from ${citations.length} source${citations.length === 1 ? "" : "s"}.`,
    type: "summary_draft",
  });

  if (value.abstained) {
    return ask("summary_not_grounded", language);
  }

  const { finalizer } = await runFinalAnswerVerification({
    addTraceStep,
    agentMode: "workspace_action",
    answerText: value.text,
    citations,
    docIds,
    evidenceCitations: attachRetrievedEvidence({ citations, retrievedContexts: value.retrievedContexts }),
    primaryCustomResult: { ...value, id: "summary_draft" },
  });
  const checked = projectGroundedAnswer({ citations, claimSupport: finalizer.claimSupport, text: finalizer.text });

  if (finalizer.abstained || checked.citations.length === 0) {
    return ask("summary_not_grounded", language);
  }

  return {
    input: { citations: checked.citations, docIds, summary: checked.text, title: buildSummaryTitle({ documents, language }) },
    ragResult: { citations: checked.citations, ok: true, value: { abstained: false, citations: checked.citations, text: checked.text } },
  };
};

const draftImport = ({ input, language, question }) => {
  if (!input.sourceUrl) {
    return ask("import_address_missing", language);
  }

  if (readLinks(question).length > 1) {
    return ask("import_one_address", language);
  }

  try {
    validateExternalUrl(input.sourceUrl);
    return { input };
  } catch {
    return ask("import_address_refused", language);
  }
};

/**
 * The finished input of the action the plan names, or the question to ask the user first: { input, ragResult } or
 * { clarification }. `ragResult` is the text a summary will save, which the page shows above the approval.
 */
export const draftWorkspaceAction = async ({ docIds = [], plan, question, ...context }) => {
  const language = getLanguage(question);
  const { capabilityId, input } = buildWorkspaceActionSkillInput({ docIds, plan, question });

  if (capabilityId === CAPABILITY_IDS.taskCreate) {
    return draftTask({ ...context, input, language, question });
  }

  if (capabilityId === CAPABILITY_IDS.summaryCreate) {
    return draftSummary({ ...context, docIds, language, question });
  }

  return capabilityId === CAPABILITY_IDS.externalImport ? draftImport({ input, language, question }) : { input };
};

/** The same for an arXiv import: a topic in English, which is the only one arXiv finds. */
export const draftArxivImport = async ({ question }) => {
  const input = buildArxivImportSkillInput(question);
  const topic = hasSearchableArxivTopic(input.topic) ? input.topic : await translateArxivTopicToEnglish({ topic: input.topic });

  return topic ? { input: { ...input, topic } } : ask("arxiv_topic_missing", getLanguage(question));
};

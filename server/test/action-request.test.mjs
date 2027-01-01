import assert from "node:assert/strict";
import test from "node:test";

import { ARXIV_IMPORT_ACTION, readActionOrder, readLinks, readPaperRequest, readTaskText } from "../rag/action-request.js";
import { CAPABILITY_IDS } from "../rag/capabilities/shared.js";

const { documentOrganize, externalImport, summaryCreate, taskCreate } = CAPABILITY_IDS;

test("an order names its action, in ordinary words", () => {
  for (const [action, questions] of [
    [taskCreate, [
      "加个待办：周五交周报", "提醒我一下周五交周报", "明天上午十点提醒我给客户打电话", "把续签合同加到待办", "把这个添加到待办",
      "待办：周五交周报", "设个提醒，6月1日付款", "帮我记一下联系法务", "别忘了提醒我续签", "能不能帮我加个待办？",
      "Remind me to call the vendor on Friday", "Can you remind me to call legal?", "Put this on my to-do list",
      "Create a follow-up task", "New task: call legal", "I need a reminder to pay the invoice on June 1",
      "Don't let me forget to call legal", "The lease ends on May 1. Remind me.",
      // After a greeting, another sentence or a linking word, and with a question mark only at the end.
      "Hi, can you create a task to call Bob?", "The rent is due on Friday. Can you create a task for it?", "您好，能帮我创建一个待办吗？",
      "请问可以帮我创建一个待办吗？", "Create a task to call Bob, ok?", "创建一个待办，行吗？", "那帮我创建一个待办：周五交周报",
      "I would like to create a task to call Bob", "总结这份租约，然后提醒我每月 1 日付租金",
      // What is to be done may be an import.
      "Add a task to read arXiv 2005.11401", "创建待办：导入 arXiv 2005.11401", "Add \"read arXiv 2005.11401\" to my to-do list",
    ]],
    [documentOrganize, ["整理一下我的文档", "把这些文件分类", "Organize my documents by topic", "按主题整理文档", "对文档进行整理", "Hi, can you organize my documents?"]],
    [summaryCreate, ["创建这份文档的摘要", "总结这份文件并保存摘要", "给员工手册创建一份摘要", "总结这份文档，然后保存下来", "能帮我给这份合同写一份摘要并保存吗？", "Create a summary of this document", "Please summarize this document and save it", "Give me a summary and save it", "总结这份文档，并把结果保存下来", "Hi, can you create a summary of this document?"]],
    [externalImport, ["导入这个链接：https://example.com/a.pdf", "Import this link: https://example.com/a.pdf"]],
    [ARXIV_IMPORT_ACTION, [
      "从 arXiv 导入三篇关于 RAG 的论文", "导入 arXiv 2005.11401", "https://arxiv.org/abs/2310.11511", "Fetch latest arXiv papers about RAG",
      "把 arXiv 上关于 RAG 的论文导入进来", "Find 3 arXiv papers on RAG", "Find RAG papers on arXiv", "Get arXiv 2005.11401", "从 arXiv 找 RAG 论文",
      "Import arXiv 2005.11401 and create a task to read it",
    ]],
  ]) {
    for (const question of questions) {
      assert.equal(readActionOrder(question)?.action, action, question);
    }
  }
});

test("a question about tasks, files or papers, or an order not to do it, is no order", () => {
  for (const question of [
    "谁负责创建任务？", "附加任务的准确率是多少？", "合同里的建设任务由谁完成？", "生成任务的评价指标是什么？", "系统会在什么时候创建任务？",
    "这个提醒条款怎么写？", "不要创建待办，直接告诉我付款日期", "提醒我一下付款期限是多少", "公司如何整理文档？", "保存摘要的功能怎么用？",
    "这篇论文的检索方法是什么？", "这篇论文引用了哪些 arXiv 论文？", "下载这篇论文里的数据要付费吗？",
    "Who creates the tasks?", "What tasks does the paper evaluate?", "Don't create a task, just tell me the payment date.",
    "Which papers does it cite from arXiv?", "What does the summary say?", "How are documents organized in the archive?",
    "请问如何创建待办？", "请问创建待办收费吗？", "对文档进行整理要多久？", "Could you explain how to create a task?",
    // Looked up in the selected documents, not on arXiv.
    "Find the amount 1234.5678 in the contract", "查一下文档里编号 2024.12345 的条款", "Find the arXiv ID in this document",
    "查一下这篇论文的 arXiv 编号", "Find the main result in 2005.11401v4.pdf", "Look up what the paper says about arXiv 1706.03762",
  ]) {
    assert.equal(readActionOrder(question), null, question);
  }
});

test("a to-do says what the message says, without the words that order it", () => {
  for (const [question, text] of [
    ["提醒我周五前交报告", "周五前交报告"],
    ["创建一个给张伟打电话的待办", "给张伟打电话"],
    ["周五交报告，提醒我一下", "周五交报告"],
    ["把付款日期加到待办里，周五之前", "付款日期，周五之前"],
    ["创建待办，内容为：周五交报告", "周五交报告"],
    ["提醒我来宾名单要确认", "来宾名单要确认"],
    ["能不能提醒我明天交报告？", "明天交报告"],
    ["把这个添加到待办", "这个"],
    ["加个待办", ""],
    ["Remind me to call Bob tomorrow", "call Bob tomorrow"],
    ["Create a task: call Bob", "call Bob"],
    ["Add a todo: can we renew before May?", "can we renew before May?"],
    ["Put renew the lease on my to-do list for Friday", "renew the lease for Friday"],
    ["Create a task", ""],
    ["Hi, can you create a task to call Bob?", "call Bob"],
    ["Create a task to call Bob, ok?", "call Bob"],
    ["能帮我创建一个待办吗：周五交周报", "周五交周报"],
    ["总结这份租约，然后提醒我每月 1 日付租金", "每月 1 日付租金"],
    ["创建两个待办：给张伟打电话、给李雷发邮件", "给张伟打电话、给李雷发邮件"],
    ["The rent is due on Friday. Can you create a task for it?", "The rent is due on Friday"],
    ["好的，加到待办里", ""],
    ["Thanks! Create a task", ""],
    // Nothing introduces the text, or a condition comes first: the message itself.
    ["如果合同到期，提醒我续签", "如果合同到期，提醒我续签"],
    ["Remind me tomorrow to call Bob", "Remind me tomorrow to call Bob"],
    ["When the build finishes, create a task.", "When the build finishes, create a task."],
  ]) {
    assert.equal(readTaskText(question), text, question);
  }
});

test("a link is read without the punctuation and the text around it", () => {
  for (const [question, ...links] of [
    ["导入链接：https://example.com/a.pdf。", "https://example.com/a.pdf"],
    ["导入 https://en.wikipedia.org/wiki/Foo_(bar)，谢谢", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    ["Import this link: https://example.com/a/b?x=1&y=2.", "https://example.com/a/b?x=1&y=2"],
    ["Import it (see https://example.com/x).", "https://example.com/x"],
    ["导入这个链接"],
    // Chinese is written without a space after the address.
    ["把https://example.com/a.pdf导入工作区", "https://example.com/a.pdf"],
    ["请把这个网页https://example.com/leave导入", "https://example.com/leave"],
    ["把https://example.com/导入工作区", "https://example.com/"],
    ["把https://example.com/docs/2026年报告.pdf导入", "https://example.com/docs/2026年报告.pdf"],
    ["导入 https://zh.wikipedia.org/wiki/北京 这个网页", "https://zh.wikipedia.org/wiki/北京"],
    ["Import `https://example.com/a.pdf` or *www.example.com/b*", "https://example.com/a.pdf", "https://www.example.com/b"],
    ["导入https://example.com/a.pdf和https://example.com/b.pdf", "https://example.com/a.pdf", "https://example.com/b.pdf"],
    ["Import https://example.com/a,https://example.com/b", "https://example.com/a", "https://example.com/b"],
    ["Import [https://example.com/a](https://example.com/a)", "https://example.com/a"],
    ["Import https://web.archive.org/web/2020/https://example.com/", "https://web.archive.org/web/2020/https://example.com/"],
  ]) {
    assert.deepEqual(readLinks(question), links, question);
  }
});

test("an arXiv import is read as its ids, or its topic and count", () => {
  for (const [question, count, topic] of [
    ["Import 5 arXiv papers about image search", 5, "image search"],
    ["Fetch five recent papers about GPT-4 from arXiv", 5, "GPT-4"],
    ["Search arXiv for retrieval augmented generation and import the top 3", 3, "retrieval augmented generation"],
    ["Import papers on COVID-19 from 2020", null, "COVID-19 from 2020"],
    ["Find me recent arXiv papers on A/B testing", null, "A/B testing"],
    ["Import arXiv papers", null, ""],
    ["从 arXiv 下载三篇检索增强生成的最新论文", 3, "检索增强生成"],
    ["搜索 arXiv 上关于 RAG 幻觉检测的最新论文，导入两篇", 2, "RAG 幻觉检测"],
    ["帮我从arxiv抓取十五篇大语言模型推理方向的论文", 15, "大语言模型推理"],
    ["下载 2005.11401 和 2310.11511v2", 2, "2005.11401 2310.11511v2"],
    ["Import 5 of the latest arXiv papers about RAG", 5, "RAG"],
    ["Import up to 5 arXiv papers about RAG", 5, "RAG"],
    ["Import a couple of arXiv papers about RAG", null, "RAG"],
    ["Look up arXiv papers on RAG", null, "RAG"],
    ["导入两三篇关于 RAG 的 arXiv 论文", 3, "RAG"],
    ["把 arXiv 上关于 RAG 的论文导入进来", null, "RAG"],
  ]) {
    const read = readPaperRequest(question);
    assert.deepEqual([read.count, read.topic], [count, topic], question);
  }
});

// A pattern that repeats a repetition would not come back from these, or would hold the server for seconds: one of them
// took 8 s, all together now take one.
test("long and hostile messages are read at once", () => {
  const startedAt = performance.now();

  for (const part of ["and import ", "并然后导入", "帮我", ", ", "-", "的相关", "papers about ", "https://a.b/(", "https://a.b/年", "/年报", "。", "把待办加到", "再", "，请", "find a "]) {
    for (const start of ["", "Import arXiv papers about ", "创建一个待办", "导入 https://a.b/"]) {
      const question = `${start}${part.repeat(8000 / part.length)}x`;
      readPaperRequest(question);
      readTaskText(question);
      readLinks(question);
    }
  }

  assert.ok(performance.now() - startedAt < 20_000);
});

# 六篇论文的多步执行和引用核对

两份合同的数值回归可以检查执行规则。为了单独观察开放式任务，这组实验直接使用仓库中已经标注的论文正文和原始问题。每轮从[固定语料](../server/evaluation/corpora/arxiv-computer-science-rerank-v1.json)读取选中论文的全部页面，先核对[文件摘要与版本](../server/evaluation/eval-suite.js)，再在临时目录分块、索引。这里使用归档的逐页文本，PDF 解析不在计时或判分范围内。

| 论文组合 | 原始比较任务 | 原有标注页 |
| --- | --- | --- |
| RAG、Self-RAG | 生成时如何控制检索 | 2、3 页与 3、4 页 |
| ReAct、Toolformer | 如何调用外部工具或执行动作 | 1、3 页与 1、2、4 页 |
| DPR、ColBERT | 查询与文档怎样表示和打分 | 2、3 页与 4、5 页 |

每组论文有三种请求。`compare` 使用原问题。`review` 在比较之后要求检查风险与局限。`interrupted` 使用与 review 完全相同的提问，只在第一次文档调用注入空结果。每种请求分别用规则、LLM 规划及 LLM 规划加一次有界补救来运行。三对论文一共 27 次运行。每题独立建会话与运行记录，不自动批准任何工具。

## 复现

在 `server/` 下执行。默认使用模拟模型，临时目录会被清理。报告路径请使用尚不存在的文件。`--real` 会调用环境变量指定的模型端点，例子使用已安装模型的本地服务。

```sh
npm run eval:agent-papers -- --output /tmp/papers-offline.json
npm run eval:agent-papers -- --pair compare_react_toolformer_tool_use --kinds review,interrupted --arms rules,llm-replan
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 OPENAI_API_KEY=ollama \
OPENAI_EMBEDDING_MODEL=nomic-embed-text OPENAI_CHAT_MODEL=qwen2.5:7b \
RAG_ANSWER_TEMPERATURE=0 RAG_ANSWER_MAX_TOKENS=600 \
npm run eval:agent-papers -- --real --output /tmp/papers-real.json
node --import ./test/keep-event-loop-alive.mjs --test test/agent-papers.test.mjs test/agent-dynamic-replan.test.mjs
```

某次请求抛错时，其余任务继续跑，报告照常写出，命令最后以非零退出。这一行照常判分，`error` 只记错误类别，不记可能引用原文的错误信息，`status` 记状态码。汇总里的 `errors` 是抛错的行数。

## 读一条失败记录

打开[评分逻辑](../server/evaluation/agent-paper-metrics.js)，按以下顺序核对。

1. 先看 `reads` 中的 `injected`、候选数 `retrieved`、通过门槛的数量 `usable` 和 `confident`。通过门槛后仍可能在回答阶段拒答。`abstained` 记录每次读取的拒答，`finalAbstained` 记录最终状态。
2. `candidateHits` 是各次读取返回的候选中命中标注页的论文 ID 并集。日志中的检索次数或候选总数与实际读取不一致时记为 `null`，汇总用 `candidateTraces` 说明可核对的运行数。`contextHits` 记录进入最终片段集合的命中，拒答时也可能有片段。两者都只看页码，同页的其他段落也会计入。
3. `states` 是已持久化的图节点。`executedChain` 要求比较与复核间有依赖路径，两者均执行或复用且带有引用，实际发起至少两次文档调用。即使返回拒答也可能满足。`chain` 进一步要求路径上的节点均成功且未拒答，至少两次读取返回非空页面并且未拒答。
4. `intervenedBeforeReview` 表示执行器在下游开始前观察到缺口。`replanApplied` 表示接受过图补丁。`patchRefusals` 只记录拒绝代码。首图回退和补丁校验的已知错误分别在 `graphFallbackCodes`、`patchValidationCodes`。应继续检查修订后的读取、引用及最终结果。
5. `citedHits` 只计算最终回答中可唯一解析、能回到实际读取页面且命中预标页的引用。`grounded` 要求同时命中两篇论文，所有来源编号均有效，没有越界读取、拒答或意外审批。它衡量标注页覆盖，无法证明每条结论都由引文蕴含。
6. `evidenceAndSteps` 在此基础上要求比较节点成功并给出带引用的回答。带复核的任务还要求 `chain`，故障组还要求确实注入了空结果。普通比较题无需调用两个 Skill。

原标注只覆盖比较问题，未单独标注新加的风险判断。未命中标注页有可能是检索或引用错误，也可能是模型选择了其他有用的段落。三对论文不构成独立大样本，输出用于调查具体失败，不能证明某一组更优。

## 2026-12-12 本机诊断

使用上文的本机模型和参数，在基于 `7ff50703` 的开发工作区运行第二版评分。本节的数字（包括下面的复测）都只是诊断：当时的代码没有对应的提交，报告文件也不在仓库里。这 27 次运行发生在修正图输入类型和增加暂停专用提示之前。每对论文重复使用九次，只统计观察次数。

| 观察项目 | 结果 |
| --- | ---: |
| 候选中两篇都命中标注页 | 11/26 |
| 最终片段中两篇都命中标注页 | 0/27 |
| 最终回答实际引用两篇标注页 | 0/27 |
| 普通复核中执行了带引用的依赖链 | 8/9 |
| 普通复核中两个节点都有效作答 | 0/9 |
| 允许重规划的任务中接受图补丁 | 0/9 |

全部 27 次运行最终拒答。有一次首读被注入空结果后，复核在调用文档工具前失败，没有实际候选可核对。这一行的 `candidateHits` 为 `null`。其余 26 次共发生 34 次真实文档读取，23 次未通过置信度检查，11 次通过后仍拒答。注入的 9 次空结果单独统计。

例如在 ReAct 与 Toolformer 的普通复核中，允许补救的组两次读取均有 15 个候选通过检查，候选包含两篇的标注页，入选的片段却没有命中标注页。应继续检查筛选后的排序、每篇的片段配额和原文支撑度。仅降低拒答阈值无法解决这个例子。

九次重规划有五次补丁不合法，三次仍把下游输入绑定到旧结果，一次丢失目标。另有两次风险复核接收了错误类型的检索计划。后续修改了[类型检查和暂停时的模型提示](agent-dynamic-planning.md)，并保留上述失败作为诊断记录。

### 只复测首读为空的三个任务

在上述真实模型命令中加入 `--arms llm-replan --kinds interrupted`，每轮使用新输出路径。保留原题、故障注入及证据要求。三轮均修正了图输入类型。第一轮给模型展示补丁格式，第二轮允许它选择校验过的候选或自拟补丁，第三轮只在首次拒答且引用为零、有合格候选时把输出限制为补查或放弃。

| 模型决策方式 | 采纳补丁 | 完成有效复核且引用两篇标注页 |
| --- | ---: | ---: |
| 提供补丁格式示例 | 0/3 | 0/3 |
| 允许选择候选或自拟补丁 | 0/3 | 0/3 |
| 空结果时仅选补查或放弃 | 3/3 | 0/3 |

最后一次复测中，三次 `retryReadChosen` 均为真，读取阶段均为 `primary → follow_up → follow_up`。模型只选择是否补查，执行器负责构造图和重新绑定。六次非注入读取有四次通过了证据门槛，仍然全部拒答。三次都用完了一次改图机会，后续记录的 `replan_limit_reached` 不会撤回已经执行的修订。

这三个样例参与了调试。模型规划存在随机性，无法用三次运行证明策略普遍更优。未重新运行其他 24 种组合，不能把这三次复测并回原来的 27 次计算。

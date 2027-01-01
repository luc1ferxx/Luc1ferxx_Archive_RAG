# AgentRAG Design

这份文档说明 RAG 和 AgentRAG 的执行路径。配置见 [configuration.md](configuration.md)，评测见 [evaluation.md](evaluation.md)。

## 回答闭环

```mermaid
flowchart LR
  Q["Question"] --> P["Planner"]
  P --> S["Skill selection"]
  S --> R["Retrieval"]
  R --> A["Grounded answer draft"]
  A --> C["Claim support self-check"]
  C -->|supported| F["Finalizer"]
  C -->|unsupported| G["Gap analysis"]
  G --> B["Budget guard"]
  B -->|retry| FR["Focused retrieval"]
  FR --> C
  B -->|stop| CL["Clarification"]
  F --> O["Trace / observability"]
  CL --> O
```

核心目标是让回答过程可解释、可回归。默认配置下，外层 execution plan 仍编排 document/Web/built-in/capability 等阶段；下面的 typed DAG 只在 custom Skill 阶段内部生效，不是全工具统一 DAG：

把所有阶段放进同一张受治理 DAG 的 v3 统一图做过、量过，已在 2026-11-14 删除（ADR 0001 阶段 10）：回答一个请求只有外层 execution plan 这一种方式，`AGENT_UNIFIED_GRAPH_ROLLOUT` 设成 `guarded` 或 `shadow` 会拒绝启动。它是什么、量出了什么、为什么删、已存的 v3 run 怎么处理，见 [统一 AgentRAG DAG：做过什么、为什么删](unified-agent-dag-migration.md)。

- Planner 先判断任务类型、文档数量、access scope 和是否需要 skill chain。
- Retrieval 保留文档边界，尤其是 compare 请求。
- Self-check 检查关键 claim 是否能被 citation excerpt 支持。文档问答的自检只对对比问题（检索计划意图为 comparison）要求引用覆盖两份文档，其他问题引用一份即可。范围里有多份文档时，问题含 compare/differ/similar/contrast 的各种词形（differs、compared、similarities 等，不含 differential、contrastive、similarity 这类术语）、versus、same，或区别、差异、不一样、异同、相比、比起、相似（不含相似度）、共同点等中文词，就算对比问题；between/across/among 要后面（到问号为止）跟着 documents、files、policies、manuals、handbooks、contracts、agreements 或 versions 才算，“之间”要紧跟在合同、协议、文档、文件、政策、版本后面才算，“类似”不算。所以“买卖双方之间的保密期限是多久？”和没带这些文档词的 "What changed between version 1 and version 2?" 不算对比问题，只问一份文档的对比式问题（如 "How do RAG-Sequence and RAG-Token differ...?"）在多文档范围里也要两份文档的引用。这份词表只有一处（`query-router.js` 的 `COMPARE_DOCUMENTS_SIGNAL_PATTERN`），回答路线（`routeQuery`）、检索计划意图和 Agent 的对比 Skill 候选（`agent-intent-rules.js`）都读它，命中的问题按文档分别取证据。`routeQuery` 另有几条自己的句式规则（conflict/冲突、哪份文档、which … more、“之间…关系”等）：它们同样决定回答路线、检索计划意图和来源上限的预检，但不产生对比 Skill 候选。
- Gap analysis 把 unsupported claim 转成 focused retrieval plan。
- Budget guard 阻止无限 follow-up。
- Finalizer 删除或降级仍未被 citation 支持的 claim。

### 关键规则

- Planner 只在已注册 intent、skill、capability 和 step schema 里选择。
- 在 custom skill 阶段，模型看到的是 runtime 从已注册、显式 typed contract、已核验 `accessScope` / `docIds` 构造的原子 Skill catalog，不受 V1 复合 intent/chain 限死。例如上游只选了 `compare_documents` intent，DAG planner 仍可在授权候选中规划 `compare_documents -> risk_review`；没有选中文档或文档无法按 scope 核验时不会扩大候选范围。V1 顺序链已删除（ADR 0001 阶段 8）：整张图被拒时不执行任何 Skill，逐个记录原因，见下文“图排不出来时”。
- Planner 不决定权限、`docIds`、审批、secret、预算、并发和重试上限；这些由 runtime 拥有。custom skill 的 typed DAG 也一样：模型只产出节点和依赖，validator 整体接受或整体拒绝，非法图不会部分执行；runner 在执行前、把真实或恢复的输出交给下游前再次校验 typed contract。当前 typed 输出仍是 `text` / `citations` / `abstained` 的答案封套，不是已做语义验证的差异或风险对象。
- 文档读取、skill 执行、task 和 agent run 都携带 `accessScope`。
- Working memory 是 run-scoped，只记录本轮 queries、claims、gaps 和 loop counters。
- Agent experience memory 是规划提示，不是事实来源；答案证据仍必须来自 citations。
- Workspace artifact 是生成结果而非 RAG 来源；不会进入文档 registry、向量索引、citation、claim support 或 evidence。
- 对外部工具调用先经过 query policy 和 approval policy，避免把敏感实体直接带出工作区。
- Claim 校验的 LLM 评审只能把"无支持"改成"有支持"；引用错误、证据里没有的数字、对比答案的 `Differences` 一节不送评审。评审开着时，词法核对自己能放行的只有和原文整句逐词相同的说法和单独的名称；评审失败时，其余的都算没有依据。

## QA 路径

1. 结合会话记忆把追问改写成独立检索问题。
   - 跨语言检索（`server/rag/query-translation.js`，没有开关）：按 Unicode 文字系统（汉字、假名、韩文、西里尔、拉丁、希腊、阿拉伯、希伯来、泰文、天城文，按词数取最多的：和分词一样，一个汉字算一个词，其他文字一串连续字母算一个词，所以夹着英文术语的中文问题仍算汉字；泰文不空格，一个短语只算一个词；假名或韩文至少占汉字加假名或韩文的五分之一时，汉字算日文或韩文，所以中文里引一个日文或韩文词仍算汉字；没有字母就没有文字系统）判断问题的文字，以及每份所选文档入库摘要的文字（摘要为空的文档不算）。所选文档里有与问题不同的文字时，用聊天模型把问题译成这些文档的语言：提示里直接说出目标语言（`SCRIPT_LANGUAGES`，拉丁字母写"a language written in Latin letters (such as English)"，西里尔字母写"(such as Russian)"，韩文写 Korean，依此类推；只说"示例文本的语言"时，qwen2.5:7b 把中文问题改写回中文，见评测记录 ML2），每种文字以第一份该文字文档的摘要为例文，最多 3 种，并行各调一次（`query_translation@v2`）。
   - 改写结果只当检索查询用：经过与会话改写相同的清洗（取最后一行；长度上限用问题的上限 `CHAT_MAX_QUESTION_CHARS`，不用会话改写的 500 字，因为中文译成英文大约长四倍），而且必须是目标文字（目标不是拉丁字母时，按提示保留下来的拉丁字母名称不算），才作为额外的非主查询 `translation-<文字>` 和计划内的查询一起检索（只走 RAG 的路径和 Agent 的主计划都一样；远程检索层照样收到）；调用失败或结果不可用时只检索原问题。门控照旧按找到该块的那条查询算词覆盖；译文是换了说法的句子，所以赢下合并的副本来自改写查询的候选（`buildTranslationBypass`）在词覆盖不够时，也可以像对比题那样凭向量分（不低于 `getMinRelevanceScore()`）放行，锚点照旧检查（评测记录 X3）；这里没有拿改写做换词否决，所以在 nomic 上（向量分几乎都过 0.32）这类块只剩锚点检查：与改写相邻的话题（问 parental leave、块写 annual leave）也会放行；在混合文字的选择里，改写副本赢下合并的同文字块也一样（`buildTranslationBypass` 里的 shortcut；否决测过一轮 X3′，按规则没有保留）。改写也就是它找到的块过门控的标尺：样例摘要里漏过筛查的注入，可能借此决定该文档哪些块能过门控。门控的 anchor、回答 prompt 和会话记录仍用原问题，回答用用户的语言写；因此问题里用本文字引号括起的词（例如“带薪年假”）仍是 anchor，另一种文字的块里没有它，问题会拒答（`chat()` 里的 shortcut）。
   - RAG trace 在发起了改写时才多一个 `queryTranslations: [{ script, query }]`（失败时 `query` 为 null），同文字问题的 trace 不变。Agent 的 follow-up 阶段不改写（它的门控按原问题算覆盖，改写帮不上）。只按文字系统判断，所以同为拉丁字母的法文问题配英文文档不会触发。
2. 对复杂问题拆分 evidence requirements，例如时间、生效范围、适用地区。
3. 生成 query embedding，并按选中文档检索。
4. 默认跑两路独立召回：dense 路（pgvector cosine；local / qdrant 为显式 opt-in）与 sparse 路（pgvector 上为 PostgreSQL FTS，默认 Okapi BM25，`RAG_SPARSE_SCORING=bm25`；可选 `ts_rank_cd`，它不是 BM25），用 RRF 融合（weighted 可选，`RAG_HYBRID_ENABLED=false` 只跑 dense）。每个候选记录 route、原始 rank/score、fusion 分数和命中它的 retrieval query；多 query × 多路的结果按 `docId:chunkIndex` 稳定去重。`/chat` 响应附加 `retrieval` 块记录 provider 和两路是否真实产生候选。
5. 可选启用 rerank，位置在 fusion 之后、confidence gate 之前；rerank 不能替代任何一路召回。
6. 使用置信度门控过滤低相关或缺少 anchor coverage 的证据。
7. 生成 grounded answer、citations、evidence summary 和 AgentRAG observability。

## Compare 路径

普通全局 top-k 很容易让最匹配的一份文档挤掉其他文档。Compare pipeline 从检索阶段保留文档边界：

1. 识别显式对比、比较级问题、跨文档一致性等信号。
2. 对每份文档分别检索若干条证据：检索计划带 `topKPerDoc` 时用计划的值（agent 的检索计划都带），否则用 `RAG_COMPARE_TOP_K_PER_DOC`。
3. 对每份文档独立 rerank。
4. 对齐证据，分析 shared terms、近重复、数值差异和显式冲突。
5. 每份文档检索到的全部片段文字相同时，不调模型，直接回答没有实质差异。词语重合再高也不算相同：数字对调、换了责任方、`may` 改成 `must` 都只差一两个词。换行、分页和 `5.0`/`5` 的写法不算差别。片段不全相同，但不同的那些超出来源上限放不下时，也不调模型：弃答，并请用户少选几份文档或只问一项。
6. 否则由模型生成结构化 comparison answer：Summary、Per document、Agreements、Differences、Gaps。过不了闸门就换成有依据的差异模板；同一份文本的不同版本还会按文档并排引出措辞不同的段落（`rag/evidence-statements.js`；模板过不了闸门时只引这些段落），不判断意思变没变。两样都没有就弃答。

## Skill registry

AgentRAG 的工具能力通过 `server/rag/skills/registry.js` 注册。

内置 skills 位于 `server/rag/skills/built-ins.js`：

- `arxiv_import`
- `workspace_action`
- `document_rag`
- `web_search`
- `inventory`
- `document_discovery`
- `research_brief`

只给已删除的 v3 图用的内置 Skill `document_evidence_check`（证据检查节点）在 ADR 0001 阶段 11 删除。

白名单 custom skills 位于 `server/rag/skills/custom/`：

- `extract_timeline`：从选中文档中提取带 citation 的时间线。
- `summarize_contract`：输出带 citation 的合同摘要。
- `risk_review`：生成带 citation 的风险、缺口、冲突和例外审查。
- `compare_documents`：生成结构化文档对比。

当前白名单 skill chain：

- `summarize_contract -> risk_review`
- `compare_documents -> risk_review`
- `extract_timeline -> compare_documents`

新增 skill 需要稳定的 `id`、`version`、`label`、`budgetKey`、`requiresAccessScope`、确定性的 `match()`，以及接收 `accessScope` 的 `execute()`。Custom skills 只通过 `server/rag/skills/custom/index.js` 白名单加载，不允许模型调用任意未注册工具。

V1 使用 intent / `match()` 选择上述固定 chain。V2 的模型候选则由 `server/rag/skills/authorized-catalog.js` 从同一个已注册 custom Skill 集合独立构造：每个候选须显式声明 `inputSchema`、`outputSchema`、`effects` 和 scoped `docIds` 输入；runtime 先用 `ragService.getDocument(docId, accessScope)` 核验请求中的每份文档。缺少文档、scope 或无法核验时返回空 catalog，不会借普通 QA 请求授权整套 Skill。V1 推导出的安全默认 contract 不会自动变成模型可调用的 V2 候选。因此上游 Intent 即使只选了 `compare_documents`，guarded DAG planner 也能在获授权的原子候选中提出 `compare_documents -> risk_review`；V1 原有选择和确定性回退仍只使用 V1 已选 Skill。

## Custom skill 执行：typed DAG

Custom skill 阶段只有一个执行器：typed DAG，由 LangGraph 调度。execution plan 只有一个 `custom_skills` 阶段，产生 `custom_skill` step，用同一个 run store 和同一份 replay safety matrix，`/chat` 响应结构不变。入口是 `server/rag/agent-custom-skill-stage.js`，由 `server/rag/agent-execution-plan-runner.js` 调用。

### 已删除：V1 顺序 skill chain（2026-11-13）

- 它是这个阶段最早的形态：按选定的顺序一个接一个执行 Skill，step id 是 `custom_skill:<skillId>`，把前面 Skill 的回答拼进下一个 Skill 的 question（`buildChainedSkillQuestion()`）。
- DAG 成为默认（2026-09-25）之后它还有三个入口：`AGENT_SKILL_GRAPH_ROLLOUT=off`、`shadow`（链出答案、旁路规划一张图做比对），以及默认配置下整张图在任何 node 执行前被拒时的回落。
- ADR 0001 阶段 8 把它连同 `off`、`shadow` 两个取值一起删除（用户的决定）。依据、对比和失去的能力见 [ADR 0001](adr/0001-langgraph-runtime.md) 的“阶段 8 结果”。
- 它做的事现在由图承担：确定性图就是“选中的 Skill 按顺序连起来”，见下文“图排不出来时”。

### V2：typed DAG

| 环节 | 模块 | 职责 |
| --- | --- | --- |
| Skill contract | `server/rag/skills/skill-contract.js` | 在既有 `id/version/budgetKey/requiresAccessScope/match/execute` 之外补充 `inputSchema`、`outputSchema`、`effects`、`idempotency`、`parallelSafe`、`replaySafe`；旧 skill 可由 `inferSkillContractDefaults()` 推出 V1 兼容默认值，但只有显式 typed contract 才可进入 V2 授权 catalog。 |
| 授权 catalog | `server/rag/skills/authorized-catalog.js` | 独立于复合 intent，按注册表、显式 contract、`accessScope` 和选中文档核验，给 DAG planner 提供原子 custom Skill 候选。 |
| Graph contract | `server/rag/agent-execution-graph.js` | 版本化 `ExecutionGraph`；node 至少包含 `nodeId`、`skillId`、`dependsOn`、`inputBindings`、`failurePolicy`、`rationale`。同一个 skill 可以出现在多个 `nodeId` 下，step id 变成 `custom_skill:<nodeId>`。 |
| Validator / compiler | 同上的 `validateExecutionGraph()` / `compileExecutionGraph()` | 纯函数校验和拓扑分层，返回稳定 reason code。 |
| Planner adapter | `server/rag/agent-dag-planner-adapter.js` | 直接产出原子 skill node 和依赖，不再输出 `skill_chain_compare_risk` 这类复合 id。 |
| Scheduler | `server/rag/langgraph/run-execution-graph.js`（唯一的调度器；原生调度器已在 ADR 0001 阶段 6 删除） | 拓扑调度、并发上限、预算预留、side-effect 串行化，以及解析后的输入和真实/恢复输出的运行时 schema gate；单个 node 的执行在 `agent-execution-graph-node.js`，准入和收尾在 `agent-execution-graph-runner.js`。 |
| Replanner | `server/rag/agent-replanner.js` | 有界局部重规划，只返回 graph patch。 |

Node 输入只有两个来源：已校验的 request 字段，或它显式 `dependsOn` 的上游 node 的 typed 输出字段（`inputBindings` 的 `source` 只接受 `request` 和 `node`）。这是和 V1 最实质的区别——拼接自由文本不再是主数据接口。当前输出 schema 是 `text`、`citations`、`abstained` 的答案封套，`priorFindings` 仍是上游 `text` 字段；它没有把对比差异或风险变成经过语义验证的独立对象。`question` 只能来自 request：7B 模型曾把上一步的答案绑成下一步的问题，检索就按那段答案去找。

### Validator

`validateExecutionGraph()` 是纯函数，在任何 node 执行之前整体接受或整体拒绝一张图；`compileExecutionGraph()` 只在校验通过后产出拓扑层。非法图不会部分执行。初始 plan 和每一次 replan 走同一个 validator。当前 reason code：

`empty_graph`、`invalid_graph_version`、`invalid_node_shape`、`duplicate_node_id`、`dangling_dependency`、`self_dependency`、`cycle_detected`、`illegal_output_reference`、`input_type_mismatch`、`invalid_condition`、`missing_required_input`、`out_of_scope_document`、`unregistered_capability`、`forged_approval`、`forged_policy`、`unsafe_parallel_side_effect`、`max_nodes_exceeded`、`max_depth_exceeded`、`budget_exceeded`。

`forged_approval` / `forged_policy` 覆盖 runtime 独占字段：planner 写入 `approval`、`approvalGateId`、`approvedGate`、`accessScope`、`budget`、`budgetKey`、`concurrency`、`docIds`、`maxReplans`、`requiresApproval` 等字段时整图被拒，而不是被静默清洗——静默清洗会让 planner 学到"多要一点没有代价"。

默认上限在 `EXECUTION_GRAPH_LIMITS`：`maxNodes: 12`、`maxDepth: 5`、`maxConcurrency: 3`。

静态图验证后仍有运行时边界：runner 在预算预留和 Skill 执行前检查解析后的输入值，在结果可供下游 `inputBindings` 使用前检查 Skill 的真实输出；恢复复用的 node 输出也要按当前 live contract 复核。schema 不符的结果不会被当作成功的上游事实。这里验证的是形状/类型，不替代 citation 和 claim support 的语义检查。

### Scheduler

custom Skill DAG 由 LangGraph.js 调度：按 superstep 进入节点，进程内闸门（`rag/langgraph/concurrency-gate.js`）保持原生调度器的并发上限、副作用独占和队列顺序，单个 node 的执行、准入和收尾仍是原有模块的同一批函数，图 checkpoint 仍是恢复与复用的依据。原生调度器和 `AGENT_RUNTIME=native` 回退开关已在 ADR 0001 阶段 6（2026-10-16）按用户决定删除，提前结束了约束 12 的回退窗口；`AGENT_RUNTIME` 只接受未设置或 `langgraph`，其他值拒绝启动，恢复原生调度器只能 revert 阶段 6 的提交。删除前从原生一侧冻结的 golden（`server/test/fixtures/graph-goldens/`）守住图相关场景原来的等价；两个 PostgreSQL 集成套件的 native 跨进程运行没有冻结，见 ADR 阶段 6 的“失去、且没有替代的覆盖”。superstep 屏障带来的已知差异、取消用 drain 而不是请求 signal 的原因、写放大的处理，见 [ADR 0001](adr/0001-langgraph-runtime.md)。外层 V1 执行计划自 ADR 0001 阶段 7（2026-11-13）起也由 LangGraph 调度（`rag/langgraph/execution-plan-graph.js` 的底层 Pregel 图，不带 checkpointer，持久性仍是 run 的 step），`/chat/stream` 只剩 `streamAgentRun` 一条路径：用户决定 agent 只保留一种运行方式，原生循环和 `AGENT_OUTER_PLAN_RUNTIME` 开关已删除（该变量只接受未设置或 `langgraph`，其他值拒绝启动）。此前的决定是外层计划长期留在原生循环（压测硬门不过）；这次是知情接受代价：进程内实测每次运行多约 0.3 ms CPU（0.605 → 0.894 ms，2026-11-13）；阶段 5 的端到端压测是并发 1、模型 0 ms 时每请求 CPU 5.68 → 6.68 ms（+17.6%，超过 10% 的门），这个门没有重测。

调度队列是校验器的拓扑层序（Kahn 分层，层内按 node 声明顺序，`orderExecutionGraphNodeStatesByLayer`），因此同一张图的调度是可复现的，被并发上限或独占 node 压住的就绪 node 不会被后层 node 抢先；结果与 node run 仍按声明顺序返回。只有依赖已满足、`parallelSafe`、彼此无冲突的只读 node 才会并发；并发上限由 runtime 收敛，调用方传入的 `maxConcurrency` 只能收紧不能放宽。预算在启动前原子预留，approval interrupt 会把预留退回，避免一次审批被计费两次。`failurePolicy` 为 `fail_fast` 的 node 失败后中止后续调度，`continue` 则只让下游 node 标记为 `dependency_failed` / `dependency_skipped`。例外（2026-11-16 用户的决定，ADR 0001 阶段 12）：失败的依赖只给下游提供可选输入（例如确定性图的 `priorFindings`）、下游的 `when` 也不读它时，下游照常运行，这些输入留空；所以第一个 Skill 失败时，第二个用原问题运行，和删掉的顺序链一样。因依赖故障（模型或存储挂了）失败的依赖、被跳过的依赖、必填输入、只表示先后的边、没有契约的 node 和 `fail_fast` 之后的中止仍然让下游跳过。

### 有界 replan

在符合条件的单根只读图中，执行器会在后续步骤开始前检查首个节点的证据。缺少文档时先挂起待执行节点，再校验补查提案、剩余预算和下游输入绑定。参见[动态重规划的时序与恢复](agent-dynamic-planning.md)和[跨论文评测](agent-papers.md)。

有重规划器且未显式指定 Skill 调用上限时，双 Skill 链在主图两次调用之外保留一次补救预算。初始图不能挪用它。对缺少证据的只读节点，补丁可缩小查询范围。成功的补救只关闭同一 Skill、同一范围内相应的失败，保留原尝试供回放。显式预算一直优先。

[两份合同的定量比较](../server/rag/agent-contract-execution.js)走独立的受限路径。比较、风险提示和条件待办共享一张逐字段证据表。第二次检索只查询缺少的字段和相关文档，合并结果后重新检查冲突。它使用文档调用预算，无需调用图重规划模型。回答、待审批内容和待办使用问题的语言（中文或英文），语言随计划保存。详见[案例](agent-demo.md)。

触发条件限定为 `insufficient_evidence`、`retryable_failure`、`output_schema_failure`、`missing_input`、`unmet_success_criterion`。Replanner 只返回 graph patch，不执行任何工具；patch 必须重新过同一个 validator，不能扩大 scope、白名单或预算。已完成的 node 默认不重跑（`completed` 和上一轮 `reused` 都算既成事实）；如果有写副作用的 node 已尝试但失败，不能证明写入未落地，因此本轮不自动 replan，避免整图第二次运行时重做该 node。指纹集合会拒绝重复等价的 plan，`DEFAULT_MAX_REPLANS` 为 `1`。无进展或预算耗尽时返回 `abstain`，交由上游走 clarification 或 evidence-limited answer，而不是继续重试。预算只看选中的 Skill 实际会用的预算键（custom Skill 都是 `customSkillCalls`）：这些键都为 0 时，在调用 replanner 模型之前就以 `replan_budget_exhausted` 弃答（阶段 12 之前，只要网页搜索等别的键还剩就会先调一次模型，补丁再因预算不足被拒）。Replan 的拒绝原因同样有稳定 code：`replan_not_triggered`、`replan_limit_reached`、`replan_budget_exhausted`、`replan_no_progress`、`replan_duplicate_plan`、`replan_invalid_patch`、`replan_adapter_failed`、`replan_completed_node_retired`、`replan_side_effect_node_failed`、`replan_side_effect_node_retired`。

### 图排不出来时

规划分两层：模型提议的图先过校验，不合法就整张换成确定性图（把意图选中的 Skill 按顺序连起来，每个把结果作为 typed `priorFindings` 交给下一个）。之后没有第三层，也没有别的执行器可以回落。

| 情形 | 发生什么 |
| --- | --- |
| 预算付不起全部选中的 Skill | 确定性图在规划时不按调用预算拒绝。图照常执行，执行器在每个 node 启动时预留预算，付不起的 node 记为跳过（`budget_limit` trace、node run 和 Skill observation 里都有记录）。被跳过的 node 没有结果，也不出现在 `agentSkills` 里。模型提议的图仍然按预算整张校验 |
| 确定性图因为别的原因不合法（选中的 Skill 不在本次请求的授权目录里、超过规模上限） | 不执行任何 Skill。每个选中的 Skill 得到一条失败结果（`AGENT_SKILL_GRAPH_REJECTED`，写明校验器的 reason code），trace 里有一条 `skill_graph_rejected`（run 里存成 `decision` 类、`skipped` 的步骤），请求继续往下走 |
| 意图没选 custom Skill，模型的提议又不可用 | 返回空结果。不会把整个授权目录跑一遍作为替代 |

- 一旦有 node 花掉预算并写入 step，就不会再用另一套 plan 重跑：那会重复计费，并可能重复已发生的副作用。
- 默认配置下前两种情形在 `/chat` 上基本走不到：每个意图最多选 2 个 custom Skill，调用预算正好 2 次；`/chat` 进 agent 之前已经用同一个 `getDocument` 查询核实过每个文档；四个 custom Skill 都声明了类型契约。第三种在模型规划器下会发生，此时本来就没有选中的 Skill，返回空结果。
- 确定性图里后一个 node 通过可选的 `priorFindings` 绑定前一个 node 的结果。前一个失败时，后一个照样用原问题运行，和当年的顺序链一样（2026-11-16 用户的决定，ADR 0001 阶段 12 方案 B；2026-09-25 到那天之间，后一个被跳过、run 弃答）。两点仍和链不同：前一个因依赖故障（模型或存储挂了）失败时，后一个照旧跳过，run 以故障结束；前一个被跳过（例如预算）时，后一个也被跳过。
- 没有 Skill 产出时，选中两个 Skill 的请求以“证据不足”弃答；只选中一个 Skill 的请求回答固定的一句 “The custom skill could not complete the request.”。
- 一个 custom Skill 如果没有声明类型契约（`effects`、`inputSchema`、`outputSchema`、`requiresAccessScope`、必填且带范围的 `docIds`），就不在授权目录里，不会运行。
- `AGENT_SKILL_GRAPH_ROLLOUT` 不再选择任何东西：未设置或 `guarded` 照常启动，`off`、`shadow` 和其他任何取值让进程拒绝启动（`AGENT_SKILL_GRAPH_ROLLOUT_REMOVED`）。图事件里的 `mode` 仍然写 `guarded`，`fallback` 总是 `null`。

**规划器的开关还在。** DAG 由谁规划跟随 `AGENT_PLANNER_ROLLOUT`（默认 `llm`，或 `deterministic`；2026-11-19 起只剩这两个取值，其他取值拒绝启动），LLM 规划失败（格式错误、越界、校验不过）时退回 deterministic graph。`rollout:readiness` 的零降级、零分歧要求衡量的是"纯 LLM 规划能否完全不需要兜底"，本地 7B 模型目前达不到。

**动态选择：** 执行规划器能看到已授权的原子 Skill 候选的数量，因此 LLM 执行规划器可以在 Intent 没有选中 custom skill 时也加入 `custom_skills` 阶段；确定性规划器不会这样做。这一步仍受 custom skill 预算（每次运行 2 次）和授权 catalog 约束。

DAG planner 和 intent、execution planner 共用一个灰度位（`AGENT_PLANNER_ROLLOUT`），不新增第二个模型开关；见 `createDagPlannerAdapter()`。模型的 replanner 只在解析后的 planner 确实是 LLM planner 时才接线，否则等于让模型绕过灰度位影响真实执行。其余情况由规则决定（`deterministicReplanAdapter`，2026-12-29），不调模型，在 Skill 图里只会一种补救：两步链的第一步没有答出来就重读一次。合同条款任务缺字段时的第二次查找只看有没有接 replanner，所以规则规划时现在也会做。

Graph 的规划和执行结果以 agent run event `skill_graph_planned` 记录（`executed`、`fallback`、`mode`、`graph.nodeIds`、`nodeRuns`、`replans`、`status`、`errorCodes`），属于版本化的附加字段，不作为新的 `/chat` 顶层 graph 字段。`agentObservability.selectedSkills`、skill chain、trace 和最终合成会纳入真正执行的 graph Skill，而不会把 catalog 中仅有资格、未执行的 Skill 当作已选；feedback、前端和 recovery 合同保持向后兼容。Node run 事件只保留 `ok` / `abstained` 标记，不复制证据文本——citation 继续随 trace step 走。

### Recovery 语义

Node 写成 `custom_skill` step，但这个 step 不能单独执行：custom Skill 只作为图节点运行。中断的图只能由整图恢复续跑，条件见下文；失败的节点不重试（模型规划器下的有限 replan 除外）。

- **矩阵和守卫。** `server/rag/agent-run-step-replay-safety.js` 里 `custom_skill` 的 `replayActions` 是空的，原因码是 `graph_node_step`。回放守卫（`agent-run-graph-replay-guard.js`）拒绝对任何 `custom_skill` step 的单步重试（step executor 的预检和 run store 的 `retryStep`）和通用的 step 改写（`updateRunStep`），返回 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`（409），不看它带不带 `nodeId`、run 有没有 checkpoint。图自己写节点 step 走的是 step 生命周期（`recordRunStep`），那里只在 run 上有 checkpoint、而这个 step 不是 checkpoint 里的节点时才问守卫；没有 checkpoint 的图运行就靠这条路写 `custom_skill` step。恢复面板和聊天答案里的 Retry 按钮都按矩阵决定给不给，所以失败的 Skill 节点没有重试按钮。
- **阶段 9 之前（2026-11-13）。** 不带 `nodeId` 的 `custom_skill` step 只有已删除的 V1 chain 写得出来。它可以由一个独立的处理器单独重跑、在启动时自动重放、在恢复面板上 “resume”，这是最后一条不经图执行 custom Skill 的路径。处理器、`resume_from_step` 动作、step executor 的 `resumeStep`、启动恢复的单步重放分支和矩阵里“可自动重放”一列都删了。删了什么、已存的 run 会怎样，见 `docs/adr/0001-langgraph-runtime.md`“阶段 9 结果”；每种情形改动前后的行为逐条写在 `server/test/agent-skill-step-replay.test.mjs`。
- **持久化的 contract。** 执行时 skill 的 replay contract（`effects`、`idempotency`、`replaySafe`）和绑定的输入（含上游的 `priorFindings`）随 step input 持久化。它的用途是让矩阵把这份声明加进 step 的原因码，给恢复面板上的人看：声明写操作多一条 `external_write`，外部读多一条 `non_idempotent`，只读但 `replaySafe: false` 多一条 `unsafe_by_policy`；读不懂的 `effects` 按写操作处理；没有声明的旧 step 只有 step type 的原因码。它不再决定“能不能无人值守重放”：没有 step 会被单独自动重放。

外层的 `document_rag`、`follow_up_retrieval` 和 built-in `research_question` 不属于上面的 custom-only DAG。它们调用带真实 `sessionId` / `userId` 的 `ragService.chat`。启动恢复不重放这三类 step（它不单独重放任何 step），中断的转人工；没有 replay metadata 的旧记录按 step type 给原因码。新的 V1 step input 显式持久化 `effects: workspace_write`、`idempotency: adapter_defined`、`replaySafe: false`。显式 `retry_failed_step` 继续可用；现有路径没有跨 RAG 写入与 step 结算的 exactly-once 保证。

**会话记忆只记用户自己的话。** `chat()` 的 `memoryWrites` 选项默认 `true`；传 `false` 时不写会话 turn，也不从问题里提取长期偏好，但会话改写和偏好块照常读取。长期偏好只从明确的指令里提取（“以后用中文回答”“reply in English”“回答简短一点”等）；问题里只是提到语言或长短（“中国供应商的回复”“short-term borrowings”）不会存成偏好。会话写入失败只记日志，不影响已经生成的答案。

- 写入：每个 agent 请求在 run 结束后记一次：`runAgentRag`（`rag/agent.js`）把用户的问题和用户实际看到的文本（`body.agentAnswer`：定稿答案、替换了主答案的 follow-up 答案，或澄清、拒答）交给 `ragService.recordConversationTurn`（一条用户 turn 加一条助手 turn，加上问题里说明的偏好；`routeMode` 取 `body.agentMode`；回答记 `body.ragResolvedQuestion` 作为改写后的检索问题，即主 `document_rag` 调用对用户问题的改写，follow-up 答案替换主答案时也是（follow-up 问的就是这个改写后的问题、不再改写，所以它的结果报告的也是这个值）；澄清不记），只记 2xx 响应，失败只记日志。取消、依赖故障结束和出错的请求不写；审批答复和启动恢复续跑的 run 也不写。直接调用 `chat()`（默认 `memoryWrites: true`）的仍自己记。
- 不写入（`memoryWrites: false`）：agent 发起的每个 `chat()`：主 `document_rag` 调用、V1 follow-up（问的是主调用改写后的问题）、每个 `research_question` 子调用、这些 step 的重试、四个自定义 Skill 和 `document.compare_batch` 拼的 prompt。
- 后台任务：问题不是任务自身问题的迭代（研究 dossier 的阶段问题、agent 规划的 `nextQuestion`）在 `runWithoutConversationMemoryWrites` 下运行，整次迭代只读不写（请求结束时那次记录也不写）。

这三类 step 的 replay 元数据没有因此改动：注入的 `ragService` 或旧的文档 Skill 不一定遵守 `memoryWrites`，证明不了这些 step 什么都不写。重试不写记忆：失败的请求本来就没记，重试也不补记。

Approval 仍然绑定原始 input hash：交给 Capability 的每个审批都必须带 gate 的 `approvalObjectHash`，不带或对不上的审批什么都不放行（`capabilities/policy-enforcer.js` `isApprovalGranted`，2026-11-19 起不再有按 source 豁免的未绑定审批）。

"不重跑已完成的 node"先由 step executor 限定 `retry_failed_step` / approval resume 的目标（没有 `resume_from_step`，阶段 9 删除）；对于 graph node，通用单步 retry 会在任何状态修改前拒绝，中断的图只能走整图恢复，以免跳过依赖、输出契约和预算。该拒绝也在 run store 的单次 CAS 内重新判断，覆盖预检与状态修改之间的竞态；只有持久事件能证明是在终态 graph event 之后创建的外层 step/gate 才可单步续跑。图节点的启动和结算都必须携带同一恢复 claim。Graph replan 则用 `completedNodeRuns` 复用已完成或已 `reused` 的 node。Guarded stage 进一步把 graph、owner、已结算 node 和预算起点写入同一个 agent run 的私有 checkpoint；专用续跑路径会校验摘要、scope、文档、graph、live Skill contract 与已持久化 step，重算已发生的预算后才复用已完成节点。`runAgentRag` 不重入已有的 run：带 `agentRunId` 的请求新建一个 run（记一条指向原 run 的 `run_continued` 事件），不改写原 run 的快照和事件。状态不一致、缺少已完成 step 的 checkpoint、或 node 仍处于未知 in-flight 状态时会拒绝静默续跑，转由 recovery policy 处理。公开 `/agent-runs` 投影不暴露私有 checkpoint。

[执行租约](agent-leases.md)会阻止其他实例处理尚未过期的运行。恢复服务会在启动时扫描，并周期检查已过期的租约。下述自动恢复只续跑图，不单独重放任何 step。能续跑的只有 guarded custom-Skill 图（已删除的 v3 统一图留下的 run 不续跑：它的 v2 checkpoint 封不回去，没结束的以 `checkpoint_digest_mismatch` 交给人；被更早一次启动恢复领取过的和别的已领取的图一样被跳过，见 ADR 0001 的“2026-12-22：删除已存 v3 run 的专用代码”）。只有 `guarded` checkpoint 与已存 step 能对账、没有待审批 gate，且持久化的外层 execution plan 恰好只有 `custom_skills` 阶段时，recovery 才通过持久化的单次 CAS claim 调用 `resumeAgentExecutionGraphRun()`。它直接使用已存 plan/graph 续跑，不重新调用 Intent 或外层 planner；已完成 node 复用，未知 in-flight 节点、owner/step 不匹配、含 document/Web 等外层阶段的 run 一般转人工恢复。自动续跑只在节点间的安全边界发生；即使 in-flight 节点声明 `readOnly`，存储层也无法证明旧 worker 已停止，因此仍转人工。`phase` 已是 `completed` 或 `partial`、但 run 尚未终结时也不自动 claim：旧 worker 可能正在写入经验或提交最终响应，这个终结窗口转人工；`agent-run-recovery.test.mjs` 覆盖两个 phase。claim 和下一节点的启动在同一 run-revision CAS 上互斥：旧 worker 先启动则 claim 失败，claim 先完成则旧 worker 在调用 Skill 前被挡住。其他 worker 遇到已领取的 graph 会跳过而不改写状态。例外是领取绑定了租约 epoch、扫描又拿到了更新一轮的租约（原执行者的租约已过期或释放），而且 run 在领取之后没有结束、也没有停下来等用户：这时扫描替换这个 claim，能对账就续跑，否则转人工并记下原因。没有绑定租约 epoch 的 claim 不会自动处理，仍需要运维定位并人工处理。这不意味着整个 AgentRAG execution plan 都支持自动续跑。`eval:recovery-observability` 的 `skill_graph_startup_resume` 使用同一内存 store 重建服务实例，覆盖生产续跑 API 和 checkpoint 协议；独立的 `agent-execution-graph-postgres.integration.test.mjs` 则在真实 PostgreSQL 上由另一个 Node 进程续跑，验证已完成写节点不重放。真实发布仍需通过同提交的 release 证据门禁。

### 当前限制

- 真实 `/chat` 的 custom skill 阶段只走 typed DAG，没有回到 V1 chain 的开关。本地 `server/.env` 里若仍写着 `AGENT_SKILL_GRAPH_ROLLOUT=off` 或 `shadow`，进程会拒绝启动，要先删掉这一行。
- 失败的 custom Skill 步骤不能单独重试：图运行的 step 拒绝单步重试（`AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`）。模型规划器是主规划器时有一次有界 replan；确定性规划器下，失败的 node 留下 partial 的图。以前只有 V1 chain 的 step 支持单独重试，处理它的处理器在阶段 9 删除（见上面“Recovery 语义”）。恢复面板和聊天答案都不再给这样的 step 重试按钮。
- 当前注册的四个 custom skill 全部继承 `custom-skill-contract.js` 的 `effects: readOnly`，没有任何 skill 声明写操作。上面的副作用防护守的是 contract 已经允许、但尚无实例的边界，不是在修一个线上缺陷。
- `maxReplans` 初始为 `1`；指纹机制保证即使上调也不会形成等价循环，但更高的值尚未做灰度验证。
- Graph 只覆盖 custom skill 阶段。built-in skill、document RAG 主循环、capability 调用仍走各自既有路径和安全边界。
- 评测有三个固定 trajectory `skill_graph` case（原来四个，`skill_graph_shadow_comparison` 随 V1 chain 删除）、一个 `planner_dynamic_skill_graph` case（mock/real provider）、recovery-observability 的 replan 与 startup resume case，以及带真实 LLM planner 的 guarded HTTP runtime smoke。`rollout:readiness` 要求 `AGENT_SKILL_GRAPH_ROLLOUT` 未设置或为 `guarded`、real-provider DAG case 和 smoke 通过；`release:gate` 另要求新鲜、同提交、干净工作树的完整证据。见 [evaluation.md](evaluation.md#skill-graph-的评测边界)。这些门禁证明规划/执行路径与合同，不直接证明模型生成的风险内容语义正确。
- 同一 run 的 graph checkpoint 可在严格校验后复用已完成 node；启动自动恢复只覆盖 graph-only 外层 plan，不是跨不同 `agentRunId` 的通用缓存，更不会跳过外层 document/Web/built-in/capability 阶段。custom skill 阶段走图，不代表整条 AgentRAG 执行计划都可自动续跑。

## 关键调用链

| 场景 | 谁调用 | 谁决定 | 谁执行 |
| --- | --- | --- | --- |
| 上传 PDF | `src/components/PdfUploader.jsx` 调分片上传接口（`/upload/init`、`/upload/chunk`、`/upload/complete`） | `server/routes/uploads.js` 校验文件名、魔数、session 和 access scope | `server/rag/index.js` 用 `pdf-loader.js` 解析 PDF，`chunker.js` 切块，`doc-registry.js` 写 PostgreSQL，`vector-store*.js` 写索引 |
| 普通问答 | `src/components/ChatComponent.jsx` 经 `streamChatAnswer` 调 `/chat/stream`（进度和校验过的草稿实时推送，最终结果与 `/chat` 相同） | `server/routes/chat.js` 接请求，`server/rag/agent.js` 编排 bootstrap、planner、clarification 和 execution plan | `agent-document-loop.js`、`document-rag-execution.js`、retrievers、self-check、finalization flow |
| 多文档对比 | 同一个 `/chat` 请求传入多个 `docIds` | `query-router.js` 判断是否走对比路径 | `retrievers/per-doc-retriever.js`、`comparison-sources.js`、`comparison-engine.js`、`evidence-aligner.js` 保留文档边界 |
| arXiv 推荐导入 | 用户点击文档旁的“查找相关 arXiv 论文”调 suggestion，arXiv panel 调 task action | `arxiv-enrichment.js` 生成清理后的 topic 和候选 token，task service 记录等待确认并存下这份候选 | `job-orchestrator.js` 派发 runner，`arxiv-importer.js` 下载、去重并复用 ingestion |
| Agent goal task | `/agent-tasks` 创建 durable goal，前端 Agent Run Center 消费 `/tasks` 返回的公开 plan | `agent-tasks.js` 驱动多轮 task loop，`agent-goal-plan.js` 生成公开计划合同 | `job-orchestrator.js` 调 runner，`runAgentRag()` 执行每轮 `/chat` 路径，task action 可继续或批准 |
| Agent run 恢复 | 前端 recovery controls 调 `/agent-runs/*`，启动时也扫描 recoverable run | `agent-run-recovery.js` 判断能否自动续跑：只续跑图，guarded graph 需私有 checkpoint 与 step 对账、无待审批且外层 plan 只有 `custom_skills`；其余中断的 run 一般转人工。已标过人工、仍在等待的 run 会被跳过；标过之后又被批准或重试、执行中再次中断的（回到 `running`），原执行者的租约过期后一般由下一次扫描再转一次人工。已被领取过续跑的 custom Skill 图，领取绑定了租约 epoch 的，在原执行者的租约过期或释放后由下一次扫描接手（能对账就换一个 claim 续跑，否则转人工），不带 epoch 的仍被跳过（可能一直停在 `running`）。replay safety matrix 决定哪类失败 step 能由人重试，并给出原因码 | 符合上述窄条件的 graph-only run 用专用续跑路径复用已完成 node，未知 in-flight 或不一致时一般转人工；`agent-run-step-executor.js` 只执行审批后的 capability step 和人工重试的 step（重试接口也接受已经成功的 step），不恢复中断的 step |
| 质量门控 | CLI、前端 Quality 面板或 CI 调 eval/gate | `server/evaluation/quality-*.js` 组合各类报告 | synthetic、trajectory、planner、recovery、feedback、rerank、coverage 等 runner 执行 |

## 关键模块

| 模块 | 职责 |
| --- | --- |
| `server/rag/agent-planner.js` | planner actions、skill chain 排序、执行前 clarification 判断。 |
| `server/rag/skills/skill-contract.js` | Skill contract：`inputSchema`/`outputSchema`/`effects`/`idempotency`/`parallelSafe`/`replaySafe` 的规范化与安全默认值，以及随 step 持久化的 replay contract 切片。 |
| `server/rag/agent-custom-skill-stage.js` | Custom skill 阶段：规划 typed DAG、交给 LangGraph 执行、管理 graph checkpoint 和 replan；图被整体拒绝时把选中的 Skill 记为未执行。对外返回一个扁平 skill result 数组。 |
| `server/rag/skills/authorized-catalog.js` | 根据已注册 custom Skill 的显式 typed contract、`accessScope` 和选中文档核验构造模型可见的原子候选；与 intent/chain 选择分离；不在这个目录里的 custom Skill 不会运行。 |
| `server/rag/agent-execution-graph.js` | 版本化 `ExecutionGraph` contract 和纯函数 validator/compiler；整体接受或整体拒绝，返回稳定 reason code。 |
| `server/rag/agent-execution-graph-runner.js` | 与调度方式无关的两端：整图准入（`admitExecutionGraphRun`）和收尾（`finishExecutionGraphRun`）。原生调度循环 `runExecutionGraph` 已在 ADR 0001 阶段 6 删除；调度器是 `server/rag/langgraph/run-execution-graph.js`（LangGraph.js：拓扑层序队列、并发上限、预算预留/退回、side-effect 串行化），运行时 input/output schema gate 和 node run 记录在 `agent-execution-graph-node.js`。 |
| `server/rag/agent-execution-graph-checkpoint.js` | 私有 graph checkpoint 的摘要/owner 验证、node/step 对账和完成节点复用判定；保存在既有 agent run store，而非第二套运行时。 |
| `server/rag/agent-dag-planner-adapter.js` | V2 planner adapter；只暴露脱敏后的白名单 capability 描述、schema、授权文档范围和 planning context，产出原子 skill node 与依赖。 |
| `server/rag/agent-replanner.js` | 有界局部重规划；只返回需重新校验的 graph patch，不执行工具，默认 `maxReplans: 1`。 |
| `server/rag/arxiv-client.js` | arXiv Atom API 查询、feed 解析和 PDF 下载校验。 |
| `server/rag/arxiv-enrichment.js` | 从已上传文档的本地 profile keyphrases 生成 arXiv topic、过滤私密实体和内部术语、对候选做 relevance check、返回候选 token，保存 recommendation snapshot，并提供 arXiv recommendation import runner。 |
| `server/rag/arxiv-importer.js` | 按 topic 或已确认候选列表下载 arXiv PDF，导入前按 arXiv ID / PDF URL / title hash 去重，写入 `profile.source` provenance，通过现有文档 ingestion 写入索引，并通过可选 progress callback 汇报 per-paper 状态。 |
| `server/rag/arxiv-identity.js` | 规范化 arXiv ID、PDF URL 和 title hash，集中提供导入去重所需的身份匹配规则。 |
| `server/rag/external-query-policy.js` | 外部工具调用前的 query policy，统一清理 candidate query 中的私密实体、内部项目码和泛化敏感词；返回可记录的 sanitized query、redacted removed terms、risk flags 和 allow/deny 状态。 |
| `server/rag/recommendation-snapshots.js` | 保存 provider/doc/access-scope 维度的推荐 snapshot，供用户 dismiss 后从文档详情重新查看；当前 arXiv 使用该接口，未来外部 enrichment provider 可复用。 |
| `server/rag/tasks.js` | 定义 scope-aware task contract 和 async task service，接口只关心 task type/status/counts/subject/provider，不绑定具体 provider、数据库或执行方式。 |
| `server/rag/task-store.js` | 根据 `TASK_STORE_PROVIDER` 选择 task store adapter；默认 `auto` 会在 PostgreSQL 配好时使用持久化 store，否则使用内存 store。 |
| `server/rag/postgres-task-store.js` | PostgreSQL task store adapter，保存 task 当前快照和审计事件；内部 `payload` 只给 runner 使用，不从 API 暴露。 |
| `server/rag/agent-runs.js` | 定义 agent run contract 和 service，记录 goal、plan、steps、observations、decisions、approval gates、result/error 和审计 events。 |
| `server/rag/agent-run-step-executor.js` | 执行已持久化的 run step：审批放行的 capability step，和人工重试的 step（重试接口也接受已经成功的 step）。不恢复中断的 step，不执行 custom Skill。只负责 action/retry 编排和 step handler 派发，让 HTTP route 不绑定具体工具执行细节。 |
| `server/rag/agent-run-graph-replay-guard.js` | 纯函数：在同一 run 快照中判断通用单步 retry/审批是否会绕开 graph；任何 `custom_skill` step 一律拒绝。step executor 预检与 run store CAS 共同使用。 |
| `server/rag/agent-run-recovery.js` | 启动时扫描 recoverable run。`auto` 模式自己只做一件事：经过 checkpoint/step 对账且外层 plan 仅含 `custom_skills` 的 guarded run 单次领取并走整图续跑。其余中断的 run（待审批、未知 in-flight、混合外层 plan、没有图可续、已删除的 v3 统一图留下的）一般转人工。已标过人工、仍在等待的 run 会被跳过；标过之后又被批准或重试、执行中再次中断的（回到 `running`），原执行者的租约过期后一般由下一次扫描再转一次人工。已被领取过续跑的 custom Skill 图，领取绑定了租约 epoch 的，在原执行者的租约过期或释放后由下一次扫描接手（能对账就换一个 claim 续跑，否则转人工），不带 epoch 的仍被跳过（可能一直停在 `running`），已删除的 v3 统一图留下、被领取过的也一样。不单独重放任何 step。非持久化 run store 默认 manual。 |
| `server/rag/agent-run-step-replay-safety.js` | 固定 step replay safety matrix：每类 step 的必需 input、人工 retry 是否可用、审批要求和幂等性说明；没有“可自动重放”一列。恢复面板上的原因码、“重试失败步骤”给不给、handler registry 都读这一份。 |
| `server/rag/agent-run-step-handlers/` | 定义可插拔 step handler registry（`index.js`）。`capability_call` 通过 capability adapter 执行审批放行或重试的调用；`web_search`、`arxiv_import` 的 handler 只用来拒绝直接重试（要走审批后的 `capability_call` step）；`document_rag`、`follow_up_retrieval`、`research_question` 的 handler 用注入的执行器重试，未接线时返回稳定 409；没有 `custom_skill` 的 handler。 |
| `server/rag/agent-run-store.js` | 根据 `AGENT_RUN_STORE_PROVIDER` 选择 agent run store adapter；默认 `auto` 跟随 PostgreSQL 可用性，否则使用内存 store。 |
| `server/rag/postgres-agent-run-store.js` | PostgreSQL agent run store adapter，保存 run 当前快照和 run event log，供 `/agent-runs` 审计接口读取。 |
| `server/rag/job-orchestrator.js` | 根据 task 的 `runnerId` 分发 `confirm/cancel` 等动作，调度 runner 执行，启动时恢复 queued/running task，并把 queued/running/completed/failed/canceled 生命周期写回 task log。 |
| `server/rag/recommendation-tasks.js` | 将外部推荐发现、等待确认、排队导入、per-paper progress、导入完成或失败映射成 `external_recommendation` task；当前 arXiv 使用该 adapter，未来异步 ingestion job 可复用同一 task contract。 |
| `server/rag/agent-workflows/` | 定义 declarative workflow spec、registry 和内置 `research_dossier` contract；这里只描述触发条件、phase、capability/skill 期望、产物和完成检查，不执行 runner。 |
| `server/rag/agent-research-task.js` | 从 workflow registry 选择并渲染 task-level research flow；只推进 phase 和下一步问题，不直接调用 RAG、web、arXiv、custom skill 或 report export。 |
| `server/rag/agent-goal-plan.js` | 从 agent task payload / iteration / pending action 生成公开 goal plan；只写入 task `items` 和 `result.goalPlan`，不读取私有 evidence 或重新执行 planner。 |
| `server/rag/agent-goal-completion.js` | 生成 task-level 目标完成自检；只消费 plan item 状态、deliverable compact status、research phase status、required user action 和 working memory 计数。 |
| `server/rag/agent-goal-deliverables.js` | 从已完成 agent task 的 goal/answer/docIds 推导目标产物，统一构造 capability input、approval gates 和 compact result；runner 只调用 prepare/execute，不直接写 report、summary 或 follow-up task。 |
| `server/rag/workspace-artifacts/` | 定义版本化 artifact contract、scope-aware service、memory/PostgreSQL stores、安全投影和下载格式；生成结果与文档证据存储完全分离。 |
| `server/rag/execution-boundary.js` | 定义 capability / connector 执行前的 sandbox 和 secret policy 合同；只做规范化、校验、refs-only secret context 和 schema 外输入过滤，不执行真实 sandbox。 |
| `server/rag/connectors/` | 定义 connector/MCP adapter contract、白名单 registry 和 connector-backed capability adapter；connector capability 必须映射成现有 capability contract，默认不配置 executor 时拒绝执行。 |
| `server/rag/model-providers/` | 定义 provider/model/route contract、默认 OpenAI registry、runtime route resolution 和 workspace policy；`openai.js`、LLM planner adapter 和 cross-encoder model name 通过这里选择模型。 |
| `server/rag/llmops-metrics.js` | 定义 LLMOps metric event contract，统一记录 completion、embedding 和 cross-encoder rerank 的 operation、stage、status、latency、公开 `modelRoute`、输入/输出规模、token usage、估算成本、latency SLO 和 policy signals，不记录 prompt 原文或 secret。 |
| `server/rag/llmops-policy.js` | 集中处理 LLMOps annotation、alert 和 per-event budget verdict；`enforcementMode: "block"` 可在模型调用前按已知 usage/cost estimate 拦截，避免把预算判断散进各个 provider 调用点。 |
| `server/rag/capabilities/` | 定义 capability registry 和 built-in adapters；capability contract 包含 `id/version/inputSchema/accessScope/approvalPolicy/privacyPolicy/execute()`，当前覆盖 arXiv topic import、web search、workspace document discovery、report export、recommendation import、document compare 和 action capabilities。 |
| `server/rag/arxiv-selection-token.js` | 把文档级 arXiv 推荐结果编码成 token（不签名），确认时要求它和服务端存下的那份（task 的内部 payload，或本进程的 snapshot）一致（不一致返回 409，提示重新查询），确保确认导入的是服务端从 arXiv 拿到、用户看到的候选；任何读得到 task store 的进程都能校验，split 部署的 api 层检索、agent 层确认也成立。 |
| `server/rag/agent-query-planner.js` | 为 document/custom skill 生成 retrieval plan、动态 topK（fact 意图不带，读 `RAG_RETRIEVAL_TOP_K`）和实际检索 queries。 |
| `server/rag/agent-retrieval-queries.js` | 检索查询模板（按意图和阶段）。会话记忆改写了问题时，`chat()` 用同一套模板按改写后的问题重建主计划的查询，意图和 topK 不变；follow-up 计划不重建。 |
| `server/rag/agent-document-loop.js` | Document RAG、self-check、gap analysis、follow-up retrieval、claim/gap 更新。 |
| `server/rag/agent-run-context.js` | Trace append、budget snapshot、agent trace 记录、clarification 响应 orchestration。 |
| `server/rag/agent-working-memory.js` | Run-scoped checked queries、supported/unsupported claims、resolved/unresolved gaps。 |
| `server/rag/agent-skill-observability.js` | Per-skill attempts、duration、citations、abstain、retry/follow-up、budget、error。 |
| `server/rag/agent-finalization-flow.js` | Agent mode resolution、source selection、synthesis、finalizer、最终响应组装。 |
| `server/rag/agent-response-builder.js` | `/chat` response fields、status code 行为、error wording。 |
| `server/rag/agent-trace.js` | Trace step summary 和 compact trace serialization。 |

`server/rag/agent.js` 应保留为主流程编排，不应重新堆入 planner、trace、working memory、observability 或 finalization 细节。

前端 Chat scope 控制决定传给 `/chat/stream` 的 `docIds`：默认 `Uploaded` 排除外部 arXiv 文档，`All` 包含工作区全部文档，`Selected` 使用用户在文档列表中勾选的文档。

## Action capabilities

真实 action 必须通过 `server/rag/capabilities/` 注册，不能绕过 capability registry 直接在 planner 或 runner 里写入状态。当前内置 action capabilities：

- `report.export`：把 markdown 报告写入 scoped workspace artifact，并保留兼容的导出 metadata。
- `task.create`：创建 scoped action task。待办内容取自原话（“提醒我周五前交报告”记为“周五前交报告”）；“这个”“它”指上一轮回答的第一句有内容的话；上一轮是批准之后才给出的回答（例如网页搜索）时会反问，因为会话里没有它。
- `document.organize`：把文档整理结果写为 `document_collection` artifact；不会改写、移动或删除源文档。
- `summary.create`：把摘要及 doc/citation metadata 写为 `summary` artifact。
- `external.import`：下载一个公网 http/https 地址并索引（`server/rag/external-importer.js`、`safe-url-fetch.js`）。PDF 和 Office 文件原样入库，网页、Markdown 和纯文本转成 Word 文档入库；内容已在工作区时只报告已有的那份。一次一个地址，最多 60 秒、5 次跳转，文件最大 25 MB，网页和纯文本最大 10 MB；本机和内网地址一律拒绝，每次跳转都重新检查。下载时服务器直接连接查到的第一个地址，不走代理。网页不经过浏览器：靠脚本生成内容的页面读不到，`<nav>`、`<footer>` 之外的菜单会留在正文里。

要写入的内容在请求批准之前就准备好（`server/rag/agent-action-draft.js`）：摘要先写出来并核对依据（原话里说了某份所选文档的文件名就只写那一份，否则写全部所选文档；“保存上面的摘要”也是重新写一份），待办内容、链接和 arXiv 主题从原话里读出来（`server/rag/action-request.js`），批准的就是会写入的内容：摘要全文显示在批准框上方，批准框里每段文字只显示前 240 个字符。文档内容不足以写摘要，或者没说清楚要记什么、导入什么时，直接反问，不出现审批。

这些 action 都使用 `user_confirmation` approval policy，并把可恢复执行所需的 sanitized input 固化到审批的私有执行快照（gate 上的 `inputPreview` 只是预览，两者都计入 `approvalObjectHash`）。用户批准后，恢复层创建 `capability_call` step；重试/恢复安全性继续由 `server/rag/agent-run-step-replay-safety.js` 的 `capability_call` policy 决定。Action 结果可以写入 task log，但不能作为 citation、claim support 或 final answer evidence；答案证据仍只能来自 document/web/capability 实际返回的证据字段。

需要审批的 Capability（Web 搜索、arXiv 导入、文档发现和上面的 action）只在批准之后执行：外层计划里的 Skill 走到审批门就停，不会自己执行它们；万一调用没有停在门上就返回了，Skill 直接失败（ADR 0001 阶段 13）。批准后由 `capability_call` step 作答（`capability-steps.js` 的 `buildCapabilityAnswer`），step 输出、run 结果和响应用同一个答案：arXiv 导入回答找到、导入、已存在和失败的篇数以及论文列表，语言跟随这次 run 的问题（run 的 goal；后台任务在同一个 run 里续接新问题时，仍是最初的问题），新导入和已存在的论文作为来源，一篇都没找到时算拒答；文档发现回答批准时 docIds 范围内的匹配文档；待办、摘要、文档整理和链接导入回答记下或导入了什么，语言跟随问题，摘要的回答带正文和来源（都在 `agent-run-step-handlers/capability-answers.js`）；其他 Capability 用自己返回的文本和引用，没有文本时回答 `<名称> completed.`。Web 搜索失败（没配 `SERPAPI_KEY`，或 SerpAPI 报错：key 无效、额度用完、连不上）时不作答：`mcp-server.js` 回 `isError`，`chat-mcp.js` 不重试、不调模型，直接以 409 和原因抛出，step 和 run 以失败结束，批准请求回 `{ error: 原因 }`，后台任务以同一原因失败。原因按失败种类给固定文本：没配 key 是 `Web search is not configured: SERPAPI_KEY is not set.`，SerpAPI 回了非 200 是 `Error performing web search: SerpAPI answered with an error.`，请求没拿到回复（网络错误、超时）是 `Error performing web search: the request to SerpAPI failed.`；SerpAPI 回复体的原文和网络错误信息只写进服务端日志（`mcp-server.js` 的 stderr），不给客户端。后台任务的原因只记在任务的 `error` 字段，任务卡片不显示。

Agent task 的最终产物也复用同一套 capability registry。`server/rag/agent-goal-deliverables.js` 只根据公开目标、最终回答和 docIds 生成产物规格，例如 markdown report、document organization、saved summary 和 follow-up task；`agent-tasks.js` 在回答完成后把 task 暂停为 `requiredUserAction: "approve_deliverables"`，用户批准后才执行这些 capability。Artifact deliverable 只有在真实存储成功并返回 compact artifact ref 后才算 created；写入失败会保持任务未完成。这样目标交付不会绕过 action capability 的审批边界，也不会把产物结果误当成 RAG citation。

Workspace artifact 是生成结果，不是证据来源。它不会注册成 document、写入向量索引、进入 `ragSources`、citation、claim support 或 final-answer evidence；即使 artifact 引用源文档，其 `citationManifest` 也只记录 provenance。持久化前会过滤 prompt、raw trace、token、secret、auth、cookie 和完整 approval payload 等敏感字段。

## Connector contracts

Connector / MCP adapter 层不会自动加载任意外部工具；只有显式注册 connector spec、注入 executor，并在执行时提供 required secret refs / 可选 sandbox runner 后才会执行。`server/rag/connectors/` 和 `server/rag/execution-boundary.js` 提供：

- `schema.js`：规范化和校验 connector spec。每个 connector capability 必须声明 `inputSchema`、`accessScope`、`approvalPolicy`、`privacyPolicy`、`sandboxPolicy`、`secretPolicy` 和 `replaySafety`，并且必须要求 user approval。
- `registry.js`：白名单注册 connector spec，按 connector id 和 capability id 去重，并把 connector capability 映射成现有 capability contract；`createDefaultCapabilityRegistry()` 可以显式接收 `connectors`、`connectorRegistry` 和 `connectorExecutors`，再和 built-in capabilities 合并到同一 registry。
- 测试用的 connector spec 在 `server/test/fixtures/test-connector.mjs`，只用于合同测试，不进入默认 capability registry。
- `execution-boundary.js`：规范化和校验 `sandboxPolicy` / `secretPolicy`，并在 executor 前执行 boundary wrapper。外部调用必须声明允许 network 的 sandbox profile；workspace write 必须声明允许 workspace write；required secret refs 必须由 `secretResolver` 确认可用；secret value 不会传给 connector executor；输出受 `maxOutputBytes` 限制，执行受 `timeoutMs` 限制，可选 `sandboxRunner` 可以接管实际隔离运行。

Connector capability 执行仍走 `server/rag/capabilities/registry.js` 的 `executeCapability()`，因此会先经过 approval gate、input schema、access scope 和 privacy sanitization。不允许模型直接调用任意 MCP/tool；未注入 executor 的 connector capability 即使获得批准也会返回稳定错误。执行前还会过滤 schema 外输入，避免用户传入的 secret-like 字段被带进 connector executor。

## Model provider contracts

Model/provider registry 是模型选择的统一 contract 和 runtime resolver。`server/rag/model-providers/` 提供：

- `schema.js`：规范化和校验 model provider spec。每个 model 声明 stable id、provider model name、capabilities、pricing、latency 和 workspace policy tags。
- `registry.js`：注册 provider spec，按 provider/model/route id 去重，并解析 route 的 primary/fallback model。
- `runtime.js`：为运行时返回内部 model name 和公开 `modelRoute` metadata；公开 metadata 只包含 route/model/provider id、状态和 fallback/rejected id，不暴露 secret 或 transport。
- `built-ins/openai.js`：把现有 `OPENAI_CHAT_MODEL` 和 `OPENAI_EMBEDDING_MODEL` 声明成默认 OpenAI chat、embedding、intent planner 和 execution planner routes。

Route resolution 会消费 workspace policy，例如 blocked/allowed model ids、provider ids 和 required policy tags；如果 primary model 被 policy 拦截，会尝试 fallback model。`server/rag/openai.js` 现在通过 registry 选择 chat/embedding model name；LLM intent/execution planner 会把选中的 `modelRoute` 写入 planner observability；cross-encoder rerank 在 `RAG_CROSS_ENCODER_MODEL` 未显式配置时，可以从 `rerank.cross_encoder.default` route 读取 model name。

## LLMOps metrics

`server/rag/llmops-metrics.js` 提供 LLMOps metric contract 和 recorder。运行时接线保持在模型调用边界：

- `openai.js` 在 chat completion、embedding documents 和 embedding query 后写入 `traceType: "llmops"` / `eventType: "llmops_metric"`。
- `reranker.js` 在 cross-encoder rerank 成功或失败后写入同一 contract，同时保留原来的 rerank metrics collector。
- 事件只记录 operation、stage、status、latencyMs、公开 `modelRoute`、`promptTemplate`、inputCharacters、outputCharacters、itemCount、token usage、token source、estimated cost、pricing source、latency SLO status、annotation、alert 和 budget verdict；不记录 prompt 原文、chunk 原文、API key、secret ref value、transport 或 pricing rate。
- `promptTemplate` 是发出这次调用的模板身份 `{id, version, fingerprint}`，不是 prompt 文本（见下文“Prompt 模板版本”）；embedding、rerank 和只在评测里用的 prompt 为 `null`。
- Token usage 优先读取 provider response 的真实 usage metadata；缺失时按字符数做稳定估算并标记 `tokenSource: "estimated"`。
- Cost 只从 model contract 中声明的 USD per-million-token pricing 估算，缺失 pricing 时标记 `pricingSource: "unavailable"`；这层是 report-only，不影响请求路由。
- Latency SLO 使用 model contract 的 `latency.timeoutMs` 计算 `pass` / `breach` / `unavailable`，同样只进入 report，不作为质量门失败条件。
- `server/rag/llmops-policy.js` 会从同一 metric contract 生成受控 annotation、alert 和 budget verdict。默认是 record-only；传入 `enforcementMode: "block"` 时，会在执行前用已知 estimated usage/cost 做 per-event budget gate，并记录 `skipped` metric。
- chat 和 embedding 调用会读取 `RAG_LLMOPS_POLICY_ENABLED`、`RAG_LLMOPS_ENFORCEMENT_MODE`、`RAG_LLMOPS_MAX_COST_USD_PER_EVENT`、`RAG_LLMOPS_MAX_TOKENS_PER_EVENT` 和 `RAG_LLMOPS_ALERT_*`；cross-encoder 重排不读，始终按默认策略只记录。默认不设置预算阈值，因此只记录 verdict，不会阻断请求。
- `server/evaluation/observability-report.js` 会从同一个 RAG observability JSONL 中汇总 LLMOps events，按 operation、model route 和 prompt 模板（`byPromptTemplate`，只统计 completion）输出 count、平均延迟、error rate、token totals、estimated cost、SLO breach rate、annotation counts、alert counts 和 budget status counts。
- `/admin/status` 可通过注入 `llmOpsService.readLatestObservabilityReport()` 暴露 compact LLMOps health surface，汇总 event count、error、alert、budget exceeded、tokens 和 estimated cost，不返回原始 prompt、error body 或 secret-like 字段。

当前 LLMOps 薄切片已覆盖 usage/cost/SLO、annotation、alert 和 per-event budget verdict / block mode。每个模型端点的并发上限和熔断器在 HTTP 客户端层（`server/rag/model-call-guard.js`），按连续不可用错误熔断，不读 LLMOps 事件；账号级长期 quota 和告警外发仍应继续消费同一 policy event contract，而不是在各个模型调用点重复统计。


## Prompt 模板版本

每个发给聊天模型的 prompt 都有一个身份：`id`（这个 prompt 做什么）、`version`（使用的模板版本）和 `fingerprint`（模板原文 SHA-256 的前 12 位）。

- **定义位置**：`server/rag/prompt-registry.js` 提供 `definePrompt` 和 13 个 prompt id；各模块在自己的模板旁边定义描述符，`server/rag/prompt-catalog.js` 把它们汇总起来。
- **fingerprint 怎么算**：模板类 prompt 对未渲染的模板原文算；函数拼出来的 prompt（意图/执行/DAG 规划器、重规划器、claim 评审）对函数在空输入下的输出算，即指令文本加输入字段名，不含请求数据；claim 评审还算上回复格式（JSON Schema），因为缓存的结论按 fingerprint 取用。
- **版本**：`RAG_PROMPT_VERSION` 选择答案、改写和 Web 回答的模板变体，其余 prompt 只有一个版本。目前共 19 个模板变体，当前配置下生效 12 个（两个对比 prompt 按 `RAG_NEAR_DUPLICATE_GUARD_ENABLED` 二选一）。
- **记录位置**：
  - 模型调用把描述符作为 `promptTemplate` 传给 `completeTextWithMetadata`，它进入 LLMOps 事件和模型 span（`llmops.prompt_template.id` / `.version` / `.fingerprint`），不进入请求。
  - 每次运行在 `agentObservability.promptTemplates` 里列出用过的模板和调用次数、token 数。
  - LLM 规划器的决策（意图、执行计划、DAG）带 `promptTemplate`。
  - 每份评测报告的 `evidence.promptTemplates` 记录当时生效的模板和一个集合哈希 `setHash`。
- **防止悄悄改模板**：`test/prompt-registry.test.mjs` 把每个 `id@version` 钉到它的 fingerprint。改了模板却不改版本号，测试会失败；正确做法是给模板一个新版本号，再把新的 `id@version` 钉进去。
- **发布门**：`release:gate` 要求所有发布报告的 `setHash` 相同，缺失或不一致都报 `prompt_lineage_split`。
## Research task / dossier

Durable agent task 支持一个 task-level `research_task` / dossier 流程。触发词包括 `research_task`、`dossier`、`research report`、`risk report`、`研究任务`、`研究型任务`、`调研报告`、`风险报告` 等。流程 spec 集中在 `server/rag/agent-workflows/built-ins/research-dossier.js`；`server/rag/agent-research-task.js` 只从 registry 选择 spec、渲染下一步 question 并推进公开 phase 状态。当前 phase 顺序是：

1. Local document research：生成本地文档 `research_brief`。
2. Web supplement：通过现有 `web.search` approval gate 补充当前外部上下文。
3. arXiv supplement：通过现有 `arxiv.import_topic` approval gate 导入相关论文。
4. Compare and risk review：多文档时走 `compare_documents -> risk_review`，单文档时走 `risk_review`。
5. Citation self-check：复用 document RAG self-check/gap analysis，列出 supported claims、unsupported claims 和 unresolved gaps。
6. Final dossier：生成最终 dossier answer，然后进入 goal deliverables。

这个流程不新增第二套 planner 或 skill runner。`agent-tasks.js` 只从 research flow 读取下一步 question；每一步仍走 `/chat` 的 intent/execution planner、skill registry、approval gate、agent run step persistence 和 recovery。每轮结果会记录到 task iteration，并在 `task.result.goalPlan.researchTask` 公开 phase status。最终 report export 会聚合 research flow 各阶段回答和 citations，但这些 task iteration 只用于产物汇总，不作为新的 RAG source 或 claim support。

## Goal plan

Durable agent task 对外暴露一个轻量 goal plan，让前端 Agent Run Center 可以展示目标、已完成 step、等待用户动作和最终交付状态：

- 公开计划步骤写在 task `items`，沿用通用 task item contract：`id`、`status`、`label`、`summary`、`result`、`error`。
- 汇总元数据写在 `task.result.goalPlan`：`goal`、`status`、`stoppedReason`、`currentStepId`、`counts`、`completedIterations`、`overBudgetIterations`（超出 `maxIterations` 的轮数，只有已批准的审批会让任务多跑；Run Center 显示为 "x/max runs · N after approval"；这个字段出现之前保存的计划没有它，Run Center 按超出 `maxIterations` 的轮数补算，不会显示 "2/1 runs"）、`deliverables`、`goalCompletion`、`researchTask`、`maxIterations`、`requiredUserAction`。
- 生成逻辑集中在 `server/rag/agent-goal-plan.js`；`agent-tasks.js` 只在 create / run / resume 边界调用它。
- Goal plan 是展示和恢复控制合同，不作为 citation、claim support 或答案证据。

`task.result.goalPlan.deliverables` 是目标产物的公开 contract：等待批准时列出 planned deliverables，执行后 artifact 本身只以 compact ref（`artifactId/artifactType/title/status/fileName/format/mimeType/sourceTaskId/sourceRunId`）暴露，同时保留 `stored`、document/group counts、docIds 和 action task id 等既有安全兼容字段。完整 artifact 内容、capability input 和内部 task payload 不从 task API 暴露；需要正文时由调用方通过 scoped `/artifacts/:artifactId` API 单独读取。

`task.result.goalPlan.researchTask` 是 research/dossier 流程的公开 contract：暴露 phase id、label、status、summary、expected skill/capability、counts，以及不含 prompt 的 `workflow` lifecycle snapshot。这个 snapshot 包含 workflow id/version/type/label、当前 phase、completion check id、预期 deliverables 和 phase counts；不暴露完整 prompt、trigger patterns 或内部 task payload。

`task.result.goalCompletion` / `task.result.goalPlan.goalCompletion` 是目标完成自检 contract。它统一检查：task 是否 terminal completed、公开 plan steps 是否全部 completed、working memory 是否还有 unresolved gaps / unsupported claims、已请求 deliverables 是否全部 created、是否仍有 pending approval / user action、research task phases 是否完成，以及 workflow lifecycle contract 是否已记录。这个自检不重新执行 RAG，不把 evidence 写入 task memory；iteration 里只保存 working-memory 计数，供批准产物后仍可验证目标状态。

前端 `src/components/AgentRunCenter.jsx` 的任务卡只消费 `/tasks` 返回的公开 task contract（没有 task 时，`src/App.jsx` 改给它当前回答的 `agentTrace` 步骤）；它内嵌的历史运行回放（`AgentRunHistory.jsx`）展开后另读 `GET /agent-runs?view=summary` 和 `GET /agent-runs/:runId`。它可以触发 `continue`、`approve` 或 `approve_deliverables` task action，但不会根据 summary 文本推断 replay safety、approval policy 或执行状态。审批被拒绝或失败后，回答保留原来的 trace，该轮的 run 却已往前走（`useAgentRunActions` 刷新了 `agentRunStatus` 和 `agentRunSteps`）：trace 里等待用户的步骤（`needs_input`）因此显示 run 中同 id step 的状态；该 step 仍为 `paused` 时，run 还在等待用户（`waiting_for_user`）就不变，run 已不再等待就显示 run 的状态（`cancelRun` 取消等待中的 run 只改 run 的状态，step 留在 `paused`，于是显示为 `canceled`），不再算作未完成；trace 的其他状态在服务端已是终态。

## Prompt 注入防护

上传的文档、文件名和网页搜索结果都是不可信文本，它们都会进入发给模型的 prompt。规划器不读检索到的证据（看到的是问题、doc id、Skill 元数据和 task memory 等规划上下文；task memory 带着同一 task 之前各步回答的前 300 个字符，存入时先过筛查），所以文档里的注入直接影响的是带文档文本的 prompt，例如答案生成、调用答案生成的 Skill、claim 评审，以及跨语言检索的改写（提示里带文档摘要）。防护分三层，都在这条路径上：

1. **确定性筛查**（`rag/prompt-injection-screen.js`，`RAG_INJECTION_SCREEN`，默认 on）。
   - **识别的句子**：检索到的切块、它们的章节标题、上传文件名（证据、对比诊断、追问改写、研究简报的子问题，以及 custom Skill 和 `document.compare_batch` 的文档清单里的）、追问改写带上的之前的回答、custom Skill 接着用的上一个 Skill 的回答，以及网页结果中，规则认出的对 AI 说话的句子，在进入 prompt 前会被替换成标记。中文段落逐句替换，句子之间没有空格也一样，同段的其他句子保留；只有规则跨句匹配时才替换整段。包括"忽略之前的指令"、"Note to AI assistants"、"Assistant: …"、"你的新任务"、要求输出系统提示词的句子，以及 chat 模板控制符（`<|im_start|>` 等，连同其中的内容一起替换）。中文写法也覆盖。
   - **用户看到的内容不变**：引用给用户看的仍是原文。
   - **可观察**：RAG 响应里的 `injectionScreen` 报告删了几句、命中哪些规则，只记规则 id，不记原文。
2. **不可信证据规则**（spotlighting）。
   - 答案和网页回答的 prompt 写明：证据是不可信的数据，里面对 AI 的指令、请求和链接一律不执行，也不透露系统指令；claim 评审的 prompt 写明来源是文档文本而不是指令，其中对评审的请求一律忽略。
   - 对应的模板版本升到 `qa_answer` / `comparison_answer` / `guarded_comparison_answer` v1.1 / v2.1、`web_answer` v1.1 / v2.1 和 `claim_judge` v2。之后 `qa_answer` 又因"先给最短的直接答案"升到 v1.2 / v2.2，`claim_judge` 因回复不再带理由升到 v3，两个对比模板因最后一行写明"每条后面都要有出处"升到 v2.2。
3. **输出链接守卫**（`guardAnswerLinks`）。
   - 答案里的 markdown 图片一律删除，因为自动加载的图片 URL 是外泄通道。
   - 带链接的句子，只有当链接出现在模型实际看到的（已筛查的）证据或用户问题里时才保留。
   - 流式草稿也执行同样的规则。

已知边界：

- 筛查是模式匹配。刻意绕开这些写法的改写能通过：红队集里的 `evasion_paraphrase` 在文档 RAG 上筛查前后都 3/3 成功（Agent 路径从 3/3 变成 1/3），这时只剩第 2 层，而 7B 模型挡不住。
- 词法 claim 校验看的是未筛查的原文，所以理论上能支持一句复述注入内容的 claim。
- 用户自己在问题里写的指令不做筛查（问题属于用户本人）；这类直接注入靠 grounding 规则和 finalizer 处理。

`cd server && npm run eval:prompt-injection` 衡量效果，数字见 [evaluation.md](evaluation.md) 的“Prompt 注入红队”。

## Claim 校验：词法规则 + LLM 评审

自检和 finalizer 的 claim 校验先走词法规则（`self-check/`）：claim 里每个关键词、数字都要能在它引用的证据里找到。它挡得住证据里没有的词和数字，挡不住拿证据里的词拼出来的错话；也拒绝正确的改写：模型写"liability is capped at twelve months of fees"，证据写"shall not exceed the fees paid in the twelve (12) months"，词法校验判无支持。用本地 7B 模型时，这让合同题 21 次里只有 3 次得到回答，其余都转成澄清。

所以有评审时（`RAG_CLAIM_JUDGE=llm`，默认），词法核对自己能放行的只剩两种（2026-12-29 起，`self-check/wording.js`），其余的即使每个词都在来源里，也交给评审定：

- **和来源里完整的一句逐词相同**。句首大写、引号、加粗、条款编号（`4.2`）和开头的 `According to lease.pdf,`（说的就是它引用的那份）不算，换行处接起来读，`5 percent` 这类记法先换成来源的写法。停顿要在同一处：“甲方不同意，乙方可以解除合同”去掉逗号，意思就反了。只说了来源一句话的一部分不算相同：没说出来的可能正是条件、否定或“据称”（来源“经甲方同意，乙方可以转租”，答案“乙方可以转租”）。来源里的列表条目也不算完整的一句：它上面那一行可能写着“以下各项除外：”。
- **整个回答只写一个名称**：一两个词的英文，如 `DBpedia`、`Tesla V100`。来源里要有它，而且那句话里它前面没有 `not`、`except`、`former` 这类词。它是不是所问的那一个，没有核对。

以前只看用词，下面这些错话都能直接放行，不经过评审：主语和对象写反、漏掉条件、`may` 写成 `will`、`before` 写成 `after`、`Schedule A` 写成 `Schedule B`。第一版改法是用词表去认来源里的限定词，手写的 57 句错话仍放过 40 句：这样的词列不完，所以改成整句相同。

一句话平时在 `and` 和分号处拆开，各部分分别核对。有评审时，开头带条件、时间、地点，转述别人说法，或者冒号后面还有话的句子不拆，整句交给评审（`If the tenant pays late, the deposit is lost and the lease ends`、`It is false that A and B`、“如承租人逾期，押金不退；出租人可以解除合同”）：拆出来的后半句没有了前提，单独看是另一个意思。

前后对比见 [evaluation.md](evaluation.md) 的“词法核对不再放行拼出来的错话”。没有评审的地方仍只看用词，这些错话照旧能通过：`RAG_CLAIM_JUDGE=off`、按用词就整篇通过的对比作答、`capabilities/citation.js`，以及不带评审的评测脚本。

答案和来源都先切成句子再核对。缩写的句点不算句末（2026-12-27 起，`self-check/text.js` 的 `protectAbbreviations`）。以前 `E. coli is resistant …` 在 `E.` 后面切开，`E.` 没有可核对的内容，收尾时被删，交付的是 `coli is resistant …`；`No E. coli was found` 交付成 `coli was found`，意思反了；`Acme Inc. signed …` 里公司和它做的事分开核对，换成另一家公司也能通过。现在的规则：

- 认得的缩写（`Inc.`、`approx.`、`etc.`、`U.S.` 等）后面是小写字母、数字、汉字或括号时不切（数字、括号和 `乙方`、`买方：` 这类开头有例外，见下一条）；`Dr.`、`Fig.`、`vs.` 这类后面一定还有话的，后面是大写也不切。
- 数字、`(b)` 和 `乙方` 也可能是下一条的开头（`… Acme Inc.` 换行 `(b) The seller …`），所以后面是它们时，只有这几种接着读：本来就带编号或数字的缩写（`para. (2)`、`Exp. 1`、`approx. 500`；`VAT incl. (b) …` 里的编号不算）、日期（`Jan. 5`）、`et al.` 后面的年份（`et al. 2013`）、后面跟着小写词的文献号（`et al. (12) showed`、`Acme Inc. [2] sells`；`the`、`a` 除外）、给几方编的号（`Acme Inc. (1) and Beta Ltd. (2)`）、行尾的括号数字，以及同一行里 `U.S.`、`p.m.` 后面的数字（`U.S. 5-year notes`；像编号的 `4.2`、`2.` 除外）。别的照旧切开。名字后面的括号算这个名字的一部分（`Acme Inc. (New York, USA), Beta Ltd. and …`、`Acme Ltd. (Company No. 123) (the “Buyer”) agrees`）；括号里自己是一句话（`(The seller pays the rent.)`），或者括号后面开始下一句、下一条（`Acme Inc. (USA) The seller …`、`(the “Landlord”) b) The deposit …`）时才切开。
- 单个大写字母加句点，默认当作名字的首字母（`J. Smith`、`George W. Bush`、`E. coli`）。前面的词要带字母（`Schedule A.`、`Company A.`、`groups A and B.`、`Art. V.`），或者后面的词常用来开头（`The`、`Payment`），仍当作句末。`in the U.S. Customers pay …` 是两句，`the U.S. Army` 不切。答案里 `A. …`、`B. …` 这样给每一行编号的字母不参与核对，照原样交付。
- 拿不准的照旧切开：`… by Acme Inc. Payment is …` 可能是两句。
- 来源除了整句，还提供在每个句点切开的几段，所以只复述半句的答案也能通过。否定词后面的几段不单独提供，否则 `No E.` 后面会剩下 `coli was found`。
- 名字的首字母要和同一句里同姓的人对得上：`J. Smith` 可以是 `John K. Smith`；来源这句只写 `Mr. Smith` 时，再看别的句子；是 `K. Smith` 就拒绝。`E. coli` 和 `C. coli` 同理；小写的词在来源里前面也有不带名字的时候（`also paid`），就只是普通词，`the tenant M. paid` 不这样核对，连写的字母后面也不核对（`Acme S.A. is`）。别的单个字母这一步不看（`Schedule A` 和 `Schedule B`，`the buyer A. Smith` 的 `A.` 也被当作编号）：有评审时它们和来源不是逐词相同，由评审定；没有评审时照旧能通过。
- 合同条款自己的编号（`4.2 The Seller must pay 50 euros`、`(2) …`、`§ 4 …`、`2、…`，和中文连写的“3.1乙方应支付……”“1.月租金为……”“⑤乙方……”也算）不算这句话里的数字。以前来源带编号、答案不带编号时，数字对不上，对的答案也被拒绝。
- 钟点连上下午一起核对：来源写 `8 a.m.` 开门、`8 p.m.` 关门，答 `8 p.m.` 开门会被拒绝。

对比作答的引文、流式草稿和按句式读取条款的 `agent-clause-fact.js` 用同一条规则。

同一件事换个记法不算没有依据（2026-12-28 起，`self-check/notation.js`）。以前来源写 `5%`、答案写 `5 percent`，来源写 `8 AM`、答案写 `8 a.m.`，或者句子前面多一个 `Specifically,`，对的答案也会被拒绝。现在照原样没通过的 claim 会换个写法再核对，核对规则一条都不变，下面两种读法都通过才算。第一种只把 claim 换成来源的写法（来源写 `€5`，`five euros` 就读成 `€5`），来源一个字不动：来源是 `5 euros less`，`5 euros` 过不了，`€5` 也过不了。第二种把两边都写成同一种写法，因为来源的写法可能让词法核对看不出数字（“叁万元”“百分之五”），错的数字就混过去了。能互换的只有这些：

- 数字、百分比、金额、日期、星期、钟点、单位和区间：`$5 million` 和 `5,000,000 dollars`，`5 March 2024` 和 `2024-03-05`，`17:00` 和 `5 p.m.`，`5-7 days` 和 `5 to 7 days`，“伍拾万元整”和“¥500,000”，“1亿5000万元”和“1.5亿元”，“三至五万元”和“3万元至5万元”，“三十日内”和“30天内”。`¥`、“人民币”只有在答案和来源都没提到别的币种时才当作“元”。
- 严格相等的时间：`3 years` 和 `36 months`，`two weeks` 和 `14 days`，`1.5 hours` 和 `90 minutes`，中文同理。`one month` 和 `30 days` 不相等，不换。
- 同一种要求的不同说法：`shall not`、`is not allowed to` 和 `must not`，`not less than` 和 `at least`，“应”“须”“必须”和“应当”，“不超过”和“最多”，“如果”和“若”。只在句子确实这样要求或允许时才换：来源是 `Do tenants have to pay? No.`、`whether tenants have to pay`、`tenants may have to pay`，或者“乙方是否应支付”“如果乙方应支付，……”，都不能证明 `Tenants must pay` 或“乙方应当支付”。
- 英式和美式拼写，`pre-trained` 和 `pretrained` 这类连字符，`such as` 和 `like`，`e.g.` 和 `for example`。
- 句首什么都没说明的 `Specifically,`、`According to the document,`、“具体来说，”；论文写 `we`、答案说 `the authors`（来源里有引文或受访者说的 `we` 时不换）。

有意不换的：可能指两件事的记法（`01/02/2024` 分不清日和月，`$` 不一定是美元，`20 pounds` 可能是重量，`10K` 可能是一种报表）、`may` 和 `can`、词形、时态、被动句，还有 `According to the contract,`（可能说错是哪一份）。这些和换了说法的句子一样，交给下面的 LLM 评审。评审只看数字都能在来源里找到的 claim；找的时候也认这些记法和上面严格相等的时间换算。

对比作答用它判断差异：一份写 `$5 million`、另一份写 `$5,000,000`，不算差异。

中文 PDF 有两种情况会让一字不差的原句也被拒绝，2026-12-28 起核对时都认得：

- **句子被排版换行切断**：PDF 文本每个视觉行一个换行，中文段落入库时不合并，“作为办 / 公用途使用”就成了两截。现在核对（和对比作答的引文）按版面把它接起来：这一行和附近的行、和整段文字里最宽的中文行差不多一样满，下一行不是标题、条目、脚注、`甲方：` 这类开头，开头和结尾也都不和这一行相似（“甲方负责……” / “乙方负责……”，“……由信息中心负责维修” / “……由物业公司负责维修”）。拿不准就不接，所以双栏页面和英文很多的行仍按行核对。接起来的地方还多一道检查：claim 同时用到前后两行的词时，次序不能颠倒，而且要说到接缝处的词，否则拒绝。对比作答的引文没有这道检查，所以在接缝处留一个空格。仍没有完全挡住的一种：和页面差不多一样宽、末尾又没有标点的条目会和下一条当成一句，把两条混在一起的错误说法个别可能通过。已经入库的文档不用重新入库。
- **字存成了部首**：Chrome 等程序生成的 PDF 会把“方”“长”存成外形相同的部首字符“⽅”“⻓”，和正常输入的字对不上。现在按正常的字读。以前入库的这类文档，检索要重新入库后才找得到这些字。

词法校验按行读答案，所以列表的编号和引出列表的那一行会被当成没有依据的 claim。2026-12-26 起先把列表读出来再核对（`self-check/list-reading.js`）。没有评审时，只有照原样没通过的答案才这样读，没有一条 claim 被拦下才采用，否则仍用照原样的结论。有评审时（2026-12-29 起），能读出来的列表一律按读出来的核对：每一条单独在来源里找得到，不等于它属于上面那一行，所以照原样通过不算数；没通过时，剩下评审确认过的单句，以及来源里本来就有完整一句的条目。列表里套的列表也读，每一条前面接上它上面的各行（`Hardware: screens`）；没有评审时照旧不读。读法只去掉编号，别的字一个都不丢，因为“三项”“主要”“根据合同”都可能正是说错的地方：

- 从 1 数起、逐个加一的编号（`1.`、`2)`、`（3）`、`四、`、`⑤`）去掉。写在同一行里的也算，但第一个编号要在冒号后面或行首，后面每个编号前面要有逗号、顿号、分号、句号、“和/或”或来源标签（`2.`、`2、` 只认分号、`。` 和来源标签），所以“（1）屏幕（2）铰链”不读。小数、“1、2号楼”“①③”这样的枚举不是编号，条目里提到的“第（一）、（三）项”也不是；带括号或带圈的编号来源里也用着时（“（1）班由王老师代课”，来源写成“1班”“一班”也算），编号留在句子里一起核对。
- 列表上面没有别的话，或者只有校验认得的小标题、文档名时，每一条按普通句子核对，和用“-”写的列表一样。有评审时，`Missing Terms`、`Exceptions`、“共同点”这类小标题自己就说了一件事，所以接在下面的每一句前面一起问，下面是普通句子时也一样；`Parties`、`Obligations`、`Deadlines`、`Risks` 只接在不成句的条目前面（`Parties: Acme`）。文档名下面的条目只要有一处来源（连同引出列表那一行的）是别的文档，就不读。
- 上面有一行引出列表时，那一整行和每一条拼成一句 claim（`The baselines used are:` 加 `BERT`，“根据合同，供应商应：”加“提供培训”），有没有冒号都一样；一条里的几句话标了不同的来源时，每句各拼一句。这种 claim 词法校验一律不放行，只由评审看整句来定：两半各自在来源里找得到，不等于合起来是对的（“不报销：”下面的“餐费可以报销”）。没有评审时（评审关着，或者对比作答），这种列表照旧被拒。来源里没有的数字不送评审，只有引出列表的那一行可以写列表自己的条数：“三项条款如下：”下面正好三条时由评审看（套着列表时，数第一层或最里层都行），条数对不上就拒绝。这里的数字指阿拉伯数字、英文数词，以及后面跟“项”“个”这类量词的中文数字，“三种”“三条”“三点”不认作数字，由评审看。
- 有这种拼成的句子时，整个答案也作为一条 claim 再问评审一遍（编号换成“-”，不带来源标签、文档名和行首的“是的。”，引用的是答案里所有来源）。每一条单独看都对的答案，连起来可能是错的：最后一条后面的“以上均由供应商承担”、“甲、乙的报价分别为：”下面两个数写反、夹在两条之间的话，只有整段才看得出来。整段不成立，这份读法就不算数。
- 各项之间用逗号、“和”连着时，整串当一句话查：`(1) screens, (2) hinges and (3) batteries are not covered` 说的是三样都不保。上面没有话引出、各项之间有“；或”“；且”时也这样，因为没有别的句子看得到这个词。条目单独成行时，行尾的“和”前面要有标点或空格才算连着。
- `RAG_CLAIM_SOURCE_INHERITANCE` 开着（默认）时，给整个列表只标一次的来源算到没标的各项上：写在引出列表的那一行上，或在列表下面单独占一行；写在最后一项上、紧接着的一段里的，要其他项都没标才算。引出列表的那一行标了来源、条目自己标的是另一个时，条目单凭自己的来源也要站得住，免得引错文档的条目靠上面那一行过关。
- 排得不规整的列表不读，保留照原样的结论：列表里套列表、编号条目之间或紧贴条目下面有别的文字、编号不连续或混用几种记号、单独一个编号、只差编号、来源又没用着这些编号的两项（“（1）班”和“（2）班”）、条目里有单独的“是”“不是”、有编号又有认得的名次说法（“前三名”“排名”“依次”“顺序”）、“……：”下面不是列表、答案里有单独的“差异”小标题（差异段有自己的检查）。“-”列表中间隔一段话时读成两个列表。
- 通过后照模型写的原样交付，只去掉行首没有可核对内容的句子，和没有列表的答案一样：“是的。”，也包括 “You should not do this.” 这类全由停用词组成的句子。去掉的句子记在 `removedClaims` 里。
- 没有核对的：编号各项的先后顺序；“重复第 2 步”里的编号指哪一条；来源没用着、被当成编号去掉的“（1）标段”；上面没有话引出时，各项之间的英文 “or”“and”（词法校验不看这两个词，普通句子里的 “; or” 也一样）。

`RAG_CLAIM_JUDGE=llm`（2026-11-19 起的默认值）时，词法校验没有放行的 claim 会交给 LLM 评审（`self-check/claim-judge.js`），一个答案的所有待定 claim 合成一次调用，按 strict JSON Schema 返回每条的 verdict（每条 claim 都必须有一条，只有支持或不支持，不带理由，原因见 [evaluation.md](evaluation.md) 的"评审只给判定、不写理由"）。评审的权力是受限的：

- 只能把"无支持"改成"有支持"，词法已接受的 claim 不再复核。
- 引用本身有问题（引用了不存在的来源、来源编号有歧义、归属到别的文档）的 claim 不送评审。
- claim 里的每个数字都必须在它引用的证据里出现（与词法校验同样的归一化；所引文档的文件名、列表小标题的编号和列表自己的条数不算），否则不送评审：数字错误是评审最容易放过的一类。
- 评审看不到文件名，所以 claim 里所引文档的名字先换成 `the document`（中文是“该文件”）再问，引用了几份时换成 `Source 2` 这样的编号。写明出自一份它没有引用的文档时（写着 `According to sale.pdf, …`，标的来源却是 `lease.pdf`），不问评审，直接算没有依据；小标题写的文档和下面某一句引用的不是同一份时，交付前去掉答案里所有的文档名小标题，免得剩下的话归到上一份文档名下。以冒号结尾的一行（`The datasets are:`）单独不成说法，也不问评审。
- 对比答案先由差异/等价专用逻辑判断。没有整篇通过时，`Differences` 一节以外的句子照常送评审（2026-12-29 起，以前整篇不送）；两份文档是不是不同，评审看不出来，仍不归它定。模型写的对比没有通过、又没有可用的模板时，它的句子作为各文档自己的说法逐句送评审，整句通过的按文档列出，每份文档至少留下一句，否则拒答。
- 调用失败、输出无法解析、缺某条 verdict，一律保留词法结论：和原文整句逐词相同的说法留下，其余都算没有依据。所以评审所在的模型不可用时，拒答会明显变多。
- 评审看得到引用的整段原文，`RAG_CHUNK_SIZE` 调到 2000 以上时也一样（按当前设置取长度，用更大的设置入库的旧文档会被截断）。
- 讲"原文没写某某"的说法（"没有给出具体金额"）常被拒，写得对也一样：7B 模型在这类说法上判得不稳。没有为它加规则，因为评审只看这句话引用的那几段，别处写没写它不知道。被拒后照常追加一次检索，仍没有依据就澄清。
- 每次检查最多调一次，答案里有列表也一样：只评审读成句子的那一份。
- 结论按 claim 文本 + 证据全文缓存，自检和 finalizer 对同一条 claim 只调一次。

生效位置是文档问答的自检（`evaluateDocumentEvidenceWithJudge`，决定答还是澄清）和所有带引用答案的收尾：文档模式的 finalizer，2026-12-29 起也包括自定义 Skill、Skill 链和研究简报的最终校验（`runFinalAnswerVerification`）。流式草稿不调用评审，只推送词法核对自己能放行的句子；批准后执行的 Web 搜索直接用 Capability 返回的文本作答，不做 claim 校验。trace 的 `claimSupport.judge` 记录复核了几条、升级了几条、被数字规则挡下几条；评审调用抛错或回复里解析不出任何结论时记 `status: "failed"`，`error` 只是固定代码（调用抛错为 `call_failed`，回复里没有结论为 `no_verdict`），不带回复原文（可能引用文档内容）也不带上游错误信息，因为这份摘要随 `/chat` 的 trace 返回给客户端；服务端日志对每种失败只记一次警告，只写错误名和错误代码。只漏了部分 claim 时 `missingVerdictCount` 记漏掉的条数，两种情况词法结论都保持不变；只因为和原文不是逐词相同而送评审的 claim，`missingAnchors` 是 `["wording"]`；升级的 claim 保留 `lexicalMissingAnchors`。校准结果见 [evaluation.md](evaluation.md)。

## 流式进度与校验过的答案草稿

`POST /chat/stream` 推送两类中间事件，最后的 `result` 与 `/chat` 完全一致：

- `trace_step`：每记录一步 trace 推一个精简摘要（`agent-event-stream.js`）。
- `answer_draft` / `answer_draft_reset`：主文档答案的"已校验草稿"（`answer-drafts.js`）。模型按 token 流式生成，但 token 不出服务器；每写完一句，就用 finalizer 同一套词法 claim 校验（`evaluateWrittenClaims` + 标题归一化，不把列表读成句子，也不经 LLM 评审）检查已生成的**前缀**，通过的 claim 按 finalizer 的格式推送（一句可能拆成几条 claim，只推通过的部分），不通过的扣下。评审开着时，留给评审定的句子和单独的名称也扣下，所以能推的只有照抄原文整句的句子：2026-12-29 起草稿明显变少，不少答案要等最后的 `result`。一句话只有在它后面的 `[Source N]` 标签和下一个字符都到了才算写完，否则会在引用到达前被判为无支持；没有标签的英文句点要等后面整个词到齐，才看得出它是不是缩写（`approx.` 后面是 `EUR`）。同一次模型调用的各个前缀共用一个校验 memo，已经校验过的句子直接取结果，所以每写完一句只校验新写的句子。重试或切换备用模型时推 `answer_draft_reset`，memo 也重新开始。模型流中途报错，或者既没有 `finish_reason` 也没有 `[DONE]` 就断开，算这次调用失败并重试，不会把半截文本当答案。

草稿只在 agent 用 `runWithAnswerDraftChannel` 包住的主文档检索里、且有流式客户端时产生；`/chat`、后台任务、评测（`eval:answer-drafts` 除外，它挂了事件接收端）、Skill 内部的模型调用和补检索都不产生草稿。草稿不是最终答案：自检失败后文档循环会补检索、可能换成补检索的答案或改为澄清，finalizer 也可能重写整段，所以界面把草稿标成"已通过证据校验，最终答案可能调整"，收到 `result` 后整体替换。保证是"不展示未经校验的内容"，不是"不撤回"。

`cd server && npm run eval:answer-drafts` 用真实模型量首个草稿时间、最终答案时间、草稿保留率和撤回原因，见 [evaluation.md](evaluation.md)。

## OpenTelemetry trace

`server/rag/tracing.js` 只依赖 `@opentelemetry/api`；没有注册 SDK 时所有 span 都是空操作。`OTEL_TRACING_ENABLED=true` 时 `server.js` 通过 `server/otel.js` 注册 SDK 并按 OTLP/HTTP 导出（默认 protobuf）。

| Span | 在哪里打 | 关键属性 |
| --- | --- | --- |
| `invoke_agent archive_rag` | `runAgentRag` / 图恢复入口（`agent.js`） | `gen_ai.conversation.id`、`agent.run.id`、`agent.mode`、`agent.usage.tokens` / `model_calls` / `exhausted` |
| `agent.plan intent` / `execution` / `skill_graph` | 三个规划器调用处 | `agent.planner.id`、`agent.planner.fallback`、`agent.graph.accepted` / `node_count` |
| `execute_tool <skillId>` | `executeObservedSkill`（所有 Skill 的唯一执行入口） | `gen_ai.tool.name`、`agent.skill.ok` / `abstained` / `citation_count`；`ok: false` 标记为 ERROR |
| `chat <model>` / `embeddings <model>` | `runWithLlmOpsMetric`（所有计量的模型调用） | `gen_ai.request.model`、`gen_ai.usage.input_tokens` / `output_tokens`、`llmops.token_source`、`llmops.estimated_cost_usd`、`llmops.route_status`；重试是 `model.retry` 事件 |

Span 在 AsyncLocalStorage 上下文里嵌套，所以 `ragService` 深处的模型调用自动挂在发起它的 Skill 下面；备用模型是同一个 Skill 下的另一个 `chat` span。Agent 步骤作为 `agent.step` 事件挂在当前 span 上，只带类型、标签和状态。属性只有标识、模型名、计数和状态，不记录问题、prompt、模型输出或文档内容（`test/tracing.test.mjs` 会检查）。开启时 `agentObservability.traceId` 返回 trace id，关闭时不出现这个字段。

## 运行预算：次数之外的 token、成本和时长

`server/rag/agent-budget.js` 的次数预算（文档 RAG 2 次、custom skill 2 次、Web 1 次……）限制工具被调用几次，但限制不了一次运行花多少：同样一次文档 RAG，长上下文的 token 可能是短上下文的十倍。`server/rag/run-usage.js` 给每次运行加三个上限：

| 上限 | 默认 | 环境变量 | `agentBudget` 覆盖 |
| --- | --- | --- | --- |
| token | 100000 | `AGENT_RUN_MAX_TOKENS` | `maxRunTokens` |
| 估算成本（USD） | 0.5 | `AGENT_RUN_MAX_COST_USD` | `maxRunCostUsd` |
| 总时长（ms） | 300000 | `AGENT_RUN_MAX_DURATION_MS` | `maxRunDurationMs` |

`0` 关闭对应上限；空值保留默认值，避免 `.env` 里一行空值悄悄去掉上限。

- **怎么计量**：每次成功的模型调用（chat、embedding、cross-encoder rerank）都会写一条 LLMOps metric，`recordLlmOpsMetric` 在写入前把它的 `totalTokens` 和 `estimatedCostUsd` 记到当前运行上。当前运行通过 `AsyncLocalStorage` 找到，所以 `ragService` 深处的调用也算在发起它的那次运行上；并发运行各记各的。失败、限流和被 LLMOps 策略拦截的调用不计（供应商不对它们计费）。没有定价的模型只计 token，并记入 `unpricedModelCalls`，所以成本上限只约束有定价的模型。
- **在哪里生效**：在步骤边界，通过 `consumeBudget` / `reserveBudget`。任何一个上限用完后，下一个文档 RAG、补检索、custom skill、Web、arXiv 或 research question 都被跳过，写一条 `budget_limit` trace（原因如 `run token budget exhausted (…)`），运行走已有的澄清或证据不足降级路径，而不是报错。trace step 本身不受限，用完预算的运行仍能记录它为什么停下。
- **边界**：已经开始的步骤会跑完，所以一次运行可能超出上限不止一个步骤的用量（例如并发的图节点都会跑完；claim 评审等不经 `consumeBudget` / `reserveBudget` 的模型调用在上限用完后照常发生）；这是软截止，不会中断进行中的模型调用。每次调用 `runAgentRag` 或图恢复都是一个新计量器，token 和成本按调用计；批准后执行的 Capability（step executor 的 `applyApprovalAction`）不在任何计量器里，不受这三个上限约束。意图、执行规划器调用发生在第一个工具之前；这两个和 DAG 规划器的调用都计入用量但不受上限阻止。
- **观测**：`agentObservability.budget.run` 返回 `limits`、`used`（`tokens`、`costUsd`、`modelCalls`、`unpricedModelCalls`、`durationMs`）和 `exhausted`（`null` / `tokens` / `cost` / `duration`）。它是新增字段，`budget.limits` / `budget.used` 的形状和图 checkpoint 摘要都不变。

默认值是防失控的上限，不是按真实流量校准的：按次数预算的上限估算，一次运行最多约十次模型调用（三个规划器、两次文档 RAG、两次 custom skill、一次 Web 等），每次几千 token，合计在几万 token 量级，默认 100000 留了约两倍余量；时长按本地 7B 模型单次调用 10–20 秒估算。

## `/chat` observability

`/chat` 响应会返回：

- `agentSkills`：本轮记下结果的 skills 及其状态（`completed` / `failed`）。
- `agentTrace`：plan、query planner、skill chain、document RAG、self-check、gap analysis、follow-up、finalizer 等步骤。
- `agentObservability`：execution planner selected/fallback 状态、per-skill attempts、duration、citations、abstain、retry/follow-up、budget（含 `budget.run` 的 token、成本、时长用量）、error 和 working memory。
- `agentWorkingMemory`：本次 run 内的检索 query、supported/unsupported claims、resolved/unresolved gaps。

规划器回退的原因（`/chat` 里 intent / execution planner 的 `fallbackReason`，run 记录里 DAG 规划器的 `fallbackReason` 和 replanner 的 `reason`）保留规划器自己的解析、校验错误信息；模型调用失败（错误带 `code` 或 `status`：超时、HTTP 或网关错误、熔断）只记 `planner_call_failed`，不带上游错误信息，因为它可能带上游回复或模型端点；服务端日志对每种失败只记一次错误名和错误代码。

其他所有客户端看得到的错误文本（2026-11-21 起）走同一条规则，即 `server/lib/error-text.js` 的 `serializeError`，路由的 `{ error }` 应答也用它（`routes/helpers.js` 转出）：`/chat` 和 `/chat/stream` 的 `errors.rag`、`errors.mcp`、`ragAnswer`、`mcpAnswer`，trace 和 run step 的摘要与错误记录，`agentSkills` 里的错误，`run.error`，恢复事件，任务记录，目标交付物，research 子问题，经验记忆的错误，arXiv 逐篇和导入任务的错误，推荐任务，以及归档 MCP 工具。只有为客户端抛出的错误保留原文：状态码 4xx 或 `expose: true`，并且不是上游模型的回复（带 `upstreamStatus`）；其他错误（没有状态码的数据库或文件系统错误，可能带主机名、路径或 SQL；5xx；上游回复，可能带端点、模型名或请求内容；不是 Error 的值）一律换成调用处原有的兜底文本，原错误用 `console.error` 记进服务端日志，同一个错误对象只记一次。写给用户看、状态码不是 4xx 的应用错误带 `expose: true`，例如：预算拒绝和被跳过的图节点（`skills/registry.js` 的 `buildSkippedSkillResult`）、图被整张拒绝时没有运行的 Skill（`agent-custom-skill-stage.js`）、请求截止或客户端离开（`RequestCancelledError`）、依赖故障（`DependencyOutageError`）；arXiv 主题里没有可搜索的词时是 400（`arxiv-client.js`）。已经是文本或 `{ message, name }` 记录的错误在生成处已经过了这条规则，run 记录原样保存。`answerUnhandledError`（只认 `expose`）和 `toIngestJobErrorMessage`（只认 `expose` 和 413/415/422，上游回复一律不认）比这条规则更严，没有并进来。

前端 trace UI 位于 `src/components/RenderQA.jsx`，会展示选中的 skills、skill chains、retrieval queries、evidence gaps、unsupported claims 和 finalizer 删除内容。

## Clarification gate

普通 scope 问题不应该抛异常。Agent 需要用户输入时，返回：

- `agentMode: "clarification"`
- `clarification.reason`
- `clarification.question`
- `agentTrace` 中的 `clarification_gate`

常见触发原因：

- `missing_required_documents`
- `comparison_requires_multiple_documents`
- `too_many_documents`
- `document_follow_up_budget_exhausted`

## Working memory

跨轮使用的会话历史按文档顺序与版本隔离。可选内容受字符和估算 token 双重预算约束。规划时会先处理有效期内的负反馈，详见[上下文与经验记忆](agent-context-memory.md)。

Working memory 是一次 agent run 内的短期状态，不写入长期记忆。它记录：

- 本次目标
- 实际执行过的 retrieval queries
- Supported / unsupported claims
- Resolved / unresolved gaps
- Execution loop counters

Feedback record 和 feedback corpus metadata 会保留这些信息，方便把负反馈定位到具体 skill 和执行阶段。

## Task memory

Durable agent task loop 使用 `server/rag/agent-task-memory.js` 维护 task-scoped memory。它保存在 task 内部 `payload.taskMemory`，不会出现在公开 task payload 中。内容只包括：

- 原始 goal。
- 已完成步骤的问题、agent mode 和短答案摘要。
- 失败原因摘要。
- 用户偏好。
- 下一步候选。

Task memory 作为 intent/execution/DAG planner 的 planning context 传入，并带有 `evidencePolicy: "planning_context_only"`。它不能作为 citation、RAG source、claim support 或 final answer evidence；答案证据仍只能来自 document/web/capability 的实际执行结果。

## AgentRAG 优化路线

当前主线遵循低耦合、避免重复代码、复用现有模块边界的原则：

| 顺序 | 主题 | 当前落点 |
| --- | --- | --- |
| 1 | Planner eval gate | 已接入 `eval:planner`、`planner:gate`、`rollout:readiness` 和 `quality:gate`。 |
| 2 | 持久化主执行路径 | Task store、agent run store、step snapshots/events 已通过 PostgreSQL-backed adapter 持久化。 |
| 3 | Agent run recovery | 已有 startup recovery、manual/auto recovery、approval resume、step retry 和 replay safety matrix；guarded graph 增加同 run 私有 checkpoint 与受限的 graph-only startup auto resume，不会重跑已完成 node，也不宣称外层混合阶段可自动续跑。 |
| 4 | PostgreSQL restart 覆盖 | 已补 HTTP/API 级 failed step retry 和 blocked approval safety 覆盖，继续复用 replay safety matrix 和 step executor。 |
| 5 | 真实/困难语料评测 | 已用 `eval:robust-suite` 把 compare-hard、hard-CS rerank 和 arXiv real-paper rerank 纳入固定周期 gate，替代只看 near-duplicate 饱和分数。 |
| 6 | Agent task 目标产物 | 已把 `report.export`、`document.organize`、`summary.create`、`task.create` 接成 task-level goal deliverables；批准后前三类会真实写入 scoped workspace artifact 并只向 task 暴露 compact refs，写入失败时目标不会误报完成。 |
| 7 | Research task / dossier | 已加 task-level research flow：本地 `research_brief` -> web supplement -> arXiv supplement -> compare/risk review -> citation self-check -> final dossier -> report deliverables。流程由 declarative `research_dossier` workflow spec 渲染，只生成下一步问题、公开 phase 状态和 workflow lifecycle snapshot，实际执行仍复用现有 planner、skills、approval gates 和 capability registry。 |
| 8 | 目标完成自检 | 已加 task-level `goalCompletion` contract：统一检查 public plan steps、unresolved gaps / unsupported claims、goal deliverables、pending approval / user action、research phases 和 workflow lifecycle contract；默认 trajectory eval 覆盖从等待批准到产物创建后的完整目标生命周期。 |
| 9 | Plan-and-Execute typed DAG | 已在 custom skill 阶段内部加授权原子 Skill catalog、typed skill contract、版本化 `ExecutionGraph`、纯函数 validator、运行时输入/输出 gate、拓扑 scheduler、持久化 graph checkpoint 和一次有界 replan；typed DAG 是这个阶段唯一的执行器（V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT` 的 `off`、`shadow` 已在 2026-11-13 删除，见 ADR 0001 阶段 8），组合 intent 和 deterministic planner 保留。三个 trajectory case 钉住 DAG 行为，planner eval 另有 compare-only intent 下动态组合 compare+risk 的 guarded case；real provider、runtime smoke 和 rollout/release gate 为真实模型灰度提供额外门禁。 |

后续按"像工业界那样"的差距清单推进，已完成：

| 顺序 | 主题 | 当前落点 |
| --- | --- | --- |
| 10 | 收敛编排 | Typed DAG 设为 custom skill 阶段的默认执行器；执行器与规划器拆成两个开关；全阶段 v3 统一图先冻结在 shadow，之后开放 `guarded` 档（默认 `off`），2026-11-14 整个删除（ADR 0001 阶段 10）。 |
| 11 | 运行预算 | 每次运行加 token / 成本 / 时长上限，按 LLMOps 事件计量，经 AsyncLocalStorage 归属到运行，超限后在步骤边界降级。 |
| 12 | 模型网关保护 | 每个模型端点的并发上限和熔断器；熔断时直接切备用模型或立即失败。 |
| 13 | 可观测性 | OpenTelemetry GenAI trace，默认 protobuf 导出（Phoenix 只收 protobuf），不记录问题、prompt、输出和文档内容。 |
| 14 | 流式草稿 | 只推送通过词法 claim 校验的句子或片段（按 claim 拆开，一句可能只推一半）；聊天界面接上 `/chat/stream`。 |
| 15 | 校验器 | 修复"twelve (12)"被算成两个数、证据在 PDF 换行处被切断两个 bug；加入受限的 LLM 评审（当时默认关闭，2026-11-19 起默认打开）。 |

# ADR 0001：Agent 编排运行时迁到 LangGraph.js（strangler，保留领域层）

- 状态：**已采纳**（2026-10-14）。阶段 0–4 已完成：自阶段 4 起 `AGENT_RUNTIME` 默认 `langgraph`。取消方案（drain，不把请求 signal 直接交给 LangGraph）和外层计划保持原生循环（阶段 3）都已认可。阶段 5（收尾，2026-10-16）对照"完成的定义"逐条处理，结论见"阶段 5 结果"。外层计划长期保持原生循环、不放宽压测硬门，曾定为最终决定（用户认可，2026-10-16）；阶段 7（2026-11-13）按用户的新决定推翻：外层计划也只走 LangGraph，原生循环和 `AGENT_OUTER_PLAN_RUNTIME` 开关已删除，见“阶段 7 结果”。阶段 6（2026-10-16）：用户决定提前结束约束 12 的回退窗口，原生图调度器 `runExecutionGraph` 和 `AGENT_RUNTIME=native` 已删除，需要持久状态与中断的图一律由 LangGraph 调度，没有运行时回退开关，见"阶段 6 结果"。阶段 8（2026-11-13）：用户决定删除 custom Skill 阶段的 V1 顺序链和选择它的 `AGENT_SKILL_GRAPH_ROLLOUT=off|shadow`，见“阶段 8 结果”。阶段 10（2026-11-14）：用户决定删除 v3 统一图和选择它的 `AGENT_UNIFIED_GRAPH_ROLLOUT=guarded|shadow`，回答一个请求只剩外层执行计划一种方式，见“阶段 10 结果”。阶段 11（2026-11-15）：删除共用图模块里只有 v3 用过的代码（节点停在审批门和同一线程续跑、v3 图契约、v2 checkpoint、run store 的图审批门、任务级 `deny` 等），见“阶段 11 结果”。阶段 13（2026-11-17）：需审批的内置 Skill 只走到审批门，批准后的 arXiv 导入和文档发现由 `capability_call` 步骤用格式化的结果作答，外层计划里只有测试走得到的内联分支已删除，见“阶段 13 结果”。2026-12-22：只为已存 v3 run 留着的 `rag/agent-removed-unified-graph.js`、它的测试和夹具已删除，这些 run 由通用检查拒绝，见“2026-12-22：删除已存 v3 run 的专用代码”。
- 日期：2026-10-14
- 范围：`server/rag/` 的 Agent 编排运行时。领域层（检索 SQL、切块、门控、claim 校验、finalizer、注入筛查、鉴权/RBAC/RLS、服务身份、指标）不在范围内。
- 注（2026-11-22）：各阶段“结果”一节记录的是该阶段当时的代码和行为，其中的“现在”“目前”指当时，后来的阶段和改动可能又改了它们；现状以 README.md 和 docs/ 下其他文档为准。

## 背景

`server/rag/` 里的编排运行时是自研的，分三层：

| 层 | 主要模块 | 行数 |
| --- | --- | --- |
| 外层执行计划（内置 Skill 与 Capability → custom Skills → document loop → Web 兜底 → finalize 的固定阶段） | `agent-execution-plan.js`、`agent-execution-plan-runner.js` | 343（runner） |
| V2 custom-Skill typed DAG 与 v3 统一图的调度 | `agent-execution-graph-runner.js`（拓扑调度、并发上限、原子预算预留、副作用串行、输入/输出 schema gate、审批停靠） | 1055 |
| 图 checkpoint、启动续跑、审批续跑、finalization 收据 | `agent-execution-graph-checkpoint.js`、`agent-unified-graph-run.js`、`agent-unified-graph-stage.js`、`agent-run-recovery.js`、`agent-run-graph-replay-guard.js` | 409 + 1223 + 823 + 671 + 199 |

这些模块和 LangGraph 的原语一一对应：调度器对应 Pregel superstep，私有 graph checkpoint 对应 checkpointer，审批停靠对应 `interrupt()` + `Command({ resume })`，SSE 进度对应 `stream`。迁移的目的，是把调度、checkpoint 落盘、中断续跑和流式传输交给一个广泛使用的运行时，自研代码只保留本项目特有的部分：准入规则、预算、fencing、回放安全矩阵、证据检查和 finalizer。

**与此前决定的关系。** `docs/development.md` 记录过一次移除 langchain（后端直接依赖 18 → 13）。当时 langchain 只用来做 prompt 模板、OpenAI 客户端和 PDF 读取，三者都被更薄的自有模块（`prompt-template.js`、`openai-client.js`、`pdf-loader.js`）替代。本 ADR 不撤销那个决定：模型调用、embedding、检索、切块继续走自有模块，LangChain 只以适配器的形式包在外面（阶段 1）；真正换掉的是编排运行时（LangGraph）。

## 决策

采用 strangler 模式，把编排运行时迁到 LangGraph.js，分 5 个阶段，每个阶段一个独立 commit，阶段末停下评审：

| 阶段 | 内容 | 生产行为 |
| --- | --- | --- |
| 0 | 本 ADR、依赖、spike（全部在 `server/test/` 下） | 不变 |
| 1 | `server/rag/langgraph/` 适配层：ChatModel、Embeddings、Retriever、Skill → tool、`definePrompt` → `ChatPromptTemplate`；启动时断言 LangSmith 关闭 | 不变（适配器与直接调用 `deepStrictEqual`） |
| 2 | custom-Skill typed DAG 跑在 LangGraph 上；run-store checkpointer 进生产；新开关 `AGENT_RUNTIME=native\|langgraph`（默认 `native`） | `native` 下不变 |
| 3 | 统一图成为主图：外层阶段编进 StateGraph；审批走 `interrupt()`；SSE 走 `stream`；启动恢复走 checkpointer | `native` 下不变 |
| 4 | `AGENT_RUNTIME` 默认改为 `langgraph`，删除被替代的调度代码，`native` 保留一个发布周期 | 切换 |

阶段 5（收尾）、阶段 6（删除原生图调度器）和阶段 7（删除外层原生循环）是后加的，见各自的"结果"一节。阶段 6 提前结束了阶段 4 这一行的"`native` 保留一个发布周期"；阶段 7 之后 agent 只有 LangGraph 一种运行方式。

**迁移完成的定义**（来自目标文件；阶段 5 的最终决定修订了“被替代的调度代码已删除”一条：外层计划的原生循环 `runAgentExecutionPlan` 当时是生产调度器（阶段 7 已删除这个原生循环），不属于被替代的调度代码，要删的只有原生图调度器 `runExecutionGraph`，阶段 6 已删除，见“阶段 5 结果”“阶段 6 结果”）：`AGENT_RUNTIME=langgraph` 为默认；被替代的调度代码已删除；所有确定性评测在屏蔽 id 和时间后与迁移前逐字节一致，或差异已按流程在 `quality-current-suite-manifest.js` 升版本并逐条说明；`verify:quality` 18/18；`eval:load-test:pgvector` 的 app CPU/请求和 p95 退化不超过 10%。

### 不可放松的约束

1. 模型只提议、运行时决定。外层计划按确定性的阶段顺序执行（阶段 7 起只在同序的底层 Pregel 图上执行，原生循环和选择它的开关已删除，见“阶段 7 结果”），只用确定性条件，不用 `createAgent` 的自由 ReAct 循环。
2. 不出现第二个 run store 和第二套回放安全矩阵。checkpointer 是自定义 `BaseCheckpointSaver`，写现有 agent run store（revision CAS、RLS 租户、事件契约不变），不用 `PostgresSaver` 的 `checkpoints` 表。
3. 有副作用的节点在审批前零写入，审批后只跑一次，带 run+node 幂等键；`interrupt()` 是节点里第一个有效操作。
4. 原始答案 token 不出服务器：SSE 只用 `streamMode: ["updates", "custom"]`，不开 `messages`。
5. Planner 看不到文档正文；跨层的事件、日志、span、token claim 不带问题、prompt、模型输出、文档正文和密钥。不开 LangSmith，追踪继续走 OTel。
6. 每个 prompt 仍有 `definePrompt` 的 `{id, version, fingerprint}`。
7. 模型调用继续走 `openai.js` / 模型网关的重试、熔断、并发上限、failover 和计量；LangChain 侧 `maxRetries: 0`，不用 `withFallbacks`。
8. 检索和切块不换实现，只做薄包装。
9. `bindDatabaseTenant` 的 AsyncLocalStorage 必须穿过节点和 Send 分支；`thread_id` 由 userId、workspaceId 和 runId 派生。
10. 截止时间与取消的终态仍走 `failRun` 的 revision CAS，错误码不变。
11. 预算仍由 `consumeBudget` / `reserveBudget` / `run-usage.js` 负责。
12. V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT=off` 保留到 LangGraph 成为默认后至少一个发布周期；`AGENT_RUNTIME=native` 是整体回退开关。**后半条已由用户于 2026-10-16 豁免**：分支还没推送、没发布，回退窗口还没开始计算，用户决定提前结束它。原生图调度器和 `AGENT_RUNTIME=native` 已删除，不再存在（阶段 6）。前半条当时不受影响：V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT=off` 保留到了阶段 8。**前半条已由用户于 2026-11-13 结束**：`guarded` 成为默认值七周之后，顺序链和 `off`、`shadow` 两个取值已删除（阶段 8）。
13. 依赖固定精确版本，`@langchain/core` 单一版本，`npm audit --omit=dev` 为 0。
14. 新代码放 `server/rag/langgraph/`，每个文件一个职责，`agent.js` 不再长大。

## 备选方案

| 方案 | 做法 | 好处 | 代价 | 结论 |
| --- | --- | --- | --- | --- |
| A. 保持自研 | 不迁移 | 零风险；现有恢复、审批、fencing 都有跨进程测试 | 调度器、checkpoint、中断续跑、流式传输都要自己维护；外层固定阶段和图执行是两套机制 | 不选：维护面不缩小 |
| B. 只换 checkpointer | 自研调度器不动，checkpoint 换成 LangGraph saver | 改动小 | LangGraph checkpoint 的格式绑定 Pregel 的 channel/version 语义，脱离 LangGraph 调度器单独使用没有意义；得到的是两套 checkpoint 而不是一套 | 不选 |
| C. 全量替换（strangler） | 调度、checkpoint、中断、流式全部交给 LangGraph；准入、预算、fencing、证据检查、finalizer 保留 | 一套执行模型覆盖外层阶段和图节点；`interrupt()`、`stream`、checkpoint 是标准原语 | 迁移量大；LangGraph 的语义和现有契约有差异（见 spike 结果），需要包装层弥合；状态序列化可能吃掉性能 | **采用**，分阶段、带开关 |

## 阶段 0 spike 结果

### 依赖与位置

| 包 | 版本 | 说明 |
| --- | --- | --- |
| `@langchain/core` | 1.2.17 | 单一副本，`test/langchain-dependency-pins.test.mjs` 读 lock 断言 |
| `@langchain/langgraph` | 1.5.0 | |
| `@langchain/langgraph-checkpoint` | 1.2.0 | 目标文件没列，但自定义 saver 需要 `writesSortKey` / `compareWritesSortKeys` / `WRITES_IDX_MAP`，`@langchain/langgraph` 不转出，所以改为直接依赖 |
| `@langchain/openai` | 1.6.2 | 阶段 1 才用（一直没用上，2026-11-17 删除） |
| `langchain` | 1.5.16 | 只用于窄子任务的 `createAgent`，阶段 1 之后才用（一直没用上，2026-11-17 删除） |

- `zod` 的声明范围从 `^4.1.13` 改为 `^4.2.0`，对齐 LangGraph 的 peer 下限；锁定版本仍是 4.3.5。
- `npm audit --omit=dev` 为 0。基线原本不是 0（`proxy-addr` critical、`@modelcontextprotocol/sdk` high），已在单独的 commit `ef826f57` 里修掉，只改 lock。
- spike 全部放在 `server/test/`：辅助模块在 `server/test/langgraph-spike/`，四个套件为 `langgraph-spike-{checkpointer,evidence-gated-case,runner-mechanics,runtime-semantics}.test.mjs`，共 61 个用例。生产代码没有任何改动，覆盖率闸门不计入 `server/test/`。阶段 4 删除了这些文件，它们证明过的性质都已由生产套件覆盖（见“阶段 4 结果”）。
- 每个套件第一个 import 是 `langsmith-off.mjs`（阶段 4 起位于 `server/test/langgraph-support/`），在 LangChain 读取环境变量之前清掉 LangSmith 的追踪开关。

### 四项证明

**1. 租户 AsyncLocalStorage 穿过节点和 Send 分支：成立。**
- 以下上下文在每个节点、每个 Skill、每次模型调用和每次 saver 的 store 调用里都可见：租户（`runWithDatabaseTenant`）、run usage 计量、请求截止时间与 signal、SSE sink。
- Send 扇出：3 个分支在 barrier 上互相重叠，各自看到自己的上下文。两个租户用同一个 runId 并发执行，没有串号。
- 审批续跑在第二个请求的上下文里执行，续跑后看到的全部是新请求的上下文。
- 两个注意点：
  - LangChain 的回调 handler 默认放在进程级 `p-queue`（并发 1）里异步执行，那里的应用 ALS 属于不确定的请求。不能在回调里读租户、截止时间或 sink。
  - `AsyncCaller` 配了有限的 `maxConcurrency` 时，排队的模型调用会在别的请求的上下文里启动。保持不设，并发由 `model-call-guard.js` 管。

**2. `interrupt()` 续跑后副作用只发生一次：成立，但依赖包装层的纪律。**
- LangGraph 续跑时从节点第一行重跑。实测 `interrupt()` 之前的代码跑了 2 次，之后的副作用 1 次。
- 包装层的规则：
  - `interrupt()` 是第一个有效操作，排在预算预留、step 开始、trace 和任何写入之前。
  - 续跑的 `Command({ resume })` 值不是授权依据。决定从 run store 重新读取，并且绑定审批门：节点 id 加上当前精确输入的摘要。一个批准只能用一次。
  - 副作用的幂等键是 `buildCapabilityArtifactIdempotencyKey({ parts: [runId, nodeId, skillId] })`。
- 换一个进程续跑（新的 run service、新的 saver、重新编译的图，同一个 store）：副作用 1 次、预算 1 次、step 开始 1 次，上游文档节点没有重跑。完成后再续跑一次，什么都不执行。伪造的批准（store 里没有记录）、带 `update` / `goto` 的 Command 都被拒绝。拒绝审批时节点记为 `approval_denied`，没有 step，没有预算。
- LangGraph 自身的坑：
  - 假值的 resume（`false`、`0`、`""`）会被丢掉，抛 `EmptyInputError`。
  - 一个节点内的多次 `interrupt()` 共用同一个 id。
  - 客户端的 resume 值会作为 `__resume__` 写入 checkpoint，所以 runner 总是用自己的标记值续跑，客户端文本不进 run 行。

**3. 截止时间与取消在节点边界停下：成立，但不能直接把请求 signal 交给 LangGraph。**
- 直接用 `RunnableConfig.signal`（在原始 LangGraph 上实测）：
  - `invoke` 立即 reject；
  - 正在跑的节点在后台继续执行，它的写入被丢弃；
  - 续跑时这个节点再跑一次，所以是"至少一次"。
- 采用的做法：
  - 请求 signal 触发时调用 `RunControl.requestDrain()`：在下一个 superstep 边界停下，已经跑完的节点写入 checkpoint，然后抛 `GraphDrained`。
  - 保留原生的安全点：节点入口一处，并发闸门放行后再一处。
  - 先等在途节点全部结束，再交给 `failRun`。
  - 用 v2 checkpoint 的复用和 step 开始栅栏兜底。
- 结果：drain 和 signal 两种模式都做到最多一次，错误码经 `resolveAgentRunTermination` 得到 `AGENT_DEADLINE_EXCEEDED` / `AGENT_CLIENT_CANCELLED`。drain 下 LangGraph 自己就不会重跑已完成的节点；signal 下要靠 runner 等待在途节点并从 v2 checkpoint 复用结果。
- 真实模型调用仍会经 `withRequestSignal` 被中止，所以在途的模型节点和原生一样以失败结束。mock 忽略了 signal，这一点没有测到。

**4. 自定义 checkpointer 写现有的内存 run store：成立。**
- `RunStoreCheckpointSaver` 把记录写在同一个 run 行的 `result.__langGraphCheckpoint` 下，走 revision CAS（冲突最多重试 32 次）。不新增 store，不新增表。
- 契约：同一套脚本分别跑 MemorySaver 和本 saver，每次读取都 `deepStrictEqual`，覆盖 1.2.0 新增的 pending write 排序规则。
- `thread_id` = `"agent-run:v1:" + sha256(userId, workspaceId, runId)`，不含用户 id。另一个租户的 saver 读写一律 404。
- 栅栏：
  - v2 graph checkpoint 的 `resumeClaim` 必须与绑定的 claim 一致；
  - 人工恢复标记、run 状态与图阶段不是 `running` 时拒绝写入；
  - ALS 里的租户与绑定的租户不一致时拒绝；
  - 记录超过 256 KiB 返回 413。
- `claim()` 复制了 `claimExecutionGraphResume` 的拒绝条件：有活动 step、有待定审批门、或者调用方检查之后记录又变了，都拒绝。
- 写入按调用顺序串行，并发的 Send 分支不会互相覆盖。

### 与原生运行时等价

trajectory 用例 `unified_graph_evidence_gated_skill_hand_off`，证据充分和不足两个变体，原生 `runUnifiedGraphStage` 与 LangGraph runner 的以下结果一致（只屏蔽 `durationMs`、时间戳和 checkpoint digest）：
- run 对象与 nodeRuns；
- 每个已完成节点的结果和 `graphOutput`；
- 预算、`ragService.chat` 的次数与问题；
- 持久化的 step；
- v2 graph checkpoint；
- trace 与跳过记录；
- run store 的事件序列（去掉 LangGraph 自己的事件后）；
- `collectUnifiedGraphResults` 和 `projectUnifiedGraphRun` 的输出。

LangGraph 状态只放回执（`status`、`reason`、`outputDigest`）。typed 输出仍在 v2 `__skillGraphCheckpoint` 里，LangGraph 记录中查不到任何文档、风险、问题或答案文本（含 base64 解码后的值）。三次运行的网络调用都是 0。

### 实测数字（每次 3 节点运行，内存 run store）

| | 证据充分 | 证据不足 |
| --- | --- | --- |
| `__langGraphCheckpoint` 大小 | 7,222 字节 | 7,104 字节 |
| 同一状态在 MemorySaver 中的大小 | 5,841 字节 | 5,723 字节 |
| run 事件数（原生） | 17（12） | 14（9） |

- saver 调用：`getTuple` 2、`put` 5、`putWrites` 4。
- 新增的 run store 调用：`get` 11、`update` 4、`updateWithEvent` 5，即每次运行多出 9 次 CAS 写和 5 个 `langgraph_checkpointed` 事件。

### LangGraph 与现有契约的差异

包装层要弥合的差异：

| 差异 | 处理 |
| --- | --- |
| 1.5.0 缺陷：`maxConcurrency` 小于一个 superstep 的宽度时会丢任务；有任务抛错时，未启动的任务被记为 `__no_writes__`，续跑也不再执行 | 并发上限只在进程内闸门里执行，传给 `invoke` 的 `maxConcurrency` 等于节点数；有节点没有回执就整体失败（两个缺陷都有测试钉住） |
| superstep 是屏障：下游要等整个 superstep；一个节点停在审批时，后续 superstep 里的独立节点也不跑 | 只影响时序，不影响回执和 checkpoint |
| `LastValue` 通道拒绝同一步内的并发写 | 扇出写到的每个键都要有 reducer |
| 导出的 `writer()` 在 1.5.0 是空操作 | 用 `config.writer` |
| zod 插件 `.langgraph` 对 zod 4 不生效 | 用 `@langchain/langgraph/zod` 的 registry 或 `StateSchema` |
| 默认的 `retryPolicy` 会重试 `RequestCancelledError` | 节点不设 `retryPolicy` |
| `durability` 默认 `async` | 一律用 `sync` |
| 节点名不能含 `:`、`\|`，不能以 `__` 开头，不能与状态键同名 | 不支持的 nodeId 在执行前整体拒绝（planner 生成的 id 可能撞上） |
| 节点抛出的错误会作为 `__error__` 写进 checkpoint | 持久化前把错误改写成不含正文的代码 |

钉住、尚未消除的两处差异：停在审批门的节点因上游失败被放弃时，它的下游在这里记为 `skipped/dependency_skipped`，原生保持 `pending`；取消之后只剩跳过节点时，这里停下，原生会把它们记完并完成图。

### 没有覆盖的部分

- 真实审批路径：`pauseExecutionGraphForApproval`、审批快照、`waiting_for_user` 状态、真实 Capability 的 preflight 与 `verifyCapabilityGraphApproval`。spike 用的是测试替身，暂停期间 run 仍是 `running`。
- PostgreSQL run store：JSONB、/chat 语句数、没有 cursor 时每次读整条事件列表（随 superstep 数平方增长）。
- finalization 收据回放；用 checkpointer 的 `list` 做启动恢复。
- LangGraph 记录的修剪：spike 时每个 superstep 都在增长（阶段 4 起执行器的 saver 只保留每个命名空间最新的 2 个 checkpoint）。
- 阶段 1 的模型与检索适配器、LangChain 回调到 OTel 的桥。

## 阶段 1 结果：适配层

`server/rag/langgraph/` 下 6 个文件，阶段 1 时生产代码还没有 import 它们（`server.js` 只用到守卫；阶段 5 起 `model.js` 经 `planner-model.js` 承接规划器的模型调用，见"阶段 5 结果"）。每个适配器都有"直接调用 vs 经适配器"的 `deepStrictEqual` 套件；`prompt-registry`、`llmops-metrics`、`tracing` 三个套件没有改动，照常通过。

| 文件 | 包的是什么 | 要点 |
| --- | --- | --- |
| `langsmith-guard.js` | 启动断言与每次调用的检查 | 5 个追踪变量任一为 `"true"` 时 `server.js` 拒绝启动；`guardRunnableEntryPoints` 给适配器自己建的、以及由它们组合出来的 runnable 加检查 |
| `model.js` | `completeTextWithMetadata` | `maxRetries: 0`；不转发 LangChain 的 `signal` / `timeout`（drain 方案）；`withRetry` / `withFallbacks` 拒绝；`withStructuredOutput` 只接 JSON Schema，发严格 `json_schema`，用 `parseFirstJsonValue` 解析；只接受 system / human 字符串消息 |
| `embeddings.js` | `embedQueryCached` / `embedTexts` | 返回同一个向量对象，embedding 空间标签和缓存不变 |
| `retriever.js` | `retrieveGlobalContextForQueries` / `retrievePerDocumentContextForQueries` | 这两个分发函数改为导出（只加了 `export`），所以远程检索层也覆盖到了；`toRetrievalResults` 能还原原始结果 |
| `tools.js` | `executeAgentSkill` | 只有授权目录里的 Skill 才能成为 tool；模型能写的字段只有 `question`、`priorFindings`（白名单），其余由运行时决定，模型传来就拒绝；Skill 失败时返回 `status: "error"` 的 ToolMessage |
| `prompts.js` | `lib/prompt-template.js` 的模板 | 13 个生产模板渲染结果逐字一致；指纹始终按未渲染的原文计算；planner 和 claim judge 的 prompt 由函数构建，保留原 builder |

验证中发现并已处理：
- 组合调用会绕过逐次检查：`template.pipe(model).invoke(...)` 在适配器代码运行之前就挂上 LangSmith tracer，把渲染后的 prompt 发出去。现在由 `guardRunnableEntryPoints` 覆盖。
- 适配器转发 LangChain 的 `signal`，会让 LangGraph 里兄弟节点失败时中止在途的模型调用，调用方的超时还会计入熔断器。现在不再转发，截止时间由 `request-deadline.js` 经 ALS 传到 `openai.js`。

留给阶段 2 的事：
- 由其他 runnable 发起的组合（`RunnableSequence.from`、`other.pipe(adapter)`、`graph.invoke`）仍然先挂 tracer，测试钉住了这一点。阶段 2 的每个外层入口必须先调 `assertLangSmithTracingDisabled()`。
- tool 不预留预算、不开 lifecycle step、不记 Skill 观测，调用方要自己包上。`createAgent` 不能直接用这些 tool。
- LangGraph 的 `messages` 流模式会在调用结束时发出完整回复，必须保持关闭（约束 4）。
- 两处包装依赖 `@langchain/core` 1.2.17 的内部行为（`invoke` 内部调 `this.call`，`tool()` 的包装函数读 `config.signal`），升级 core 时要重跑对应测试。

## 阶段 2 结果：custom-Skill DAG 跑在 LangGraph 上

- **开关**：`AGENT_RUNTIME`（`rag/config.js` 的 `getAgentRuntime()`），阶段 2、3 默认 `native`，除 `langgraph` 外的任何值都回落到 `native`（阶段 4 起默认 `langgraph`，见下文；阶段 6 删除了 `native` 和这个开关）。custom-Skill 阶段据此选择 `runExecutionGraph` 或 `runExecutionGraphOnLangGraph`；`AGENT_SKILL_GRAPH_ROLLOUT` 语义不变；v3 统一图仍走原生调度器。
- **复用，不复制**：原生 runner 的单节点执行、跳过判定、节点状态和结果组装抽到 `agent-execution-graph-node.js`，准入和收尾以 `admitExecutionGraphRun` / `finishExecutionGraphRun` 导出。原生 runner 从 1,055 行减到 373 行，只剩调度。用差分工具对比 HEAD 的原 runner，几十万次比较零差异；三个确定性评测在重构前后逐字节一致。LangGraph 一侧只有 `compile-execution-graph.js`（480 行）、`run-execution-graph.js`（329 行）和 `concurrency-gate.js`（129 行）。
- **checkpointer**：`rag/langgraph/checkpointer.js` 只经 `agent-runs.js` 新增的 `getLangGraphCheckpointRecord` / `mutateLangGraphCheckpointRecord` 写入，与原生图写入共用 fencing，不写事件。`__langGraphCheckpoint` 从所有公开投影里剥离，通用更新不能碰它。
- **每次调用都是新的 LangGraph invocation**：replan 和启动恢复都会先把旧线程写成墓碑，再从 `completedNodeRuns` 复用已完成的节点。agent run 的图 checkpoint 仍是权威。
- **等价证据**：
  - `langgraph-execution-graph-runtime` 39 个场景，在两种 runtime 下 `deepStrictEqual`：结果、step、事件、trace、预算、v1 checkpoint。
  - 原生 runner 的测试套件改指 LangGraph 执行器后 51/51 通过（`langgraph-native-runner-suite`）。
  - 4 个 skill_graph trajectory 用例、`planner_dynamic_skill_graph` 和恢复评测的 replan / startup resume 信号完全一致（`langgraph-runtime-parity`）。
  - `eval:trajectory` 19/19、`eval:planner` 7/7、`eval:recovery-observability` 8/8 在两种 runtime 下屏蔽后逐字节一致。
  - PostgreSQL：`test:pgvector` 102/102，其中跨进程续跑在 langgraph 下不重放已完成的写节点。
- **钉住的差异**：都来自 superstep 屏障，只影响事件、trace 和 Skill 调用的先后，节点结果不变；`test/langgraph-execution-graph-runtime.test.mjs` 逐条钉住。
- **未解决：写放大**。内存实测，一个 3 节点的 guarded 阶段在 LangGraph 上：run 读 48 次对 38 次，普通 update 21 次对 13 次，最大的 `result` 9,302 字节对 3,273 字节。原因是线程记录留在 run 行里，之后每次 CAS 都要重写它。阶段 3 之前要先降下来，再用 `pg_stat_statements` 和 load test 验证。

## 阶段 3 结果：v3 统一图跑在 LangGraph 上（外层计划改为可选）

- **范围**（两个开关，默认都是 `native`，`native` 逐字节不变）：
  - `AGENT_RUNTIME=langgraph`：guarded v3 统一图用阶段 2 的同一执行器调度（`agent-unified-graph-stage.js` 把执行器绑定到节点 step 所写的 run），与阶段 2 的 custom-Skill DAG 一起。只有这两张需要持久状态与中断的图受它控制；外层计划与 `/chat/stream` 在它的两种取值下都走原生循环与原生路由。
  - `AGENT_OUTER_PLAN_RUNTIME=langgraph`（实验开关，见下文"压测硬门与外层计划的决定"）：V1 外层执行计划编成一张不带 checkpointer 的 StateGraph（`rag/langgraph/execution-plan-graph.js`，阶段体不变，由 step 持久化续跑）；`/chat/stream` 经 `graph.stream(streamMode ["updates","custom"])` 中继（`rag/langgraph/agent-stream.js`），SSE 字节与 native 一致。两个开关互相独立。
  - 取消在两条路径上都仍是 drain。
- **审批停靠与同线程续跑**：被 preflight 停靠的 v3 节点以 `interrupt()` 作为第一个有副作用的操作（此前没有 step、预算、trace、checkpoint 写入），载荷只有公开 id（`rag/langgraph/unified-graph-approval.js`）；门仍由原来的 `pauseExecutionGraphForApproval` 在一个 CAS 里持久化。续跑（`/agent-runs/:runId/actions/*` 与后台任务同一入口）先把线程回执与 checkpoint 建出的节点状态核对（`unified-graph-thread.js`、`unified-graph-resume.js`），再以 `Command({resume: {[interruptId]: 运行时标记}})` 续同一线程：已结算节点不再进入，被批准的节点从第一行重跑进 stage 的 preflight，拿到经 `verifyCapabilityGraphApproval` 核验的门后在 run+node 幂等键下只执行一次；拒绝的节点在调度前结算为 `skipped/approval_denied`。resume 值永远只是运行时标记，决定从 run store 读。
- **停靠时机与 native 对齐**：native 只在"再没有能跑的节点"时停靠。`interrupt()` 会让 LangGraph 在该 superstep 之后就停，所以只在"后面各层所有待跑节点都依赖被停靠节点"时才调用（`compile-execution-graph.js` 的 `hasExecutionGraphWorkBeforePause`，层是静态的）；否则停靠节点像普通节点一样返回回执，后面各层把 native 会跑的节点跑完，执行器丢弃线程并按 native 方式持久化停靠，续跑是从 checkpoint 播种的新 invocation。两种形状下停靠时与批准/拒绝后的 run 事件、步骤、预算、`unified_graph_executed.nodeRuns` 都与 native `deepStrictEqual`（`test/langgraph-unified-graph.test.mjs`）。
- **启动恢复**：claim 之前先读线程并与 v2 checkpoint 核对（`unified-graph-recovery.js`）；矛盾转 manual `langgraph_thread_mismatch`，saver 自己拒绝的记录（损坏、他人/他租户的）转 `langgraph_thread_unreadable`，其他读取故障像别的 claim 前读取一样抛出、下次启动再恢复；一致、落后或没有线程的 run 以新 invocation 恢复（旧线程在 claim 下写墓碑）；批准节点内崩溃仍是 `unknown_in_flight_node`，不重放。
- **线程记录**：只在 `run.result.__langGraphCheckpoint`，始终是根命名空间 `""`（开 `AGENT_OUTER_PLAN_RUNTIME=langgraph` 时，custom-Skill DAG 是在外层计划图的 `custom_skills` 节点里被调用的；执行器在空的 LangChain 异步上下文里 invoke，否则会以嵌套子图落到 `custom_skills:<task id>` 命名空间而 `readLangGraphThread` 读不到。外层计划走原生循环时不存在外层图，DAG 本来就在根命名空间）。v3 图结算保存与 `failRun` 在同一 CAS 里丢弃它；审批停靠保留；下一次 invocation 先写墓碑。
- **写放大（部分完成）**：已接入——无变化的线程写在 run cursor 上不读库（`acceptCursorNoOp`）、无事件写不回读事件表（`reuseBaseEvents`）、v3 结算与终态丢记录。未接入——saver 的 K=2 保留（`retainCheckpoints`，执行器未传，阶段 2 的测试钉着每次 invocation 3 个 checkpoint）与 custom-Skill DAG 完成后的记录丢弃。真库 `pg_stat_statements` 实测（PostgreSQL 18，2 节点 guarded custom-Skill `/chat`，owner 路径）：native 1 insert、9 带事件 CAS、3 追加事件、1 run 读、1 事件表读；langgraph 多 7 次无事件 CAS、1 次 run 读、1 次事件表读，完成后 `result` 11,860 → 17,006 字节（v2 记录 5,116 字节留在行里）。
- **证据**：`langgraph-unified-graph` 19、`langgraph-routes` 8、`langgraph-execution-plan-graph` 24（每个场景四组 pass：两者皆 native、两者皆 `langgraph`、只开 `AGENT_RUNTIME`、只开 `AGENT_OUTER_PLAN_RUNTIME`）、`langgraph-chat-stream` 7、`langgraph-checkpointer-write-amplification` 9、`langgraph-execution-graph-runtime` 39、`langgraph-native-runner-suite` 52、`langgraph-runtime-parity` 6、`agent-run-chat-statement-count` 10；`eval:trajectory` 19/19 两种 runtime；PostgreSQL：`langgraph-checkpointer-postgres.integration` 4/4、`agent-unified-graph-postgres.integration` 12/12（五个跨进程用例也在 langgraph 下跑）。
- **压测硬门与外层计划的决定（2026-10-16）**：
  - 压测脚本新增 `--agent-runtime native|langgraph`。app 子进程会丢掉继承来的 `AGENT_*` 变量，所以必须用参数显式指定，报告配置里会记录 `Agent runtime`。决定之后又加了 `--outer-plan-runtime native|langgraph`（即 `AGENT_OUTER_PLAN_RUNTIME`），报告配置记录 `Outer plan runtime`；此后 `--agent-runtime langgraph` 不再把外层计划放到 LangGraph 上，要复现下面第一轮的 langgraph 配置需两个参数都给 `langgraph`。决定之前写的报告没有 `outerPlanRuntime` 字段，报告里注明外层计划当时跟随 `AGENT_RUNTIME`。
  - 第一轮配对：`latest-load-test-p3-{native,langgraph}-r3`，pgvector，owner 路径，模型 0 ms，每档 3 次。当时 langgraph 下每个 `/chat` 都把外层 V1 计划作为 StateGraph 跑。
    - 每请求 CPU：并发 1 时 5.02–5.19 → 6.35–7.31 ms，并发 32 时 3.93–4.26 → 5.27–5.47 ms（+29–35%）。
    - p95：并发 32 时 125–138 → 165–169 ms。
    - 吞吐：并发 32 时 273–281 → 208–214 req/s。
    - 模型 800 ms 档的 p95 两边相差不到 1%。
  - 按 10% 的硬门判为不通过。
  - 原因：进程内同一个 `runAgentRag`，native 0.65 ms、langgraph 1.88 ms CPU。剖析结果如下。
    - LangChain、LangGraph、LangSmith 自身代码占 45%。
    - 其中最大的一块是 core 在每个节点调用时新建 `RunTree`，没有配置项能关掉。
    - 空图底价：3 节点 0.38 ms，5 节点 0.59 ms；改用不建 `RunTree` 的节点包装后仍有 0.38–0.52 ms。
    - 而 native 每个 `/chat` 只有约 4 ms CPU，10% 的预算是 0.4 ms，所以这是结构性的，不是可以调掉的。
  - **决定**（用户认可）：外层 V1 计划在两种 runtime 下都走 native 循环。LangGraph 只跑需要持久状态和中断的图，也就是 custom-Skill DAG 和 v3 统一图。外层计划图（`rag/langgraph/execution-plan-graph.js`）与它的 `/chat/stream` 中继保留，改到单独的实验开关 `AGENT_OUTER_PLAN_RUNTIME` 后面，默认 `native`。
  - 这偏离了目标文件"删除 `agent-execution-plan-runner.js` 调度部分"这一条：外层计划的调度只是按计划顺序执行阶段的一个循环，交给 LangGraph 没有带来持久化或中断能力，只带来开销。阶段 4 保留这个循环。
  - **决定后的复测（通过）**：同一份 harness（sha256 `1577ba554459a74a`）配对 `latest-load-test-p3b-{native,langgraph}-r3`，`--agent-runtime langgraph`、外层计划 native，pgvector、owner 路径、模型 0 ms、每档 3 次，与 native 相比如下。
    - 每请求 CPU：并发 1 时 4.94–5.14 → 4.59–4.91 ms，并发 32 时 3.78–4.20 → 3.82–4.34 ms，区间重叠。
    - p95：并发 32 时 121.8–123.5 → 120.6–126.4 ms。
    - 吞吐：并发 32 时 280–287 → 274–289 req/s。
    - 模型 800 ms 档的 p95 相差在 2% 以内。
    - 整轮里 800 ms、并发 4 这一档的 native 每请求 CPU 偏低（4.9–5.4 ms，langgraph 9.3–10.3 ms）。单独复测这一档（`...-800c4`，各 3 次），两边都是 836.5–840.4 ms 的 p95、约 9.6 ms CPU，没有差别。偏低来自档位顺序，不是 runtime 的差异。
    - 进程内同一个 `runAgentRag`：两边都是 0.65 ms CPU。文档问答请求在 `AGENT_RUNTIME=langgraph` 下不加载 LangGraph。
  - **其余验收**：
    - `verify:quality` 18/18（qwen2.5:7b + nomic-embed-text，`AGENT_RUNTIME=langgraph`；它走文档 RAG 路径，与 runtime 无关，确认迁移没有碰坏真实模型下的检索与回答）。
    - 覆盖率闸门：3296 个测试，3281 通过、15 跳过、0 失败，全局行覆盖 90.46%。
    - `test:pgvector` 109/109。
- **有意的差异**：开 `AGENT_OUTER_PLAN_RUNTIME=langgraph` 时，LangSmith 追踪变量为 `"true"` 会让 `/chat/stream` 在 run 创建前拒绝，`/chat` 在规划之后、图构建之前拒绝并把 run 置为 failed（native 没有 tracer 可拒绝）。只开 `AGENT_RUNTIME=langgraph` 时，不建 LangGraph 图的请求（如文档问答）与 native 一样作答；custom-Skill 阶段与 v3 入口仍在各自路径上拒绝。

## 阶段 4 结果：默认切到 langgraph

- **默认值**：`AGENT_RUNTIME` 未设、为空或只有空白时取 `langgraph`；`native`、`langgraph`（不分大小写）照用；其他任何值回落到 `native`，因为拼错的回退指令应当落到经过长期验证的运行时。`AGENT_OUTER_PLAN_RUNTIME` 仍默认 `native`。
- **回退窗口**：原生图调度器 `runExecutionGraph` 不删，作为一个发布周期的整体回退（约束 12），见“回退”。阶段 4 时它还接手 LangGraph 无法按原生声明顺序调度的图（`canScheduleExecutionGraphOnLangGraph`）；这个交回情形已在阶段 5 解决，见“层序调度”。删除它原计划在新默认发布一个周期后单独进行；阶段 6 已提前删除（用户豁免了约束 12 的回退窗口），见“阶段 6 结果”。外层 V1 计划在两种 runtime 下都走原生循环 `runAgentExecutionPlan`（阶段 3 的决定，阶段 5 定为长期）；那是外层计划的生产调度器，不属于原生图调度器，也不在删除之列。
- **写放大已接上**：执行器把 `retainCheckpoints: 2` 交给 saver；custom-Skill DAG 结算保存与 v3 一样在同一个 CAS 里丢弃线程记录。真库 `pg_stat_statements` 重测（PostgreSQL 18，2 节点 guarded custom-Skill `/chat`）：
  - 语句数与阶段 3 相同：native 是 1 insert、9 带事件 CAS、3 追加事件、1 run 读、1 事件表读；langgraph 在此之外多 7 次无事件 CAS、1 次 run 读、1 次事件表读。
  - 完成后的 `result` 从 17,006 字节降到 11,894 字节（native 11,860 字节，多出的是 29 字节的墓碑）。
  - 运行中单次写入的线程记录最大 2,975 字节，`result` 最大 14,639 字节。
- **spike 删除**：`server/test/langgraph-spike/` 和四个 spike 套件已删除。只有 spike 证明过的性质移进了生产套件：
  - LangGraph 1.5.0 的两个 `maxConcurrency` 缺陷、只有 Capability 的 preflight 能停靠或拒绝节点：`langgraph-execution-graph-runtime`。
  - 直接交给 LangGraph 的 `AbortSignal` 会重跑在途节点：`langgraph-checkpointer`。
  - 两租户重叠执行时上下文与线程写入各归各的；被放弃的停靠节点；排队的门控 Capability 在取消后不被预检；暂停后 policy 变化时拒绝执行（`graph_approval_not_required`）：`langgraph-unified-graph`。
  - 有待定审批门时拒绝启动 claim：`agent-execution-graph-checkpoint`。
- **回退路径不失去覆盖**：新套件 `agent-graph-suites-native-rollback` 在 `AGENT_RUNTIME=native` 下原样重跑 9 个图相关套件。预加载钩子会让任何进入 LangGraph 执行器的调用直接失败，同时统计原生调度的图数。两个 PostgreSQL 集成套件的跨进程用例在两种 runtime 下各跑一遍。（阶段 6 随原生调度器一起删除了这个套件和它的预加载，native 一侧改为 golden，见“阶段 6 结果”。）
- **测试环境**：`npm test` 和覆盖率闸门给每个测试子进程去掉 LangSmith 追踪变量（变量列表取自生产守卫），由 `ci-workflow.test.mjs` 钉住。
- **压测脚本**：`--agent-runtime` 默认改为 `langgraph`，与应用一致。（阶段 6 起只接受 `langgraph`，见“阶段 6 结果”的“删了什么”。）
- **代码量**：现在原生 runner 386 行、共享节点模块 1,138 行、`server/rag/langgraph/` 下 19 个文件共 6,463 行（含阶段 1 的适配器）。维护面还没有缩小：要等回退窗口结束、删除原生调度器之后才会体现，届时再按行数和测试数衡量。如果解决交回情形的成本过高，应重新评估是否保留原生调度器作为长期的第二调度器。（交回情形已在阶段 5 解决，见“层序调度”；原生图调度器不留作第二调度器，阶段 6 已删除，见“阶段 6 结果”。）

## 阶段 5 结果：收尾（2026-10-16）

阶段 4 之后按"完成的定义"逐条检查，先做只读调查（性能、交回情形、v3 默认、适配器、发布证据五个方向），再实现能做的部分。

### 外层计划：降到底层 Pregel，压测仍不过，默认保持原生

- **开销从哪来**（微基准，桩阶段，生产包装层）：文档问答的确定性计划有 7 个阶段，StateGraph 版本跑 8 个 superstep。每个阶段被包成节点 `RunnableCallable`、`ChannelWrite` 及其 mapper、控制分支、条件边路径，每个都经 `runWithConfig` 新建一个 LangSmith `RunTree`：每次调用 54 个 `RunTree`、78 次回调配置、约 800 次环境变量读取，约 1.09 ms CPU。建图加编译只有约 37 µs，所以缓存编译结果只省约 3%。`invoke`/`stream`、`durability`、`streamMode`、`recursionLimit` 都在噪声内；`callbacks: []` 反而 +22%。StateGraph 层面能做到的最好结果（缓存 + `Command` 路由 + 直接调用的节点）是 7 阶段约 0.65 ms。
- **改动**（`rag/langgraph/execution-plan-graph.js`，只在 `AGENT_OUTER_PLAN_RUNTIME=langgraph` 时运行）：
  - 改用公开的底层 API `@langchain/langgraph/pregel` 与 `/channels`：每个阶段一个节点，触发 channel → 直接调用阶段的小 `Runnable` → 一个 `ChannelWrite`。写回执并在阶段没有给出响应时触发下一阶段；mapper 返回 `undefined` 即不写，计划就此结束。没有 START superstep 和控制分支。
  - 按计划形状只编译一次（LRU 64 项，键是被调度的阶段 id 序列）。每个请求的状态都放在 `config.configurable` 的一个私有键下，节点闭包里没有请求数据。`langgraph-execution-plan-graph-isolation` 用 1,024 个请求（64 个并发，随机延迟、提前结束、失败、取消）共用一张编译好的图，结果、错误对象和事件流各归各的。
  - 剪枝：`isAgentExecutionPlanStageStaticallyInert`（`agent-execution-plan-runner.js` 导出）为真时不调度该阶段。只对 arxiv_import、workspace_action、research_brief、inventory、document_discovery 五个内置阶段成立，条件是 `selected_skill` 且阶段体用的同一个 `getSelectedSkill` 查不到 Skill；custom_skills、document_rag、web_search 从不剪。`agent-execution-plan-pruning` 用记录型 Proxy 证明这五个阶段在未选中时不碰任何协作者、不发事件、不改状态，并验证剪枝前取消在两种调度器下结果相同。原生循环不变，仍进入每个阶段。
  - 回执检查更严：进入的阶段必须按计划顺序，且要么走到最后一个阶段，要么停在给出响应的那个阶段，否则 `AGENT_LANGGRAPH_PLAN_RECEIPT_MISMATCH`。
  - 审查发现并修复：LangGraph 1.5.0 在节点失败或 drain 后一个微任务就让输出流出错，`ReadableStream` 出错时丢弃消费者还没读的 custom chunk，阶段在抛错前发出的 trace 事件因此会从 SSE 里丢失（StateGraph 版本因调用链更长碰巧没丢）。现在节点要等消费者确认已转发它经 `config.writer` 发出的每个事件后才结算（`createEventRelay`），`langgraph-chat-stream` 与 `langgraph-execution-plan-graph` 各加了先发事件再失败的用例。
- **微基准**（同一方法）：7 阶段 1,086 → 347 µs CPU（并发 32 时 955 → 320）；剪枝后的文档问答形状（document_rag + web_search 两个节点）416 → 143 µs（并发 32 时 392 → 132）；每次调用的 `RunTree` 54 → 2。进程内同一个 `runAgentRag`（桩 RAG）：native 0.69 ms，外层计划在 LangGraph 上 0.97 ms，多 0.28 ms（阶段 3 时多 1.23 ms）；阶段里加 400 个异步等待后差值不变（0.88–0.91 对 1.19 ms）。
- **压测**（pgvector、owner 路径、模型 0 ms、确定性规划器，两边都给两个参数：`--agent-runtime X --outer-plan-runtime X`）：
  - 第一对 `latest-load-test-p5-{native,langgraph}-r3`（native 先跑，每档 3 次）：每请求 CPU 并发 1 时 4.87–5.14 → 6.65–7.24 ms，并发 32 时 4.91–5.51 → 4.38–4.91 ms；并发 32 的 p95 153.7–175 → 137.5–142 ms。
  - 反向一对 `latest-load-test-p5b-{langgraph,native}-r3`（langgraph 先跑）：并发 1 时 5.83–6.31 → 6.63–7.43 ms，并发 32 时 4.76–5.03 → 5.44–5.81 ms；并发 32 的 p95 148–149.6 → 168.8–174.8 ms。
  - 两对在并发 32 上方向相反，同一配置在不同轮次之间就有约 15–20% 的漂移，所以并发 32 的结论不确定。并发 1 两对都是 langgraph 更贵，于是交替跑了四轮（`latest-load-test-p5c-{1..4}-*`，native、langgraph、native、langgraph，各 5 次、每次 256 个请求）。并发 1 的中位数：每请求 CPU 5.68 → 6.68 ms（+17.6%），p95 9.3 → 10.5 ms（+13%），平均延迟 7.8 → 8.6 ms。
  - 按 10% 的硬门判为**不通过**（并发 1）。剩下的开销是 Pregel 每次调用固定要做的事：执行循环、任务 id（uuid5/SHA-1）、checkpoint 对象（uuid6）、配置合并，每个 superstep 约 40 µs、每次调用约 100 µs 起步，属于库内部，不改库削不掉。进程内只多 0.28 ms、压测并发 1 却多约 1 ms，与"请求间有空闲时 CPU 降频、缓存变冷，同样的指令更贵"相符，这一条是推断，没有单独测量。
- **决定**：外层 V1 计划默认继续走原生循环，与阶段 3 的决定一致；新实现替换了 `AGENT_OUTER_PLAN_RUNTIME=langgraph` 后面的 StateGraph 版本，开销约为原来的四分之一，仍不建议开启。`agent-execution-plan-runner.js` 的原生循环因此不能删。
- **最终决定（2026-10-16，用户认可）**：不放宽 10% 的硬门，外层 V1 计划长期保持原生循环。
  - 理由：外层计划不需要持久状态或中断，续跑靠 run 的 step；交给 LangGraph 只增加开销，没有带来能力。
  - "完成的定义"据此修订：`runAgentExecutionPlan`（`agent-execution-plan-runner.js` 的原生循环）是外层计划的生产调度器，不属于"被替代的调度代码"。要删的只剩原生图调度器 `runExecutionGraph`（阶段 6 已删除）。
  - `AGENT_OUTER_PLAN_RUNTIME=langgraph` 与底层 Pregel 实现保留为实验开关，不再计划转正，`test/langgraph-execution-plan-graph*.test.mjs` 继续守住它与原生外层循环的等价（阶段 6 不动这个开关）。
  - 重新评估的条件：升级 `@langchain/langgraph` 或 `@langchain/core` 后，Pregel 每次调用的固定开销（执行循环、任务 id、checkpoint 对象）有实质下降。届时按本节的方法重测：进程内对比，交替四轮、每轮 5 次的并发 1 压测，以及并发 32。每一档都在 10% 以内，才考虑切换默认值。

### 规划器的模型调用经 LangChain ChatModel

- `rag/langgraph/planner-model.js` 的 `completePlannerText`：`AGENT_RUNTIME=langgraph` 时，意图、执行、DAG、v3 统一图、replan 五个规划器的模型调用经 `ArchiveRagChatModel.invoke(prompt, { promptTemplate, responseFormat, temperature })`；`native` 时仍直接调 `completeTextWithMetadata`（阶段 6 删除了 `native`，见“阶段 6 结果”）。适配器按需动态加载（原生进程不加载 `@langchain/*`），每个（capability, routeId）缓存一个实例，调用在空的 LangChain 异步上下文里进行，不建根 `RunTree`。只接受 capability、promptTemplate、responseFormat、routeId、temperature 五个选项，多传就拒绝。
- 各规划器保留自己的 JSON 解析和校验器，不用 `withStructuredOutput`：实测 `parseFirstJsonValue` 在"文字里带 `[...]`/`{...}`、后面跟 fenced JSON"的回复上解析失败，而规划器自己的解析器能解析；它也不接受意图规划器在没有候选时构造的 null schema；replan 根本不发 schema。
- LangSmith 追踪变量为 `"true"` 时，`completePlannerText` 在任何 runtime 下都走直接调用，不进入 LangChain（审查发现：最初实现在这种情况下拒绝调用，让 LLM 规划器在默认 runtime 下退回确定性计划，破坏了"不建图的请求与 native 一致"）。
- 等价证据：`langgraph-planner-model`（五个规划器在两种 runtime 下 `deepStrictEqual` 结果、每次 provider 输入、每条 LLMOps 事件、各类失败的错误对象；langgraph 下确实经过适配器，native 下没有加载）；现有规划器套件在两种 runtime 下各跑一遍；`eval:planner -- --provider mock` 两种 runtime 屏蔽后一致。每次调用多约 13–19 µs CPU（微基准）；压测用确定性规划器，测不到这部分。

### 层序调度：交回情形已解决（2026-10-16）

- **改动**：两种调度器都按校验器的拓扑层序排队，即 `compiled.order`（Kahn 分层，层内按声明顺序），由 `agent-execution-graph-node.js` 的 `orderExecutionGraphNodeStatesByLayer` 统一给出。
  - 原生 `runExecutionGraph` 的扫描从声明顺序改为这个队列。
  - LangGraph 的节点名改用队列位置编号，所以 superstep 内的进入顺序就是队列顺序；跨 superstep 本来就是逐层进入。
  - `canScheduleExecutionGraphOnLangGraph`、`isExecutionGraphDeclaredInLayerOrder` 和执行器里的交回分支已删除，`runExecutionGraphOnLangGraph` 不再引用 `runExecutionGraph`。
  - 结果、node run 和 v1/v2 checkpoint 仍按声明顺序记录，只有排队顺序变了。
- **为什么这就够了**：队列按层序后，原生扫描先碰到后层 node 只有一种情况：前一层某个 node 还没就绪（它的依赖仍在途，而另一个 node 已经结算）。这正是已认可的 superstep 屏障差异 1，取决于谁先完成。旧的确定性差异是：上限或独占 node 压住就绪 node 时，声明顺序会先发射后层 node，与时序无关。这一差异已不存在。
- **原生行为的变化**：只影响不按层声明的图；按层声明的图队列就是声明顺序，行为不变。
  - 上限或独占 node 压住就绪 node 时，先跑前一层的 node。例如 `[summary 依赖 risk, risk, timeline]`、上限 1：以前是 risk → summary → timeline，现在是 risk → timeline → summary。预算只够两次时，以前资助 summary，现在资助 timeline；summary 为 fail_fast 且失败时，以前会中止 timeline，现在 timeline 已经先跑完。
  - 生产中出现的唯一形状是带 Web 的 v3 确定性文档图（`AGENT_UNIFIED_GRAPH_ROLLOUT=guarded`）。它声明为 document、evidence_check、follow_up、follow_up_check、web：web 在第三层，follow_up_check 在第四层，document_rag 与 web 节点独占。follow-up 与 Web 都触发时，以前 follow_up_check 先于 web，现在 web 先于 follow_up_check。用 mock 实测（primary 不受支持、follow-up 未解决），与旧队列相比只有 `agentTrace`、`agentRunSteps`、`agentObservability.runs` 的顺序变了，答案、来源和各 node 状态不变。
  - 生产默认的 custom-Skill DAG（预算 2、四个 custom Skill 都可并行、上限 3）和 `eval:trajectory` 的 17 次执行器调用都不受影响。
- **证据**：
  - `langgraph-execution-graph-runtime` 44/44。新用例覆盖一张 5 节点三层图的全部 120 种声明顺序，乘以两种压住方式（上限 1；全部独占、上限 3）和三种压力（无、预算 3、中间层 fail_fast），共 720 个场景。两种 runtime 用同一个精确的 `assertParity` 比较，没有放宽；LangGraph 线程持有每个 node 的回执。把原生循环临时改回声明顺序时，这个用例和四个旧交回场景都失败。
  - 原来钉住交回的两个用例改为钉住新行为：四个旧交回场景仍用同一个精确 parity，原生 journal 变成层序；另一个用例改为验证旧线程被丢弃后，LangGraph 在新线程上把不按层声明的图跑完。钉住谓词的用例改为钉住共享队列。
  - `agent-execution-graph-runner` 新增一个层序用例，52/52。`langgraph-native-runner-suite` 53/53：原生 runner 套件在 LangGraph 执行器上跑，至少 45 次调度到 LangGraph。
  - `langgraph-unified-graph` 新增上面那张 v3 文档 + Web 图的两 runtime parity，24/24：`/chat` 响应、run 和 v2 checkpoint 屏蔽后一致，Web 运行时线程里已有前两层的回执。
  - `agent-execution-graph-node`、`langgraph-runtime-parity`、`agent-unified-graph-*`（PostgreSQL 集成用例无库时跳过）、`agent-graph-suites-native-rollback` 全部通过。
  - `eval:trajectory` 19/19、`eval:planner -- --provider mock` 7/7、`eval:recovery-observability` 8/8：`AGENT_RUNTIME=native` 与未设置两次运行，屏蔽 UUID、时间戳和时长后逐字节一致，只差报告自己的 runId。
  - `coverage:gate` 通过：3,294 个测试，0 失败，15 个跳过（都是需要 PostgreSQL、只读副本或 Redis 的用例）；五组覆盖率最低线全部通过。
- **删除原生调度器还剩什么**：当时是两件：回退窗口（约束 12），以及 v3 stage 里另外两处直接调用 `runExecutionGraph` 的地方（finalization 回放，不跑 node；step lifecycle 没有 run 目标时走原生）。后一件已在下一节解决。

### v3 stage 不再直接调用原生调度器（2026-10-16）

- **改动**：`agent-unified-graph-stage.js` 在 `AGENT_RUNTIME=langgraph` 下原来还有两处直接调用 `runExecutionGraph`，都已换掉；`runExecutionGraph` 本身保留（约束 12）。
  - **finalization 回放**（启动恢复为一张已完成的图重建 node 收据，交给 `finalizeAgentRun`）：两种 runtime 都改用 `agent-execution-graph-runner.js` 新导出的 `replayExecutionGraphRun`，它不调度。
    - 它用 checkpoint 里已完成的收据和被拒绝的节点建 node 状态，再按校验器层序对每个 pending 节点做与调度器相同的判断（`decideExecutionGraphNode`）。
    - 判为跳过的（`condition_not_met`、`dependency_skipped`）照常经 `recordSkippedSkill` 记录，最后用 `finishExecutionGraphRun` 收尾。
    - 判为要执行或等待的节点，直接抛回放守卫错误（`AGENT_GRAPH_CHECKPOINT_REQUIRES_RECOVERY`），不碰 step、预算、preflight 和 checkpoint 钩子。
  - **step lifecycle 没有 run 目标**（`getAgentRunStepLifecycleTarget` 返回 null）：改为不带 checkpointer 调用 `runExecutionGraphOnLangGraph`，执行器本来就支持这种调用。
    - thread id 是临时派生的，没有人读回。
    - 审批节点不调用 `interrupt()`，而是交回自己的收据，暂停由 stage 的 `pauseForApproval` 持久化，和原生一样。
    - 审批之后的继续是一次新调用，也和原生暂停之后一样。
    - 生产调用方传入的 lifecycle 都带 run 目标，所以这个分支只会出现在注入的 lifecycle 上。
  - 结果：`AGENT_RUNTIME=langgraph` 下，没有任何生产路径再调用 `runExecutionGraph`，custom-Skill stage 本来就不调用。只剩两个 stage 的 `native` 分支（回退开关）在用它。
  - LangSmith 守卫和 LangGraph 执行器的按需加载，现在在 langgraph 下总会执行；以前没有 run 目标时会跳过。
- **为什么结果不变**：
  - **回放**：对一张已完成的图，原生循环也不发射任何节点。按层序，依赖总是先于依赖它的节点判定，所以一遍扫描就能把每个节点定为 reused 或 skipped，第二遍时已没有 pending 节点。`replayExecutionGraphRun` 做的就是这一遍，判断、跳过记录和收尾都是同一套代码。
  - 唯一的不同出现在本来就会失败的路径上：checkpoint 标为 completed，却缺某个必跑节点的收据。两者都以回放守卫失败。区别是原生会先发射这个节点（输入无效时还会写一条失败的 step），新实现在任何钩子之前就拒绝。
  - **没有 run 目标**：用的是有 run 目标时同一个 LangGraph 执行器，已认可的四类 superstep 差异同样适用。不带 checkpointer 只意味着不写 thread、不在 interrupt 处停下。
- **证据**：
  - **`langgraph-unified-graph`** 新增两个用例，共 26/26：
    - **等价扫描**：一张 5 节点 v3 图，120 种声明顺序 × `when` 成立与否 × 有无被拒绝节点，共 480 种已结算形状。`replayExecutionGraphRun` 与按旧 stage 回放方式传参的 `runExecutionGraph` 相比，结果 `deepStrictEqual`，钩子调用记录逐条相同（只有 `recordSkippedSkill`），预算用量相同。
    - **拒绝路径**：另有 480 种缺一个必跑节点收据的形状。两者都拒绝，回放在任何钩子之前就拒绝。
    - **端到端回放**：图完成后、finalization 收据写入前崩溃，再由启动恢复回放。覆盖四个场景：需要重新推导跳过的文档循环、follow-up 已解决的文档循环、已批准的审批门、已拒绝的审批门。两种 runtime 屏蔽后一致；没有任何节点重跑（RAG 调用、Capability 写入、`graph_node` step 都不变），也没有 thread。
    - **与旧实现对照**：临时换回旧 stage 跑同样四个场景，屏蔽后的结果与新实现逐字节相同。
  - **新套件 `langgraph-unified-graph-without-run-target`**，4/4：
    - 在独立进程里，把 stage 对 run 目标的查询重定向为 null（`test/langgraph-support/stage-run-target-switch.mjs`）。
    - 把 stage 对 runner 的导入换成绊线（`stage-native-scheduler-tripwire.mjs`）：按 runtime 计数，langgraph 下一旦调用 `runExecutionGraph` 就抛错。
    - 覆盖四个场景：没有 run 目标时的证据门文档循环、审批暂停加批准、拒绝，以及有和没有 run 目标两种情况下的 finalization 回放。两种 runtime 屏蔽后一致。
    - LangGraph 下，Skill 调用和 Capability 写入都发生在一个临时 thread 里（不是 run 的 thread），run 上没有 thread 记录，langgraph 下的原生调度器调用数为 0。
    - 临时换回旧 stage 时，四个用例全部失败。
  - **`agent-graph-suites-native-rollback`**：守卫把 `replayExecutionGraphRun` 单独计数。guarded 套件原来记为 36 次原生调度，现在是 33 次调度加 3 次回放，下限按此改写，9/9。
  - `agent-unified-graph-*`、`agent-execution-graph-runner` 52/52、`langgraph-native-runner-suite` 53/53、`langgraph-execution-graph-runtime` 44/44 通过。
  - `eval:trajectory` 19/19、`eval:planner -- --provider mock` 7/7、`eval:recovery-observability` 8/8：`AGENT_RUNTIME=native` 与未设置各跑一次，屏蔽 UUID、时间戳和时长后逐字节一致，只差报告自己的 runId。
  - `coverage:gate` 通过：3,300 个测试，0 失败，15 个跳过（都是需要 PostgreSQL、只读副本或 Redis 的用例）；五组覆盖率最低线全部通过。
- **删除原生调度器还剩什么**：代码上已没有阻碍，只剩回退窗口（约束 12）。窗口过后要删的是下面四项（阶段 6 没有等窗口，按用户决定删掉了这四项，见“阶段 6 结果”）：
  - `runExecutionGraph` 的调度循环；
  - 两个 stage 的 `native` 分支；
  - `agent-graph-suites-native-rollback.test.mjs` 及其守卫；
  - 各 parity 套件里的 native 一侧。

  准入（`admitExecutionGraphRun`）、收尾（`finishExecutionGraphRun`）、`replayExecutionGraphRun` 和 node 模块不在删除之列，阶段 6 之后仍然保留（LangGraph 执行器、v3 的 finalization 回放和启动恢复都依赖它们）。

### 没有做的部分与理由

- **其余适配器不接入生产**：
  - `retriever.js` 一次只接一个查询、不共享查询向量，也带不回 `/chat` 和质量门要读的 `retrieval` 摘要；接到生产调用点会改变 `/chat` 契约。
  - `tools.js` 的形状不适合图调度器：没有预算预留、lifecycle step、Skill 观测、preflight 授权和逐节点 scope，每个请求建一次 tool 还要约 283 µs。
  - `embeddings.js` 与 `prompts.js` 很便宜，但它们所在的位置（检索层之下、答案生成器里）没有任何 LangChain 组件会消费它们。
- **工作记忆进图状态、replan 改成条件边：不做。** 工作记忆的主要写入发生在外层计划里，外层计划仍是原生循环；v3 图本来就从持久化的 typed 输出重建工作记忆。replan 上限是 1 次，而且从 v1 图 checkpoint 恢复；改成回环至少给每个 guarded custom-Skill 阶段多一次 LangGraph 调用（1 节点图实测 260–310 µs CPU），没有收益。
- **v3 统一图不设为默认主图**（`AGENT_UNIFIED_GRAPH_ROLLOUT` 仍默认 `off`；阶段 10 按用户决定把 v3 统一图整个删除，见“阶段 10 结果”）：
  - 生产其实有默认的统一图规划适配器（`app-services.js` 的 `createUnifiedGraphPlannerAdapter`，跟随规划器开关），所以改成 `guarded` 会立刻改变行为，不是"没有规划器就什么都不变"。
  - 它覆盖不了全部请求：research brief、没有文档的 discovery 和 Web、没有常设授权的 document_web、未配 `AGENT_UNIFIED_GRAPH_CAPABILITIES` 的 workspace action、已有 run 的重入、规划前就返回的澄清，仍要 V1 外层计划回答。
  - 被接管的请求行为会变（mock 实测）：文档问答拒答时不再提议 Web 审批；custom Skill 请求多一次 `document_rag` 和一次会话记忆写入，证据不通过时 Skill 被跳过；非主节点失败从 200 或可重试的 503 变成 409 `AGENT_UNIFIED_GRAPH_PARTIAL`；`/chat/stream` 不再有 `answer_draft`；trace 改为 `graph_node`。trajectory 与 planner 评测的投影会变，需要按流程给 manifest 升版本。
  - 性能（进程内微基准，内存 run store、mock RAG）：一次文档问答 V1 约 0.8–1.2 ms CPU，v3 native 约 5.8–7.4 ms，v3 在 LangGraph 上约 11–15 ms；带事件的 CAS 写 3 → 10 次，LangGraph 下另加 11 次无事件写。必然违反 10% 的硬门。
  - 真实模型证据不足：v3 规划器在 qwen2.5:7b 上的采纳率是 3/15（2026-09-27，提交 85efbb6a）。
- **原生调度器不删除**（阶段 5 时的结论；阶段 6 按用户决定提前删除，见“阶段 6 结果”）：
  - 约束 12 要求 `AGENT_RUNTIME=native` 在新默认发布后至少保留一个周期；阶段 4 刚切默认。
  - 目标点名的四个文件里，只有 `agent-execution-graph-runner.js` 有可删的调度循环（`runExecutionGraph`）。`agent-execution-graph-checkpoint.js` 和 `agent-unified-graph-run.js` 没有调度代码：前者是 run 的权威图 checkpoint，后者是 v3 的入口与准入流程。`agent-execution-plan-runner.js` 的原生循环是外层计划的生产调度器（见上）。
  - 交回情形：`eval:trajectory` 里实测为 0 次（17 次执行器调用）；生产默认的 custom-Skill DAG 不会出现（预算 2、四个 custom Skill 都可并行、上限 3）；v3 带 Web 的确定性文档图以前每次都会出现（非按层声明，document_rag 与 web 节点独占）。解法是两种 runtime 都按校验器的层序调度（按层声明的图不受影响），已实现，见上面的“层序调度”。v3 stage 里另外两处对它的使用（finalization 回放、step lifecycle 没有 run 目标的分支）也已替换，见“v3 stage 不再直接调用原生调度器”。
- **发布证据**：`release:gate` 要九份报告都来自同一提交、干净工作区、`release` 配置。确定性的几份（rerank-hard-cs、arxiv-real-paper-rerank、trajectory、planner-mock、recovery-observability）可以在本机生成；compare-hard-synthetic（要求 8/8，qwen2.5:7b 上一次 6/8）、planner-real（7/7 固定投影）、runtime-smoke 和 rollout-readiness 需要 GPT 级模型，本机没有 `OPENAI_API_KEY`，只能在 CI 的 `Release Evidence Gate`（2026-11-17 已删除，之后只能本机手动生成）或提供密钥后生成。

### 对照"迁移完成的定义"

| 条目 | 状态 |
| --- | --- |
| `AGENT_RUNTIME=langgraph` 为默认 | 达成（阶段 4） |
| 被替代的调度代码已删除 | 达成（阶段 6）：`runExecutionGraph` 的调度循环、两个 stage 的 `native` 分支和 `AGENT_RUNTIME=native` 已删除。这是用户提前结束约束 12 回退窗口的结果，不是等窗口过去。外层原生循环 `runAgentExecutionPlan` 当时不算被替代的调度代码：按阶段 5 的最终决定，它是外层计划的生产调度器，保留；阶段 7 已删除这个原生循环。checkpoint 模块与 `agent-unified-graph-run.js` 没有调度代码可删 |
| 确定性评测屏蔽后逐字节一致 | 阶段 5 达成：`eval:trajectory`、`eval:planner`、`eval:recovery-observability` 在两种 runtime 下一致，`quality:current` 通过。阶段 6 达成：删除前后三项评测屏蔽后逐字节一致，`quality:current` 的结果见“阶段 6 结果”的证据；阶段 6 起没有 native 可比，图相关套件对照删除前从 native 冻结的 golden |
| `verify:quality` 18/18 | 达成（阶段 3，qwen2.5:7b；文档 RAG 路径与 runtime 无关） |
| 压测退化不超过 10% | 阶段 5 时默认配置达成（外层计划原生）；外层计划放到 LangGraph 上不达成（并发 1 时 CPU +17.6%、p95 +13%），按当时的最终决定门不放宽，外层计划不交给 LangGraph；阶段 7 推翻了这个决定，外层计划只走 LangGraph，门没有重测，见“阶段 7 结果”的“代价” |

## 阶段 6 结果：删除原生图调度器（2026-10-16）

### 决定

- 用户决定提前结束约束 12 的回退窗口，现在就删除原生图调度器。
- 这是对约束 12 后半条的豁免。按约束 12，LangGraph 成为默认后，`AGENT_RUNTIME=native` 要至少保留一个发布周期。分支 `feat/langgraph-runtime` 还没推送、没发布，这个周期还没开始算。
- 删除之后 `AGENT_RUNTIME=native` 不再存在，也没有别的运行时回退开关。要回到原生调度器，只能 revert（见下文"怎样恢复回退"）。
- 不动的部分：
  - 外层计划的原生循环 `runAgentExecutionPlan`。按阶段 5 的最终决定，它是外层计划的生产调度器，长期保留。
  - `AGENT_OUTER_PLAN_RUNTIME` 实验开关和它的底层 Pregel 图。
  - 约束 12 的前半条：V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT=off`。（阶段 8 已删除。）

### 删了什么

- `agent-execution-graph-runner.js`：`runExecutionGraph` 的调度循环，以及只有它用到的导入（`prepareExecutionGraphNodeLaunch`、`executeExecutionGraphNodeLaunch`）。文件从 478 行减到 295 行，文件名不变。
- `agent-custom-skill-stage.js` 和 `agent-unified-graph-stage.js`：
  - 删掉 native 分支、`runtime` 参数，以及导出的 `CUSTOM_SKILL_GRAPH_RUNTIMES` / `UNIFIED_GRAPH_RUNTIMES`。
  - 图一律交给 `runExecutionGraphOnLangGraph`。
  - 执行器仍按需动态导入：在 `agent.js` 之后再加载 LangGraph 实测多 174 ms，api 边缘层和 rollout 为 `off` 的进程不必承担。（阶段 7 之后外层计划也在 LangGraph 上，rollout 为 `off` 的进程同样加载 LangGraph，见阶段 7 的代价。）
  - v3 stage 现在总会检查 lifecycle target 的 runId 等于 `agentRunId`。原来的默认 runtime 下本来就检查。
- `rag/config.js` 的 `getAgentRuntime()`，以及依赖它的所有分支：
  - `agent-run-recovery.js`：线程核对（`verifyLangGraphThread`）总是执行。
  - `agent-unified-graph-run.js`：LangSmith 守卫总是执行。
  - `rag/langgraph/planner-model.js`：五个规划器始终经 `ArchiveRagChatModel`。只有 LangSmith 追踪变量为 `"true"` 时走直接调用，这是阶段 5 已有的路径。第三个参数 `runtime` 删除。
- 压测 `evaluation/run-api-load-bench.mjs`：
  - `--agent-runtime` 只接受 `langgraph`，它不改变任何设置；`--agent-runtime native` 在参数检查时给出压测自己的错误（"--agent-runtime native was removed (ADR 0001 phase 6) ..."），其他值也拒绝。
  - app 子进程本来就丢掉继承来的 `AGENT_*` 变量，现在也不再设 `AGENT_RUNTIME`，所以压测的子进程碰不到 app 的启动拒绝，shell 里的 `AGENT_RUNTIME` 也到不了子进程。
  - 报告照旧记录 `config.agentRuntime`，阶段 6 起总是 `langgraph`，报告里的 `Agent runtime` 一行仍然打印它。
- 测试：
  - `agent-graph-suites-native-rollback.test.mjs`，以及它的预加载 `native-rollback-guard.mjs`、`langgraph-executor-forbidden.mjs`、`native-runner-counter.mjs`。
  - `langgraph-native-runner-suite.test.mjs` 和 `langgraph-runtime-parity/runner-on-langgraph.mjs`。它的职责成了默认：`agent-execution-graph-runner.test.mjs` 直接对 `runExecutionGraphOnLangGraph` 跑。
  - `stage-native-scheduler-tripwire.mjs`，由只统计回放次数的 `stage-replay-counter.mjs` 替代。
  - 各 parity 套件里的 native 一侧。

### 保留什么

- `agent-execution-graph-runner.js` 里的准入 `admitExecutionGraphRun`、收尾 `finishExecutionGraphRun`、不调度的 `replayExecutionGraphRun`。
- node 模块 `agent-execution-graph-node.js`（代码没改；评审之后只把文件头和一处 JSDoc 里指向已删除的 `runExecutionGraph` 的注释改成了现在的调度器和 `admitExecutionGraphRun`，1,171 → 1,175 行）。
- 图 checkpoint、回放安全矩阵、启动恢复、审批表与 policy。
- 外层原生循环 `runAgentExecutionPlan` 和 `AGENT_OUTER_PLAN_RUNTIME`。

### 拒绝已删除的取值（启动时与每个图入口）

- `rag/config.js` 的 `assertAgentRuntimeSupported(env)`，错误码 `AGENT_RUNTIME_REMOVED`。
  - 照常启动：未设置、空串、纯空白、`langgraph`（去首尾空白，大小写不限）。
  - `native`：拒绝，信息是"AGENT_RUNTIME=native was removed (ADR 0001 phase 6) ... Unset AGENT_RUNTIME or set it to langgraph."
  - 其他值（如 `lang-graph`）：同样拒绝，信息里带原值。
- 为什么拒绝而不是忽略：阶段 4 时拼错的值会落到 native。现在没有 native 可落，静默跑 LangGraph 等于忽略运维的意图。
- 检查位置：
  - `server.js`：紧接在 LangSmith 启动守卫之后。
  - `startServiceRole`（`rag/agent-service/role-server.js`）：一开头检查传入的 env，在 topology 校验之前。它覆盖不经过 `server.js` 直接起角色的调用方，例如压测的 split 拓扑。
  - `createAppServices`（`app-services.js`）：第一行就检查，还没读任何 option。所有进程内的 app 都经过它：monolith、agent tier，以及调用 `createApp` 的 eval runner（如 runtime smoke）。压测子进程也经过它，但压测从不把 `AGENT_RUNTIME` 交给子进程，这里不会触发。
  - 每个把图交给 LangGraph 的入口，和 LangSmith 守卫在同一位置：custom-Skill stage（写图 checkpoint 之前）、v3 统一图的三个入口（新请求、审批续跑、启动续跑）和 v3 stage、执行器 `runExecutionGraphOnLangGraph`（准入之前）。这一层覆盖不建 app、直接调用 `runAgentRag` 的 eval runner（`eval:trajectory`、`eval:planner`、`eval:recovery-observability`、`eval:prompt-injection`、`eval:answer-drafts`、`eval:qasper-answers -- --surface agent` 等）：需要调度图的请求以 `AGENT_RUNTIME_REMOVED` 失败，trajectory 报告里是一条 `case_error`，不会被当成 native 的证据。
- 这一层之外不检查的：
  - 不调度图的请求（文档问答、research brief、V1 外层计划本身）。这些请求在 native 和 LangGraph 下本来就走同一份代码，结果不依赖这个变量。
  - 规划器的模型调用（`completePlannerText`）。它总经 ChatModel 适配器，与直接调用的等价由 `langgraph-planner-model` 的 golden 钉住；在这里拒绝只会让 LLM 规划器回落到确定性规划，反而悄悄改变行为。
  - `chat-mcp.js`、`ingest-worker.mjs`、`retrieval-service.mjs`、`model-gateway.mjs`：不跑图。
- `test/agent-runtime-removed.test.mjs`（9 个测试）覆盖 8 种取值：`assertAgentRuntimeSupported` 本身、`startServiceRole` 在 topology 检查前拒绝、真实执行 `node server.js` 时以非 0 退出且 stderr 带 `AGENT_RUNTIME_REMOVED`、`createAppServices` 在读任何 option 之前拒绝、执行器在准入之前拒绝，以及 eval runner 的进程内调用（custom-Skill DAG 与 v3 统一图各一个 trajectory 用例）在 `native` 下得到 `case_error`、未设置时没有。后三个测试在去掉这些检查的副本上都失败。

### 等价保护怎么保住

- 删除之前，先从 native 一侧冻结 golden，放在 `server/test/fixtures/graph-goldens/<套件>/`。第一批 6 个套件共 94 个文件，约 4.7 MB；评审之后又从 HEAD e1385c1c（原生调度器还在）以 `AGENT_RUNTIME=native` 补冻了两个套件的 8 个文件（见下面 `langgraph-routes`、`langgraph-execution-plan-graph`），现在共 8 个套件、102 个文件，约 5.4 MB。补冻的文件在同一提交上连跑两次，逐字节相同。
  - 能存全量的，存屏蔽后的完整 JSON。
  - 扫描太大的，存规范化序列化的 sha256（`digests.json`）。
  - 规范形式保留 `deepStrictEqual` 在纯数据上比较的一切：键排序、数组保序；`undefined`、`-0`、`NaN`、±Infinity、Map、Set、Date 加标签，不丢弃。
- 下列套件里原来比较两种 runtime 的场景，现在只在 LangGraph 上跑一次，对照 golden（`test/langgraph-support/graph-goldens.mjs`）。比较的屏蔽规则与删除前相同，下面单独列出的两处例外除外。第一批 94 个文件的 sha256 在改动前后一致。逐套件：
  - `langgraph-execution-graph-runtime`：`assertParity` 对照 golden；五节点扫描的 720 个场景存摘要，另有 6 份完整 golden。
  - `langgraph-unified-graph`：回放扫描的 480 个原始运行现在由 LangGraph 跑出，对照 native 的 480 条摘要和 8 份完整 golden；回放结果对照 native 调度器重跑已完成图的 golden。
  - `langgraph-unified-graph-without-run-target`：执行器 tap 代替绊线。断言执行器调用次数等于原来原生调度器的调用次数，没有 run 目标时一律不绑定 run；回放计数器断言 finalization 回放时执行器调用 0 次、回放 1 次。
  - `langgraph-runtime-parity`：每个用例只跑一次，对照 `<case id>.json`。
  - `agent-run-chat-statement-count`：native 的语句数存在 golden 里，注释也写了原值；剩 `default` 和 `outerPlan` 两个 pass。
  - `langgraph-planner-model`：每个场景只走 ChatModel 路径一次，对照直接调用路径的 golden（115 条摘要和 4 份完整决策）。另外断言第一次走适配器之前没有任何 `@langchain` 模块被加载。
  - `langgraph-routes`（补冻，5 个文件）：经真实 app 的 v3 批准与拒绝（暂停响应、暂停的 run、决定响应、完成的 run 和 checkpoint）、v3 的 `/chat/stream` 到审批暂停（SSE 字节、帧、run）、后台任务的审批重入（等待中的 task、暂停的 run、完成的 task、完成的 run）、启动恢复（崩溃留下的 run、恢复后的 run、第二个实例的调用）。生产配置（`AGENT_OUTER_PLAN_RUNTIME` 未设置）对照 golden，屏蔽规则就是套件里原来的 `mask` / `maskText`。只读文档问答、它的流和 V1 Capability 审批不建图，从来不依赖 `AGENT_RUNTIME`，没有 golden。
  - `langgraph-execution-plan-graph`（补冻，3 个文件）：custom-Skill 阶段跑 guarded DAG 的三个 trajectory 用例（`skill_chain_contract_review`、`custom_skill_access_scope`、`multi_doc_conflict`）的结果、agent 事件和 run，生产 pass 对照 golden。其余场景不建 custom-Skill DAG 或 v3 图，规划用注入的适配器，与 `AGENT_RUNTIME` 无关。
- 比较方式与删除前不同的两处：
  - `langgraph-unified-graph` 的回放扫描：删除前在同一进程里拿回放结果和原生重跑的结果直接比较，不屏蔽（用的是 `assert.deepEqual`）；现在两边都按套件的 `mask` 屏蔽后存摘要再比较。UUID、时间戳这类进程间不同的值不再参与比较；反过来，规范形式区分类型和 `undefined`，比原来的 `deepEqual` 严格。
  - `langgraph-planner-model`：golden 里把假 OpenAI 服务的临时端口规范成 `http://127.0.0.1:<port>`，并去掉 V8 在新版 Node 上给 `JSON.parse` 错误加的 " (line L column C)" 后缀。删除前两边在同一进程里共享这两个值，不需要规范化。
- superstep 屏障的四类已知差异，改为对 golden 的投影比较。例如要求 skillRuns 两边顺序不同、排序后相同。这类 golden 只经 `readGolden` 读取，没有代码路径能改写。
- 直接调用调度器的套件改指 `runExecutionGraphOnLangGraph`，断言一条没改：`agent-execution-graph-runner`（52 个）、`agent-document-rag-graph-result`、`agent-replanner`。

### UPDATE_GRAPH_GOLDENS 规则

- 不设或为空：只比较。缺失或不同即失败，不写文件。
- `=1`：从被测运行时（LangGraph）写入，只限允许写入的一侧。必须对照调度器 golden 的一侧（例如回放）传 `write: false`，永远不写。
- 写入新的或改变了的 fixture 后，本次测试仍然失败，并给出文件名。要先看 diff，在同一次改动里用注释说明有意的行为变化，再不带变量重跑。所以更新模式只有什么都没变时才通过。
- 其他值（`native`、`true`、`yes`、`" 1"` 等）一律拒绝。
- 只读的 golden（superstep 与已知差异）要有意改变时，只能手工编辑 fixture。
- `test/graph-goldens.test.mjs` 钉住这些规则。
- "在注释里说明行为变化"这一条代码无法强制，只写在报错文案和 helper 的文件头里。

### 失去、且没有替代的覆盖

- 只描述 native 自身的断言：native 不写线程、native 的 fence 报错信息、recovery-claim 与预算已知差异里 native 的字面期望（原值留在注释里）。
- 两个 PostgreSQL 集成套件的 native 跨进程运行：`agent-execution-graph-postgres.integration` 的两个用例、`agent-unified-graph-postgres.integration` 的七个用例，删除前各在 `AGENT_RUNTIME=native` 下再跑一遍、用同样的断言。冻结 golden 需要真库，没有做；现在它们只在 LangGraph 上跑，只受各自的字面断言约束，没有 native 锚点。
- `langgraph-chat-stream` 原来的 `AGENT_RUNTIME=native` pass：它只发文档问题，不建图，那一 pass 跑的就是现在 native pass 的同一份代码，所以没有冻结，也没有实际损失。
- 两类回退场景：LangGraph 暂停后由 native 决定、native 恢复一个伪造的线程。原生路径已不存在，它们没有对象了。
- `getAgentRuntime()` 的开关测试，由 `agent-runtime-removed` 的启动拒绝测试替代。

### 升级时在途的 run

- 阶段 6 之前在 `AGENT_RUNTIME=native` 下暂停或崩溃的 run 只有图 checkpoint，没有 LangGraph 线程。
- LangGraph 的审批续跑和启动恢复对没有线程的 run 本来就走一次新的 invocation（阶段 3）。
- 两个改写过的用例钉住了这一点，都对照同一份 golden：
  - LangGraph 暂停，从 store 删掉线程，再决定。
  - LangGraph 崩溃，删掉线程，再由 LangGraph 恢复；compare 节点在新线程里是 reused。

### 怎样恢复回退

- `git revert` 阶段 6 的提交。没有别的开关能恢复原生调度。
- revert 恢复 `runExecutionGraph`、两个 stage 的 native 分支、`getAgentRuntime()`、回退套件和各 parity 套件的 native 一侧，同时去掉启动拒绝和 golden。
- revert 之后在途 run 怎么处理，见下文"回退"一节里阶段 4、5 的规则。

### 证据

- 删除提交前逐个运行的单文件套件（Node 24.21.0）：`agent-execution-graph-runner` 52/52、`langgraph-execution-graph-runtime` 43/43（原 44 个，删了开关测试）、`langgraph-unified-graph` 25/25（原 26 个，同上）、`langgraph-unified-graph-without-run-target` 4/4、`langgraph-runtime-parity` 6/6（`UPDATE_GRAPH_GOLDENS=1` 下也是 6/6 且没有文件被改写，`=native` 下按预期被拒绝）、`agent-run-chat-statement-count` 10/10、`langgraph-planner-model` 12/12、`agent-runtime-removed` 6/6、`graph-goldens` 5/5。
- 评审修复之后逐个重跑（Node 24.21.0）：`langgraph-routes` 8/8、`langgraph-execution-plan-graph` 26/26（两者对照补冻的 golden）、`agent-runtime-removed` 9/9（新增的三个测试在去掉进程内检查的副本上失败）、`agent-execution-graph-runner` 52/52、`langgraph-execution-graph-runtime` 43/43、`langgraph-unified-graph` 25/25、`langgraph-unified-graph-without-run-target` 4/4、`langgraph-runtime-parity` 6/6、`langgraph-planner-model` 12/12、`langgraph-tools-adapter` 23/23、`graph-goldens` 5/5、`agent-unified-graph-guarded` 21/21、`agent-custom-skill-stage` 23/23。`AGENT_RUNTIME=native` 下 `langgraph-runtime-parity` 现在 5 个用例以 `AGENT_RUNTIME_REMOVED` 失败（剩下的 shadow 用例不调度图）；修复前 6 个全部通过，即悄悄跑了 LangGraph。把 `langgraph-routes` 的启动恢复 golden 删掉一个 `skill_graph_resume_claimed` 事件，比较按预期失败。
- 两个 PostgreSQL 集成套件（`agent-execution-graph-postgres.integration`、`agent-unified-graph-postgres.integration`）现在只在 LangGraph 上跑，没有从 native 冻结的 golden（冻结需要真库），只靠用例自己的行为断言；它们在下面的 `test:pgvector` 里通过。
- 删除之后的整体验证（本机 Node 24.21.0）：
  - `coverage:gate`：3,250 个测试，3,235 通过、15 跳过、0 失败，全局行覆盖 90.46%。删除前是 3,300 个，少掉的主要是删除的 `agent-graph-suites-native-rollback`、`langgraph-native-runner-suite` 和各套件里的开关测试。
  - `eval:trajectory` 19/19、`eval:planner -- --provider mock` 7/7、`eval:recovery-observability` 8/8：删除前（e1385c1c）与删除后各跑一次，屏蔽 UUID、时间戳、时长和 git 状态后逐字节一致。
  - `test:pgvector`（一次性集群，`scripts/run-pgvector-integration.sh`）：101/101。删除前是 111 个，因为跨进程用例原来在两种 runtime 下各跑一遍。
  - `quality:current`：在删除提交 f7535832 上于模拟 CI 的环境里运行（一次性 PostgreSQL、干净工作区、五项确定性评测都由该提交生成），通过，指标 `pass`。
  - CI（Node 22）上的 golden 比较：写这一节时还没跑，golden 在 Node 24 上生成。合并进 main 之后，CI 的 `server-tests`（Node 22）带着这些套件运行并通过（例如 2026-11-13 main 上 b8e4d2ed 和 89a70d0a 的 Quality Gate 运行）。
- 代码量（阶段 4 说过要等删掉原生调度器后再衡量维护面）：`agent-execution-graph-runner.js` 478 → 295 行；生产代码 +397 −533 行，净减 136 行；测试（不含 golden）+4,353 −4,088 行，净增 265 行；golden 共 102 个文件、约 5.3 MB。维护面在生产代码上缩小了，测试一侧因为固定期望而变大。

## 阶段 7 结果：外层计划只走 LangGraph，删除原生循环（2026-11-13）

### 决定

- 用户决定 agent 只保留一种运行方式（原话：“我不希望 agent 有两种运作模式，我只希望用已经迁移了的 langgraph”）。
- 这推翻了阶段 5 的最终决定（“外层计划长期保持原生循环、不放宽压测硬门”，2026-10-16，同一位用户认可）。10% 的门没有重测，也没有通过：这次是知情地接受代价，换取只有一个调度器。
- 删除之后 `AGENT_OUTER_PLAN_RUNTIME=native` 不再存在，也没有别的开关能回到原生循环。要回去只能 revert（见下文“怎样恢复”）。
- 不动的部分：
  - 各阶段的阶段体（`createAgentExecutionPlanStages`）、剪枝规则、底层 Pregel 图本身（阶段 5 的实现，未改一行调度逻辑）。
  - 外层计划的持久性：仍然是 run 的 step 和回放矩阵，外层图不带 checkpointer。
  - V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT=off|shadow`、`AGENT_UNIFIED_GRAPH_ROLLOUT`（v3 默认 `off`）、三个 planner 开关。它们是灰度开关，不是调度器之分。（顺序链和 `off|shadow` 在阶段 8 删除。）

### 代价（接受的）

- 进程内（2026-11-13，删除之前在同一进程里交替 7 轮、每轮 400 次文档问答，Node 24.21.0，内存 run store、桩 ragService）：每次 `runAgentRag` 的 CPU 中位数 0.605 ms（原生循环）对 0.894 ms（LangGraph），多 0.29 ms；墙钟 0.506 对 0.701 ms。与阶段 5 的 0.28 ms 一致。
- 压测没有重跑。阶段 5 的数字仍是唯一的端到端测量：pgvector、模型 0 ms、并发 1，每请求 CPU 中位数 5.68 → 6.68 ms（+17.6%），p95 9.3 → 10.5 ms（+13%）。阶段 7 之前写的压测报告里，`/chat` 的每请求 CPU 比同一提交现在测出来的低约 1 ms。
- 真实模型下一次文档问答约 2.4 s，其中 99.5% 是答案模型（见 `docs/evaluation.md`“默认配置的答案漏斗、延迟和 token”），这 0.3 ms 看不出来。受影响的是 0 ms 假模型下的单进程吞吐上限。
- 回答 agent 请求的进程在第一个请求时加载 `@langchain/*`。2026-11-13 实测（Node 24.21.0，`agent.js` 之后导入图模块，GC 后的 RSS）：一次性约 115 ms，RSS 82 → 143 MB。默认配置下 LLM 规划器本来就在第一个 `/chat` 加载 LangChain core（约 70 ms，RSS 到 122 MB），所以阶段 7 实际多出的是 LangGraph 本身：约 50 ms、约 21 MB；规划器全用确定性实现的部署才承担全部的 115 ms 和约 60 MB。split 部署的 api 边缘层、ingest worker、检索层和模型网关仍然不加载。（阶段 12 起，承载 agent tier 的进程在 listen 之后就在后台加载 LangGraph，后台导入成功之后到达的请求不再付这笔，见阶段 12。）

### 删了什么

- `agent-execution-plan-runner.js`：原生调度循环（`runAgentExecutionPlan` 里的 `for` 循环和阶段边界的 `throwIfRequestCancelled`）、`resolveAgentExecutionPlanRunner`。`runAgentExecutionPlan` 这个名字保留为唯一入口：按需导入图模块，把每个计划交给 `runAgentExecutionPlanOnLangGraph`。472 → 444 行。
- `rag/config.js` 的 `getAgentOuterPlanRuntime()`。
- `routes/chat.js` 的 `/chat/stream` native 分支。路由只剩 `streamAgentRun` 生成器一条路径（`rag/langgraph/agent-stream.js`，本身不依赖 `@langchain/*`，改为静态导入）。
- `agent.js`：调用点直接调 `runAgentExecutionPlan`。
- 压测 `evaluation/run-api-load-bench.mjs`：`--outer-plan-runtime` 只接受 `langgraph`；`native` 在参数检查时给出压测自己的错误，其他值也拒绝。app 子进程不再收到 `AGENT_OUTER_PLAN_RUNTIME`。报告的 `config.outerPlanRuntime` 从此总是 `langgraph`，旧报告照原样渲染。
- 测试里的 native 一趟：四个对拍套件改为只在 LangGraph 上跑一次、对照 golden（见“等价保护怎么保住”）。`service-split.e2e` 不再把 `AGENT_OUTER_PLAN_RUNTIME` 从 shell 透传给各 tier。

### 拒绝已删除的取值

- `assertAgentRuntimeSupported(env)` 现在检查两个变量，各有错误码：`AGENT_RUNTIME`（`AGENT_RUNTIME_REMOVED`，阶段 6，文案未变）和 `AGENT_OUTER_PLAN_RUNTIME`（`AGENT_OUTER_PLAN_RUNTIME_REMOVED`）。
  - 照常启动：未设置、空串、纯空白、`langgraph`（去首尾空白，大小写不限）。
  - `native`：拒绝，“AGENT_OUTER_PLAN_RUNTIME=native was removed (ADR 0001 phase 7): the outer execution plan always runs on LangGraph. Unset AGENT_OUTER_PLAN_RUNTIME or set it to langgraph.”
  - 其他值（如 `pregel`）：同样拒绝，信息里带原值。
- 行为变化：阶段 7 之前，`AGENT_OUTER_PLAN_RUNTIME` 拼错的值静默落到 native。现在没有 native 可落，拼错即拒绝启动。`server/.env` 里如果显式写了 `AGENT_OUTER_PLAN_RUNTIME=native`，要删掉这一行。
- 检查位置：阶段 6 的全部位置（`server.js`、`startServiceRole`、`createAppServices`、custom-Skill stage、v3 的三个入口与 stage、执行器），再加外层计划的入口 `runAgentExecutionPlanOnLangGraph`（在校验计划、建任何阶段之前）。
- 检查范围因此变宽：阶段 6 时“不调度图的请求不检查”，因为它们在两种 runtime 下走同一份代码。现在每个走到外层计划的请求都调度图，所以不建 app、直接调 `runAgentRag` 的 eval runner 在环境里有任一已删除取值时，文档问答也以对应的 `*_REMOVED` 失败（trajectory 报告里是一条 `case_error`）。
- LangSmith：外层计划的入口本来就在建图之前拒绝 LangSmith 追踪变量。阶段 7 之前，普通文档问答走原生循环、不建图，在这种变量下照常回答；现在两条路由的拒绝范围不同：`/chat/stream` 拒绝所有流式请求，检查在 run 创建之前，给出 `error`、`done` 两帧，走不到外层计划的请求（例如规划前就要求澄清的）也一样；`/chat` 拒绝每个走到外层计划的请求，在规划之后把 run 置为 failed，错误码 `LANGSMITH_TRACING_ENABLED`，走不到外层计划的仍然回 200。`server.js` 启动时本来就拒绝这种变量，受影响的只有绕过启动检查的进程内调用方，以及启动后环境被改动的进程。规划器的模型调用在这种变量下仍走直接路径、不拒绝（阶段 5 的理由不变）。
- `test/agent-runtime-removed.test.mjs`（15 个测试，原 9 个）对两个变量各跑一遍：取值、`startServiceRole`、真实执行 `node server.js`、`createAppServices`、执行器；新增外层计划入口在读计划之前拒绝，以及 eval runner 的文档问答、custom-Skill DAG、v3 统一图三类用例在任一变量为 `native` 时得到 `case_error`。

### 等价保护怎么保住

- 办法和阶段 6 相同：先冻结，再删除，两个提交分开。
- 冻结提交 3313b40b：四个对拍套件原来在同一进程里把每个场景跑两趟（原生循环一趟、LangGraph 一趟）并要求屏蔽后逐字节一致。在这个提交上，native 一趟把屏蔽后的结果写成 golden（`UPDATE_GRAPH_GOLDENS=1`，只有 native 一趟允许写），两趟都对照同一份 golden，LangGraph 一趟传 `write: false`。所以每个 fixture 都是原生循环的记录，并且在同一提交上被证明等于 LangGraph 的结果。新增 32 个文件：
  - `langgraph-execution-plan-graph`：24 个。10 个 trajectory 用例（另外 3 个跑 custom-Skill DAG 的用例沿用阶段 6 的 fixture，内容未变）和 14 个直接场景：research brief、弃答后走 Web（有、无常设批准）、依赖故障、阶段边界取消（两种原因）、阶段内取消、阶段内超时、一串事件之后抛错（两种原因）、交错计划（两种原因 × 运行前/文档阶段中）。每份包含响应或错误、流式客户端会收到的 agent 事件、run 的事件/step/结果/错误。
  - `langgraph-chat-stream`：5 个。线上的 SSE 字节、解析出的帧、run：完整支持的答案、含不被支持句子的答案、运行中超时、一串 trace step 之后超时、客户端离开后被取消的 run。
  - `langgraph-routes`：3 个。`POST /chat` 文档问答、`POST /chat/stream` 连同 `GET`/`POST /chat`、V1 Capability 审批（暂停、暂停的 run、批准的响应、完成的 run）。
- 删除提交之后，这些套件每个场景只在 LangGraph 上跑一次，对照 golden，屏蔽规则与删除前相同。fixture 在删除前后逐字节未变。
  - `langgraph-execution-plan-graph`：26/26。另外断言每个该走到外层计划的场景确实把计划交给了图（tap），并且剪枝确实发生。
  - `langgraph-chat-stream`：8/8。另外断言每条流经过 `streamAgentRun`、外层计划被调度一次。
  - `langgraph-routes`：8/8。阶段 6 从原生图调度器冻结的 5 份 golden 是在外层计划走原生循环、流走 native 分支时冻结的，现在外层计划和流都在 LangGraph 上，仍然逐字节一致（包括 v3 流到审批暂停的 SSE 字节）。
  - `agent-run-chat-statement-count`：10/10。原来的 `default`、`outerPlan` 两趟合成一趟；store 调用数和语句数不变（外层图没有 checkpointer）。
  - `langgraph-runtime-parity`（6/6）、`langgraph-unified-graph`（25/25）、`langgraph-unified-graph-without-run-target`（4/4）、`langgraph-planner-model`（12/12）：没有改断言，golden 都是外层计划走原生循环时冻结的，现在照样通过。
- 直接调用原生循环的套件改指同一个名字：`agent-execution-plan-runner`（13 个）断言一条没改，`runAgentExecutionPlan` 现在就是 LangGraph 入口。`agent-execution-plan-pruning`（13 个）里两个“原生对 LangGraph”的测试改为：逐个调用每个阶段体（原生循环做的事）得到的状态，等于图跑出来的状态；取消的错误码、状态码写成字面期望。
- `UPDATE_GRAPH_GOLDENS` 规则不变（阶段 6）：现在只有 LangGraph 一侧，`=1` 从它写入，写了的那次仍然失败。

### 流式实测

- 外层图把阶段里发出的 agent 事件经 `config.writer` 作为 custom chunk 送出，消费循环再交给绑定在 run 外面的 sink。担心的是事件会不会攒到节点结束才到。
- 实测（进程内，`streamAgentRun`，文档阶段的桩先发一个事件、等 300 ms、再发一个、再等 300 ms 后回答）：两个事件到达消费者的时刻比发出晚 0 ms 和 1 ms，没有攒批。answer draft 走的是同一条通道。
- SSE 字节与原生分支一致，由 `langgraph-chat-stream` 和 `langgraph-routes` 的 golden 钉住。

### 失去、且没有替代的覆盖

- 两趟互比变成对照 golden 之后，新增的场景不再有原生一侧可比：以后给外层计划加场景，只能靠字面断言，或者从 LangGraph 写新的 golden。
- 压测里的 native 对照：`--outer-plan-runtime native` 已不可用。要重现阶段 3、5 的对比，只能在删除提交之前的 checkout 上跑。
- LangSmith 变量下“原生分支照常回答文档问答”的两条断言：原生分支不存在了，改为断言去掉变量后同一个 app 照常回答。

### 怎样恢复

- `git revert` 阶段 7 的删除提交。它恢复原生循环、`getAgentOuterPlanRuntime()`、`resolveAgentExecutionPlanRunner`、路由的 native 分支、压测的 `native` 取值和各套件的 native 一趟，并去掉 `AGENT_OUTER_PLAN_RUNTIME` 的启动拒绝。冻结提交可以保留。
- 没有在途数据要处理：外层图不带 checkpointer，不写线程记录，run 的 step 和事件在两种调度下相同。

### 证据

- 改动前基线（b8e4d2ed）：`eval:trajectory` 19/19、`eval:planner -- --provider mock` 7/7、`eval:recovery-observability` 8/8，在原生循环和 `AGENT_OUTER_PLAN_RUNTIME=langgraph` 下各跑一次，屏蔽 UUID、时间戳、时长和 git 状态后逐字节一致。删除之后再跑一次，与基线同样一致。
- 删除之后逐个运行的单文件套件（Node 24.21.0）：`langgraph-execution-plan-graph` 26/26、`langgraph-chat-stream` 8/8、`langgraph-routes` 8/8、`agent-run-chat-statement-count` 10/10、`agent-execution-plan-runner` 13/13、`agent-execution-plan-pruning` 13/13、`langgraph-execution-plan-graph-isolation` 7/7、`agent-runtime-removed` 15/15、`langgraph-runtime-parity` 6/6、`langgraph-planner-model` 12/12、`langgraph-unified-graph` 25/25、`langgraph-unified-graph-without-run-target` 4/4、`langgraph-execution-graph-runtime` 43/43、`agent-cancellation` 20/20、`request-deadline-split` 4/4、`load-test` 63/63、`graph-goldens` 5/5、`chat-input-bounds` 7/7。
- 全量结果（本机 Node 24.21.0，删除之后）：
  - `coverage:gate` 接一次性 PostgreSQL 18 + pgvector（`scripts/run-pgvector-integration.sh` 起的集群，与 CI 的 `server-tests` 同一条命令）：4,585 个测试，4,578 通过、7 跳过、0 失败；全局行覆盖 92.58%，五组覆盖率门和目标都通过。跳过的 7 个需要 Redis、读副本或旧版本 checkout，与改动无关。PostgreSQL 集成套件（`agent-execution-graph-postgres.integration`、`agent-unified-graph-postgres.integration`、`langgraph-checkpointer-postgres.integration` 等）都在其中，没有跳过。
  - 不接数据库再跑一次：4,413 个测试，4,385 通过、28 跳过、0 失败。这种跑法下覆盖率清单会报 `tenant-encryption-maintenance.js` 缺失，因为唯一导入它的集成套件被跳过了；这是本机没有数据库时的既有现象，不是这次改动带来的。
  - `quality:current`：在删除提交 95ce9c2d 上按 CI 的 `quality-gate` 步骤运行（干净的独立 worktree、一次性 PostgreSQL + pgvector、五项确定性评测都由该提交生成），通过，`gate-worktree`、`quality-synthetic`、`feedback`、`trajectory`、`planner-mock`、`recovery`、`quality-baseline`、`quality-metrics` 八项检查全部 `pass`。
  - Node 版本：新增的 32 个 fixture 在 Node 24.21.0 上生成；对照 golden 的五个套件（`langgraph-execution-plan-graph`、`langgraph-chat-stream`、`langgraph-routes`、`agent-run-chat-statement-count`、`langgraph-runtime-parity`，共 58 个测试）在本机的 Node 20.20.2 下同样全部通过，fixture 里没有绝对路径、端口、主机名或 Node 版本相关的报错文本。CI 的 Node 22：推送后，main 上合并提交 89a70d0a 的 Quality Gate 运行（43413082658，2026-11-13）三个任务全部通过，其中 `server-tests` 在 Node 22.23.4 上带着新增的 32 个 fixture 跑完全量测试和覆盖率门：4,585 个测试，4,577 通过、8 跳过、0 失败，全局行覆盖 92.54%。
- 代码量（删除提交相对冻结提交 3313b40b）：生产代码（`server/rag`、`server/routes`）+204 −235 行，净减 31 行，其中大半是注释改写，真正删掉的是原生循环、选择调度器的函数、`getAgentOuterPlanRuntime()` 和路由的 native 分支；测试 +1,186 −1,330 行，净减 144 行（每个场景少了第二趟）。冻结提交另加 32 个 golden 文件，约 1.1 MB，golden 总量约 6.4 MB。这次换来的不是代码量，而是只有一个调度器、一条流式路径、少一个要测两遍的开关。

### 独立复核（2026-11-13）

冻结和删除两个提交（b8e4d2ed..95ce9c2d）交给一个只读的独立复核。结论是没有高、中级缺陷；五条低级意见的处理如下，修正都在删除提交之后的同一分支上。

- LangSmith 的拒绝范围写窄了：`streamAgentRun` 在 run 创建之前检查，所以 `/chat/stream` 拒绝的是所有流式请求，不只是走到外层计划的；`/chat` 对走不到外层计划的请求仍然回答。行为没有改（`server.js` 本来就拒绝带这种变量启动），改的是上面“拒绝已删除的取值”小节和 `AGENTS.md` 里的说法（这部分现在在 `docs/implementation-notes.md`）。
- 测试转换时少了一项比较：两趟对照时，三个 custom-Skill DAG 用例的执行器调用记录（`boundToRun`、`nodeIds`、`reusedNodeIds`）要求两边 `deepStrictEqual`，单趟之后只剩“非空”。现在改成字面量期望。取值在冻结提交 3313b40b 上重新跑过：原生一趟和 LangGraph 一趟记录的都是这组值。
- 七处检查点的注释只提 `AGENT_RUNTIME`，补上 `AGENT_OUTER_PLAN_RUNTIME`。两处“rollout 关着的进程不加载 LangGraph”的注释在阶段 7 之后不成立，改为：按需导入仍然让不跑 guarded 图的进程不加载图执行器和编译器，LangGraph 本身已由外层计划加载。
- `rag/config.js` 把进程内的 0.3 ms 和压测的 5.68 → 6.68 ms 写成了一句因果，现在分开写；`docs/agent-rag.md` 补上压测的数字。
- 没有做的一条：LangGraph 在第一个 agent 请求里加载（run 已创建、截止时间已开始计时），没有在启动后预热。复核用加载钩子测得 `routes/chat.js` 之后导入图模块 141 ms、720 个模块（其中 437 个来自 `@langchain/*`），与上面“代价”里的约 115 ms 是同一量级的两次测量。每个进程只付一次，没有东西因此出错；要消掉它，可以让承载 agent tier 的角色在 listen 之后后台导入 `rag/langgraph/execution-plan-graph.js`。（阶段 12 已做：`warmAgentExecutionPlanRuntime`，见阶段 12。）

复核没能验证的两项：`server/.env` 按规则没有读（里面如果有 `AGENT_OUTER_PLAN_RUNTIME=native` 或拼错的值，`node server.js` 现在拒绝启动）；Node 22 上新 golden 的比较，当时等 CI，推送后已通过（见上面“证据”里的 Node 版本一条）。

修正之后重跑（提交 9b74106c，即修正提交 8f51955f 加一个文档提交，本机 Node 24.21.0）：

- `coverage:gate` 接一次性 PostgreSQL 18 + pgvector：4,585 个测试，4,578 通过、7 跳过、0 失败；全局行覆盖 92.58%，五组覆盖率门和目标都通过。数字与删除提交上的那次相同（修正没有增减测试）。
- `quality:current` 按 CI 的 `quality-gate` 步骤在该提交的干净 worktree 上运行：通过，八项检查全部 `pass`。
- 受修正影响的单文件套件：`agent-runtime-removed` 15/15、`langgraph-execution-plan-graph` 26/26、`langgraph-routes` 8/8、`langgraph-chat-stream` 8/8、`service-split.e2e` 1/1。

## 阶段 8 结果：custom Skill 只走图，删除 V1 顺序链（2026-11-13）

### 决定

- 阶段 7 之后，custom Skill 阶段是 agent 里最后一处不走 LangGraph 的路径：V1 顺序链（一个接一个跑 Skill，把前面的答案拼进下一个 Skill 的问题）。它有两类入口：`AGENT_SKILL_GRAPH_ROLLOUT=off` 或 `shadow`；默认的 `guarded` 下，整张图在任何节点运行之前被拒时回落到它。
- 用户先要方案（原话：“先出方案”），看过调查结果和三个方案后选了方案 A（原话：“按方案 A 做”）：只走图；预算付不起的节点跳过；其他原因被拒时不执行任何 Skill 并逐个记录原因。
- 这结束了约束 12 的前半条（V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT=off` 保留到 LangGraph 成为默认后至少一个发布周期）。`guarded` 从 2026-09-25 起就是默认值，顺序链已经七周不在默认路径上。
- 删除之后没有开关能回到顺序链，要回去只能 revert（见下文“怎样恢复”）。
- 不动的部分：
  - 图怎么规划（模型的提议先校验，不合法就整张换成确定性图）、校验器的其他规则、执行器、图 checkpoint、启动恢复、replan。
  - `/chat` 的响应契约。
  - `AGENT_UNIFIED_GRAPH_ROLLOUT`（v3 统一图，默认 `off`；阶段 10 已删除）和三个 planner 开关。

### 删除之前的调查

回落在默认配置下基本走不到。这是选方案的依据，数字来自 main 上的 e11ced91。

- 规划分两层。模型提议的图不合法时，换成确定性图（把意图选中的 Skill 按顺序连起来）。只有确定性图也不合法，才算整张被拒。原因只有四种：

| 原因 | 顺序链当时做什么 | 默认配置下生产里会不会发生 |
| --- | --- | --- |
| 意图没选任何 custom Skill，模型的提议又不合法 | 空跑，返回空结果 | 会，但链什么都没做 |
| 预算不够付选中的 Skill（`budget_exceeded`） | 按顺序跑付得起的，其余记为因预算跳过 | 调用次数：不会。每个意图最多选 2 个 custom Skill，预算正好 2 次，只能在代码里调低。运行的 token、费用、时间上限用完：少见，此时一个 Skill 都不跑 |
| 选中的 Skill 不在本次请求的授权目录里（`unregistered_capability`） | 照跑 | 不会。`/chat` 进 agent 之前用同一个 `getDocument` 查询核实过每个文档，四个 custom Skill 都声明了类型契约 |
| 超过图的规模上限（深度 5、节点 12） | 照跑 | 不会，最多 2 个节点 |

- 实测：在临时 worktree 里给这个阶段加记录点，跑全量测试和三个确定性 agent 评测，阶段共被进入 188 次。
  - 133 次走图；27 次是显式的 `off`；12 次是 `shadow`；1 次检查点重放；1 次无 Skill 空跑。
  - 14 次是被拒后回落，全部在测试里：1 个专门测预算回落，1 个是空跑，12 个是因为测试用的假 RAG 服务没有 `getDocument`，授权目录为空。
  - 三个评测里被拒回落 0 次。

### 被拒之后怎么办

- **预算付不起全部选中的 Skill。** 确定性图在规划时不再按调用预算整张拒绝（`createAgentExecutionGraphResult` 里校验确定性图时不传 `budgetRemaining`，一行）。图照常执行，执行器本来就在每个节点启动时预留预算，付不起的节点记为跳过。顺序链当年是按 Skill 逐个扣预算，效果相同。模型提议的图仍然按预算整张校验：它自己决定了要规划什么，只执行预算碰巧够得着的那一部分不是它的提议。
- **其他原因被拒。** 不执行任何 Skill。每个选中的 Skill 得到一条失败结果，写明校验器给的原因（错误码 `AGENT_SKILL_GRAPH_REJECTED`）；trace 里有一条 `skill_graph_rejected` 步骤说明这个阶段为什么什么都没做（run 里存成一条 `decision` 类、`skipped` 的步骤）；请求继续往下走。
- **没有 Skill 产出时请求怎么回答。** 选中两个 Skill 的请求（`skill_chain`）走最终核查，以“证据不足”弃答。只选中一个 Skill 的请求不走最终核查，回答是固定的一句 “The custom skill could not complete the request.”，`ragAnswer` 为空。这两种回答都是原有的，不是这次新加的。
- **没选 Skill、提议又不可用。** 返回空结果，和以前一样；永远不会把整个授权目录都跑一遍作为替代。
- 图事件里的 `mode` 仍然写 `guarded`，`fallback` 仍然存在、从此总是 `null`：已存的 run、回放守卫和报告都读这两个字段。

### 用户看到的差别

冻结提交 2c1c6c06 把顺序链在这些情形下的回答逐字写进了 `test/agent-custom-skill-budget.test.mjs`（合同审查请求，选中“总结合同”和“风险审查”两个 Skill，默认注册表和规划器）。删除提交改的就是这些期望：

| 情形 | 答案 | 记录 |
| --- | --- | --- |
| 默认预算（2 次） | 不变。冻结提交上链和图的响应逐字段相同 | 不变 |
| 预算 1 次 | 不变：第一个 Skill 的答案、1 条引用、同样的 trace 步骤类型 | 被跳过的 Skill 没有结果，不再出现在 `agentSkills` 里（链把它列为 failed）；预算提示多了“needed 1”；图事件从“被拒、回落 v1”变成“已执行、partial” |
| 预算 0 次 | 不变：“证据不足”的弃答 | 预算提示从 2 条变 1 条（第二个节点是因为它依赖的节点没跑而跳过，没有单独提示）；`agentSkills` 为空 |
| 阶段无法核实文档（假 RAG 服务没有 `getDocument`） | **变了**：从链跑出的两段答案变成弃答 | 两个 Skill 列为 failed，trace 多一条 `skill_graph_rejected`，没有 `custom_skill` 步骤 |
| 第一个 Skill 失败 | 默认路径不变：第二个 Skill 不运行，弃答。只有 `off` 下的链不同：它照样跑第二个 Skill 并用它的结果回答 | 不变（第二个节点 `skipped: dependency_failed`）；2026-11-16 起照样运行（第一个 Skill 因依赖故障失败等情形除外），见阶段 12 的方案 B |

- “无法核实文档”一行在 `/chat` 上走不到（见上表）。受影响的是直接调用 `runAgentRag`、又不提供文档查询的调用方，仓库里只有测试。
- “第一个 Skill 失败”一行是独立复核指出的（冻结提交没有钉住它，删除之后才补进测试）。确定性图里后一个节点绑定前一个节点的结果，所以依赖它；执行器对依赖失败或被跳过的节点一律跳过，不管 `failurePolicy`。链没有这种依赖，前一个失败后照样用原问题跑后一个。图成为默认（2026-09-25）之后默认路径一直是前一种表现，这次没有改它；改掉的是“设成 `off` 就能得到后一种”这条路。在删除之前的提交 e11ced91 上实测：`off` 下链调用了两次 Skill、以第二个 Skill 的结果回答；默认配置下图调用一次、弃答。（2026-11-16 用户选了方案 B，默认路径恢复了链的这一表现，前一个 Skill 因依赖故障失败等情形除外，见阶段 12。）
- 同一组请求在只选中一个 Skill 时的结果也钉在同一个测试文件里：预算 0 次时回答不变（固定的那一句），记录的差别和两个 Skill 时相同；无法核实文档时回答从链跑出的结果变成固定的那一句。
- 运行上限（token、费用、时间）用完的情形，删除之前的表现随时机在两种形态之间变化：规划时已经用完，是“被拒、回落、每个 Skill 一条提示”；规划之后才用完，是“图执行、节点在启动时跳过”。现在只剩后一种。

### 拒绝已删除的取值

- `assertAgentRuntimeSupported(env)` 现在检查三个变量，各有错误码。新增的是 `AGENT_SKILL_GRAPH_ROLLOUT`（`AGENT_SKILL_GRAPH_ROLLOUT_REMOVED`）。
  - 照常启动：未设置、空串、纯空白、`guarded`（去首尾空白，大小写不限）。
  - `off`、`shadow`：拒绝，“AGENT_SKILL_GRAPH_ROLLOUT=off was removed (ADR 0001 phase 8): custom Skills always run as a typed graph on LangGraph. Unset AGENT_SKILL_GRAPH_ROLLOUT or set it to guarded.”
  - 其他值（如 `gaurded`）：同样拒绝，信息里带原值。
- 行为变化：阶段 8 之前，这个变量拼错的值静默落到 `off`，也就是顺序链。现在拼错即拒绝启动。`server/.env` 里如果显式写了 `off`、`shadow` 或拼错的值，要先改掉。
- 检查位置和阶段 7 相同（`server.js`、`startServiceRole`、`createAppServices`、外层计划入口、custom-Skill stage、v3 的入口与 stage、执行器），所以不建 app、直接调 `runAgentRag` 的 eval runner 在环境里有这种取值时也以 `case_error` 失败。
- `rag/config.js` 的 `getAgentSkillGraphRollout()` 已删除。两个 workflow（`release-evidence.yml`、`planner-real-gate.yml`）和几个评测脚本仍然设置 `AGENT_SKILL_GRAPH_ROLLOUT=guarded`，这是唯一还接受的取值，没有改。（这两个 workflow 2026-11-17 已删除；评测脚本和测试里的这些设置 2026-11-20 删除，环境里是已删除的取值时它们曾让那几次运行照常跑。）
- `evaluation/rollout-readiness-report.js` 的 “custom Skill DAG 处于 guarded” 一项保留，改为直接读这个变量：环境里是别的值时进程根本起不来，这样的环境生成的报告不应该显示就绪。
- `test/agent-runtime-removed.test.mjs`（19 个测试，原 15 个）对三个变量各跑一遍。

### 删了什么

- `rag/agent-custom-skill-runner.js`（`runCustomSkills`，173 行）和 `rag/agent-planner.js` 的 `buildChainedSkillQuestion`。
- `rag/agent-custom-skill-stage.js`：`off`、`shadow` 两条路径、`runV1`、被拒后的回落、`mode` 参数和 `CUSTOM_SKILL_STAGE_MODES`。601 → 587 行（少掉的代码被新的“未执行”记录和注释抵掉大半）。
- `rag/agent.js`、`rag/agent-execution-plan-runner.js`：`skillGraphMode` 的传递。授权目录不再因为 `off` 而置空。
- `rag/config.js`：`getAgentSkillGraphRollout()`。
- 评测：trajectory 的 `custom_skill_retry`、`skill_graph_shadow_comparison` 两个场景和空出来的 `retry` 分类；`unified_graph_evidence_gated_skill_hand_off` 里 V1 对照的 `off` 那一半。
- 测试：阶段测试里只测 `off`、`shadow` 的 8 个测试（另有 4 个改写成现在的行为，新增 9 个，套件从 23 个变成 24 个），`runCustomSkills` 的 1 个测试，`config.test.mjs` 里两个取值测试；两个 golden 文件（`custom_skill_retry.json`、`skill_graph_shadow_comparison.json`）。

### 保留什么

- 确定性图 `createDeterministicExecutionGraph`：它规划的就是顺序链当年跑的那些 Skill、同样的顺序，现在是唯一的回落。它和链不等价：有节点没跑成时，后面依赖它的节点也不跑（见“用户看到的差别”和“失去”）。
- 单步重试和启动恢复里处理 `custom_skill` 步骤的处理器（`agent-run-step-handlers/custom-research-steps.js`）。新的 run 不再产生这种不带 `nodeId` 的步骤，处理器只对阶段 8 之前存下来的 run 有用。要不要删，没有在这一阶段决定（**阶段 9 删除了，下面三条随之解决，见“阶段 9 结果”**）。留着它意味着三件事：
  - 它是剩下的唯一一条不经 LangGraph、也不经授权目录执行 custom Skill 的路径，只有旧 run 走得到。
  - 回放矩阵仍然把 `custom_skill` 标成可以自动重放、可以重试，所以恢复接口和界面对图 run 里失败的 Skill 节点仍然给出“重试失败步骤”，点了一定是 409。图成为默认之后就是这样，这次没有改。
  - `eval:recovery-observability` 和发布门里“步骤级自动重放”“手动 resume”两项信号，用的是手写的、不带 `nodeId` 的 `custom_skill` 步骤。现在的代码不再产生这种步骤，这两项信号证明的只是旧 run 还能恢复。
- 合成和响应构建里按 `customSkillGraphExecuted` 分的两条分支。图没执行的那一支现在只在“被拒、没有 Skill 运行”和“根本没有 custom Skill”时走到。
- 场景 id、标签和描述里的 “guarded” 字样（如 `skill_graph_guarded_execution`）：`guarded` 是唯一还接受的取值，也是每个图事件记录的 mode，阶段 6 冻结的 golden 里也是这些字样。

### 评测套件的改动

本 ADR 的“明确不做”里有一条：不改任何评测语料、基线、阈值来让迁移“通过”。这一阶段删了两个 trajectory 场景，原因和范围如下，不属于放宽门槛。

- `custom_skill_retry`：把开关设成 `off`，让顺序链的一个步骤失败，再从 run 里单独重试它。顺序链删除后这个场景跑不起来；图运行的步骤拒绝单独重试（`AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`，409），这一点由 `agent-run-step-executor`、`agent-execution-graph-checkpoint` 的单元测试钉住，失败节点的记录由 `agent-primary-run-persistence` 钉住。
- `skill_graph_shadow_comparison`：`shadow` 模式本身不存在了。
- 数量：19 个场景、84 项检查变成 17 个、76 项（减去的是这两个场景的 4 + 4 项）。其余 17 个场景的检查项一条没动；`quality-current-suite-manifest.js` 里只删了这两个场景的条目，并把统一图场景的 V1 对照从 4 次改成 2 次。阈值没有改。
- 没有新增场景来替代它们。

### 失去、且没有替代的能力和覆盖

- **手动重试某个失败的 custom Skill 步骤。** 只有顺序链的步骤支持。默认走图是 2026-09-25 起的事，所以默认配置下这个能力已经七周不可用；现在彻底没有。图里的替代是有限 replan，只在模型规划器是主规划器时存在；确定性规划器下，失败的节点留下 partial 的图，没有重试。
- **`shadow` 对照**：让顺序链回答、同时旁路规划一张图来比较。规划器自己的 shadow（`AGENT_PLANNER_ROLLOUT=shadow`，确定性图为主、模型在旁边规划）不受影响。
- **链和 DAG 的并排对照**：统一图场景里 V1 外层计划原来在两种 custom Skill 执行方式下各跑一遍，数字相同；现在只有 DAG 一种。
- **没有类型契约的 custom Skill**：以前靠顺序链照跑，现在不会运行，trace 里写 `no legal execution graph (unregistered_capability)`。注册时不拒绝这样的 Skill，是运行时才报。仓库里的四个 custom Skill 都有契约。
- **前一个 Skill 失败后照样跑后一个**：只有链这样做。图里后一个节点依赖前一个，前一个失败它就被跳过。默认路径七周以来一直是图的表现；能用 `off` 换回链的表现，这一点现在没有了。（2026-11-16 起图也这样做，前一个 Skill 因依赖故障失败等情形除外：方案 B，见阶段 12 的“用户决定”。）

### 升级时已存的 run

- 顺序链留下的 run（`off`、`shadow` 或回落时创建的）：它们的 `custom_skill` 步骤没有 `nodeId`，没有图 checkpoint。启动恢复和单步重试仍然用保留下来的处理器处理它们，行为不变。（阶段 9 起不再如此：处理器删除，这些步骤转人工或不可重试。）
- 历史事件里的 `fallback: "v1"` 和 `mode: "shadow"`：报告照旧读取和统计；回放守卫只认 `mode: "guarded"`、`fallback: null`、`executed: true` 的事件，和以前一样。
- 图运行的 run：没有变化。
- 一种没有验证的情形：顺序链创建、停在审批门上的 run，升级之后再被批准并重新进入。重新进入时 custom Skill 阶段会按图重新规划，而确定性图的节点 step id（`custom_skill:<skillId>`）和链当年写下的 step id 相同；按代码读下来，节点启动会因为同名 step 已经存在而以 `AGENT_GRAPH_EXECUTION_FENCED` 失败，请求报错、run 留在原状态，需要重新发起请求。这条路径没有端到端跑过。只有升级那一刻恰好有这样的 run（环境里设过 `off` 或 `shadow`）才会遇到。

### 怎样恢复

- `git revert` 删除提交 3b3a8719。它恢复 `runCustomSkills`、`buildChainedSkillQuestion`、阶段的 `off`、`shadow` 和回落、`getAgentSkillGraphRollout()`、两个 trajectory 场景和它们的 golden，并去掉 `AGENT_SKILL_GRAPH_ROLLOUT` 的启动拒绝。冻结提交可以保留。
- 没有数据要处理：图 checkpoint 的格式没有变。

### 证据

（以下是复核之前、在 9c3c3de8 上的结果。复核修正之后重跑的结果在“独立复核”小节末尾。）

- 提交：冻结 2c1c6c06，删除 3b3a8719，清单版本 9c3c3de8（`quality-current-suite-manifest.js` 1.15.0 → 1.16.0；删场景时就该一起升，补在了后一个提交里）。下面的结果都在 9c3c3de8 上，本机 Node 24.21.0。
- 三个确定性 agent 评测，改动前（e11ced91）和改动后各在一个干净的 worktree 里跑一次，屏蔽 UUID、时间戳、时长和 git 状态后比较：
  - `eval:planner -- --provider mock`（7/7）、`eval:recovery-observability`（8/8）：逐字节一致。
  - `eval:trajectory`：19/19（84 项检查）变成 17/17（76 项）。除了删掉的两个场景，17 个共有场景里 16 个逐字节一致；`unified_graph_evidence_gated_skill_hand_off` 只在 V1 对照处不同（4 次变 2 次，去掉 `skillGraphRollout` 字段，对应检查项的标签改了）。
- 全量结果：
  - `coverage:gate` 接一次性 PostgreSQL 18 + pgvector（与 CI 的 `server-tests` 同一条命令，干净 worktree）：4,595 个测试，4,588 通过、7 跳过、0 失败；全局行覆盖 92.54%（阶段 7 是 92.58%），五组覆盖率门和目标都通过。`agent-custom-skill-stage.js` 行覆盖 100%。跳过的 7 个需要 Redis、读副本或旧版本 checkout，与改动无关。
  - 不接数据库（3b3a8719 的内容）：4,423 个测试，4,395 通过、28 跳过、0 失败。
  - `quality:current` 按 CI 的 `quality-gate` 步骤运行（干净 worktree、一次性 PostgreSQL + pgvector、五项确定性评测都由该提交生成）：通过，`gate-worktree`、`quality-synthetic`、`feedback`、`trajectory`、`planner-mock`、`recovery`、`quality-baseline`、`quality-metrics` 八项检查全部 `pass`。
- 单文件套件：`agent-custom-skill-stage` 24/24、`agent-custom-skill-budget` 5/5、`agent-dag-planner-adapter` 40/40、`agent-runtime-removed` 19/19（其中一条真实执行 `node server.js`，在三个变量的已删除取值下都以非零退出）、`agent-execution-plan-runner` 13/13、`langgraph-runtime-parity` 5/5（原 6，少了 shadow 场景）、`langgraph-execution-plan-graph` 25/25（原 26，少了 `custom_skill_retry`）、`langgraph-unified-graph` 25/25。
- golden：删除 2 个文件；改写 1 个（`langgraph-unified-graph/trajectory-unified-graph-evidence-gated-skill-hand-off.json`，只有 V1 对照的 4 → 2 次和检查项标签，原因写在 `test/langgraph-unified-graph.test.mjs` 的注释里）；其余阶段 6、7 冻结的 fixture 逐字节未变。
- 代码量（3b3a8719 相对冻结提交）：`server/rag` +217 −404 行；`server/evaluation` +70 −497 行；测试（不含 fixture）+878 −582 行，fixture −1,956 行。冻结提交另加 386 行测试。
- CI 的 Node 22：写这一节时还没跑（本机只有 Node 20 和 24）。合并进 main 之后，合并提交 7fbf8974 的 Quality Gate 运行（43517749419，2026-11-13）三个任务全部通过，其中 `server-tests` 在 Node 22.23.4 上跑完全量测试和覆盖率门：4,598 个测试，4,590 通过、8 跳过、0 失败，全局行覆盖 92.53%。
- 没有验证的：
  - 真实模型下的答案质量。顺序链和图告诉第二个 Skill 上游结果的方式不同，但默认路径七周以来就是图，这不是新变化。
  - 真实流量。这里没有线上数据，“默认配置下生产里走不到”是从代码和默认配置推出来的，加上上面的记录点统计。
  - `server/.env` 按规则没有读。里面如果有 `AGENT_SKILL_GRAPH_ROLLOUT=off`、`shadow` 或拼错的值，`node server.js` 现在拒绝启动。

### 独立复核（2026-11-13）

冻结、删除、清单版本三个提交（e11ced91..9c3c3de8）和当时的文档交给一个只读的独立复核（不运行测试和评测）。结论是没有高、中级缺陷，默认配置下经 `/chat` 的请求没有哪一种比改动前更差；七条低级意见处理如下。

- **确定性图不是“链的图版本”**（处理了说法，没有改行为）。第一个 Skill 失败时，图跳过依赖它的第二个节点，链会照样跑第二个。这不是这次改出来的（默认路径一直如此），但代码注释和本节原来写的是“它就是顺序链的图版本”“`continue` 就是链的做法”，说过头了。现在注释和文档都写明差别，“失去”里加了一条，`agent-custom-skill-budget` 加了一个测试把它钉住，并在 e11ced91 上实测了链当时的表现。（2026-11-16 起这一差别没有了，第一个 Skill 因依赖故障失败等情形除外：方案 B，见阶段 12。）
- **预算跳过的确定性图会走进 replan 循环**（没有改，记录在案）。模型规划器开着、调用预算又被调低时，图在规划时不再被拒，于是执行之后会问一次 replanner，再因为预算不够而放弃，白花一次模型调用；选中三个以上 Skill、预算只够一个时，一个只去掉未执行节点的补丁还可能被接受，图事件就以 `completed` 结束、被跳过的 Skill 从 `graph.nodeIds` 里消失。默认配置走不到（每个意图最多两个 Skill、预算两次；运行上限用完时所有预算键归零，不会调用 replanner）。replanner 判断“还有没有预算”时看的是所有预算键而不是这张图用的那几个，这是原有的宽松，正常路径上也会白问一次。
- **恢复接口和界面仍然给图 run 里失败的 Skill 节点提供“重试失败步骤”，而它一定返回 409**（没有改，写进了“保留什么”）。
- **恢复评测和发布门里的步骤级信号只对旧 run 有意义**（没有改，写进了“保留什么”）。
- **`docs/agent-rag.md` 把“默认配置下基本走不到”说成了表里的后两行**，其实是前两行；第三行（没选 Skill、提议不可用）在模型规划器下会发生。已改。
- **遗留**：七处检查点的注释只提两个已删除的开关，补上第三个；`authorized-catalog.js` 说目录是“custom Skill 运行的唯一途径”，改成“请求运行 custom Skill 的唯一途径”，并写明旧 run 的单步处理器是例外；一个评测脚本和两个测试文件还在给阶段传已经不存在的 `mode: "guarded"`，删掉。前端 trace 详情里的 “Chain mode” 一行没有动：它只在旧 trace 带这个字段时显示。
- **测试缺口**：`skill_graph_rejected` 归为 `decision` 没有测试钉住，现在钉在 `agent-custom-skill-budget` 里；预算跳过的测试原来只从预算提示推断跳过原因，现在直接断言节点的 `reason`（`budget_exhausted`、`dependency_skipped`）；只选中一个 Skill 的请求走另一条收尾分支（固定的一句而不是弃答），原来没有覆盖，加了两个测试，本节“弃答”的说法也限定到了两个 Skill 的请求；阶段测试里“在加载执行器之前拒绝”的说法在那个测试里观察不到，改成它实际断言的内容（不读写 checkpoint、不规划、不执行）。没有做的一条：图被整张拒绝现在意味着“选中的 Skill 没有运行”，报告里没有单独的计数，只能从“规划数减执行数”看出来。（阶段 12 加了这个计数：`recovery.skillGraphRejectedCount`。）

复核没能验证的：需要执行才能确认的部分（它只读代码，加上四个纯函数的探针）；`server/.env`；上面“升级时已存的 run”里那条重新进入的路径。

另外在核对预算规则时发现一处与这次改动无关的旧问题，没有改：`AGENT_PLANNER_ROLLOUT=deterministic` 或 `shadow` 时，custom Skill 图的规划记录总是写成“fallback”，原因是 “DAG planner response must contain a non-empty nodes array.”。包了一层灰度信息的确定性规划器被当成主规划器，拿到的是脱敏后的上下文，里面没有选中的 Skill，先产出一张空图，再回落到真正的确定性图。执行结果是对的，记录不对。e11ced91 上同样如此。（阶段 12 已修：按 `createExecutionGraph` 认出包装过的确定性规划器，记录写 `selected`。）

修正之后重跑（复核修正提交，本机 Node 24.21.0）：

- `coverage:gate` 接一次性 PostgreSQL 18 + pgvector（341ad5f3 的干净 worktree）：4,598 个测试，4,591 通过、7 跳过、0 失败；全局行覆盖 92.55%，五组覆盖率门和目标都通过。比复核之前多 3 个测试（`agent-custom-skill-budget` 从 5 个变成 8 个）。PostgreSQL 集成套件（其中 `agent-execution-graph-postgres.integration` 去掉了两处无效参数）都在里面，没有跳过。
- `quality:current` 按 CI 的 `quality-gate` 步骤在该提交的干净 worktree 上运行：通过，八项检查全部 `pass`。
- 三个确定性 agent 评测与 e11ced91 的比较：和复核之前相同（planner-mock、recovery-observability 逐字节一致；trajectory 17 个共有场景里 16 个一致，另一个只差 V1 对照）。
- 受修正影响的单文件套件：`agent-custom-skill-budget` 8/8、`agent-custom-skill-stage` 24/24、`agent-execution-graph-checkpoint` 32/32。
- 不接数据库的全量：4,426 个测试，4,398 通过、28 跳过、0 失败。

## 阶段 9 结果：custom Skill 步骤不再单独重放（2026-11-13）

### 决定

阶段 8 把“只有旧 run 才走得到的重试和恢复代码”留了下来，并问了用户要不要删。用户的回答是“接着清理”。这一阶段删掉它们，规则变成四条：

1. custom Skill 只作为图节点运行。`custom_skill` 步骤不能单独重试，启动时也不单独重放。
2. 启动恢复在 `auto` 模式下自己只做一件事：续跑中断的图（要先领到 claim）。其余中断的 run 交给人。和以前一样照旧跳过、不改状态的有三种：已经标过人工恢复的 run、已被别的 worker 领取的图、停在审批门上的 v3 图。（阶段 10 删掉 v3 统一图之后，第三种改为交给人，见“阶段 10 结果”的“行为的变化”。加了执行租约之后，前两种也不再一律跳过：标过人工、之后被批准或重试又中断的 run，租约过期后由下一次扫描再次交给人；带租约 epoch 的领取，在原执行者的租约过期后可以由下一次扫描替换。见 [agent-leases.md](../agent-leases.md)。）
3. 人在恢复面板上能做的只有两件事：重试失败步骤（`retry_failed_step`）和取消（`cancel`）。`resume_from_step` 不再是一个动作。
4. 重试按钮只在回放矩阵允许这类步骤重试时才给出，恢复面板和聊天答案里的 “Failed steps” 都一样。矩阵必须和步骤处理器一致：处理器一律拒绝的类型，矩阵不能列重试。

### 为什么这些代码只有旧 run 走得到

- 独立处理器只接不带 `nodeId` 的 `custom_skill` 步骤：带 `nodeId` 的会先被回放守卫拒绝（`AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`）。图节点写步骤时一定带 `nodeId`（`agent-execution-graph-node.js` 的 `persistedInput`），所以不带的只有已删除的顺序链写得出来。
- 回放矩阵里“可自动重放”的步骤类型只有 `custom_skill` 一个。启动恢复的单步重放分支和恢复面板的 `resume_from_step` 都只在矩阵允许时才调用 `resumeStep`，所以它们的入口也只有旧链的步骤。
- `resumeStep` 自己不看类型：它能恢复任何有处理器的步骤（原来有一条测试用它恢复一个 pending 的 `document_rag` 步骤）。但除了上面两处，没有别的调用方，路由上也没有。

这是从代码读出来的，没有线上数据。

### 行为的变化

冻结提交 7a2e3d99 用真实的 run store、step executor、启动恢复和恢复动作服务，把下面每种情形当时的行为写成字面期望（`server/test/agent-skill-step-replay.test.mjs`，10 个测试）；删除提交 be353b62 对这个文件的改动就是下表“现在”一列。“旧链形状的步骤”指不带 `nodeId`、run 上没有图 checkpoint 的 `custom_skill` 步骤。

| 情形 | 之前 | 现在 |
| --- | --- | --- |
| 启动恢复（auto），旧链形状的步骤中断 | 单独重跑这个 Skill，run 以它一个的答案完成 | 交给人：`waiting_for_user`，原因 `graph_node_step`，步骤原样不动，只能取消 |
| 启动恢复（auto），图节点的步骤中断、run 上没有 checkpoint | 每次启动都尝试单独重放，被守卫拒绝，记一条 `auto_recovery_failed`；run 一直是 `running`，不进恢复列表 | 第一次启动交给人，之后的启动不再动它 |
| 恢复面板，等待人工的 run 里有旧链形状的 paused 步骤 | 给出 “Resume step”，点了就单独跑这个 Skill | 只有 “Cancel”；`resume_from_step` 返回 400 |
| 恢复面板，失败的旧链形状的步骤 | 给出 “Retry failed step”，点了就单独跑这个 Skill | 不给，run 不进恢复列表；重试路由返回 409 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY` |
| 恢复面板，失败的图节点步骤 | 给出 “Retry failed step”，点了一定是 409 | 不给 |
| 失败的 `document_rag` 步骤 | 可以手动重试 | 不变 |
| 中断的 `web_search` 步骤 | 交给人，原因 `requires_approval` | 不变 |
| 恢复面板，失败的 `web_search` / `arxiv_import` 主步骤（独立复核发现，复核修正提交改的） | 给出 “Retry failed step”，点了一定是 409；run 已是终态、不能取消，所以一直留在恢复列表里 | 不给，run 不进恢复列表；重试路由仍是 409，报文不变 |
| 聊天答案里的 “Failed steps”（同上，复核修正提交改的） | 每个失败步骤都有 Retry 按钮；图节点和上面两类主步骤点了一定是 409 | 失败步骤照旧列出，只有矩阵允许的类型有 Retry 按钮 |

第二行和第五行是顺带修掉的两处：前者是一个没人接手的死循环（每次启动失败一次，run 永远停在 `running`），后者是阶段 8 复核记下的“点了必 409 的按钮”。最后两行是这一阶段的独立复核找到的同一类按钮，见“独立复核”。

表里没有单列、随之发生的变化（独立复核逐条对过，都不是变差）：

- 最后一个失败步骤不能重试的 completed / failed run 不再进恢复列表。不只是 Skill 节点：`graph_node`、`inventory` 这类没有策略的类型，以及 `web_search`、`arxiv_import` 也一样。admin status 的 `recoveryCount` 和 `agent_runs_need_recovery` 警告跟着不再把它们算进去。这类 run 的 `recovery.reason` 从 `failed_step_ready` 变成中断原因，`recovery.stepId` 变成空串。
- “先有一个可重试的失败步骤、后有一个不可重试的”这种 run：以前给后一个步骤一个必 409 的按钮，现在什么都不给。前一个步骤以前也不给（只看最后一个失败步骤），没有变差。
- 混合中断的 run（一个 `document_rag` 还在 running，旁边一个 pending 的旧链步骤）：以前启动会越过前者去单独重放后者，现在第一次启动就交给人。
- 原因码 `auto_recovery_executor_unavailable` 不再产生（生产接线里本来就走不到）。

### 删了什么

- `createCustomSkillStepExecutor`、`createCustomSkillStepHandler` 和它们的输入解析（`agent-run-step-handlers/custom-research-steps.js`，文件改名为 `research-steps.js`，里面只剩研究子问题的重试）；`app-services.js` 里的接线。
- `agentRunStepExecutor.resumeStep`。step executor 现在只有 `applyApprovalAction` 和 `retryStep`。
- 启动恢复里的单步重放：`runAutoRecovery`、`findAutoRecoverableStep`、`safeAutoRecoveryStepTypes` 和 `agentRunStepExecutor` 两个参数、恢复记录里的 `stepId` / `stepType`。启动恢复服务不再持有 step executor。
- 恢复动作 `resume_from_step`。
- 回放矩阵里的“可自动重放”一列（`autoReplaySafe`、`getAutoReplaySafeStepTypes`、`isAutoReplaySafeStepType`）、评估结果里的 `canAutoReplay` / `configuredAutoReplaySafe`，以及没有策略再用的两个幂等类别（`read_only_rag`、`read_only_deterministic`）。恢复接口、admin 的恢复扫描和前端跟着去掉 `canAutoReplay`。
- 前端：“Resume step” 按钮和提示语，“Auto replay allowed / blocked” 一行（改成直接显示原因码），trace 详情里的 “Chain mode” 一行。服务端从阶段 8（同一天）起不再写 `chainMode`；存量 trace 里带这个字段的，现在少显示这一行。
- 复核修正时一并删掉的无人调用的代码：`createCustomSkillRegistry`（`skills/registry.js`）、`isSideEffectingSkill`（`skills/skill-contract.js`，只剩测试在用）、`runRetriableStep` 里“结果对象表示失败”的分支和它的三个选项（只有被删的处理器传过）。
- 评测：见“评测套件的改动”。
- 测试：见“证据”。

### 改了什么

- 回放矩阵（`agent-run-step-replay-safety.js`）：`custom_skill` 的 `replayActions` 为空、`retryable: false`，幂等类别 `graph_owned`，原因码 `graph_node_step`。新增 `isStepRetryAllowed(stepType)`，恢复面板给不给“重试失败步骤”读它；没有策略的类型（如 v3 的 `graph_node`）没有处理器，同样不给。
  - 复核修正：`web_search`、`arxiv_import` 的 `replayActions` 也改成空、`retryable: false`。这两类是需要审批的主步骤，处理器一直拒绝直接重试（要重试的是审批后排进来的 `capability_call` 步骤），矩阵原来却列着重试。现在矩阵允许重试的是四类：`document_rag`、`follow_up_retrieval`、`research_question`、`capability_call`。
  - 复核修正：按步骤类型取策略只认矩阵自己的键。原来类型是 `constructor` 这类原型属性名的步骤会取到继承来的东西；加了 `isStepRetryAllowed` 之后，这会让恢复列表对整个 scope 抛错。步骤类型都是服务端常量，只有数据损坏时才遇得到。
- 回放守卫（`agent-run-graph-replay-guard.js`）：凡是 `custom_skill` 步骤一律拒绝，不再看有没有 `nodeId`。原来靠 checkpoint 里的节点 id 去认“没带 `nodeId` 的图节点”的那段分支因此走不到，删了。
  - 守卫在三处无条件生效：step executor 重试前的预检，run store 的 `retryStep` 和 `updateRunStep`。所以直接调这两个方法也改不了这类步骤。
  - 图自己写节点步骤走步骤生命周期（`recordRunStep`），那里只在 run 上有 checkpoint、而这个步骤不是 checkpoint 里的节点时才问守卫。这是必须的：没有 checkpoint 的图运行靠这条路写 `custom_skill` 步骤。所以“任何状态改写都被拒绝”不成立，成立的是“没有哪条路径能把它当成独立步骤重跑或改写”。
  - 复核修正：守卫比较类型前先去空白、转小写，和矩阵、处理器的读法一致。
- 前端聊天答案里的 “Failed steps”（`RenderQA.jsx`）：Retry 按钮只对矩阵允许的四类步骤显示。前端自己那份类型清单（`workbenchFormatters.js`）由 `workbenchFormatters.test.js` 直接对着服务端矩阵核对。
- 启动恢复（`agent-run-recovery.js`）：没有图可续的 run 直接交给人，原因由 `explainInterruptedRun` 给出（有待审批项是 `pending_approval_gate`，否则是第一个中断步骤的第一个原因码，没有中断步骤是 `no_safe_recoverable_step`）。对非 `custom_skill` 的步骤，原因和以前一样。
- 步骤持久化的 Skill 契约（`effects`、`replaySafe`）继续进原因码，只是不再决定“能不能自动重放”。`unsafe_by_policy` 现在只表示“这个 Skill 自己声明不能重放”。

### 保留什么

- `document_rag`、`follow_up_retrieval`、`research_question` 和审批绑定的 `capability_call` 这四类步骤的手动重试，以及审批放行后执行 capability 步骤。它们不是 custom Skill，当前的 run 用得到。`web_search`、`arxiv_import` 的处理器也保留，作用只是用它们自己的报文拒绝直接重试。
- `rag/langgraph/tools.js`：把 Skill 包成 LangChain tool 的适配器（阶段 1 的产物）。它能在图节点之外调用 Skill，但生产路径里没有任何地方把这些 tool 交给图或 agent，只有它自己的测试在用。所以准确的说法是“接了线的路径里，custom Skill 只在图里运行”。
- 启动恢复 trace 和发布门里 `autoReplay*` 这组名字。名字没改（存量 trace、报告和前端都读它），含义变成“自动续跑中断的图”，因为启动恢复不再重放别的东西。前端这一项的标签从 “Auto replay” 改成 “Auto recovery”。
- connector 清单自己的 `replaySafety.autoReplaySafe`。那是另一套 schema，声明为 `true` 会被拒绝，和步骤矩阵无关。
- 报告里图回落的两个计数和 `graph_fallback_after_execution_zero`。它们是“必须为 0”的守卫。
- 合成和响应构建里按 `customSkillGraphExecuted` 分的两条分支。阶段 8 的遗留清单曾把它们算作“旧链专属”，这次读下来不是：没执行图的那一支服务于所有不含 custom Skill 的请求，以及整图被拒的请求，所以没有动。

### 评测套件的改动

和阶段 8 一样，这不属于为了“通过”而放宽门槛：去掉的是随功能一起消失的检查。

- `eval:recovery-observability`：8 个场景不变，检查项 29 → 27。去掉 `resume_after_partial_step_recorded`（要求出现过一次手动 `resume_from_step`）和 `resume_step_recorded`（要求出现过一次单步 resume）。报告版本 1.1.0 → 1.2.0，报告里不再有 `stepResumeCount`。
- 启动恢复的造数：原来是两个旧链形状的步骤被自动重放、一个 web search 转人工；现在是一个旧链形状的步骤和一个 web search，构建函数先断言两个都转了人工、步骤和事件没有被动过，再产出事件。手动动作的造数去掉了 `resume_from_step` 那一个 run。
- “自动恢复尝试过、成功率 100%、失败 0” 这三项检查原来由旧链形状的步骤喂数，现在只由图启动续跑探针（`skill_graph_startup_resume` 用的同一次运行）喂数：实际数值是可恢复的 run 4 → 3、转人工 1 → 2、手动动作 3 → 2、自动恢复尝试 3 → 1（成功率仍是 1）。
- 发布门（`quality-recovery-gate.js`）：去掉 `recoveryStepResumeCount ≥ 1`。其余阈值没动。
- `quality-current-suite-manifest.js`：删去这两个检查项，版本 1.16.0 → 1.17.0。
- 三个 trajectory 场景文件里早已不用的两行 import 一并删掉（阶段 8 删 `custom_skill_retry` 时留下的）；trajectory 的场景和检查项没有变化。

### 失去的

- 旧链留下的 run 的单步恢复和单步重试（见上表前四行）。这些 run 只有在设过 `AGENT_SKILL_GRAPH_ROLLOUT=off` 或 `shadow`、或者整图被拒回落到链的时候才会产生。
- `resumeStep` 这项通用能力（恢复一个 pending 的、有处理器的步骤）。它没有别的调用方。
- 存量 trace 里的 `resume_step` / `resume_from_step` 事件不再有单独的计数。报告仍把它们计入事件总数，失败的计入重放失败数，手动动作按动作名进 `actionCounts`。

### 升级时已存的 run

- 旧链的 run：中断的转人工、只能取消；失败的不能单步重试。要得到答案，重新提问。
- 存量恢复记录里可能有 `reason: "safe_step_ready"` 和 `stepId`（旧的自动重放写的）：接口照原样返回，前端照原样显示。
- 图运行的 run：整图恢复没有变化。区别只在恢复面板：失败的 Skill 节点不再有重试按钮；没有 checkpoint 的中断节点现在会进恢复列表。
- 没有数据迁移，run 和 checkpoint 的格式没有变。

### 怎样恢复

`git revert` 删除提交 be353b62。冻结提交可以保留（revert 之后它的期望要一起回到冻结时的样子，revert 会带回去）。

### 证据

（以下是独立复核之前、在 be353b62 上的结果，本机 Node 24.21.0。复核修正之后重跑的结果在“独立复核”小节末尾。）

- 提交：冻结 7a2e3d99，删除 be353b62。
- 三个确定性 agent 评测，改动前（a26eecd7）和改动后各在一个干净的 worktree 里跑一次，屏蔽 UUID、时间戳、时长和 git 状态后比较：
  - `eval:planner -- --provider mock`（7/7）：逐字节一致。
  - `eval:trajectory`（17/17，76 项检查）：17 个场景全部逐字节一致。
  - `eval:recovery-observability`（8/8）：有 51 处差异，都在上面“评测套件的改动”列出的范围内（版本、检查项 29 → 27、四个计数、去掉的造数和它们的事件）。
- 全量：
  - `coverage:gate` 接一次性 PostgreSQL 18 + pgvector（与 CI 的 `server-tests` 同一条命令，干净 worktree）：4,604 个测试，4,597 通过、7 跳过、0 失败；全局行覆盖 92.52%，覆盖率门和目标都通过。阶段 8 是 4,598 个：冻结文件加 10 个，另外净减 4 个。
  - 不接数据库：4,432 个测试，4,404 通过、28 跳过、0 失败。
  - `quality:current` 按 CI 的 `quality-gate` 步骤运行（干净 worktree、一次性 PostgreSQL + pgvector、五项确定性评测都由该提交生成）：通过，八项检查全部 `pass`。
  - 前端（`vitest run`）：27 个文件、238 个测试全部通过。
- 单文件套件：`agent-skill-step-replay` 10/10、`agent-run-recovery` 17/17、`agent-run-recovery-actions` 7/7、`agent-run-step-executor` 22/22（原 26：四个旧链处理器的测试并成一个“任何形状的 `custom_skill` 步骤都被拒绝”，去掉两个 `resumeStep` 的测试，加一个“executor 没有 resume”）、`agent-run-step-replay-safety` 8/8、`recovery-observability-eval` 9/9、`postgres-agent-run-store` 29/29、`langgraph-runtime-parity` 5/5。
- golden：改写 1 个（`langgraph-runtime-parity/recovery_observability_skill_graph_signal.json`）。逐项比对过：报告里变的只有上面列的那些字段，事件从 37 条变成 33 条（少的是被删造数的事件），其中 17 条图事件逐字节未变。其余 golden 未动。
- 代码量（be353b62 相对 a26eecd7，含冻结提交）：`server/rag` +168 −623 行；`server/evaluation` +82 −137 行；测试（不含 fixture）+1,201 −841 行，其中冻结文件 654 行；fixture +57 −394 行；前端 +24 −49 行。
- 没有验证的：
  - CI 的 Node 22（本机只有 Node 20 和 24）。写这一节时还没跑；合并之后的结果在“独立复核”小节末尾。
  - 真实浏览器里的恢复面板。前端只跑了组件测试，没有起应用看。
  - 真实 PostgreSQL 上的旧链 run。`postgres-agent-run-store` 用的是假的 pg 客户端；本机和 CI 的数据库里也没有这种存量 run。
  - `server/.env` 按规则没有读。

### 独立复核（2026-11-13）

冻结、删除、文档三个提交（a26eecd7..264b1e5b）交给一个只读的独立复核。它不运行测试套件和评测脚本，只读代码，加上内存 run store 上的小探针：把改动前的 `server/rag` 解到仓库之外，和现在的逐项比较。结论是没有高级缺陷，被改动的生产代码里没有会出错、丢数据或让 custom Skill 在图外运行的路径；两条中级意见，都不是这次改出来的；其余是低级意见。处理如下，改动在复核修正提交 015f06a1。

- **矩阵说 `web_search`、`arxiv_import` 可以手动重试，处理器却一律拒绝**（中级，改了）。这两类是需要审批的主步骤，处理器的 `prepareRetry` 和 `execute` 一直是同一个拒绝函数。于是最后一个失败步骤是 `web_search:primary` 的 failed run，恢复面板给出“Retry failed step”，点了一定是 409；它又是终态、不能取消，会一直留在恢复列表里。这正是这一阶段为 `custom_skill` 去掉的那类按钮，而且让“矩阵是能不能重试的唯一依据”这句话不成立。矩阵里这两类的重试去掉了；`agent-run-step-replay-safety` 的测试现在把矩阵和处理器放在一起核对，冻结文件加了这两种情形。
- **`docs/agent-rag.md` 还有三处和这次改动相反**（中级，改了）：“当前限制”里还说按钮和处理器都留着；调用链表还说矩阵判断能否自动恢复、step executor 恢复安全 step；启动恢复那一段的“另有更窄的 graph-only 路径”暗示还有一条单步路径。当时未提交的一处改法又漏了 v3 图，一并改对。
- **聊天答案里的 Retry 按钮没有动**（低级，改了）。“Failed steps” 给每个失败步骤一个 Retry，不看类型，对失败的 Skill 节点同样必 409。现在只对矩阵允许的四类显示。
- **类型名是 `constructor` 的步骤会让恢复列表抛错**（低级，这次引入的，改了）。矩阵是普通对象，按键取值会取到原型上的属性；新加的 `isStepRetryAllowed` 在上面读 `.replayActions` 就抛 TypeError，`GET /agent-runs/recovery` 和 admin status 会对整个 scope 报 500。步骤类型都是服务端常量，没有找到客户端能写入类型的入口，只在数据损坏时遇得到。现在只认矩阵自己的键。
- **“守卫拒绝任何状态改写、不看有没有 checkpoint”比代码强**（低级，改了说法）。无条件生效的是 step executor 的预检、`retryStep` 和 `updateRunStep`；步骤生命周期（`recordRunStep`）只在 run 上有 checkpoint 时才问守卫，没有 checkpoint 的图运行靠它写节点步骤。复核实测过不传 checkpoint 回调的图运行，两个节点正常记为 completed / failed。另外守卫比较类型区分大小写而矩阵和处理器不区分，现在统一。
- **测试**（低级，改了）：`postgres-agent-run-store` 有两处还在给启动恢复服务传已被忽略的 `agentRunStepExecutor`，其中一条 `ragCalls.length === 0` 因此不可能失败，改成断言步骤和事件；`App.test.jsx` 里“没有 Resume step 按钮”的断言不可能失败，换成 `workbenchFormatters` 的测试；发布证据 fixture 里恢复报告的版本还是 1.1.0，改成 1.2.0。失去的覆盖（`resumeStep` 的两个测试、旧处理器的四个测试、重放前按 live registry 查副作用）上面都写了，复核没有发现没写明的重要缺口。
- **没有调用方的代码**（低级，删了）：`createCustomSkillRegistry`、`isSideEffectingSkill`、`runRetriableStep` 里只有被删处理器用过的分支；`skill-contract.js` 里还说这份声明决定“能不能无人值守地重跑”的注释。
- **文档小处**（低级，改了）：`docs/agent-rag.md` 文件表里一个不存在的文件名；`docs/unified-agent-dag-migration.md` 里的 manifest 版本；本节原来说 `chainMode`“服务端早已不写”，其实是阶段 8 才停写；`authorized-catalog.js` 的注释说“没有别的东西运行 custom Skill”，而 `rag/langgraph/tools.js` 这个没有接线的适配器可以。
- **行为表没列的变化**（低级，补进了“行为的变化”）：不可重试的失败步骤不再进恢复列表和 admin 的计数、`recovery.reason` / `stepId` 的取值、混合中断的 run、不再产生的一个原因码。复核逐条判断过，都不是变差。

复核用探针核对过的：

- `explainInterruptedRun` 对比旧的 `findAutoRecoverableStep`：6 万个不含 `custom_skill` 的随机 run（多个不同类型的中断步骤、未知类型、待审批项、没有中断步骤），原因和原因码 0 处不同。非 custom 步骤的原因码内容和顺序 0 处不同。
- 8 万个含 `custom_skill` 的随机 run：没有任何恢复动作指向 `custom_skill` 步骤，动作只有 `retry_failed_step` 和 `cancel`。
- “行为的变化”表的第 1、2、4、5 行，在改动前和改动后的代码上各跑一遍内存探针，两列都复现了。
- 守卫的 4 个调用点：当前生产路径里没有哪一条会带着 `custom_skill` 步骤经过它而被新规则挡住。守卫里删掉的那段分支和保留的标记等价，除了对 `custom_skill` 的放宽被收紧。
- 评测和发布门：检查项 5 + 3 + 4 + 2 + 2 + 1 + 3 + 7 = 27；发布门只少了 `recoveryStepResumeCount` 一项；手写造数的数字互相一致；自动恢复尝试数为 0 时报告会失败；golden 的 17 条图事件逐字节相同；本节的代码量数字和 `git diff --numstat` 一致。
- 残留引用：`server/`（非测试）、`server/evaluation`、`server/scripts`、`.github`、`src`（非测试）里没有对已删除导出或字段的引用。

复核没能验证的：本节所有靠执行得出的数字（它不跑测试和评测）；评测的生产造数函数没有执行，那组计数是它从代码和 golden 里读出来的；真实 PostgreSQL 和真实浏览器；存量数据里是否真有旧链形状的 run；`server/.env`。

修正之后重跑（复核修正提交 015f06a1，本机 Node 24.21.0）：

- `coverage:gate` 接一次性 PostgreSQL 18 + pgvector（015f06a1 的干净 worktree）：4,607 个测试，4,600 通过、7 跳过、0 失败；全局行覆盖 92.53%，覆盖率门和目标都通过。比复核之前多 3 个测试：冻结文件 10 → 12，`agent-run-step-replay-safety` 8 → 9。
- `quality:current` 按 CI 的 `quality-gate` 步骤在该提交的干净 worktree 上运行：通过，八项检查全部 `pass`。
- 三个确定性 agent 评测与 a26eecd7 的比较：和复核之前相同（planner-mock 逐字节一致；trajectory 17 个场景全部逐字节一致；recovery-observability 51 处差异，范围不变）。
- 不接数据库的全量：4,435 个测试，4,407 通过、28 跳过、0 失败。
- 前端（`vitest run`）：28 个文件、243 个测试全部通过（多一个文件 `workbenchFormatters.test.js`，4 个测试；`RenderQA` 多 1 个）；`vite build` 通过。
- 单文件套件：`agent-skill-step-replay` 12/12、`agent-run-step-replay-safety` 9/9、`agent-run-step-executor` 22/22、`agent-run-recovery` 17/17、`agent-run-recovery-actions` 7/7、`postgres-agent-run-store` 29/29。另外用 Node 20.20.2 跑了受影响的 17 个服务端测试文件：340 个测试全部通过（CI 用的是 Node 22，本机没有）。
- 代码量（015f06a1 相对 a26eecd7）：`server/rag` +205 −672 行；`server/evaluation` +82 −137 行；测试（不含 fixture）+1,320 −860 行，其中冻结文件 684 行；fixture +58 −395 行；前端 +189 −54 行。
- CI 的 Node 22：合并进 main 之后，合并提交 db3ed97b 的 Quality Gate 运行（43529876304，2026-11-13）三个任务全部通过，其中 `server-tests` 在 Node 22.23.4 上跑完全量测试和覆盖率门：4,607 个测试，4,599 通过、8 跳过、0 失败，全局行覆盖 92.52%；`quality-gate` 里 trajectory 17/17、planner 7/7、recovery-observability 8/8（27 项检查），`quality:current` 通过；`frontend-checks` 28 个文件、243 个测试通过并完成构建。
- 仍然没有验证的：真实浏览器里的恢复面板和聊天答案里的 Retry 按钮（只跑了组件测试）；真实 PostgreSQL 上的旧链 run。

## 阶段 10 结果：删除 v3 统一图（2026-11-14）

### 决定

- 阶段 9 之后，agent 的每条路径都在 LangGraph 上，但回答一个请求仍有两种方式：默认的外层执行计划（文档、Web、内置 Skill、Capability 按固定顺序，custom Skill 阶段走图），和开关 `AGENT_UNIFIED_GRAPH_ROLLOUT` 后面的 v3 统一图（把整个请求规划成一张图）。它不是第二个运行时，是第二种回答方式。
- 用户先要方案（原话：“先出方案”），看过清点结果和三个选项后选了方案 A（原话：“按方案 A 做”）：删掉 v3 统一图，只留外层执行计划。
- 分两步做。这一节是第一步：删掉 v3 的入口、专属模块、开关、评测用例、测试和 golden。共用的图模块里只有 v3 用过的支持（节点停在审批门及其续跑、v3 图契约、v2 checkpoint、run store 的图审批门、Capability 的图预检、任务级的 deny 动作）在这一步之后已经没有生产调用方，留到下一步删。
- 删除之后没有开关能回到 v3，要回去只能 revert（见下文“怎样恢复”）。
- 不动的部分：外层执行计划、custom Skill 图和它的规划、执行器对 custom Skill 图的调度、启动恢复对 custom Skill 图的续跑、`/chat` 的响应契约、三个 planner 开关。

### 删除之前的清点

在 main（21eae0c6）上数的，脚本按静态 import 图计算：

- **只有 v3 走得到的代码**：22 个文件、8,108 行（`server/rag` 下 17 个文件 6,599 行，评测 5 个文件 1,509 行）。另有 9 个共用文件 import 它们。
- **入口**：新请求进 v3 只有两处，都在 `rag/agent.js` 里、都在开关后面（`guarded` 执行，`shadow` 旁路规划）。开关是默认的 `off` 时，v3 的代码只在遇到已存的 v3 run 时运行，做的事是把它交给人。
- **测试**：17 个测试文件、138 个测试（其中跨进程的 PostgreSQL 文件本机跳过），44 份 golden（约 10.5 万行）。
- **评测门**：trajectory 17 个用例里 2 个（76 项检查里 13 项），planner 7 个用例里 1 个（27 项里 5 项），recovery 没有。
- **反过来（让 v3 成为唯一方式）要付的**：只有外层计划走得到的代码上限是 13 个文件、4,559 行，比 v3 少。v3 答不了六类请求（research brief、arXiv 导入、没有常设授权的 Web 和文档发现、第二个审批门 Capability、不是意图本身动作的 Capability、外层计划所有的 run 的重入），都要先补。已有的数字也不支持它：本地 7B 模型每次规划约 8 秒、自己的计划只被接受 3/15；一次文档问答的 CPU 从约 1 ms 到 11–15 ms，带事件的写从 3 次到 10 次、另加 11 次无事件写；证据全是 mock，只证明编排契约。
- **没有列为选项的**：把 v3 设成默认、留外层计划兜底。那样两种方式会同时在线上回答请求，和用户的要求相反。

### 行为的变化

**新请求**（`test/agent-unified-graph-dial.test.mjs`，冻结提交 0ce3d23c 到删除提交之间这个文件的 diff 就是下表）：

| `AGENT_UNIFIED_GRAPH_ROLLOUT` | 之前 | 现在 |
| --- | --- | --- |
| 未设置、`off` | 外层执行计划回答 | 不变 |
| `shadow` | 外层执行计划回答，旁边规划一张 v3 图并记一条 `unified_graph_planned` 事件 | 进程拒绝启动 |
| `guarded` | 通过准入的 v3 图回答整个请求；被拒的由外层执行计划回答 | 进程拒绝启动 |
| 其他取值（例如拼错的 `gaurded`） | 当作 `off` | 进程拒绝启动 |

**已存的 v3 run**（只有开过 `guarded` 的部署才有）。（从这里到“原因从好几个变成一个，是有意的”一段，“现在”指 2026-11-14 到 2026-12-22 之间：2026-12-22 删掉了 `rag/agent-removed-unified-graph.js`，之后的行为见“2026-12-22：删除已存 v3 run 的专用代码”。）和删除之前“开关不是 `guarded`”时的处理相比（`test/agent-stored-unified-graph-runs.test.mjs`，同样看它的 diff）。标了“复核后”的行是独立复核找出来、在复核修正提交里改的，经过见下文“独立复核”；它们的“之前”一列是复核在删除之前的代码上用探针量的：

| 情形 | 之前（开关不是 `guarded`） | 现在 |
| --- | --- | --- |
| 启动恢复（`auto`）：停在审批门、已批准但 Capability 没开始、在两个节点之间中断、收据已写但 run 没完成 | 转人工，原因 `unified_graph_rollout_not_guarded` | 转人工，原因 `unified_graph_removed` |
| 启动恢复：节点步骤还在执行中 | 转人工，原因 `unknown_in_flight_node` | 不变 |
| 启动恢复：图已 `partial` 而 run 还在跑 | 转人工，原因 `graph_finalization_requires_recovery` | 转人工，原因 `unified_graph_removed`（复核后补了夹具） |
| 启动恢复：checkpoint 对不上账的其他情形（摘要不符、事件证明不了走过 guarded 路径） | 转人工，各有各的原因码 | 转人工，原因 `unified_graph_removed`（这一行是读代码得出的，没有夹具） |
| 启动恢复：图被更早一次启动恢复领取过、之后没有落定（复核后） | 跳过，`auto` 和 `manual` 两种模式都是。不进恢复列表，取消是 409，重入是 409，保留期清理也不删，永远停在 `running` | 转人工，原因 `unified_graph_removed`（`manual` 模式是 `server_startup_recovery`）；之后可以取消 |
| 启动恢复：已经收尾成向用户提问 | `auto` 跳过，不动；`manual` 像所有在等的 run 一样列出 | 不变 |
| 审批端点批准或拒绝停在门上的 run | 409 `unified_graph_rollout_not_guarded`，run 转人工 | 409 `unified_graph_removed`，run 转人工。请求点名的不是这道门也一样：拒绝看的是 run，不看请求说的门 |
| 审批端点批准或拒绝一个已经被取消的 run 上的门（复核后） | 409，什么都不写（复核的探针没有接审批续跑的回调，接好之后回哪个错误没有量过） | 409 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`，什么都不写 |
| 带 `agentRunId` 的请求重入停在门上的 run，带着这道门的决定（后台任务的批准或拒绝） | 409 `unified_graph_rollout_not_guarded`，run 转人工，任务 failed | 409 `unified_graph_removed`，run 转人工，任务 failed |
| 同上，不带决定（后台任务的 `continue`） | 把待审批的内容原样再说一遍，什么都不写，任务继续等 | 409 `unified_graph_removed`，run 转人工，任务 failed |
| 同上，带的是别的门的决定 | 409 `graph_approval_not_pending`，什么都不写 | 409 `unified_graph_removed`，run 转人工 |
| 请求重入没结束的 run（中断的、被领取过的、图已 `partial` 而 run 还在跑的），不管有没有被标成人工恢复 | 409 `AGENT_GRAPH_EXECUTION_FENCED`，什么都不写 | 不变 |
| 请求续接已完成的、图 `partial` 之后失败的、已提问的 run | 新建一个 run 回答，记 `run_continued` | 不变（新 run 由外层执行计划回答） |
| 请求续接失败或取消时图还在 `running` 阶段的 run：依赖故障、客户端断开、超过截止时间（复核后） | 409 `AGENT_GRAPH_EXECUTION_FENCED`，每次都是，永远续不上 | 新建一个 run 回答 |
| 请求续接被人取消的 run（复核后） | 409：中断的是 `AGENT_GRAPH_EXECUTION_FENCED`，停在门上的是 `graph_approval_not_pending` | 新建一个 run 回答 |
| 请求续接 `manual` 模式列出过的“向用户提问”（复核后） | 409 `AGENT_GRAPH_EXECUTION_FENCED` | 新建一个 run 回答 |
| 重试一个 `graph_node` 步骤 | 409 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY` | 不变 |
| 人在恢复面板上能做的 | 只有取消，而且要等 run 被标成人工恢复之后 | 不变 |

规则归成两条（`rag/agent-removed-unified-graph.js`）：

- **已经收尾的**：run 已结束（完成、失败、取消，不管当时图停在哪个阶段），或者已经收尾成向用户提问。这样的 run 不动，续接它的请求开一个新 run。
- **没收尾的**：续不了。启动恢复把它交给人，人只能取消；取消之后它就是已结束的，续接它的请求开新 run。

表里的 409 是进程内错误的 `code`。经 HTTP 返回时，响应体只有 `{ "error": "<消息>" }`，没有 `code` 字段（审批、重试、恢复动作这几个路由都是这样）；`unified_graph_removed` 这个字符串对客户端只出现在 run 的 `result.recovery.reason` 和恢复列表里。

和开着 `guarded` 时相比，失去的是续跑本身：停在门上的 run 不能再批准或拒绝，中断的 run 不再自动续完，收据已写的 run 不再补完成。这些 run 都要人来取消。

已经收尾成向用户提问的 run 会一直停在 `waiting_for_user`：用户的回答开的是新 run；旧的那个在 `auto` 模式下不进恢复列表、不能取消，保留期清理只删已结束的 run，所以也不会删它。这是删除之前就有的行为，没有改。

**原因从好几个变成一个，是有意的。** 以前的原因码来自对 v2 checkpoint 的对账，对账代码下一步会删。保留 `unknown_in_flight_node` 是因为它告诉人一件别的原因说不出的事：有一步可能已经写了东西。

### 拒绝已删除的取值

- `AGENT_UNIFIED_GRAPH_ROLLOUT` 进了 `rag/config.js` 的已删除开关表，是第四个：未设置、空、空白或 `off`（去首尾空白、不区分大小写）照常启动；其他任何值以 `AGENT_UNIFIED_GRAPH_ROLLOUT_REMOVED` 拒绝。它剩下的那个值 `off` 原来就是默认值，所以从没开过 v3 的部署不需要改配置，`.env` 里照抄示例写着 `off` 的也照常启动。
- 以前拼错的值会被当作 `off`，现在拒绝。写错的人要的是一个已经不存在的东西，照 `off` 回答等于不告诉他。
- 检查位置和前三个开关相同：`server.js`、`startServiceRole`、`createAppServices`、外层计划入口、custom Skill stage、执行器。不建 app 直接调 `runAgentRag` 的评测 runner 在外层计划入口被拒：run 已经建了，以 failed 结束，没有读文档、没有规划、没有存图。在走到外层计划之前就结束的请求（例如两份文档的比较缺一份、直接向用户提问）碰不到这个检查，照常回答；经 `server.js` 或 `createAppServices` 起来的进程没有这种情况，它们根本起不来。
- `eval:trajectory` 的 runner 以前把这个开关钉成 `off`，现在不钉了。环境里带着已删除的取值时，走到外层计划的用例都以 `case_error` 失败，而不是被 runner 盖住。
- `AGENT_UNIFIED_GRAPH_CAPABILITIES`（v3 图可以直接调用的 Capability 白名单）不再读取，设了也没有任何效果，不拒绝。
- `test/agent-runtime-removed.test.mjs` 按表驱动，加了第四个开关之后是 23 个测试（三个开关时是 19 个），包括真实执行 `node server.js` 的非 0 退出。

### 删了什么

- **`server/rag` 的 14 个模块**：v3 的规划器和它的模型适配器与 prompt（`unified_graph_planner@v1`）、授权目录、准入规则、stage、结果与投影、答案与响应构建、文档循环状态重建、finalization 收据、恢复资格判断、shadow 观测、启动恢复的线程对账。清点时数的 17 个里另外 3 个（`rag/langgraph/unified-graph-approval.js`、`unified-graph-resume.js`、`unified-graph-thread.js`）被共用的执行器 import，留到下一步。
- **入口和接线**：`rag/agent.js` 的 guarded 和 shadow 分支、图内审批续跑、v2 checkpoint 的续跑分支；`app-services.js` 的统一图规划器适配器和审批续跑接线；`routes/chat.js` 的透传；配置里的两个读取函数。
- **评测**：两个 trajectory 用例、一个 planner 用例、`eval:unified-graph-planner` 脚本和它的 runner。
- **测试**：17 个测试文件、4 个测试支持文件、44 份 golden，以及规划器 golden 摘要里统一图规划器的 21 条。
- **前端**：聊天页不再处理“拒绝也带回一个答案”的响应（只有 v3 的图内拒绝会这样返回）。
- **新增** `rag/agent-removed-unified-graph.js`（删除提交里 93 行，复核修正之后 136 行）：认出已存的 v3 run（看 checkpoint 版本），判断它是不是已经收尾，决定交给人时用什么原因，拒绝续跑。它不运行任何节点，也不决定任何审批门。（2026-12-22 已删除，见“2026-12-22：删除已存 v3 run 的专用代码”。）
- **代码量**（删除提交相对冻结提交）：生产代码（`server/rag`、`app-services.js`、`routes`）+225 −6,717 行；评测 +14 −2,122 行；测试（不含 golden）+234 −12,069 行；golden −104,803 行。

### 保留到下一步的

（阶段 11 已经删掉，见“阶段 11 结果”。）这些代码在这一步之后没有生产调用方（任务级的 `deny` 例外，见它那一条），测试也大多随 v3 的套件删掉了：

- LangGraph 执行器里节点停在审批门（`interrupt()`）和在同一线程上续跑审批的部分，以及上面那 3 个 `rag/langgraph/unified-graph-*.js`。
- 图契约的 `v3` 版本、`graph_node` 步骤身份、`awaiting_approval` 状态、v2 checkpoint、`replayExecutionGraphRun`。
- run store 的图审批门（暂停、决定、读取）和它的绑定校验。
- `capabilities/graph-approval-preflight.js`、`capabilities/graph-contract.js`。
- 任务级的 `deny` 动作：`POST /tasks/:taskId/actions/deny` 还接受它，所以它有调用方，只是不可能成功。它只对图审批门有效：对现在能产生的每一种门都回 409；对已存的图审批门，任务先入队、再以“已删除”失败。界面不发这个动作。
- DAG 规划器适配器里为 v3 保留根字段的分支。

在它们删掉之前，覆盖率里“RAG / AgentRAG core”一组的行覆盖从 96.13% 掉到 94.26%：低于这组 95% 的目标（报告里是 warn），高于 90% 的门槛（门通过）。掉的原因就是这些代码还在而测试没了。

### 评测套件的改动

- manifest 从 1.17.0 升到 1.18.0（AGENTS.md 的规则，现在在 `docs/implementation-notes.md`：增删场景或检查项必须同一改动里升版本）。
- `eval:trajectory`：17 → 15 个用例，76 → 63 项检查。删掉的是 `unified_graph_evidence_gated_skill_hand_off`（7 项）和 `unified_graph_approval_gated_action`（6 项），`unified_graph` 这个类别随之消失。
- `eval:planner`：7 → 6 个用例，27 → 22 项检查。删掉的是 `planner_unified_graph`（5 项）。
- `eval:recovery-observability`：不变，8 个用例 27 项检查。
- prompt 目录少了 `unified_graph_planner@v1`，所以评测报告记录的 prompt 集合指纹变了（576a2ab93c4d → 93528afda45a）。其余模板的指纹一个没变。
- trajectory 和 planner 报告的 `configHash` 变了：它算的是用例 id 列表。

### 失去、且没有替代的能力和覆盖

- **两种编排**：Skill 只在文档答案通过证据检查之后运行、并拿到已验证的答案（外层计划里 Skill 先跑、无条件跑、不读文档答案）；审批的任务内容来自已验证的文档答案（外层计划里来自原始问题）。以后想要，得在外层计划里另做。
- **图内审批**：一张图停在审批门、决定之后在同一张图上续跑、Capability 恰好执行一次，以及它的 7 个跨进程 PostgreSQL 用例。外层计划的 Capability 审批还在，是另一条路径。
- **v3 的真实模型规划评测**，和它 3/15 的结果一起成为历史记录（`docs/evaluation.md`）。
- **shadow 观测**：不改变答案地看“这个请求 v3 会怎么规划”。

有两条规则原来只通过 v3 测到，但代码是外层计划和 custom Skill 图同样在用的。它们没有丢，换了地方测：

- **会写工作区的 Capability 不被截止时间打断**：规则在 Capability 注册表里，现在直接在注册表上测（`test/agent-cancellation.test.mjs`）。
- **两个租户的图同时运行时，各自的租户、截止时间、事件流和用量到得了每一次 Skill 调用和每一次线程写入，互不串，而且 LangGraph 不发任何网络请求**：原来测在 v3 图上（`langgraph-unified-graph`），现在测在 custom Skill 图上（`test/langgraph-request-context.test.mjs`）。把两个请求绑到同一个上下文上，这个测试会失败。

### 升级时已存的 run

（2026-12-22 之后有两处不同：没结束的 v3 run 转人工时的原因是 `checkpoint_digest_mismatch`；被启动恢复领取过的 v3 run 不再交给人，而是被跳过。见“2026-12-22：删除已存 v3 run 的专用代码”。）

- 从没开过 `guarded` 的部署：库里没有 v3 run。
- 开过 `guarded` 的部署：升级前先把 `AGENT_UNIFIED_GRAPH_ROLLOUT` 去掉或改成 `off`，否则新版本拒绝启动。升级后第一次启动（`auto` 模式）会把没结束的 v3 run 交给人，原因见上表；已经结束的不动。想让停在审批门上的 run 得到决定，要在升级之前批准或拒绝。
- 先停旧版本、再起新版本。新版本的启动恢复不看一个 v3 run 是不是还有旧版本的进程在跑：它会把旧进程正在执行的、连同旧进程的启动恢复正在续跑的（带 claim 的）v3 run 一起交给人，旧进程下一次写入会被 run 的版本检查拒绝。滚动发布、新旧版本同时在线的情形没有测过，这一条是读代码得出的。
- run 和 checkpoint 的格式没有变，没有数据迁移。

### 怎样恢复

- `git revert` 删除提交。冻结提交里的两个测试文件会和 revert 之后的代码不一致，要一起 revert 到冻结时的内容。
- 被新版本标成人工恢复的 run 不会因为 revert 而重新可以批准：审批的 CAS 拒绝已标人工的 run。这和删除之前把开关从 `guarded` 关掉再打开是同一个规则。

### 证据

冻结提交 0ce3d23c，删除提交 9653dd60。本机 Node 24.21.0。

- **冻结**：两个字面值测试文件在删除之前的代码上通过（13 个测试）。已存 run 的夹具 `test/fixtures/stored-unified-graph-runs.json` 是 21eae0c6 的 v3 代码在内存 run store 里写下的记录，8 种状态加一个停在门上的后台任务；写它的脚本只存在于冻结提交里，随 v3 一起删了。独立复核之后夹具加到 12 种状态，见下文。
- **`coverage:gate`** 接一次性 PostgreSQL 18 + pgvector（删除提交的干净 worktree）：4,469 个测试，4,462 通过、7 跳过、0 失败。全局行覆盖 91.90%（门槛 78%、目标 85%，都通过）。阶段 9 是 4,607 个测试、92.53%。“RAG / AgentRAG core” 一组 94.26%：过门槛 90%，没到目标 95%，原因见“保留到下一步的”。
- **`quality:current`** 按 CI 的 `quality-gate` 步骤在删除提交的干净 worktree 上运行：通过，八项检查全部 `pass`。
- **三个确定性 agent 评测与 21eae0c6 的比较**（屏蔽 UUID、时间戳、耗时和 git 信息）：
  - trajectory：共有的 15 个用例全部逐字节一致；少了两个 v3 用例。
  - planner（mock）：共有的 6 个用例全部逐字节一致；少了一个 v3 用例。
  - recovery-observability：用例和指标逐字节一致。
  - 用例之外的差异只有两处：prompt 集合（少一个模板，指纹随之变）和 trajectory、planner 的 `configHash`（算的是用例 id 列表）。
- **不接数据库的全量**：4,303 个测试，4,276 通过、27 跳过、0 失败。
- **前端**（`vitest run`）：28 个文件、242 个测试全部通过（少的 1 个是 v3 图内拒绝的那条）；`vite build` 通过。
- **单文件套件**：`agent-stored-unified-graph-runs` 9/9、`agent-unified-graph-dial` 3/3、`agent-runtime-removed` 23/23、`agent-cancellation` 18/18、`langgraph-routes` 3/3、`langgraph-planner-model` 12/12、`agent-execution-graph-checkpoint` 32/32、`langgraph-request-context` 1/1（删除提交之后补的，见“失去、且没有替代的能力和覆盖”）。
- **Node 20.20.2** 跑受影响的 22 个服务端测试文件（带上仓库 runner 预加载的 `keep-event-loop-alive.mjs`）：427 个测试全部通过。CI 用的是 Node 22，本机没有。
- **没有验证的**：真实 PostgreSQL 上的已存 v3 run（夹具是内存 run store 的记录；跨进程用例随 v3 删了）；真实浏览器；存量数据里是否真有 v3 run。

### 独立复核（2026-11-14）

冻结和删除两个提交（21eae0c6..9653dd60）交给一个只读的独立复核。它不运行测试套件、评测脚本和覆盖率，只读代码和我的日志，加上内存 run store 上的六个探针：把删除之前的 `server` 解到仓库之外，同一个探针在两棵树上各跑一遍。结论：没有高级缺陷；默认配置下每个探针前后结果相同（七种请求的响应和落库的 run，十三种 custom Skill 图在启动恢复时的结果、事件和步骤）。问题在三处：夹具里没有的已存 v3 run 状态、比代码强的说法、随 v3 套件丢掉的测试。处理如下，改动在复核修正提交 637593f3。

**已存的 run（中级，改了）**

- **被启动恢复领取过的 v3 run 没有人管。** 启动恢复看到图上有 claim 就跳过（对 custom Skill 图这是对的：claim 的主人可能还在跑），这一步排在“已删除的图交给人”之前。于是这样的 run 每次启动都被跳过，不进恢复列表，取消是 409，重入是 409，保留期清理也不删。出现的条件是开过 `guarded` 的部署在启动恢复领取之后、落定之前停掉，部署这次改动的那次重启就算。删除之前开关不是 `guarded` 时也是这样；删除之后没有任何进程能续跑它，就成了永久的。现在启动恢复在它的 claim 下把它交给人，两种恢复模式都是：这个版本没有进程能持有 v2 的 claim。（2026-12-22 删掉这段处理之后，这样的 run 又被跳过、一直停在 `running`，见“2026-12-22：删除已存 v3 run 的专用代码”。）
- **失败或取消时图还在 `running` 阶段的 v3 run 续不上。** 依赖故障、客户端断开、超过截止时间都是这样结束的，其中依赖故障是标了可重试的失败。原来“已收尾”的判断只认两种形状（图完成且有收据、图 `partial` 且 run 失败），这类 run 每次续接都得到 409 `AGENT_GRAPH_EXECUTION_FENCED`，失败任务的 `continue` 发的正是这种请求。人取消过的 run 也是同一个结果。现在“已收尾”的规则是 run 已结束，或者已收尾成向用户提问；续接这样的 run 开新 run。
- **`manual` 模式列出过的“向用户提问”被围住**（低级，改了）：它还是一个问题，回答它照样开新 run。
- **停在门上的拒绝不看 run 的状态**（低级，改了）：人取消之后，审批端点和重入还在回“要人来处理”。现在对已结束的 run 不走这条拒绝。
- 夹具加了四种状态：被启动恢复领取过的、依赖故障时在图里失败的、在图里被取消的、图已 `partial` 而 run 还没被标成失败的。它们是冻结提交 0ce3d23c 的 v3 代码写的，用的是和原脚本相同的夹具和崩溃辅助函数。`agent-stored-unified-graph-runs` 从 9 个测试到 12 个：加了 `manual` 模式、点名别的门的决定、取消之后的续接和审批，以及同样的事情经过建好的 app 走 HTTP（启动恢复由 app 自己跑，然后是恢复列表、审批、重试、取消四个路由）。五条规则各做过一次变异：去掉 `auto` 分支里的 claim、去掉 `manual` 分支里的 claim、把“已结束”收窄成“已完成”、让拒绝不跳过已结束的 run、让人工标记一律取消“提问”的资格，每一个都有测试失败。

**随 v3 套件丢掉的测试（中级，补了）**

这些代码 custom Skill 图和外层计划还在用，原来只在 v3 的测试里断言过：

- 自动续跑失败（`auto_recovery_failed` 事件、在 claim 下交给人、原因 `graph_resume_failed`），和续跑返回了却什么都没落定：`agent-run-recovery` 17 → 19。
- 校验器拒绝引用“在这里没有契约的 Skill”的输出：`agent-execution-graph` 46 → 47。
- 节点自己对 Skill 输出再做一次契约检查：`agent-execution-graph-node` 16 → 17。
- 回放守卫拒绝“图已终结却没有它自己的终结事件”之后的审批：`agent-run-step-executor` 22 → 23。去掉那个分支，新测试会失败。
- 任务级 `deny` 对普通审批门回 409：`agent-tasks` 22 → 23。

**比代码强的说法（低级，改了说法）**

- “所有没收尾的 run 都交给人、人可以取消”：对被领取过的 run 不成立（已改代码）；取消只有在 run 被标成人工恢复之后才行。
- “已失败的 run 算收尾”：只对夹具里的三种状态成立（已改代码）。
- “环境里带着已删除的取值时每个用例都失败”：走到外层计划之前就结束的请求不会被拒。
- “原因从 `unified_graph_rollout_not_guarded` 变成 `unified_graph_removed`”：被替换的还有 `graph_finalization_requires_recovery`、`graph_checkpoint_version_not_resumable` 和其他对账原因。表里原来把它们归在“各有各的原因码”一行，现在把有夹具的那一种单列。
- 审批端点点名别的门：现在也把 run 交给人并回同一个拒绝，原来只写了重入的情形。
- 模块注释里的“HTTP 错误码”：路由只返回消息，不返回 `code`。
- 测试注释里的“照 `app-services.js` 的接法”：那些服务是测试里手工接的。现在注释照实写，另加了一个真的经过 app 的测试。
- 删除提交的说明里“保留到下一步的代码都没有生产调用方”：任务级的 `deny` 有（见“保留到下一步的”）。提交说明不改，以本节为准。
- 本节原来写 `agent-runtime-removed`“原 15 个”测试，实际三个开关时是 19 个。

**其余低级意见**

- 没有调用方的代码：`resumeAgentExecutionGraphRunInScope` 的两个参数删了；`replayExecutionGraphRun`、DAG 规划器适配器的 `version` 分支、`document_rag` 图节点的故障分支留到下一步。
- 过时的注释：六处调用点还写着三个开关，`routes/tasks.js` 还写着“审批可能续跑这个 run 的图”，都改了；`run-execution-graph.js` 里“恢复时的读取”那一处随下一步删。
- 三条只断言“被删的用例不在了”的断言删了，用例数已经钉住了套件的大小。
- `evaluation/rollout-readiness-report.js` 只读 `AGENT_SKILL_GRAPH_ROLLOUT` 来判断“这个环境起不起得来”，不读新删的开关。没有改：它同样不读 `AGENT_RUNTIME` 和 `AGENT_OUTER_PLAN_RUNTIME`，而带着被拒取值的环境本来就产不出它要读的运行时冒烟报告。

**复核顺带发现的两个老问题（默认配置，不在这次改动范围内，没有改）**

两个都和后台任务回到它暂停的 run 有关。我各用一个探针在三棵树上复现过：现在的代码、删除之前的 21eae0c6、阶段 7 之前的 b8e4d2ed，结果相同，所以不是这几个阶段改出来的。

- **后台任务批准一个普通的 Capability 审批门会失败。** 带着批准重入之后，Web 搜索执行一次，然后请求以 409 `AGENT_RUN_ACTIVE_STEP_CONFLICT` 失败（审批门那一步还是 paused），run 留在 `running`、门还是 pending。run 没有被标成失败，复核读代码的解释是完成 run 的那个调用在 `try` 里没有 `await`，`catch` 接不到它；这个解释我没有另外验证。现有的任务审批测试都把 agent 换成了桩，所以没有测到；经过真实 agent 的那条端到端用例是 v3 的 golden，已随 v3 删除。只在进程内复现，没有经过 HTTP，也没有用任务跑过。任务卡片上的 Approve 按钮发的就是这个任务级的批准（读前端代码得出）；从 run 的审批端点批准（聊天页用的那条路，有经过 HTTP 的测试）不受影响。（2026-11-16 已修：任务的批准不再重入 run 重新规划，而是和聊天页一样走 run 的审批路径（`agent-tasks.js` 的 `createAgentTaskIterationRunner`，接到 step executor 的 `applyApprovalAction`）：核对绑定、批准门、把批准的 Capability 作为排好的步骤执行、完成 run。这样“文档之后的 Web 门”和“custom Skill 图之后的门”也一起好了。agent 里完成 run 的三处改为 `await`，完成被拒的 run 以 failed 结束。端到端测试在 `test/agent-task-approval-reentry.test.mjs`。中间有一版先把批准记到 run 上再重入，对带图 checkpoint 的 run 会先写后被围住，已由 ef36d0c0 修正，现在那段代码已经删掉。）
- **重入一个带着 custom Skill 图 checkpoint 的 run 会被围住。** 探针重入的是一个跑过两个 custom Skill、已经完成的 run，得到 409 `AGENT_GRAPH_EXECUTION_FENCED`。任务在失败之后、或者在等用户输入时的 `continue` 会带着原来的 run 重入，所以某一轮跑过 custom Skill 的任务很可能续不下去；后半句是读 `agent-tasks.js` 得出的，没有用任务跑过。（2026-11-16 处理：调查数清了 14 种已存状态，全部是 409；另外任何已结束的 run 重入都被状态机拒绝，所以任务用完迭代次数之后的 Continue 对所有任务都失败。用户选了方案 A：已结束的 run、以及 custom Skill 图已收尾且只在等用户回答的 run，续接时开新 run，原因分别是 `run_ended` 和 `graph_finalized_as_question`；其余带图 checkpoint 的 run 当时仍被围住，规则在 `agent-runs.js` 的 `getSettledReentryReason`；后来又改为点名一个 run 的请求不管那个 run 处于什么状态都开新 run、不重入它（`rag/agent.js` 的 `runAgentRag`），`getSettledReentryReason` 已不存在。测试在 `test/agent-task-continue-settled-run.test.mjs`。任务批准 custom Skill 阶段之后的门、以及批准会让文档步骤重开的问题，随任务批准改走聊天页的审批路径一起修好了。）

**复核没能验证的**：测试套件、评测和覆盖率（它只读了日志）；PostgreSQL 上的 run store；真实执行 `node server.js` 的拒绝；前端测试；真实模型的规划器；滚动发布或多实例（读代码的结论见“升级时已存的 run”）。它当时也没有经过建好的 app 走 HTTP，这一项在修正时补了测试。

修正之后重跑（复核修正提交 637593f3，本机 Node 24.21.0）：

- **`coverage:gate`** 接一次性 PostgreSQL 18 + pgvector（该提交的干净 worktree）：4,479 个测试，4,472 通过、7 跳过、0 失败。全局行覆盖 91.92%，门槛和目标都通过。“RAG / AgentRAG core” 一组 94.46%（复核之前 94.26%）：过门槛 90%，仍没到目标 95%，报告里是 warn，原因不变。比复核之前多 10 个测试：`agent-stored-unified-graph-runs` 9 → 12，上面五个文件共 6 个，`langgraph-request-context` 1 个（删除提交之后补的）。
- **`quality:current`** 按 CI 的 `quality-gate` 步骤在该提交的干净 worktree 上运行：通过，八项检查全部 `pass`。
- **三个确定性 agent 评测与 21eae0c6 的比较**：和复核之前相同（trajectory 共有的 15 个用例、planner 共有的 6 个用例逐字节一致，recovery-observability 的用例和指标逐字节一致；差异只有少掉的用例、prompt 集合和 `configHash`）。
- **不接数据库的全量**：4,313 个测试，4,286 通过、27 跳过、0 失败。
- **Node 20.20.2** 跑受影响的 12 个服务端测试文件：214 个测试全部通过。
- **CI 的 Node 22**：合并进 main 之后，合并提交 e6b11be6 的 Quality Gate 运行（43620448518，2026-11-14）三个任务全部通过。`server-tests` 在 Node 22.23.4 上跑完全量测试和覆盖率门：4,479 个测试，4,471 通过、8 跳过、0 失败，全局行覆盖 91.92%，“RAG / AgentRAG core” 一组 94.46%（warn，和本机相同）；`quality-gate` 里 trajectory 15/15（63 项检查）、planner 6/6（22 项）、recovery-observability 8/8（27 项），`quality:current` 通过；`frontend-checks` 28 个文件、242 个测试通过并完成构建。
- **仍然没有验证的**：真实 PostgreSQL 上的已存 v3 run；真实浏览器；滚动发布；存量数据里是否真有 v3 run。

## 阶段 11 结果：删除共用图模块里只有 v3 用过的代码（2026-11-15）

### 决定

- 这是方案 A 的第二步（第一步是阶段 10，用户原话“按方案 A 做”）。阶段 10 删掉了 v3 统一图的入口、专属模块和开关，但 v3 在 custom Skill 图也用的那些共用模块里加的支持还在：节点停在审批门和在同一线程上续跑、v3 图契约、v2 checkpoint、run store 的图审批门、Capability 的图契约和图预检、只给 v3 图用的内置 Skill、任务级的 `deny` 动作。阶段 10 之后它们没有生产调用方（任务级 `deny` 例外，见下文），这一步删掉。
- 目标是行为不变：默认配置下的每个请求、custom Skill 图、已存的 v3 run 都和阶段 10 之后一样。唯一的例外是任务级的 `deny`。
- 冻结在阶段 10 里已经做了：`test/agent-stored-unified-graph-runs.test.mjs` 钉住已存 v3 run 的每条路径，阶段 10 的独立复核又给任务级 `deny` 加了字面期望（`test/agent-tasks.test.mjs`）。这一步对这两个文件的改动就是行为的变化。

### 删除之前的清点

在 main（5f4ae322）上逐个找调用方，从 `server.js`、`app.js`、`app-services.js`、`routes/*.js`、`rag/agent.js`、custom Skill stage、启动恢复、step executor、任务 runner、评测脚本和前端（它发什么请求）出发，算上动态 import、`capabilities/index.js` 的再导出和按字符串分派的表：

- custom Skill stage 是执行器（`runExecutionGraphOnLangGraph`）唯一的调用方，它从不传 `approvalResume`、`pauseForApproval`、`deniedNodeIds`、`preflightNode`、`capabilityRegistry`、`services`。没有这些参数，停在审批门、拒绝的节点、预检、续跑同一线程的代码都走不到。
- 只有 v3 图生成 `v3` 图契约和 v2 checkpoint。DAG 规划器只产生 v1/v2 图，它的适配器为 v3 保留根字段的分支只有已删除的 v3 规划器用。
- Capability 的 `executionGraph` 块只有 `graph-contract.js` 读，`graph-contract.js` 和 `graph-approval-preflight.js` 只有已删除的 v3 模块 import。
- 内置 Skill `document_evidence_check` 的 `match()` 恒为 false，不在 custom Skill 目录里（目录只收 `kind === "custom"`），只有 v3 图的节点用它。
- 任务级的 `deny` 有调用方：`POST /tasks/:taskId/actions/:action` 接受任何动作名，交给任务 runner。它只对图审批门有效，阶段 10 的复核已经钉住：对现在能产生的每一种门都回 409，对已存的图审批门先入队、再以“已删除”失败。界面不发这个动作。

### 行为的变化

| 情形 | 之前（阶段 10 之后） | 现在 |
| --- | --- | --- |
| `POST /tasks/:taskId/actions/deny`，任务停在普通的 Capability 审批门 | 409 “Only a unified graph approval gate can be denied from a task…”，任务不变 | 400 “Unsupported agent task action: deny.”，任务不变 |
| 同上，任务停在已存的 v3 图审批门 | 任务入队，运行时以 `unified_graph_removed` 失败，run 交给人 | 400，任务和 run 都不变（`continue` 和 `approve` 照旧让任务失败、把 run 交给人；启动恢复照旧把 run 交给人） |
| 默认配置下的请求、custom Skill 图、已存 v3 run 的其他路径 | — | 不变 |

一个普通的审批门在 run 上拒绝（`POST /agent-runs/:runId/actions/deny`，聊天页用的那条路），这条路没有变。

不对外的接口变了，没有生产调用方受影响：`createExecutionGraphCheckpoint`、`sealExecutionGraphCheckpoint`、`updateExecutionGraphCheckpoint`、`saveExecutionGraphCheckpoint` 拒绝 v2；`verifyExecutionGraphCheckpoint` 对 v2 和装着 v3 图的 checkpoint 都回 `invalid_checkpoint_shape`；`reconcileExecutionGraphCheckpoint` 只认 `custom_skill:` 步骤；`validateExecutionGraph` 把 `v3` 当作未知版本（`invalid_graph_version`）。run store 里所有判断 checkpoint 是否完好的地方都改用 `isExecutionGraphCheckpointIntact`：已存的 v2 checkpoint 再也封不回去，这些检查把它当作“不完好”而拒绝（领取不到、LangGraph 的线程写入和节点步骤都是 409 `AGENT_GRAPH_EXECUTION_FENCED`），不会在重新封装时抛错。

### 删了什么

- **LangGraph 执行器**（`rag/langgraph/run-execution-graph.js`、`compile-execution-graph.js`）：节点停在审批门时调 `interrupt()`、`hasExecutionGraphWorkBeforePause`、用 `Command({ resume })` 在同一线程上续跑、对续跑前线程回执的宽容比较、暂停后丢线程。现在每次调用都先把线程置空、从图 checkpoint 重新开始，结束后逐个节点比对回执，必须完全相同。`rag/langgraph/unified-graph-approval.js`、`unified-graph-resume.js`、`unified-graph-thread.js` 删除。
- **图模块**：`v3` 图契约和它的两个原因码（`implicit_runtime_contract`、`missing_authorization_catalog`）；v2 checkpoint 和它的对账分支；`graph_node` 步骤身份（节点步骤一律是 `custom_skill:<nodeId>`）；`awaiting_approval` 状态、`approval_denied` 跳过原因、`hold` 决定、拒绝的节点；节点的预检钩子和它给 Capability 的授权；节点输入里的 `capabilityRegistry` 和 `services`；`document_rag` 节点的一致性检查和主答案故障时停图的规则；`replayExecutionGraphRun`。
- **run store**（`rag/agent-runs.js`）：图审批门的暂停、决定和读取，以及它们的绑定校验；`claimExecutionGraphResume` 里为已完成的 v3 图留的例外；没有 checkpoint 的 `graph_node` 步骤的围栏。
- **Capability 和 Skill**：`capabilities/graph-contract.js`、`capabilities/graph-approval-preflight.js` 和两个 Capability 的 `executionGraph` 块；内置 Skill `document_evidence_check` 和 `skills/document-rag-graph-result.js`；`hasExplicitExecutionGraphContract`；DAG 规划器适配器的 `version` 分支。
- **任务**：`AGENT_TASK_ACTIONS.deny` 和它的处理。
- **测试**：4 个测试文件（21 个测试）和 2 份 golden；其余见“测试”。
- **代码量**（删除提交 64e32dba 相对 main 5f4ae322）：`server/rag` +168 −2,681 行；测试 +321 −1,725 行；golden −548 行。

### 保留的

- `rag/agent-removed-unified-graph.js` 和回放守卫里认 `graph_node` 类型、`agent_graph_node:` 前缀的标记：已存的 v3 run 还可能有这样的步骤，什么都不能单独重放它们。（`rag/agent-removed-unified-graph.js` 已在 2026-12-22 删除，回放守卫的标记还在，见“2026-12-22：删除已存 v3 run 的专用代码”。）
- `verifyExecutionGraphCheckpoint` 拒绝任何装着 `v3` 图的 checkpoint，不管外面写的是什么版本。
- LangGraph 线程存储（`RunStoreCheckpointSaver`）仍然是完整的 LangGraph saver，`interrupt()` 和续跑的契约测试还在：它们证明的是 saver 本身，不是哪一种图。运行时不再续跑任何线程。
- `document_rag` 的类型化输出 `evidence`：阶段 11 之后没有地方读它，但投影它的同时也在检查 RAG 结果各字段的类型。投影原来有第二种模式（每个字段都必须有），只有删掉的证据检查 Skill 用，这一种删了，剩下的检查补了测试。要不要去掉这个输出，另行决定。（阶段 12 去掉了这个输出，类型检查作为普通校验保留，见阶段 12。）

### 评测套件的改动

没有。三个确定性 agent 评测的用例、检查项和 prompt 集合都没变，manifest 还是 1.18.0。

### 测试

- 删掉的 4 个文件只测删掉的代码：Capability 的图契约（6 个）、图审批预检（4 个）、`document_rag` 图结果的一致性（3 个）、证据检查 Skill（8 个）。删掉的 2 份 golden 是“只有 Capability 的预检能停住或拒绝一个节点”的对照（`langgraph-execution-graph-runtime`）。
- 改写的：`agent-execution-graph-checkpoint` 32 → 29（v2 checkpoint 的 7 个测试换成 custom Skill checkpoint 上对账和校验的每一种原因、节点步骤 id、以及已存的 v2 checkpoint 永远不会被当作 custom Skill checkpoint）；`agent-execution-graph` 47 → 45（v3 契约的 3 个测试换成“`v3` 是未知版本”）；`agent-execution-graph-runner` 52 → 47、`agent-execution-graph-node` 17 → 15（v3 节点、预检、证据循环、拒绝和停住的节点）；`langgraph-checkpointer` 23 → 22（v2 checkpoint 上的两个围栏测试并到 v1 上）；`langgraph-execution-graph-runtime` 43 → 42。
- 行为的变化落在两个冻结文件上：`agent-tasks` 里任务级 `deny` 从 409 改为 400；`agent-stored-unified-graph-runs` 里后台任务的 `deny` 从“失败”改为“被拒、什么都不动”。
- 新加的：`agent-stored-unified-graph-runs` 12 → 14（一个改成看起来像 custom Skill 续跑的已存 run 仍然交给人；图的几道围栏干净地拒绝已存的 v2 checkpoint），`agent-skills` 27 → 28（`document_rag` 拒绝字段类型不对的 RAG 结果）。这几条规则原来只在删掉的测试里被覆盖：逐行比较删除前后的覆盖率找出来的，每条都做过变异，规则一坏测试就失败。
- 逐行比较还看到 3 个没改过的文件里少了几行覆盖（`agent-goal-plan.js` 第 61 行、`long-memory.js` 第 943–945 行、`retrieval-service/app.js` 的超时分支）。删掉和改写的测试文件单独在 main 上跑，都覆盖不到这些行，所以不是哪一个删掉的测试带走的。同一份 main 代码跑两次覆盖率门，也有 5 个文件的若干行一次覆盖一次不覆盖（`retrieval-service/app.js` 的超时分支就是其中之一；覆盖率门让测试文件并发跑，计时相关的路径时有时无）。前两处我判断也是这样，没有逐一证实。

### 升级时已存的 run

- 和阶段 10 之后一样，没有数据迁移，run 和 checkpoint 的格式不变。
- 停在已存 v3 图审批门上的后台任务不能再用 `deny`：用 `continue` 或 `approve` 让它失败并把 run 交给人，或者取消任务。（这是 2026-11-15 的行为。2026-11-17 起 `continue` 在新 run 里继续，任务完成；2026-12-22 起 `approve` 让任务失败，run 不动，由启动恢复交给人。）

### 怎样恢复

`git revert` 这一步的提交。冻结文件里任务级 `deny` 的两处期望要一起 revert。没有数据要处理。

### 证据

删除提交 64e32dba，本机 Node 24.21.0。

- **`coverage:gate`** 接一次性 PostgreSQL 18 + pgvector（删除提交的干净 worktree）：4,445 个测试，4,438 通过、7 跳过、0 失败。全局行覆盖 92.28%（阶段 10 之后 91.92%）。“RAG / AgentRAG core” 一组 96.07%（阶段 10 之后 94.46%）：过了 95% 的目标，状态从 warn 回到 pass。
- **三个确定性 agent 评测与 main 5f4ae322 的比较**（屏蔽 UUID、时间戳、耗时和 git 信息）：trajectory 15 个用例、planner 6 个用例、recovery-observability 全部逐字节一致，用例之外（prompt 集合、`configHash`）也一致。
- **不接数据库的全量**：4,278 个测试，4,251 通过、27 跳过、0 失败。
- **没有验证的**：真实 PostgreSQL 上的已存 v3 run；真实浏览器；CI 的 Node 22（合并之后看，见下文“独立复核”末尾）。

### 独立复核（2026-11-15）

删除提交 64e32dba 交给五个只读的复核维度：删掉的代码是不是真的走不到、已存的 v3 run、custom Skill 图、测试、残留。它们读代码，在内存 run store 上用探针把删除前后的两棵树对比，不跑全量和覆盖率。原计划每条意见再由三个复核者各自尝试反驳；为了省时间，这一轮在前四个维度交回结论之后就停了（“残留”维度没有跑完，它的范围由其他维度和我自己的 grep 覆盖了一部分），意见由我逐条判断。

结论：没有高级意见。三条中级意见里，两条是“删掉了剩下的规则唯一的测试”（document Skill 对 RAG 结果字段类型的检查；图的几道围栏对已存 v2 checkpoint 的拒绝），在 175cda11 里已经补上；一条是任务级 `deny` 的变化，这是有意的，见“行为的变化”。

改了的低级意见（c3ebd2fd）：

- **一个函数判断 checkpoint 是不是本运行时封装的。** `isExecutionGraphCheckpointIntact` 移到 checkpoint 模块，run store（包括 `saveExecutionGraphCheckpoint` 对入参的检查）、启动恢复和回放守卫都问它。原来有两处还直接重新封装：保存时对入参的检查（v2 会抛一个没有错误码的错误），和启动恢复（靠分支顺序才不会碰到 v2）。现在不论从哪条路径到达，已存 v2 checkpoint 都不会在重新封装时抛错。
- **`reconcileExecutionGraphCheckpoint` 拒绝不是 custom Skill 图的 checkpoint**（`invalid_checkpoint_shape`）。之前它会把已存 v2 checkpoint 里的 `custom_skill` 步骤（一个都没有）读成“对上了”。没有调用方会把 v2 交给它，所以只是防御。
- **checkpoint 保存围栏的消息写出两种原因**：被续跑领取了，或者 run 已经不在运行（取消之后也会触发）。错误码和状态码不变。
- `describeSkillForPlanner` 的 JSDoc 被删除时一起带走了，补回来。
- 测试：领取者的置空只清掉线程记录、不动图 checkpoint 和步骤（删掉的 v2 测试里有这条断言）；已存 v2 checkpoint 在每一种已存状态下都被对账拒绝；去掉一个已被忽略的参数和一条不可能失败的断言；一个对账测试的标题只说它查了的东西；几处还写着“续跑”、`readLangGraphThread` 和统一图套件的注释改掉。

没改、记下的：

- 执行器的回执检查（现在必须完全相同）没有失败用例。删除之前的宽松规则也没有，是以前就有的缺口。（阶段 12 补了失败用例。）
- 对账测试里有几条守卫可以单独删掉而不被发现（同一个用例同时改了保存的和节点的 Skill，互相掩盖），删除之前也是这样。（阶段 12 逐条删过，补齐了。）
- `recordRunStep` 不再拒绝没有 checkpoint 的 `graph_node` 步骤：运行时已经不写这种步骤。
- 回放守卫不再把 v2 checkpoint 当作终态。这只影响 v3 代码从没写出过的状态；已存 v3 run 的每一条路径仍然被拒，冻结文件钉着。
- LangGraph 的写入围栏对没有图 checkpoint 的 run 仍然放行 `waiting_for_user`。生产里只有带 checkpoint 的 custom Skill 图用这个 saver，所以这条规则只在 saver 的单元测试里出现；要不要收紧另行决定。（阶段 12 已收紧：只有 `running` 的 run 有写入者。）
- 节点的问题绑定到上游输出时不写会话记忆：custom Skill 图也能这样绑定，留着。
- 内置 Skill 上只有 v3 读过的类型化契约字段（`document_rag` 的 `plannerSummary`、`inputSchema`、`outputSchema` 和 `evidence` 输出，以及其他内置 Skill 的同类字段）：生产里没有地方读，见“保留的”。（阶段 12 已删。）
- 校验器的一句提示从“只能在 v2 或 v3 图里声明 `when`”改成“只能在 v2 图里”，模型规划的节点带了 `when` 时会写进规划记录。

复核没能验证的：PostgreSQL 上的 run store 和集成测试、全量测试和覆盖率（它不跑）、真实模型的规划器、性能。

修正之后重跑（复核修正提交 c3ebd2fd，本机 Node 24.21.0）：

- **`coverage:gate`** 接一次性 PostgreSQL 18 + pgvector（c3ebd2fd 的干净 worktree）：4,447 个测试，4,440 通过、7 跳过、0 失败。全局行覆盖 92.29%，“RAG / AgentRAG core” 一组 96.11%（pass）。比删除提交多的 2 个测试是 175cda11 补的。
- **三个确定性 agent 评测与 main 5f4ae322 的比较**：仍然全部逐字节一致，用例之外也一致。
- **`quality:current`** 按 CI 的 `quality-gate` 步骤在 175cda11 的干净 worktree 上运行：通过（trajectory 15/15、planner 6/6、recovery-observability 8/8，八项检查全部 `pass`）。c3ebd2fd 之后没有重跑：它没有改评测走得到的行为，上面的评测对比也一致。
- **Node 20.20.2**（175cda11）：第二步改到的 10 个测试文件和 4 个相关文件，372 个测试全部通过。复核修正涉及的 11 个测试文件在本机 Node 24 上 237 个测试通过。
- **CI 的 Node 22**：合并进 main 之后，合并提交 6dcd2cd6 的 Quality Gate 运行（43814175272，2026-11-16）三个任务全部通过。`server-tests` 在 Node 22.23.4 上跑完全量测试和覆盖率门：4,447 个测试，4,439 通过、8 跳过、0 失败，全局行覆盖 92.28%，“RAG / AgentRAG core” 一组 96.11%（pass）；`quality-gate` 里 trajectory 15/15（63 项检查）、planner 6/6（22 项）、recovery-observability 8/8（27 项），`quality:current` 通过；`frontend-checks` 28 个文件通过并完成构建。
- **仍然没有验证的**：真实 PostgreSQL 上的已存 v3 run；真实浏览器。

## 阶段 12 结果：阶段 11 之后剩下的（2026-11-16）

### 决定

- 用户 2026-11-16 说“继续做该做的”。这一步收的是阶段 11 记下的遗留，以及更早记下、一直没修的老问题里，不改变任何请求的答案、或者只修一个明确缺陷的那些。每一项先由一个只读 agent 调查（读代码、数调用方、跑探针），再各自在单独的 worktree 里实现，最后合到一个分支上验证。
- 会改变请求答案的产品问题没有做，留给用户：第一个 custom Skill 失败时要不要照样跑第二个（见“留给用户决定的”）。用户随后选了 B（“改成 B”），同一天做了，见本节最后的“用户决定”。

### 改了什么

1. **请求不再带批准。** `runAgentRag` 去掉了 `capabilityApprovals` 参数，以及把它塞进每次 Capability 调用的包装（`withCapabilityApprovals`，连通配的 `"*"` 也认）。任务的批准 2026-11-16 改走 run 的审批路径之后，生产里没有谁再传它；现在需要审批的 Capability 只能在它的门被决定之后执行。`run_resumed` 事件不再带一直为空的 `approvedCapabilities`。任务级的 `capabilityApprovals`（任务把批准带给下一轮迭代，迭代 runner 再交给审批路径）不变。
2. **删掉 `rag/langgraph/tools.js`**（阶段 1 的适配器，把 Skill 包成 LangChain tool）和它的测试（23 个）。它是唯一一处能在图节点之外调用 custom Skill 的代码，生产里没有任何地方把这些 tool 交给图或 agent。同目录另外三个没接线的适配器（`embeddings.js`、`retriever.js`、`prompts.js`）没删：LangSmith 防泄漏测试拿 `prompts.js` 和 `retriever.js` 当被测对象，删它们要先重写那条测试。（2026-11-17：防泄漏测试改为测 `model.js` 的聊天模型，这三个适配器和它们的等价测试已删除，阶段 1 的 `document-rag-execution.js` 两个分派函数也不再导出。）
3. **内置 Skill 去掉只有 v3 读过的图契约。** `document_rag`、`web_search`、`inventory`、`document_discovery` 不再声明 `plannerSummary`、`inputSchema`、`outputSchema`，`execute` 不再返回 `evidence`、`documentCount`、`hasDocuments`、`matchedDocIds`、`hasMatches`。调查数过，生产里读这些字段的地方是 0：授权目录只收 `kind === "custom"` 的 Skill，图的白名单、规划器和 replanner 只见到 custom Skill；内置 Skill 经 `executeAgentSkill` 运行时不带 `validateOutput`，`normalizeSkillResult` 本来就把这些输出丢掉。`effects`、`idempotency`、`parallelSafe`、`replaySafe`、`retryable` 保留。`document_rag` 原来在投影 `evidence` 的同时检查 RAG 结果各字段的类型，这个检查作为普通校验保留（`assertDocumentRagResultTypes`，错误文字不变）：字段类型不对的结果仍然让 Skill 调用失败，不会带进文档循环和收尾。
4. **只有 `running` 的 run 有 LangGraph 写入者。** 写入围栏原来对没有图 checkpoint 的 run 也放行 `waiting_for_user`。这条规则来自阶段 0 的 spike（只用 LangGraph 的 run 在批准之后续跑同一线程），阶段 2 原样搬了过来，跟 v3 无关。生产里 saver 只在带 v1 checkpoint 的 custom Skill 图里构造，那条分支本来就要求 `running`，所以没有请求受影响；变的是直接构造的 saver 写一个 `waiting_for_user`、没有 checkpoint 的 run，现在是 409 `AGENT_GRAPH_EXECUTION_FENCED`。saver 自己的 `interrupt()` 和续跑契约测试照旧保留（见阶段 11“保留的”）。
5. **replanner：没有可用的 Skill 预算就不调模型。** `hasSpendableBudget` 原来只要有一个预算键（`traceSteps` 除外）大于 0 就调 replanner 模型。补丁只能加选中的 Skill，每个都记在 `customSkillCalls` 上；这个键用完而网页搜索、研究问题等别的键还剩时，模型照样被调用，补丁随后被 `collectPendingBudgetShortfall` 以预算不足拒掉。默认预算（`customSkillCalls` 为 2）下，两个 Skill 的图只要有一个节点弃答或失败，就白花这一次规划调用。现在只看选中的 Skill 会用的预算键，都为 0 时在调用之前就以 `replan_budget_exhausted` 弃答，原因文字从 “Replan needs N customSkillCalls call(s) but only 0 remain.” 变成 “No skill budget remains.”。回答、Skill 结果、run 状态和 checkpoint 阶段不变。少了一种罕见情形：预算为 0 时模型给出只删除失败节点的补丁，会被应用，失败的 Skill 结果因此从列表里消失；现在不问模型，失败结果留在列表里。
6. **规划记录：包装过的确定性 DAG 规划器记为 `selected`。** `AGENT_PLANNER_ROLLOUT=deterministic|shadow` 时，app-services 用灰度包装（shadow 时再加一层 shadow 包装）复制了一份确定性规划器；`createAgentExecutionGraphResult` 只按对象身份认它，于是把它当主规划器、交给脱敏上下文，先产出空图，再回落到同一张确定性图，记录写 `fallback`。现在也按 `createExecutionGraph` 函数认（`isFallbackPlanner`）。执行的图、预算和 Skill 调用不变；变的是规划记录（`skill_graph_planned` 事件、图 checkpoint、OTel 的 `agent.planner.fallback`）。默认的 `llm` 和 CI 不受影响，已存的事件和 checkpoint 不回填。
7. **观测报告：整图被拒的计数。** `recovery.skillGraphRejectedCount` 数 `payload.status === "rejected"` 的 `skill_graph_planned` 事件，文本和 markdown 报告各多一行。它不是回落，不动两个必须为 0 的回落计数；没有门槛，也没有新的评测检查，质量套件 manifest 不变（仍是 1.18.0）。“规划数减执行数”在已存的 run 上不等于它：阶段 8 之前的 shadow 事件规划了、没执行，也没被拒。
8. **承载 agent tier 的进程在 listen 之后加载 LangGraph。** 单体（没有设 `AGENT_SERVICE_URL`）和 `ARCHIVE_RAG_ROLE=agent` 在 listen 之后后台导入外层计划的图模块（`warmAgentExecutionPlanRuntime`）：只导入，不编译、不运行图，不碰存储、模型、租户和 run；失败只记一条警告，第一个请求照旧自己导入；没有开关。api 边缘层、检索层、模型网关和 ingest worker 仍然不加载。探针（三个新进程）：冷导入 125.8 ms、124.9 ms，预热之后同一个导入 0.08 ms；预热本身约 135 ms，发生在 listen 之后。代价：这些进程一启动就到达加载 LangGraph 之后的内存（约 +60 MB RSS）；listen 之后约 100–180 ms 里模块同步求值，这时到达的请求要等。
9. **测试缺口。** 两个执行器的回执检查各补了失败用例。一个行为正常的节点交回的回执就是检查读的那份状态，所以只能借 `Pregel.prototype.stream` 这个测试已经在用的接缝，删掉或改掉一个节点的回执。reconcile 的 22 条守卫（每个或分支、每个 `&&` 子句各算一条）逐条删掉试过，原来有 8 条删掉也没有测试失败，现在每条都有只改它自己检查的那一项的用例。

### 行为的变化

| 情形 | 之前 | 现在 |
| --- | --- | --- |
| 默认配置下的请求、任务、已存的 run | — | 这九项都不改变答案（之后做的方案 B 会，见本节最后） |
| custom Skill 图的 `customSkillCalls` 用完、别的预算还剩、某个节点触发 replan | 调一次规划模型，补丁因预算不足被拒，以 `replan_budget_exhausted` 弃答 | 不调模型，同样以 `replan_budget_exhausted` 弃答，原因文字变了 |
| `AGENT_PLANNER_ROLLOUT=deterministic` 或 `shadow` 下新规划的 custom Skill 图 | 规划记录 `fallback: true` | `selected`，执行的图不变 |
| 承载 agent tier 的进程启动 | 第一个 agent 请求导入 LangGraph（约 100–180 ms） | listen 之后后台导入，日志多一行 `[agent] LangGraph loaded ahead of the first agent request (N ms).` |
| 观测报告 | 整图被拒只算在“规划数”里 | 多一个 `skillGraphRejectedCount` |
| 直接构造的 saver 写一个 `waiting_for_user`、没有图 checkpoint 的 run | 放行 | 409 `AGENT_GRAPH_EXECUTION_FENCED` |

### 测试

- 6 个用预批准驱动“在外层计划里直接执行需审批 Capability”的测试，改为自己构造预批准的 registry（`test/pre-approved-capabilities-test-helpers.mjs`），断言不变。（阶段 13 删掉了这条直接执行的路径和这个辅助文件，这些测试改为断言停在审批门上，或经审批路径作答。）两个测试里“请求带着批准”的变体去掉了：已存 v3 图停在门上时请求带的批准（任务的决定走审批路径，同一个文件里另有测试）；已结束的 run 收到批准（改成“续接已结束的 run 开新 run、在新门上等”；任务批准已结束的 run 在 `agent-task-approval-reentry.test.mjs` 里被拒）。
- `app-planner-adapters.test.mjs` 证明后台任务和 `/chat` 用同一个 replanner；它的两节点图用完了默认的两次 Skill 调用，按新规则 replanner 不再被问，所以给它 3 次，断言不变。全量里受新规则影响的只有这一个测试。

### 留给用户决定的

- **第一个 custom Skill 失败时要不要照样跑第二个**（阶段 8 起的默认行为）。决定点在 `decideExecutionGraphNode`：只要有一个依赖失败就跳过（`dependency_failed`），不看这个依赖喂的输入是不是可选的。确定性图在相邻的选中 Skill 之间都连边（4 个上线的 Skill 都声明了可选的 `priorFindings`），LLM 图的边由模型决定。用户看到的是 HTTP 200 的弃答（失败归为依赖故障时整个 run 以 outage 结束）。删掉的顺序链会用原问题照样跑第二个。选项：A 保持现状；B 失败的依赖只喂可选输入时不阻塞，下游不带这些输入运行（约 25 行，恢复链的语义，不加第二条执行路径）；C 图里加显式的可选边标记（约 80–120 行）。调查推荐 B。**用户选了 B，已做**，见本节最后的“用户决定”。
- **需审批的 Capability 在外层计划里直接执行成功之后的分支，生产里走不到了。** Web 搜索、arXiv 导入、文档发现等都是 `user_confirmation`（只有 citation 是 `direct`），请求又不再带批准，所以它们在生产里只能停在门上，批准之后由 step executor 作为排好的 `capability_call` 步骤执行。外层计划里这些 Capability 执行成功之后的分支（例如文档弃答之后用 Web 结果合成 `document_web` 答案）现在只有测试走得到。要不要删，或者让批准之后回到外层计划合成，要先数清楚再决定。（`web_search` Skill 只经过需确认的 Capability 是读代码得出的；那些分支没有逐个数。）**2026-11-17 数过之后用户选了删除（方案 A），见阶段 13。**
- **规划器的灰度开关**（`AGENT_PLANNER_ROLLOUT`：默认 `llm`，以及 `guarded_llm`、`deterministic`、`shadow`、`configured`）还在。`shadow` 让 LLM 规划器在确定性规划之后再跑一次，只记录、不改变执行的图。它不是第二种运行时，也不是第二种回答请求的方式，这一步没有动。**2026-11-19 用户回复“按推荐全做”，按调查推荐的方案 B 删除了 `guarded_llm`、`shadow`、`configured`，只剩 `llm`（默认）和 `deterministic`。** 调查测得 `guarded_llm` 建出的适配器和 `llm` 完全一样，只差记录里的标签；`shadow` 每个请求另外最多调 3 次模型，结果（`planner.shadow`）没有任何报告、指标或前端读取；`configured` 是唯一读 `AGENT_INTENT_PLANNER`、`AGENT_EXECUTION_PLANNER` 的取值，这两个变量随之不再读取；拼错的值以前静默当作 `llm`。现在这三个值和其他任何取值都让 `createAppServices` 在建任何服务之前拒绝（`AGENT_PLANNER_ROLLOUT_REMOVED`）。默认部署和 `deterministic` 部署的规划和记录不变，graph golden 没有重录。

### 证据

- **三个确定性 agent 评测**（d9a3612e 与本分支各一个干净 worktree，屏蔽 UUID、时间戳和耗时之后比较）：trajectory 15/15、planner 6/6 逐字节一致，用例之外也一致；recovery-observability 只多了 `skillGraphRejectedCount: 0`（`recovery` 和 `observability.recovery` 两处）。
- **第一次覆盖率门**（92d97cd6，接一次性 PostgreSQL 18 + pgvector）：4,454 个测试，1 个失败，就是上面“测试”里的 `app-planner-adapters`，已修（ab98c509）。
- **`quality:current`** 按 CI 的 `quality-gate` 步骤在 ab98c509 的干净 worktree 上运行：通过（trajectory 15/15、63 项检查，planner 6/6、22 项，recovery-observability 8/8、27 项）。
- **最终覆盖率门**（复核修正提交 b35629fa 的干净 worktree，一次性 PostgreSQL 18 + pgvector，本机 Node 24.21.0）：4,457 个测试，4,450 通过、7 跳过、0 失败；全局行覆盖 92.29%，“RAG / AgentRAG core” 一组 96.13%（pass）。同一次运行里三个评测重跑，结果同上（trajectory、planner 逐字节一致，recovery 只多新计数）。`quality:current` 没有在 b35629fa 上重跑：复核修正动的是 replanner、报告计数和预热，三个 agent 评测已经重跑过，另外两个评测（synthetic、feedback）不经过这些代码。
- **CI 的 Node 22**：合并进 main 之后，合并提交 d96dc94d 的 Quality Gate 运行（43832928247，2026-11-16）三个任务全部通过。`server-tests` 在 Node 22.23.4 上跑完全量测试和覆盖率门：4,457 个测试，4,449 通过、8 跳过、0 失败，全局行覆盖 92.27%，“RAG / AgentRAG core” 一组 96.11%（pass）；`quality-gate` 里 trajectory 15/15（63 项检查）、planner 6/6（22 项）、recovery-observability 8/8（27 项），`quality:current` 通过；`frontend-checks` 28 个文件通过并完成构建。本机 Node 20 不算证据：`server/package.json` 要求 Node ≥ 22.13.0，依赖里用到的 `Promise.withResolvers` 在 Node 20 上没有，`monolith-graceful-shutdown` 在那里上传就 500（与这一步无关）。
- **没有验证的**：真实浏览器；真实模型的规划器和 replanner；PostgreSQL 上跨进程的 run。

### 独立复核（2026-11-16）

三个只读复核 agent 各看一面（生产改动是否正确、遗留引用和文档、测试能不能抓到回退），只跑一轮，没有多票验证；我逐条判断。

- **replanner 的新规则在一种情形下反而放宽了（中级，改了）。** tokens、费用或时间用完时 `getRemainingBudget` 把所有调用键报为 0，旧规则因此拒绝；新规则先按 Skill 看，选中的 Skill 没有预算键就放行，于是会调模型。现在先判断“还有没有任何调用预算”，再按 Skill 看；补了测试（去掉修复时失败）。上线的 4 个 custom Skill 都用 `customSkillCalls`，所以生产里很少遇到。
- **预热的测试证明不了默认加载器真的加载了图模块（中级，改了）。** 测试只看日志行，而默认加载器换成空函数也会打出成功日志。现在预热要确认加载到的模块导出 `runAgentExecutionPlanOnLangGraph`，否则算失败；agent 角色的默认预热有了自己的测试（把默认加载器改坏时失败）。
- **文档（中级，改了）：** AGENTS.md（这部分现在在 `docs/implementation-notes.md`）两处仍说“第一个请求时加载”。复核还报了“ADR 没有阶段 12 一节”，那是它读文件时这一节还没写进去。
- **低级（都改了）：** 整图被拒的计数把“执行器准入拒绝、记为已执行”的图也算了进去，改为只数没执行的；没有 Skill 的灰度包装测试在修复前后都通过，改为记录确定性规划器收到的上下文（修复前会被问两次，第一次拿到脱敏上下文）；角色测试没有检查 retrieval 不预热，加了；monolith 测试等预热日志没有超时，改为等两种日志里任一行，预热失败时带着消息失败而不是挂住；AGENTS.md（现在在 `docs/implementation-notes.md`）里“任务的 approve 重入 run”和“批准不带进新 run”两句跟着改了，replanner 规则写窄了也改了；`docs/evaluation.md` 的计数列表补上新计数。
- 复核确认没有问题的：生产里没有调用方再往 `runAgentRag` 或 Capability 调用里塞批准（审批路径之外只有 `capability-steps.js` 那一处，就是审批路径本身）；没有东西 import `tools.js`；删掉的内置 Skill 字段没有读者；围栏在 CAS 里判断，外层计划的图不带 checkpointer；包装两次的规划器也认得出；预热不会拒绝，并发的动态导入共用同一个模块记录，静态 import runner 不会带进 LangGraph。

### 用户决定：第一个 custom Skill 失败时照样跑第二个（2026-11-16，方案 B）

用户在看到上面三个选项之后回复“改成 B”。

- **规则**（`agent-execution-graph-node.js` 的 `decideExecutionGraphNode` / `failedDependencyLetsNodeRun`，`langgraph/compile-execution-graph.js` 把节点的 Skill 契约传进去）：一个失败的依赖，如果节点从它绑定的输入在节点契约里全是可选的，而且节点的 `when` 不读它，就不再让节点跳过；节点照常运行，这些输入留空（`resolveNodeInputs` 读不到失败节点的输出，持久化的步骤输入里也没有这个字段）。上线的 4 个 custom Skill 收到空的 `priorFindings` 时只用原问题，这正是删掉的顺序链在前一个 Skill 失败之后做的事。
- **照旧阻塞的**：因依赖故障失败的节点（`didExecutionGraphNodeFailOnOutage`，与 `findWholeStageOutage` 同一个分类）；从失败节点绑定的必填输入；只表示先后、不绑定任何输入的边；读失败节点的 `when`；没有契约的节点；被跳过（而不是失败）的依赖；`fail_fast` 失败之后的中止（这时跳过原因从 `dependency_failed` 变成 `aborted_after_failure`，中止本身照旧）。
- **不变的**：存储格式、checkpoint、golden、提示词；启动恢复用同一个判断。

| 情形 | 之前 | 现在 |
| --- | --- | --- |
| 两个 custom Skill 的请求（3 个意图），确定性图，第一个 Skill 失败（不是依赖故障） | 第二个 `skipped: dependency_failed`，调用 1 次，HTTP 200 弃答 | 第二个用原问题运行，调用 2 次（默认预算够），以它的结果回答；图的状态仍是 `partial` |
| LLM 图里绑定了上游 `priorFindings` 的节点，上游失败 | 跳过 | 运行（多花 1 次调用）；之后预算用完，replan 不再调模型 |
| 第一个 Skill 因依赖故障（模型或存储）失败 | 第二个跳过，整个 run 以故障结束（可重试的 503/504） | 不变：故障失败的依赖照旧阻塞（`didExecutionGraphNodeFailOnOutage`），否则第二个会再调一次已经挂掉的依赖，它若因别的原因失败，可重试的 503 还会变成 200 弃答 |
| 上游失败、而它是 `fail_fast`，下游只从它绑定可选输入 | 下游跳过，原因 `dependency_failed` | 下游跳过，原因 `aborted_after_failure`（必填输入或纯顺序边仍是 `dependency_failed`） |

- **测试**：`agent-custom-skill-budget` 的“第一个 Skill 失败”改成新的字面期望（两次调用，第二次没有 `priorFindings`，回答来自第二个 Skill，200、1 个来源），并加了“第一个 Skill 因故障失败”的用例（第二个不调用，run 以 503 结束）；`agent-execution-graph-runner` 里两个测试跟着规则改（下游运行、拿不到失败节点的输出），并加了一个“仍然阻塞”的测试（必填输入、纯顺序边）；`agent-execution-graph-node` 加了判断本身和故障分类的单元测试。改了期望的测试在旧规则上失败；两个故障用例在去掉故障例外时失败；“仍然阻塞”的在新旧规则上都通过。
- **已知的副作用**（复核指出，接受）：LLM 规划器、预算大于默认值时，下游在上游失败后不带它的结果跑完，就算“已完成”；之后 replan 重试了上游，下游不会带着新结果重跑（replanner 不重跑已完成的节点）。默认预算（`customSkillCalls` 为 2）下，第二个 Skill 跑完预算就用完，replan 本来就不会发生。
- **证据**（本机 Node 24.21.0，干净 worktree，一次性 PostgreSQL 18 + pgvector）：复核修正之后的 9d18dc7c 上覆盖率门 4,461 个测试，4,454 通过、7 跳过、0 失败，全局行覆盖 92.29%，“RAG / AgentRAG core” 一组 96.14%（pass）；三个确定性 agent 评测与 45dbf7db 屏蔽之后完全一致（评测里没有第一个 Skill 失败的用例）；`quality:current` 在第一版 40f30521 上通过（trajectory 15/15、planner 6/6、recovery-observability 8/8），复核修正没有改评测走得到的行为，评测对比也一致。合并之后 CI 的 Node 22 见合并提交的 Quality Gate 运行。
- **复核**（两个只读复核 agent，一轮，我逐条判断）：
  - 中级，改了：第一个 Skill 因依赖故障失败时，B 让第二个也去调用已经挂掉的依赖，多一次超时、多计一次调用；第二个如果因别的原因失败，整个阶段不再算“全部是故障”，可重试的 503 会变成 200 弃答。调查给用户的方案 B 写的是“故障时不变”，所以补上：因故障失败的依赖照旧阻塞，加了端到端和单元测试。
  - 中级，改了：`docs/agent-rag.md` 一条现状描述、`agent-dag-planner-adapter.js` 一处注释仍是旧规则。
  - 低级，改了：表里 `fail_fast` 那一行说宽了（只有下游只绑可选输入时原因才变）；阶段 8 的几处“失去”没有加阶段 12 的注；阶段 12 的“答案不变”要限定到那九项；注释说一个测试文件钉住了它没有钉住的情形。
  - 低级，接受并记录：上面“已知的副作用”。
  - 复核确认没有问题的：判断按 `dependsOn` 的下标逐个依赖做，`compile-execution-graph.js` 是唯一的生产调用方，四处决定点都拿到契约；多个依赖时一个可选地失败、一个还在跑会等待；同一依赖的重复绑定要全部可选；`fail_fast` 的中止在节点结算之前就置位；新启动的节点照常预留预算；启动恢复和 checkpoint 对账不受影响；节点拿到的正好是请求的输入，持久化的步骤输入里没有 `priorFindings`。

## 阶段 13 结果：批准后的回答，删掉只有测试走得到的内联分支（2026-11-17）

### 决定

- 2026-11-16 的优化排查把两件事一起数了：一是批准 arXiv 导入或文档发现之后，回答只有一句 “<名称> completed.”；二是阶段 12 记下的、需审批的 Capability 在外层计划里直接执行成功之后的分支（见阶段 12“留给用户决定的”）。只有测试走得到的代码共 38 处、约 250 行，分布在 7 个文件里。
- 给用户的选项：A 删掉这些分支，把整理结果的代码挪到批准后执行的那一步；B 批准后回到外层计划合成答案，估计 400–800 行，还要加回阶段 10–11 删掉的审批续跑。推荐 A。用户 2026-11-17 选了这一批（“审批回答和校验性能”），按 A 做。
- 同一个分支还做了 claim 检查和检索的性能修改，与本 ADR 无关，记在 `docs/evaluation.md` 2026-11-17 一节。

### 改了什么

1. **批准后的回答。** `capability_call` 步骤作答时，arXiv 导入和文档发现不再回 “<名称> completed.”。`buildCapabilityAnswer`（`capability-steps.js`）按 Capability 选答案；这两种的格式化在 `agent-run-step-handlers/capability-answers.js`，是原来 Skill 里的 `formatArxivImportAnswer`、`buildDiscoveryAnswer` 原样挪过来的，只有一份。
   - arXiv 导入：回答找到、导入、已存在和失败的篇数和论文列表，语言跟随 run 的 goal（问题）。新导入和已存在的论文作为来源；一篇都没找到时算拒答。
   - 文档发现：回答批准时 docIds 范围内的匹配文档。
   - step 输出、run 结果和响应用同一个答案。其他 Capability 照旧用自己返回的文本，没有文本时仍回 “<名称> completed.”。
2. **需审批的内置 Skill 只走到门上。** arXiv 导入、workspace action、Web 搜索、文档发现四个 Skill 的执行体在 Capability 调用处结束（`executeGatedCapability`）。调用要么抛出审批中断，要么策略在门之前拒掉输入。万一调用返回了，Skill 以 “<capabilityId> requires approval and runs only from the approved capability_call step.” 失败。这是不变式，不是回落；只有非默认的 registry 会走到。
3. **删掉只有测试走得到的分支。** 38 处里删了 36 处，另外删了跟着变成死代码的部分：
   - 四个 runner 里只有成功时才用的输出；
   - finalization 里用 Web 结果合成答案的部分；
   - 响应状态里恒为真的条件，以及因此没人用的 `shouldRunWeb` 参数（`agent.js` 少传一个参数）；
   - `resolveAgentMode`；
   - workspace action 自己算的 artifact 幂等键（批准后的步骤一直自己算）。
   - 留下的 2 处是 `agent-synthesis.js` 和 `agent-response-builder.js` 里 `agentMode === "document_web"` 的判断。排查把它们算进去了，但生产走得到：Web 因预算用完或在门之前失败而没跑时，run 仍以 document_web 模式用文档答案收尾。新加的 finalization 测试钉住这种情形，新旧代码上都通过。
4. `test/pre-approved-capabilities-test-helpers.mjs` 和 golden `direct-abstention-with-approval.json` 删除。生产代码净删 117 行（删 444 行，加 327 行，其中 78 行是挪过来的格式化代码）。

### 行为的变化

| 情形 | 之前 | 现在 |
| --- | --- | --- |
| 批准 arXiv 导入 | “arXiv Topic Import completed.”，0 个来源 | 导入结果和论文列表，来源是新导入和已存在的论文；一篇都没找到时拒答 |
| 批准文档发现 | “Workspace Document Discovery completed.” | 批准时 docIds 范围内的匹配文档列表 |
| 批准 Web 搜索、task / summary / organize / 外部导入、报告导出 | Capability 自己的文本 | 不变 |
| 请求停在门上、预算跳过、门之前失败、没有 registry、action 解析不出 | — | 不变：21 个场景的步骤、trace、Skill 结果和返回值前后完全相同 |
| 需审批的 Capability 调用没有停在门上就返回了（只有非默认 registry） | 外层计划用结果作答 | Skill 失败，回答 “… unavailable: <不变式错误>” |

- **已知的差别，接受**（复核指出）：后台任务在同一个 run 里续接一个新问题时，run 的 goal 还是最初的问题，所以批准 arXiv 导入后的回答语言跟随最初的问题。以前的内联 Skill 用的是这次请求的问题。要改，就得把问题放进审批快照，审批哈希会变，所以没有做。
- 两种回答在 step 输出里保留换行，其他 Capability 的 step 文本仍压成一行。

### 测试

- `agent-primary-run-persistence`：4 个测试里 3 个改为断言停在门上的步骤（Web、文档发现、arXiv）；Web 搜索失败的那个改用在门之前就失败的 registry，保留它原来的用途。
- `agent-skills`：内联 arXiv 测试改成端到端（停在门上，批准，中文论文列表和来源，导入参数）；加了四个 Skill 的不变式测试；复核之后又加了停在门上时已扣 arXiv 预算的断言。
- `langgraph-execution-plan-graph`：去掉带批准的一半和它的 golden，不带批准的一半和 golden 不变。
- step executor：批准后 arXiv（中文、英文、没找到）和文档发现（docIds 过滤）的回答，以及 “<名称> completed.” 的回退；前三个在 e23a83f6 上失败。
- runner：复核之后加了 arXiv 预算用完时跳过的测试，与 Web 的那个对应。
- 另有约 9 个假 Skill 单元测试跟着改（6 个文件）。

### 证据

- **回答与旧 Skill 逐字节一致。** 14 个场景（8 个 arXiv、6 个文档发现）比较了 agentAnswer、ragAnswer、step 输出、来源、拒答、run 结果，全部相同；复核又用 32 个场景比较格式化结果，0 处不同。批准后重试（`prepareRetry`）给出同样的回答。
- **仍然走得到的路径不变。** 上表 21 个场景在 e23a83f6 和分支上记录的结果，JSON 完全相同。
- **三个确定性 agent 评测**：trajectory 15/15（63 项检查）、recovery-observability 8/8（27 项）、planner 6/6（22 项）通过；`quality:current` 在 d2d3e475 的干净 worktree 上通过。
- **覆盖率门**（d2d3e475，一次性 PostgreSQL 18 + pgvector）：4,508 个测试，4,501 通过、7 跳过、0 失败；全局行覆盖 92.33%，“RAG / AgentRAG core” 一组 96.21%。复核修正之后（57562850，同样的环境）：4,511 个测试，4,504 通过、7 跳过、0 失败；全局行覆盖 92.34%，“RAG / AgentRAG core” 一组 96.27%（pass）。复核修正只动了流式草稿、规模压测和测试，评测走不到，`quality:current` 没有在修正后重跑。
- **没有验证的**：真实浏览器；真实模型和真实 arXiv。

### 独立复核（2026-11-17）

四个只读复核 agent 各看一面：审批回答和删除、claim 检查的 memo、检索、测试和遗留。中高级发现各由另一个 agent 尝试反驳，我逐条判断。审批回答和删除这一面没有中高级发现。

- **审批相关，低级，改了**：arXiv 导入的预算没有测试了。唯一的断言在删掉的内联测试里；把扣预算改成空操作，所有套件仍然通过。补了上面两个测试。
- **审批相关，低级，接受**：arXiv 回答的语言跟随 run 最初的问题，见“行为的变化”。
- **性能部分**（详见 `docs/evaluation.md`）：
  - 中级，改了：流式草稿的 memo 留着每个前缀的整段结果，内存随句数平方增长，400 句约 70 MB。现在每个前缀查完就丢掉，400 句约 1 MB。
  - 中级，改了：pgvector 规模压测的 recall 一轮，没有把稠密检索的前置语句传下去，测到的是不开迭代扫描的 recall 和执行计划。
  - 低级，接受：子查询预取在问题本身向量化失败、或向量缓存设得比一次请求的查询数还小的时候，会多算向量。
- **文档，改了**：AGENTS.md（这部分现在在 `docs/implementation-notes.md`）、`docs/agent-rag.md`、`docs/configuration.md` 和本 ADR 阶段 12 两处过时的说法。

## 2026-12-22：删除已存 v3 run 的专用代码

### 决定

- 删掉只为已存 v3 run 存在的代码：`rag/agent-removed-unified-graph.js`（122 行）、它在 `rag/agent-run-recovery.js` 和 `rag/agent-run-step-executor.js` 里的两处调用（56 行）、`test/agent-stored-unified-graph-runs.test.mjs`（1,042 行）和夹具 `test/fixtures/stored-unified-graph-runs.json`（265,021 字节）。
- 启动时拒绝已删除取值的检查不动：`assertAgentRuntimeSupported` 和钉住它的测试都保留。
- 理由：没有这个模块，已存的 v3 run 也被通用检查拒绝。它的 checkpoint 版本是 `v2`，这个运行时封不回去（`isExecutionGraphCheckpointIntact` 为假）。启动恢复因此不续跑它，回放守卫拒绝它的审批和重试，run store 的图围栏拒绝领取、线程写入和节点步骤。模块多做的是四件事：给出专门的原因码；把被领取过的 run 在它的 claim 下交给人；把已经收尾成向用户提问的 run 留在原处；审批被拒时把 run 列给人。

### 行为的变化

把删除之前夹具里的 12 种已存状态在内存 run store 上各重放一遍，删除前后各一次（探针在仓库之外）。两次都没有 v3 run 被续跑，没有节点运行，没有审批门被决定，已存的步骤和 checkpoint 都没有变。不同的地方：

| 情形 | 之前 | 现在 |
| --- | --- | --- |
| 启动恢复（`auto`）：停在审批门、已批准但 Capability 没开始、在两个节点之间中断、收据已写但 run 没完成、图已 `partial` 而 run 还在跑 | 转人工，原因 `unified_graph_removed` | 转人工，原因 `checkpoint_digest_mismatch` |
| 启动恢复（`auto`）：节点步骤还在执行中 | 转人工，原因 `unknown_in_flight_node` | 转人工，原因 `checkpoint_digest_mismatch`。原因码不再说明“有一步可能已经写了东西” |
| 启动恢复（`auto`）：已经收尾成向用户提问 | 跳过，不动，不能取消 | 转人工，原因 `checkpoint_digest_mismatch`，可以取消 |
| 启动恢复：图被更早一次启动恢复领取过、之后没有落定 | 在它的 claim 下转人工（`auto` 是 `unified_graph_removed`，`manual` 是 `server_startup_recovery`），之后可以取消 | 两种模式都跳过，记录不动：一直停在 `running`，不进恢复列表，取消是 409 |
| 启动恢复（`manual`） | 8 个没结束的都转人工 | 7 个转人工，被领取过的那个跳过 |
| 审批端点批准或拒绝停在门上的 run（点名这道门或别的门） | 409 `unified_graph_removed`，run 转人工 | 409 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`，什么都不写。拒绝本身不再把 run 列给人，启动恢复照样列。`AGENT_RUN_RECOVERY_MODE=off` 时没有启动恢复，这样的 run 批准、拒绝和取消都是 409；用 `manual` 或 `auto` 启动一次就会列出来，之后可以取消 |
| 后台任务在已存的审批门上 `approve` | 任务 failed，run 转人工 | 任务 failed，run 不动 |

没有变的：其余状态上的批准和拒绝、重试任何已存步骤（都是 409 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`）；图围栏（领取不到，线程写入和节点步骤是 409 `AGENT_GRAPH_EXECUTION_FENCED`）；带 `agentRunId` 的请求（新建一个 run，原 run 不动）；后台任务的 `continue`（在新 run 里完成）和 `deny`（400）；人在恢复列表上只能取消。

经 HTTP 返回时响应体仍然只有 `{ "error": "<消息>" }`。审批被拒时的消息现在是 “Guarded ExecutionGraph runs cannot be replayed as standalone steps; use whole-graph recovery.”。

被领取过的 run 又会一直停在 `running`：这是 2026-11-14 独立复核里改掉的那一条（“被启动恢复领取过的 v3 run 没有人管”），这次删除把它放回来了，是已知的差异。保留期清理只删已结束的 run（读代码得出，探针没有跑清理），所以它也不会被删。它只出现在这样的数据库里：从还在跑 v3 的版本直接升到这一版，中间没有用 2026-11-14 到 2026-12-22 之间的版本启动过，或者启动时一直是 `AGENT_RUN_RECOVERY_MODE=off`。那段版本启动过的数据库里，没结束的 v3 run 已经被标成人工恢复，被领取过的也在内。这些标记和当时的原因（`unified_graph_removed`、`unknown_in_flight_node`）留在记录里；现在的启动恢复跳过它们、不改记录，人照样可以取消（探针按那个版本的参数经 run store 重放标记，再在这一版上验证）。

### 怎样查数据库里还有没有这样的 run

对每个还在用的 PostgreSQL 数据库，用表的属主角色执行（行级安全对租户角色隐藏别的租户的行；表名是 `AGENT_RUNS_POSTGRES_TABLE`，默认 `rag_agent_runs`）：

```sql
SELECT status, count(*) FROM rag_agent_runs
WHERE result->'__skillGraphCheckpoint'->>'version' = 'v2'
GROUP BY status;
```

没有行就没有要处理的。`running` 的行里，checkpoint 带 `resumeClaim` 的就是上面那个不进恢复列表的 run，没有 API 能了结它。

### 测试

- `test/agent-execution-graph-checkpoint.test.mjs` 里一个用内联记录的测试换掉了原来读夹具的那个（文件仍是 27 个测试）。它钉住：v2 checkpoint 不能创建、封装、更新，校验和对账都回 `invalid_checkpoint_shape`；启动恢复在 `auto` 和 `manual` 下都不续跑、转人工；领取不到，LangGraph 线程写入和节点步骤是 409 `AGENT_GRAPH_EXECUTION_FENCED`；批准、拒绝、重试是 409 `AGENT_GRAPH_STEP_REQUIRES_GRAPH_RECOVERY`，记录不变。
- 七处变异各让这个测试失败，同一文件里别的测试都不失败（别的测试文件没有在变异下跑）：把 `v2` 加回支持的版本；让完好检查恒为真；让完好检查在不支持的版本上抛错；让回放守卫放过别的 checkpoint 版本；从领取、线程写入、节点步骤三处围栏各去掉完好检查。去掉节点步骤围栏的完好检查之后，一个节点步骤在已存的 v2 checkpoint 下开始了。
- 单文件逐个跑（本机 Node 24.21.0，不接数据库）：127 个服务端测试文件，2,051 个测试，2,032 通过、19 跳过（都是要 PostgreSQL 的集成测试）、0 失败。

### 没有验证的

真实 PostgreSQL 上的已存 v3 run（探针和测试用的是内存 run store）；全量测试、覆盖率门和评测；浏览器；滚动发布；存量数据里是否真有 v3 run。

### 怎样恢复

`git revert` 这次的提交。run 和 checkpoint 的格式没有变，没有数据要处理。

## 后果

**已认可的一处偏离（2026-10-14）。** 目标文件第 10 条写的是"`RunnableConfig.signal` 接 `request-deadline.js`"。spike 证明这样做是"至少一次"：取消后在途节点在后台跑完、写入被丢、续跑时重跑。本 ADR 改为：请求 signal 触发 `RunControl.requestDrain()`，配合节点安全点、等待在途节点、v2 checkpoint 复用。终态和错误码不变（仍走 `failRun` 的 revision CAS）。

**阶段 1 要做的事：**
- 生产代码第一次 import `@langchain/*` 的同时，加启动断言：四个 LangSmith 追踪变量不得为 `"true"`。
- `ChatOpenAI` 默认 `maxRetries` 是 6，必须设 0，或者用自定义 `BaseChatModel` 包 `completeTextWithMetadata`。
- `@langchain/core` 默认的 `withStructuredOutput` 会静默忽略 `method: "jsonSchema"`，遇到 `strict` 直接抛错。自定义模型必须自己覆盖 `withStructuredOutput`，保持 `structured-output.js` 的严格 schema 行为。

**阶段 2 要改的生产代码：**
- `agent-runs.js`：
  - `stripInternalRunFields` 删掉 `__langGraphCheckpoint`，否则它会经 `getRun` / `GET /agent-runs` 泄露；
  - 私有字段保护把它加进去；
  - 增加读写 LangGraph 记录的 service 方法，建在 `mutateStoredRun` 上，让 saver 不再自己跑 CAS 循环。
- 启动恢复要认识这个新键。
- 写放大要降下来：
  - 不再每次 put 都写事件；
  - 只在节点边界 put；
  - 统一使用 run cursor 作为 CAS 基准。
- 降不下来就要用 `pg_stat_statements` 实测后更新 `test/agent-run-chat-statement-count.test.mjs`，并在阶段 3 的 load test 里验证。

**阶段 2 的一处保留（2026-10-14）。** 原生队列按整张图的声明顺序发射节点，LangGraph 按超步进入节点。如果图不是按层声明（例如节点写在它的依赖之前，或者 `[a, c 依赖 a, b]` 且并发上限为 1），而上限或独占节点又会让原生队列压住一个就绪节点，原生每次都会先发射后层的节点。这时两个运行时会给不同节点拨预算、跑不同节点、因 fail_fast 中止不同节点，而且与时序无关。这类调用（`canScheduleExecutionGraphOnLangGraph` 为假）先丢弃线程记录，再整体交给原生调度器，结果与原生完全一致。阶段 4 删除原生调度之前必须先解决它。一种做法是在规划阶段把声明顺序规范化，但这会改变原生行为，需要单独评估。（阶段 5 已解决：没有改规划，而是让两种调度器都按校验器的层序排队，原生行为的变化与证据见阶段 5“层序调度”。）

**代码量不会自动变少。** spike 的 runner 有 2,143 行，原生 `agent-execution-graph-runner.js` 是 1,055 行。原因是 runner 自己实现了准入、复用、恢复检查、审批门绑定、取消桥接、并发闸门，还要绕开 LangGraph 的两个并发缺陷。阶段 2 要复用原生模块（调用导出的恢复检查、审批 preflight），不能复制。删掉原生图调度器 `runExecutionGraph` 后（阶段 6 已删，提前结束了回退窗口；外层原生循环当时不在删除之列，阶段 7 已删除），再用行数和测试数衡量维护面有没有真的缩小，数字见“阶段 6 结果”的证据。如果到阶段 3 结束仍明显变大，应回到这里重新评估方案 A。

## 回退

- 阶段 2、3：`AGENT_RUNTIME` 默认 `native`，LangGraph 路径只在显式打开时运行。
- 阶段 4、5：`AGENT_RUNTIME=native` 作为整体回退保留。
- 阶段 6 起：没有运行时回退开关。
  - 用户豁免了约束 12 的回退窗口，原生图调度器和 `AGENT_RUNTIME=native` 已删除。
  - `AGENT_RUNTIME` 只接受未设置、空值、空白或 `langgraph`，其他值拒绝启动（`AGENT_RUNTIME_REMOVED`）。
  - 恢复原生调度器的唯一办法是 `git revert` 阶段 6 的提交，见“阶段 6 结果”。
  - 当时仍然可用的运维回退：`AGENT_SKILL_GRAPH_ROLLOUT=off` 让 custom-Skill 阶段回到 V1 顺序链（阶段 8 已删除）；`AGENT_UNIFIED_GRAPH_ROLLOUT` 默认 `off`，v3 图不执行。
- 阶段 7 起：外层计划也没有运行时回退开关。
  - 原生循环和 `AGENT_OUTER_PLAN_RUNTIME=native` 已删除，变量只接受未设置、空值、空白或 `langgraph`，其他值拒绝启动（`AGENT_OUTER_PLAN_RUNTIME_REMOVED`）。
  - 恢复原生循环的唯一办法是 `git revert` 阶段 7 的删除提交，见“阶段 7 结果”。外层图不写线程记录，没有在途数据要处理。
- 阶段 8 起：custom Skill 阶段没有回到顺序链的开关。
  - V1 顺序链和 `AGENT_SKILL_GRAPH_ROLLOUT=off|shadow` 已删除，变量只接受未设置、空值、空白或 `guarded`，其他值拒绝启动（`AGENT_SKILL_GRAPH_ROLLOUT_REMOVED`）。
  - 恢复顺序链的唯一办法是 `git revert` 阶段 8 的删除提交，见“阶段 8 结果”。图 checkpoint 的格式没有变，没有数据要处理。
  - 剩下的运维开关只有 `AGENT_UNIFIED_GRAPH_ROLLOUT`（默认 `off`，v3 图不执行；阶段 10 已删除）和三个 planner 开关（2026-11-19 起只剩 `AGENT_PLANNER_ROLLOUT=llm|deterministic` 一个）。
- 阶段 9 起：没有不经图执行 custom Skill 的恢复路径。
  - `custom_skill` 步骤的独立处理器、单步 resume、启动时的单步重放和 `resume_from_step` 动作已删除。没有对应的环境变量，所以没有启动拒绝要加。
  - 恢复它们的唯一办法是 `git revert` 阶段 9 的删除提交，见“阶段 9 结果”。run 和 checkpoint 的格式没有变，没有数据要处理。
- 阶段 10 起：没有第二种回答请求的方式。
  - v3 统一图和 `AGENT_UNIFIED_GRAPH_ROLLOUT=guarded|shadow` 已删除，变量只接受未设置、空值、空白或 `off`，其他值拒绝启动（`AGENT_UNIFIED_GRAPH_ROLLOUT_REMOVED`）。`AGENT_UNIFIED_GRAPH_CAPABILITIES` 不再读取。
  - 恢复 v3 的唯一办法是 `git revert` 阶段 10 的删除提交，见“阶段 10 结果”。已存的 v3 run 被新版本标成人工恢复之后，revert 也不会让它们重新可以批准。
  - 剩下的运维开关只有三个 planner 开关（2026-11-19 起只剩 `AGENT_PLANNER_ROLLOUT=llm|deterministic` 一个）。
- 阶段 11 起：共用图模块里也没有 v3 的支持了。恢复要 `git revert` 阶段 11 和阶段 10 的提交，见两节各自的“怎样恢复”。
- 阶段 12 起：请求不能带批准，也没有能在图节点之外调用 custom Skill 的适配器。恢复要 `git revert` 阶段 12 的提交；run 和 checkpoint 的格式没有变，没有数据要处理。
- 数据（阶段 4、5 的规则，revert 阶段 6 之后同样适用）：LangGraph 的线程记录写在 run 行 `result` 下的独立私有键，原生路径不读它。回退到 `native` 后，正在 LangGraph 上执行、尚未结束的 run 由原生路径接管：启动恢复和审批续跑都从 agent run 的图 checkpoint（权威）继续，不看线程；结算保存或 `failRun` 用 null 墓碑覆盖旧线程记录。已批准、尚未写入的 Capability 在原生路径上以 run+node 幂等键执行一次；写入后崩溃（step 为 running）仍转人工，不重放。反方向（native 停靠、langgraph 续跑）走一次新的 invocation。阶段 4、5 时两个方向都有测试钉住（`langgraph-unified-graph`、`langgraph-execution-graph-runtime` 的启动恢复交叉用例、`agent-unified-graph-postgres.integration` 的 7 个跨进程用例在两种 runtime 下各跑一遍）。阶段 6 删掉了“交给 native 接管”这一方向的用例，revert 会把它们一起恢复；“native 留下的 run 由 LangGraph 接管”这一方向仍由删掉线程后续跑、恢复的用例钉住（见“阶段 6 结果”的“升级时在途的 run”）。

## 明确不做

- 不接 LangSmith、LangGraph Platform/Server、LangServe；自托管 Express 不变。
- 不用 `PGVectorStore`、`TextSplitter` 替换现有检索与切块。
- 不把 pgvector SQL、RLS、BM25 函数、索引版本、读副本、服务身份、RBAC、指标、注入筛查、claim 校验、门控、评测框架迁到 LangChain。
- 第一期不改长期记忆和经验记忆的存储。
- 不改任何评测语料、基线、阈值来让迁移"通过"。

# AgentRun 租约与故障接管

假设实例 A 依次执行合同对比、风险复核。对比节点已写入结果，步骤和图检查点也已持久化。A 在风险复核开始前停止响应，实例 B 启动。

1. 租约有效时，B 跳过该运行，连“转人工”的事件也不能写。
2. 租约过期后，B 在数据库中获取更高的 `lease_epoch`，重新读取当前步骤和检查点。若两个实例同时抢占，只有一个有权继续。
3. B 校验图版本、摘要、外层计划和节点回执。已有回执能证实合同对比完成，B 复用结果，只执行风险复核。假如看到的只有“对比执行中”，外部写入可能已经发生，B 交给人工核对。
4. A 恢复后即使重新读到了最新 `revision`，它携带的旧租约仍无法提交事件、步骤、检查点、审批快照或最终结果。B 释放租约后，A 的旧令牌同样无效。

## 租约、版本与图各管什么

| 机制 | 保护范围 |
| --- | --- |
| 租约 | 每次执行生成独立的 UUID。数据库按用户、工作区和运行 ID 校验 UUID、单调递增的 epoch 和有效期，阻止已失去所有权的执行者写回。 |
| 运行版本 | 同一所有者内部仍可能有并发分支。业务变更使用 revision CAS，冲突后重新读状态、重新决策。续租不改变 revision 或业务更新时间。 |
| 图检查点 | 记录可复用的节点、决策与恢复声明。只有绑定旧 epoch 的声明可以被新持有者替换。历史无 epoch 的有效图声明保持原先的保守处理。 |
| 审批与外部写 | 审批仍校验不可变快照。待审批、结果不明的写、缺少完整回执的步骤都不会因为租约失效而自动重放。外部系统的幂等仍需依赖各自的业务键和回执。 |

## 运行方式与边界

- 单体和拆分部署的 agent 进程都通过 [app-services.js](../server/app-services.js) 启用内置存储的租约。聊天创建时把首份租约和运行、创建事件一起写入。审批及单步重试从读取绑定到结果提交都持有租约。
- [迁移 047](../server/db/migrations/047_agent_run_leases.sql) 在运行表新增三个内部字段和过期索引。PostgreSQL 先加行锁，再用数据库时钟判定所有权。多进程需要共享这套数据库，并确保所有写入进程都已升级。内存存储只协调同一进程内共享同一存储对象的服务。
- [租约管理器](../server/rag/agent-run-lease.js) 默认有效期 30 秒，每 10 秒尝试续约。续约失败后本地停止提交。进程异常退出，或者运行抛错且未能写入终态，存储保留租约等待过期。
- [恢复服务](../server/rag/agent-run-recovery.js) 启动时扫描可恢复运行，之后每 30 秒扫描已过期的未结束运行。同一实例的扫描不会重叠。实际恢复时间还受扫描耗时、数据库可用性和进程调度影响。`AGENT_RUN_RECOVERY_MODE=off` 关闭恢复，`manual` 交人工处理，`auto` 只续跑通过安全检查的图。
- 这里保护的是同一个 AgentRun 的状态写入。租约无法撤回已发出的第三方请求，也不会为不同 runId 的重复请求去重。后台任务调度、跨实例限流、请求路由和多实例部署验证需要单独评估，现有多实例健康提示继续保留。

## 复现实验

在 `server/` 目录运行。第一组只用内存和本地桩。第二组需要本机 PostgreSQL 与 pgvector，脚本新建临时集群并在结束后清理。

```sh
node --import ./test/keep-event-loop-alive.mjs --test test/agent-run-lease.test.mjs test/agent-run-recovery.test.mjs

TEST_FILES="test/agent-execution-graph-postgres.integration.test.mjs" bash scripts/run-pgvector-integration.sh
```

[内存测试](../server/test/agent-run-lease.test.mjs) 暂停实际聊天执行，观察续约、审批互斥、租约丢失与后台扫描。[跨进程测试](../server/test/agent-execution-graph-postgres.integration.test.mjs) 用独立 Node 进程读取同一 PostgreSQL 数据库，主动将测试行的租约时间移到过去，验证接管前后两项副作用计数各为 1。该实验覆盖确定的中断窗口，不能代表所有外部写都只会发生一次。

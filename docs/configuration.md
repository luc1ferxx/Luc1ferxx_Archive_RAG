# Configuration

这份文档只放配置细节。快速启动入口见 [README](../README.md)。

## 环境文件

```bash
cp .env.example .env
cp server/.env.example server/.env
```

前端读取根目录 `.env`，后端读取 `server/.env`。

数字类变量留空（`VAR=`）或只写空白，等同于没设置，使用默认值，不会被当成 `0`。要设成 `0` 就显式写 `0`，例如 `RAG_LLM_MAX_CONCURRENCY=0` 仍表示不限并发。所以 `server/.env.example` 里留空的 `RAG_LLMOPS_MAX_COST_USD_PER_EVENT` / `RAG_LLMOPS_MAX_TOKENS_PER_EVENT` 表示不设预算，而不是预算为 0。

### Docker Compose 变量

下面两个变量由 `docker compose` 在解析 compose 文件时读取，要在执行命令的 shell 里设置（compose 也会读仓库根目录 `.env` 里的同名变量）；写在 `server/.env` 里不起作用。用法和注意事项见 [deployment.md 的"端口与网络暴露"](deployment.md#端口与网络暴露)。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `ARCHIVE_RAG_BIND_HOST` | `127.0.0.1` | 所有发布端口绑定的宿主机地址：`postgres` 5432、`redis` 6379、`app` 5001、`docling` 5010，以及 `compose.services.yml` 的 `api`。默认只能从本机访问；设成 `0.0.0.0` 或某块网卡的地址会让这些端口一起对外，Redis 没有密码，先设好 `POSTGRES_PASSWORD` 并开启 API 鉴权。它只决定宿主机上哪个地址能连到发布的端口，不是后端进程自己监听的地址：那是 `ARCHIVE_RAG_LISTEN_HOST`（见下面的“跨站请求、CORS 和按 IP 限流”）。 |
| `POSTGRES_PASSWORD` | `postgres` | `postgres` 服务的密码，也拼进 `docker-compose.yml` 和 `compose.services.yml` 里所有的数据库地址（`POSTGRES_DATABASE_URL`、`LONG_MEMORY_DATABASE_URL`）。原样拼进 URL，只用 URL 安全的字符（例如 `openssl rand -hex 24`）。只在 `pgdata` 卷第一次初始化时生效；已有数据卷要先在库里 `ALTER USER`。 |

## 最小后端配置

```env
OPENAI_API_KEY=your_openai_api_key
SERPAPI_KEY=your_serpapi_key

POSTGRES_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/agentai
POSTGRES_SSL_ENABLED=false

VECTOR_STORE_PROVIDER=pgvector
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
OPENAI_CHAT_MODEL=gpt-5

RAG_CHUNK_STRATEGY=structured
RAG_CHUNK_SIZE=900
RAG_CHUNK_OVERLAP=180
RAG_RETRIEVAL_TOP_K=10
RAG_COMPARE_TOP_K_PER_DOC=3
RAG_MAX_COMPARISON_SOURCES=8

STARTUP_HEALTH_STRICT=false
```

## 前端配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `VITE_DOMAIN` | `http://localhost:5001` | 后端 API 地址。 |
| `VITE_API_AUTH_TOKEN` | 空 | 启用 API auth 时，前端通过 `x-api-key` 发送的 token。它在构建时写进前端包，能打开页面的人都能读到它、用它的身份调用 API，所以只适合单个可信用户。有 OIDC 会话时不再发送，改发 `Authorization: Bearer`。 |
| `VITE_OIDC_ISSUER` | 空 | OIDC issuer。在 `GET /auth/config` 不存在或不可达时，或该端点返回 `mode: "oidc"` 却没给出这一项时作为回退；该端点返回 `mode: "token"` 或 `"disabled"` 时不启用 OIDC。 |
| `VITE_OIDC_CLIENT_ID` | 空 | SPA 的 public client id（同上，只作回退）。 |
| `VITE_OIDC_SCOPES` | `openid profile email` | 登录 scope；总会补上 `openid`。 |
| `VITE_OIDC_AUDIENCE` | 空 | 非空时在 authorize 请求里附带 `audience` 参数（Auth0 风格）。 |
| `VITE_OIDC_REDIRECT_URI` | `${window.location.origin}/` | 回调地址，必须在 IdP 登记（开发 `http://localhost:3000/`，单容器 `http://localhost:5001/`）。 |
| `VITE_OIDC_POST_LOGOUT_REDIRECT_URI` | 同 redirect URI | 退出登录后落到的地址。IdP 提供 `end_session_endpoint` 时作为 `post_logout_redirect_uri` 交给 IdP；没有时前端直接跳过去，默认值会重新加载应用，上一位用户的数据不会留在页面上。 |

## 后端基础配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `OPENAI_API_KEY` | 无 | 生成 embeddings 和回答所需。 |
| `OPENAI_BASE_URL` / `OPENAI_API_BASE` | `https://api.openai.com/v1` | chat 和 embedding 请求发往的 OpenAI 兼容服务，地址写到 `/v1`（本机 Ollama 是 `http://127.0.0.1:11434/v1`）。两个都设时用前者。 |
| `SERPAPI_KEY` | 无 | Web answer 搜索所需；只跑文档 RAG 可先不配。没配时，批准的 Web 搜索以 409 失败，原因是 `Web search is not configured: SERPAPI_KEY is not set.`，不会让模型作答。 |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | 文档 chunk 与 query 的 embedding 模型。 |
| `OPENAI_CHAT_MODEL` | `gpt-5` | 文档答案、对比答案、网页摘要使用的模型。 |
| `OPENAI_PLANNER_MODEL` | 未设置 | 同一模型服务上的规划模型，未设置时复用回答模型。 |
| `AGENT_FACT_FAST_PATH` | `true` | 仅有一个文档问答候选、明确的单文档事实题且无任务上下文或经验提示时，跳过执行计划的模型调用，直接用规则排出的计划；`AGENT_SEMANTIC_ROUTING` 打开时也不为这类题检索 Skill 样例。意图模型在只有一个候选时本来就不调用，和这个开关无关。 |
| `AGENT_SEMANTIC_ROUTING` | `false` | LLM 模式下为弱匹配请求检索 Skill 正例和反例。启用后额外消耗嵌入调用，仅缓存静态样例向量。 |
| `RAG_INJECTION_SCREEN` | `on` | 检索切块、上传文件名和网页结果进入 prompt 前，是否筛掉对 AI 说话的句子（`on` / `off`，无法识别的值按 `on` 处理）。`off` 只作为生产环境出现误判时的紧急开关；答案 prompt 里的不可信证据规则和输出链接守卫不受影响。见 `docs/agent-rag.md` 的“Prompt 注入防护”。 |
| `RAG_CLAIM_JUDGE` | `llm` | 词法 claim 校验没有放行的 claim 是否交给 LLM 评审（`llm` / `off`）。2026-11-19 起默认 `llm`（[evaluation.md](evaluation.md)"语义核对"：QASPER 上和来源继承一起，agent 能答的题从 2/176 升到 39/176）；开着时，词法校验自己只放行和原文整句逐词相同的说法和单独的名称，其余由评审定；`off` 只看用词，拿原文的词拼出来的错话（漏掉条件、双方写反）也能通过，“……如下：”下面的列表照原样没通过就被拒（见 [agent-rag.md](agent-rag.md) 的“Claim 校验”）。作用于文档问答的自检和所有带引用答案的收尾（含自定义 Skill 和研究简报），对比作答按用词没有整篇通过时也用；评审只能把"无支持"改成"有支持"，不能反过来，引用错误、证据里没有的数字、对比答案的 `Differences` 一节都不送评审，评审失败则保留词法结论，也就是除逐词相同的说法外都算没有依据，拒答会明显变多。每次检查最多多一次模型调用（只在有待定、没有缓存结论的 claim 时，大多数答案都有），结论按 claim + 证据缓存。评审用的是同一个 chat 模型，还没有用人工标注的真实答案校准，见 [evaluation.md](evaluation.md)。 |
| `RAG_STRUCTURED_OUTPUT_ENABLED` | `true` | intent / execution / DAG planner 调用是否发送按请求生成的 JSON Schema `response_format`（strict）。schema 由运行时白名单生成：可选 step、候选 intent、Skill 的 typed 输入输出和已授权文档都写成枚举，自由文本和数组都有长度上限。它只收窄模型能输出什么，validator 仍是最终裁决。仅当 OpenAI 兼容端点拒绝 `response_format` 时设为 `false`，此时 planner 回到纯 prompt JSON 和容错解析。claim 评审靠这个回复格式才读得出结论，所以这时评审也一起关掉，等同 `RAG_CLAIM_JUDGE=off`。 |
| `OPENAI_CHAT_FALLBACK_MODEL` | 无 | 可选的备用 chat 模型。chat、intent planner、execution planner 路由上，主模型的重试结束后（次数用完，或这次调用已经用了 60 秒、不再重发）仍是可重试错误（429、5xx、超时）时切到它，备用模型上的重试另算 60 秒；400/401、策略或预算拦截不会切换。它经模型注册表登记，与主模型共用 workspace 策略标签，被策略禁用的主模型不会通过备用模型绕过。LLMOps 会分别记录主模型失败事件和备用模型成功事件，返回的 `modelRoute.modelId` 是实际作答的模型，`status` 为 `failover`。 |
| `RAG_LLM_REQUEST_TIMEOUT_MS` | `120000` | 单次模型请求（含读取响应体）的超时。超时按可重试错误处理，最多重试 3 次；但一次调用从第一次尝试算起（含退避等待）已经用了 60 秒，再失败就不重发。默认 120 秒下，一直不应答的端点在每个模型上只等一次超时；超时设得短，或者很快返回的 5xx、429，仍最多试四次。60 秒是 `rag/openai.js` 里的固定值（`RETRY_BUDGET_MS`），不是配置项，对所有可重试错误和空 completion 的那次重试都生效，所以单次调用本身就超过 60 秒的部署（例如 CPU 推理），之后遇到瞬时错误或空 completion 也不重试。重试采用带抖动的指数退避（窗口 500/1000/2000ms），服务端 `retry-after-ms` / `Retry-After` 作为下限并再分散最多一半，超过 10 秒的等待直接放弃重试；空 completion 重试一次，因长度截断而为空的不重试。 |
| `RAG_LLM_MAX_CONCURRENCY` | `8` | 每个模型端点（base URL + 模型名）同时在途的请求上限，默认按进程计，`RAG_SHARED_STATE=redis` 时由所有实例共享；`0` 不限。只在请求真正发出期间占用名额，重试的退避等待不占。例外是经模型网关的重排：一次重排占一个名额，但超过 32 段时里面有几个请求同时在途。它防的是自托管服务（Ollama、vLLM）排队过长：队列超过请求超时后，客户端超时放弃或重发、服务端还在处理已放弃的请求，负载越积越多。它不是按每分钟请求数或 token 数的限流。 |
| `RAG_LLM_MAX_TOKENS_FIELD` | `max_tokens` | 输出上限（`RAG_ANSWER_MAX_TOKENS`）放在请求的哪个字段里，只在请求带上限时读取。`max_tokens` 是 OpenAI 兼容服务（Ollama、vLLM、llama.cpp、LM Studio）读的字段，OpenAI 的非推理模型也还接受；OpenAI 的推理模型拒绝 `max_tokens`，要设 `max_completion_tokens`，它还把模型看不见的推理 token 算进去，按可见答案定的上限可能让回复为空。**Ollama 不认 `max_completion_tokens`**：本机 Ollama 0.34.4 上带 `max_completion_tokens: 8` 的请求照样写了 185 个 token（`max_tokens: 8` 写 8 个就停），所以对 Ollama 设它等于没有上限。真实模型 CI 固定的 Ollama 0.40.3 也认 `max_tokens`（2026-11-10 CI 上的检查）。换了端点、模型或服务版本后，先用 `npm run probe:output-limit` 检查它认不认这个字段（见 evaluation.md“答案输出上限”）。由直接调用模型端点的进程读取，拆分部署里是模型网关；请求进入模型调用的并发和熔断保护之前就读，值不对的调用不占名额，也不会被熔断器记成成功。其他值让应用和模型网关拒绝启动（`RAG_LLM_MAX_TOKENS_FIELD_INVALID`）。 |
| `RAG_LLM_CIRCUIT_FAILURE_THRESHOLD` | `5` | 同一端点和模型连续多少次"不可用"错误（5xx、408、超时、连接失败）后熔断；`0` 关闭。429、其他 4xx 和空响应不计入：429 说明服务在线，交给退避处理。熔断期间请求不发出、也不重试，直接以 `CIRCUIT_OPEN`（503）失败，chat 路由有备用模型时立即切换。 |
| `RAG_LLM_CIRCUIT_COOLDOWN_MS` | `30000` | 熔断持续时间。到期后放行一个探测请求：成功则恢复，失败则再熔断一个周期。熔断状态默认按进程保存；`RAG_SHARED_STATE=redis` 时由所有实例共享。 |
| `RAG_MIN_QA_QUERY_TERM_COVERAGE` | `0.51` | 单文档问答的查询词覆盖下限，和对比用的 `RAG_MIN_QUERY_TERM_COVERAGE` 分开。它决定整道题答不答；决定要答之后，模型看到的上下文还会补上其余候选段落，最多补到 `RAG_RETRIEVAL_TOP_K` 条，近邻替换的段落不补（见 evaluation.md 的“门控：判定和上下文分开”）。调低会少拒答措辞不同的问题，但也会放进相邻话题的段落（问"育儿假"却拿年假条款回答）；在 QASPER dev 上调到 0.2，拒答从 41.7% 降到 7.2%，但官方 F1 从 0.206 降到 0.153。见 [evaluation.md](evaluation.md) 的“拒答门控调参”。 |
| `RAG_CLAIM_SOURCE_INHERITANCE` | `true` | （这一行起的两个答案率开关 2026-10-03 在 QASPER train（Agent 路径，qwen2.5:7b，50 题）上测过：评审关时单开或全开都没有多答一道题，所以当时都保持关闭；2026-11-19 起 `RAG_CLAIM_JUDGE` 默认 `llm`、`RAG_CLAIM_SOURCE_INHERITANCE` 默认开，补检索固定问主调用改写后的原问题、原 `AGENT_FOLLOW_UP_ORIGINAL_QUESTION` 开关删除；单文档路由收窄成为唯一行为、原 `AGENT_SINGLE_DOCUMENT_ROUTING` 开关删除；2026-11-20 删除了从没多答一道题的 `RAG_QA_GATE_INFLECTION`、`RAG_CLAIM_INFLECTION`、`RAG_CLAIM_HEADING_CONTEXT`，以及拒答标记 `RAG_QA_ANSWER_VERDICT` 和它的补救区、重试、覆盖（`RAG_QA_PARTIAL_COVERAGE_FLOOR`、`RAG_QA_VERDICT_RETRY_TOP_K`、`RAG_QA_VERDICT_OVERRIDE`），残留的设置被忽略，见 [evaluation.md](evaluation.md)。）2026-11-19 起默认开，`false` 关闭。没有 `[Source N]` 的答案句继承同一行里最近的带标签句的标签（先找后面的，再找前面的），不跨行，只有列表例外：给整个列表只标一次的来源算到各项上（见 [agent-rag.md](agent-rag.md) 的“Claim 校验”）；继承的标签和手写的一样校验，finalizer 重写答案时会把通过的标签写出来；读出列表后才通过的答案照模型写的交付，不补标签。对比答案不受影响。 |
| `RAG_CLAIM_JUDGE_TEMPERATURE` | 未设置 | 设置后（0–2）随 claim 评审请求发送该 temperature，评审缓存键也带上它；未设置时不发送，用服务端默认值。 |
| `RAG_ANSWER_TEMPERATURE` | 未设置 | 设置后（0–2）随文档答案的两种调用（单文档问答、对比）发送该 temperature；未设置时不发送，用端点的默认值（Ollama 和 OpenAI 的对话端点是 1.0）。默认不发送，是因为有的模型只接受默认值（例如 OpenAI 的推理模型）。超出 0–2 或不是数时应用拒绝启动（`RAG_ANSWER_TEMPERATURE_INVALID`），运行中被改成这样的值时答案调用直接报错，不会悄悄按默认值采样。`eval:qasper-answers` 的报告记为 `config.answerTemperature`。**风险**：答案调用默认没有输出上限。在 qwen2.5:7b 上实测，设 0 时 QASPER dev 的一道题生成停不下来，每次请求都跑满 120 秒超时，重试 3 次后失败（见 evaluation.md“答案温度设为 0”；那是重试还没有 60 秒上限时测的；现在同样的请求在每个模型上等满一次 120 秒超时就失败，不再重发，这一点按代码和 `test/llm-resilience.test.mjs` 说，没有再跑模型）。设 0 时同时设 `RAG_ANSWER_MAX_TOKENS`。带上限 1024 重测通过（evaluation.md“答案温度 0 重测：带输出上限”）：两次运行逐字相同（本机 Ollama 0.34.4 上；2026-11-10 的两次 CI 运行（0.40.3，只用 CPU）并不相同，见 deployment.md“CI 里的真实模型评测”），F1 没有检出下降，没有截断。答案侧评测从此用 `RAG_ANSWER_TEMPERATURE=0 RAG_ANSWER_MAX_TOKENS=1024`。接受温度参数的部署（例如本地 Ollama）可以设 0，但必须同时设上限；应用默认仍不设。 |
| `RAG_ANSWER_MAX_TOKENS` | 未设置 | 文档答案两种调用（单文档问答、对比）和两种问题改写（追问改写、跨语言改写）每次最多生成的 token 数。未设置、留空或 `0` 时不发送上限，请求逐字节不变；不是非负整数时应用拒绝启动（`RAG_ANSWER_MAX_TOKENS_INVALID`，否则每次答案调用都会失败，`/chat` 还会越过失败的文档步骤走到 Web 阶段），运行中被改成这样的值时答案调用直接报错，不会悄悄不限。上限放在 `RAG_LLM_MAX_TOKENS_FIELD` 指定的字段里，直连（流式和非流式）、自定义 provider（`maxTokens`）和模型网关都带上。改写的回复因输出上限停下时不采用，和改写失败一样按用户原来的问题检索，答案上不加标记。答案的回复因输出上限停下（`finish_reason: "length"`，包括端点自己的上限）时，答案、RAG trace、Agent（V1 文档循环）的 `document_rag` / `follow_up_retrieval` 步骤输出和 MCP `archive_ask` 的结果多一个 `answerTruncated: true`，没被截断时没有这个字段。这个字段说的是这份答案背后有一次答案调用被截断，不一定是最终文本：单文档问答原样保留截断后的文本；对比答案照常走闸门和回退，答案本身可能是模板或拒答。单文档问答的回复在写出任何内容之前就被截断时按拒答处理（`abstainSource: "output_limit"`，不带引用；推理模型可能把整个上限都花在看不见的推理上）。语义缓存不保存带这个标记的答案，上限本身也是缓存键的一部分。`eval:qasper-answers` 在入库前读一次这些设置，报告记 `config.answerMaxTokens` / `config.answerMaxTokensField`（经模型网关时字段记 `"model_gateway"`，由网关自己的设置决定）、每行 `answerTruncated` 和 `summary.answerTruncations`。取值参考：qwen2.5:7b 在端点默认温度下 599 个答案最长 554 token，1024 约留一倍余量。机制检查（不是对照轮）：`RAG_ANSWER_TEMPERATURE=0` 加 `RAG_ANSWER_MAX_TOKENS=1024` 跑原来那份 dev 样本的前 24 题，温度 0 下停不下来的第 24 题在 1024 token 处停下（生成 20.5 秒，整题 22 秒，`answerTruncated: true`，文本是重复的长回答），其余 23 题都没碰到上限，24 题连入库共 68 秒（见 evaluation.md“答案输出上限”）。拆分部署先升级模型网关：旧网关不认 `max_tokens`，会把上限丢掉；新网关对不是正整数的 `max_tokens` 返回 400，不丢弃。 |
| `RAG_EMBEDDING_QUERY_PREFIX` / `RAG_EMBEDDING_DOCUMENT_PREFIX` | 按模型 | embedding 模型要求的任务前缀，只加在真实的 embedding 请求上。nomic-embed-text 默认用 `search_query: ` / `search_document: `（官方要求）。在 QASPER dev 上，证据段落进入问答候选的比例从 0.648 升到 0.692（配对 +0.044 [+0.021, +0.067]）；其他模型默认不加。设为空字符串即关闭。文档前缀属于"索引标识"，改了之后已有索引不能再检索：pgvector 会直接报错，local 和 Qdrant 对这些分块不给向量分。需要运行 `npm run vector:reindex -- --from documents --apply` 重建。**用 nomic-embed-text 的已有索引，升级后需要重建一次。** |
| `PDF_PARSER` | `pdfjs` | PDF 文本提取方式。`pdfjs` 在进程内解析；`docling` 把文件交给 docling-serve 做版面解析，多栏按阅读顺序输出，表格还原成"列名: 值"的行；`auto` 先用 pdf.js 解析每一页并采集页面信号（字符数、表格行、图片覆盖率、乱码比例），只把需要的页送 docling-serve：表格页走 `layout`（不做 OCR，除非 `DOCLING_OCR=true`），扫描页、纯图片页和乱码页走 `ocr`（强制 OCR 覆盖原文字层），其余页保留 pdf.js 文本。同一路由的页合成一个 `page_range` 请求：中间隔着不超过 `DOCLING_MERGE_GAP_PAGES` 页文字页的也合在一起（这些文字页仍用 pdf.js 文本），再按 `DOCLING_PAGE_BATCH_SIZE` 拆。Docling 返回空文本而 pdf.js 有文本的页仍用 pdf.js 文本。pdf.js 那一遍要多读每页的操作符列表（解码图片），比只取文本慢约 2.8 倍，见 docs/evaluation.md「按页分流和并行解析」。在真实 docling-serve 上验证过页码、OCR 和合并；答案质量见 docs/evaluation.md，不能说它比 `pdfjs` 或 `docling` 好。路由规则见 `rag/pdf-page-router.js`，`npm run pdf:route -- <file.pdf\|目录>` 不调用 docling-serve 就能看每页会走哪条路由。其他值在入库时直接报错。上传、`archive-ingest` 和 `vector:reindex` 都走这里。 |
| `PDF_PARAGRAPH_DETECTION` | `true` | 只作用于 pdf.js 路径（包括 `auto` 下保留 pdf.js 文本的页；Docling 和 `rag/chunker.js` 不受影响）。pdf.js 每个视觉行给一个换行；打开后按行的几何信息（行距超过本页中位行距的 1.3 倍、字号或字体变化、首行缩进、列表标记、以句末标点结尾的短行）切出段落，段落之间空一行。段内换行只在前一行不以 `.!?:;`（含中文标点）结尾、下一行以小写字母开头时并成空格；标题、列表项、`Label:` 行和表格行从不合并，中文不合并。行尾连字符只在拆开的是普通小写单词、且文中没有出现带连字符的写法时去掉（`state-of-the-art`、`follow-up` 保留）。`false` 恢复旧的逐行文本，和改动前逐字节相同。默认开启的依据见 docs/evaluation.md「pdf.js 段落识别」：差异不显著，按事先定的非劣效规则通过，不能说更好。切换后重新解析的 PDF 文本和切块都会变，已入库的文档要跑 `npm run vector:reindex -- --from documents --apply` 才会用新切块。 |
| `DOCLING_SERVE_URL` | `http://127.0.0.1:5010` | docling-serve 地址。它在容器里监听 5001，和后端默认端口相同，所以本地映射到 5010；compose 里指向 `http://docling:5001`。 |
| `DOCLING_TIMEOUT_MS` | `300000` | 单个 docling-serve 请求的超时：`DOCLING_PAGE_BATCH_SIZE=0` 的 `docling` 模式下是整个 PDF，分页请求和 `auto` 模式下是一个页段。计时从请求拿到 `DOCLING_MAX_CONCURRENCY` 的名额时开始，排队等名额的时间不算，所以一个 PDF 在 Docling 上花的总时间可以超过它（页段多、并发上传多时）。docling-serve 卡住时：`docling` 模式下一个页段失败就取消同一文档的其余页段；`auto` 模式下超时或连不上会丢掉同一文档还在排队的请求（这些页保留 pdf.js 文本），所以每个文档大约只付一次超时，但同时上传的多个文档仍按名额轮流各付一次。CPU 上一篇 10 页的论文约 12 秒。 |
| `DOCLING_OCR` | `false` | 是否做 OCR。文字型 PDF 不需要，扫描件才打开，会慢很多。`auto` 模式下只作用于 `layout` 路由；`ocr` 路由总是做 OCR，并且覆盖页面原有的文字层（`force_ocr`）。 |
| `DOCLING_FALLBACK` | `pdfjs` | docling-serve 失败时的处理方式：`pdfjs` 改用 pdf.js 解析，并打印原因；`none` 让上传直接失败。`auto` 模式下按请求处理：`pdfjs` 时失败请求的页保留 pdf.js 文本（`docling_failed`），每个文档打印一条只含页码和错误码的警告，超时或连不上时还会丢掉同一文档仍在排队的请求；`none` 时第一个失败取消同一文档的其余请求（排队中和已发出的），上传失败。 |
| `DOCLING_MAX_CONCURRENCY` | `2` | 每个进程同时发往 docling-serve 的请求上限，`docling` 和 `auto` 共用，先到先得，每次放行时重新读取；`0` 或非法值按 2。上限按进程计算：多个实例或 ingest worker 共用一个 docling-serve 时，要把各进程的值加起来和它的 worker 数比。默认值对应 docling-serve 默认的 2 个本地 worker（`DOCLING_SERVE_ENG_LOC_NUM_WORKERS`）：超出的请求只会在 docling-serve 里排队并在那里超时。注意 `PDF_PARSER=docling` 以前没有这个上限，现在同一进程里同时最多转换 2 个请求，docling-serve 的 worker 更多时一起调大。 |
| `DOCLING_PAGE_BATCH_SIZE` | `0` | 每个 docling-serve 请求最多多少页。`0` 不限：`docling` 模式下一个文档一个请求，`auto` 模式下每段连续的路由页一个请求。大于 0 时长文档拆成页段并发转换（受 `DOCLING_MAX_CONCURRENCY` 约束），一个请求的超时最多覆盖这么多页。每个请求都上传整个文件，docling-serve 只转换其中的页段；同一文档的请求共用一份文件副本，排队中的请求不持有副本。数不出页数的 PDF 仍整份发送。 |
| `DOCLING_MERGE_GAP_PAGES` | `0` | 只用于 `auto`。同一 Docling 路由的两段页，中间只隔着不超过这么多页文字页时合成一个请求（docling-serve 每个请求都上传整个文件、付一份固定开销）。夹在中间的文字页 Docling 也会转换，但仍用 pdf.js 文本；另一条 Docling 路由的页总会切断合并。`0`（默认）只合并连续页。30 篇 QASPER 论文上，2 让请求数从 55 降到 34：`DOCLING_MAX_CONCURRENCY=1` 时快 4.5%，默认的并发 2 下反而慢约 6%（请求小，两个 worker 重叠得更好），所以只有并发 1 的部署值得设成 2（docs/evaluation.md「真实 docling-serve 上的验证」）。 |
| `PDF_AUTO_ROUTES` | `layout,ocr` | `PDF_PARSER=auto` 可以选的 Docling 路由，逗号分隔。只写 `layout` 或 `ocr` 就只开一条；`none` 不路由任何页（全部保留 pdf.js 文本，路由报告仍写明本会走哪条路由）。其他值在入库和健康检查时报错。 |
| `PDF_AUTO_TABLE_MIN_ROWS` | `4` | 一页至少多少条表格行才走 `layout`；页内有 "Table N" / "表 N" 标题时 2 条就够。表格行指同一行里两段墨迹之间空白至少 1.5 个字号宽的行（空白前以 `.,;:!?` 等标点结尾的不算）；行间公式（恰好两段，后一段只是公式编号，如 `(3)`、`(4a)`、`(2.1)`、`(3-2)`、`(A.1)`）不算，而以 `212 (48)` 结尾或含多个括号数字的表格行照常计数。默认值是看 30 篇 QASPER 论文定的，见 docs/evaluation.md「按页分流和并行解析」。必须是正整数；这一项和下面三项为空时按默认，越界或不是数字时入库和健康检查都报错。 |
| `PDF_AUTO_MIN_TEXT_CHARS` | `200` | 非空白字符少于这个数、且图片覆盖率达到 `PDF_AUTO_IMAGE_COVERAGE` 的页算扫描页或纯图片页，走 `ocr`。非负整数，`0` 关掉这条规则。 |
| `PDF_AUTO_IMAGE_COVERAGE` | `0.3` | 图片覆盖页面的比例阈值（0 到 1，不含 0），配合上一项判断扫描页。覆盖率按 pdf.js 操作符列表里每张图片画到页面上的面积相加（裁到页面内，最多 1），重叠的图片重复计算，所以只会偏高。 |
| `PDF_AUTO_GARBLED_RATIO` | `0.3` | 乱码字符（U+FFFD、私用区、控制字符，通常是缺少 ToUnicode 映射的字体）占比达到它的页走 `ocr`；字符少于 20 个的页不判断。0 到 1，不含 0。 |
| `PDF_PARSE_WORKERS` | `0` | pdf.js 解析用的 worker_threads 池大小（最大 64，超过按 64；负数或非数字按 0）。`0` 在调用线程里解析，和以前完全一样；大于 0 时文档按 `PDF_PARSE_PAGES_PER_TASK` 切成页段由 worker 并行解析，页面文本和信号与进程内逐字节相同，API 进程的事件循环不再被大 PDF 卡住。每个文档同时最多占用 worker 数个任务，下一个页段要等它自己的页段完成才排队，所以后到的文档只排在每个文档的至多一个页段（每个 worker）后面。每个 worker 有自己的 pdf.js，内存按 worker 数增长。只有多个 PDF 同时解析时才更快，逐个解析没有收益（见 docs/evaluation.md「按页分流和并行解析」）。空闲 worker 不会让进程不退出；应用关停时终止 worker，还在解析的任务以 `PDF_PARSE_POOL_STOPPED`（503）失败。单文件打包的构建没有 worker 文件，要保持 0。 |
| `PDF_PARSE_PAGES_PER_TASK` | `32` | worker 池每个任务的页数，`0` 或非法值按 32。第一个页段单独解析以得到页数，其余页段随后分发。一篇二三十页的论文切小页段收益很小，长文档才有收益。 |
| `PDF_PARSE_TIMEOUT_MS` | `0` | 单个 worker 任务（一个页段）的超时，`0` 不限。从任务拿到 worker 开始计时，排队不算；超时会终止该 worker，任务以 `PDF_PARSE_TIMEOUT`（504）失败，下一个任务换新 worker。进程内解析没有超时。 |
| `PDF_PARSE_WORKER_MAX_OLD_GENERATION_MB` | `0` | 每个 worker 的 V8 老生代上限（`resourceLimits.maxOldGenerationSizeMb`），`0` 用 Node 默认值。超出时该任务以 `PDF_PARSE_WORKER_FAILED`（500）失败，worker 被替换。进程带 `--max-old-space-size`（命令行或 `NODE_OPTIONS`）时，Node 把它用到每个 worker 上，这个设置不起作用，池子启动时打一次警告。 |
| `PORT` | `5001` | 后端监听的端口，留空等同没设置。拆分部署里 `retrieval` 角色默认 5002，模型网关先看 `MODEL_GATEWAY_PORT`。 |
| `FRONTEND_BUILD_DIRECTORY` | 空 | 设置后 API 服务同时托管前端构建产物，单容器部署会用到。静态文件挂在限流和 API 鉴权之前；前端没有客户端路由，所以不做 `index.html` 回退，不会挡住 API 路径。 |
| `RAG_SHARED_STATE` | `memory` | 熔断器、模型并发上限和 claim 评审缓存的状态存在哪里。`memory` 按进程保存，适合单实例；`redis` 让所有指向同一 `REDIS_URL` 的实例共享：一个实例打开的熔断对所有实例生效，并发上限按整个部署计算，评审结论跨实例复用。Redis 不可达时每个实例退回进程内状态，不会让模型调用失败，健康检查的 `checks.sharedState` 会报 `error`。 |
| `REDIS_URL` | `redis://127.0.0.1:6379` | `RAG_SHARED_STATE=redis` 时使用的 Redis。本地可用 `docker compose --profile shared-state up -d` 启动。 |
| `RAG_SHARED_STATE_PREFIX` | `archive_rag:` | 共享状态的 key 前缀，让多个部署或测试共用一个 Redis 时互不干扰。 |
| `AGENT_RUN_MAX_TOKENS` | `100000` | 每次 Agent 运行的模型 token 上限（chat、embedding、rerank 合计，按 LLMOps metric 计）。用完后下一个工具被跳过并写 `budget_limit` trace，运行降级而不报错；`0` 关闭，空值保留默认。见 [agent-rag.md](agent-rag.md#运行预算次数之外的-token成本和时长)。 |
| `AGENT_RUN_MAX_COST_USD` | `0.5` | 每次运行的估算成本上限，只约束有定价的模型；无定价调用记入 `unpricedModelCalls`。 |
| `AGENT_RUN_MAX_DURATION_MS` | `300000` | 每次运行的总时长上限，在步骤边界检查：不再开始新工具，不中断进行中的调用。 |
| `AGENT_PLANNER_ROLLOUT` | `llm` | 谁来规划每个 agent 请求，intent、execution step 和 custom Skill DAG 都跟随它：`llm` 让 LLM 在白名单内规划（intent 在候选里选，只有一个候选时直接用它、不调模型；step 在白名单里排序，DAG 由模型出图），validator 不通过时退回确定性规划，并接上模型的 replanner；`deterministic` 只用规则（规则候选首选项、固定 step schema、确定性图），补救也由规则决定：两步链的第一步没有答出来就重读一次，合同条款任务里缺的字段再查一次。只接受未设置、空值、纯空白、`llm` 或 `deterministic`（去首尾空白、不区分大小写）。`configured`、`guarded_llm`、`shadow` 已在 2026-11-19 删除（`guarded_llm` 和 `llm` 只差记录里的标签；`shadow` 执行确定性规划，再让 LLM 旁路规划一次，结果没有任何地方读取；`configured` 改读下一行的两个变量）：这三个值和其他任何取值（拼错的值以前静默当作 `llm`，也就是让模型规划）都让 `createAppServices` 在建任何服务之前拒绝，错误码 `AGENT_PLANNER_ROLLOUT_REMOVED`，所以单体、split 部署的 api 和 agent 角色、建 `createApp` 的 eval runner 都拒绝启动；`rollout:readiness` 照样生成报告，planner runtime 一项不通过。`server/.env` 里如果写了这三个值之一，要先改成 `llm` 或 `deterministic`。 |
| `AGENT_INTENT_PLANNER`、`AGENT_EXECUTION_PLANNER` | 不再读取 | **已删除**（2026-11-19）：原来只在 `AGENT_PLANNER_ROLLOUT=configured` 时分别选择 intent 规划器和 execution 规划器（后者也决定 DAG 规划器和 replanner），其他取值下一直被忽略。`configured` 删除后没有任何代码读取它们，设了也没有效果，不会拒绝启动。 |
| `AGENT_SKILL_GRAPH_ROLLOUT` | 未设置（`off`、`shadow` 已删除） | **不再选择任何东西**（ADR 0001 阶段 8，2026-11-13）：custom Skill 阶段只由 typed DAG 执行，V1 chain 和 `off`、`shadow` 两个取值都已删除。只接受未设置、空值、纯空白或 `guarded`（去首尾空白、不区分大小写）；`off`、`shadow` 和其他任何取值（拼错的值以前静默落到 `off`）都让 `server.js`、`startServiceRole`、`createAppServices` 和每个把计划或图交给 LangGraph 的入口拒绝，错误码 `AGENT_SKILL_GRAPH_ROLLOUT_REMOVED`（检查位置与下面两行相同）。`server/.env` 里如果写了 `off` 或 `shadow`，要先删掉。现状：DAG 由谁规划跟随 `AGENT_PLANNER_ROLLOUT`，LLM 规划失败退回确定性图。候选来自经 `accessScope` / `docIds` 核验、且有显式 typed contract 的已注册原子 Skill catalog，不由 intent/组合 chain 独占。确定性图在规划时不按调用预算拒绝，付不起的 node 在启动时跳过；因其他原因整张被拒时不执行任何 Skill，逐个记录原因。不会将 built-in/document/Web/capability 阶段纳入同一张 DAG。详见 [agent-rag.md](agent-rag.md#custom-skill-执行typed-dag)。 |
| `AGENT_RUNTIME` | 未设置（已删除） | **已删除**（ADR 0001 阶段 6，2026-10-16）：用户提前结束了回退窗口，原生图调度器和 `native` 取值都已删除。只接受未设置、空值、纯空白或 `langgraph`（去首尾空白、不区分大小写）；其他任何取值（`native`、`lang-graph` 之类的拼错、`true` 等）都让 `server.js` 和 `startServiceRole`（split 部署的每个角色）拒绝启动，`createAppServices` 也在建任何服务之前拒绝（所有进程内 app，包括建 `createApp` 的 eval runner；压测不把 `AGENT_RUNTIME` 交给子进程），错误码 `AGENT_RUNTIME_REMOVED`，不会静默改跑 LangGraph。不建 app、直接调用 `runAgentRag` 的 eval runner（`eval:trajectory`、`eval:planner` 等）在请求要把图交给 LangGraph 时拒绝（外层计划的入口、custom-Skill stage、执行器，与 LangSmith 守卫同一位置），报告里是错误，不会被当成 native 的证据；阶段 7 起每个走到外层计划的请求都调度图，所以文档问答也在检查范围内（阶段 6 时不调度图的请求不检查）。`chat-mcp.js`、`ingest-worker.mjs` 不跑图，不检查。没有运行时回退开关，恢复原生调度器只能 `git revert` 阶段 6 的提交；没有剩下的运维回退开关（`AGENT_SKILL_GRAPH_ROLLOUT=off` 回到 V1 顺序链的做法已在阶段 8 删除，`AGENT_UNIFIED_GRAPH_ROLLOUT` 选择的 v3 统一图已在阶段 10 删除）。现状：需要持久状态与中断的图只有 custom Skill DAG，由 LangGraph.js 调度（`rag/langgraph/run-execution-graph.js`）；单个 node 的执行、准入和收尾仍是 `agent-execution-graph-node.js`、`agent-execution-graph-runner.js` 的同一批函数；规划、graph checkpoint、replan、审批表与回放矩阵不变。V1 外层执行计划与 `/chat/stream` 自阶段 7（2026-11-13）起也只走 LangGraph（见下一行 `AGENT_OUTER_PLAN_RUNTIME`，已删除），agent 只有这一种运行方式。与已删除的原生调度器相比，已知差异只来自 LangGraph 的 superstep 屏障（并行兄弟节点的 step/事件/trace 先后、取消停在哪个 superstep、fail_fast 与预算在原生本身就有竞争的分支），逐条列在 `rag/langgraph/run-execution-graph.js` 头注释；其余行为由删除前从原生一侧冻结的 golden（`server/test/fixtures/graph-goldens/`）钉住，不是对任意图形状的承诺。custom-Skill DAG 的节点在 `/chat/stream` 路由的生成器（`streamAgentRun`）绑定的事件 sink 里发出 trace step（在外层计划的 `custom_skills` 节点里，经该节点的中继），SSE 字节与迁移前一致。LangGraph 线程记录写在 run 行私有的 `result.__langGraphCheckpoint`（始终是根命名空间 `""`），只放回执与中断的公开 id，不进任何公开投影。写放大的三条规则都已接入：执行器的 saver 每个命名空间只保留最新 2 个 checkpoint（`LANGGRAPH_CHECKPOINT_RETENTION`）；无变化的线程写在 run cursor 上不读库；custom-Skill DAG 结算（completed/partial）的那次 checkpoint 保存，以及 `failRun`（失败/取消的 run），在同一 CAS 里丢弃线程记录，完成的 run 只剩一个 `null` 墓碑。真库 `pg_stat_statements` 实测（PostgreSQL 18，2 节点 guarded custom Skill `/chat`，owner 路径）：比原生调度器多 7 次无事件 CAS、1 次 run 读、1 次事件表读，完成后 `result` 11,860 → 11,894 字节，运行中单次写入的最大线程记录 2,975 字节。LangSmith 追踪变量为 `"true"` 时 `server.js` 拒绝启动；即便绕过启动检查，外层计划和 custom-Skill DAG 在构建之前也拒绝执行（阶段 7 起普通文档问答也建外层计划图，同样被拒绝：`/chat/stream` 在 run 创建前给出 `error`、`done` 两帧，`/chat` 把 run 置为 failed）。 |
| `AGENT_OUTER_PLAN_RUNTIME` | 未设置（已删除） | **已删除**（ADR 0001 阶段 7，2026-11-13）：用户决定 agent 只保留 LangGraph 一种运行方式，外层计划的原生循环和 `native` 取值都已删除。只接受未设置、空值、纯空白或 `langgraph`（去首尾空白、不区分大小写）；其他任何取值（`native`、`pregel` 之类的拼错等）都让 `server.js`、`startServiceRole`、`createAppServices` 和每个把计划或图交给 LangGraph 的入口拒绝，错误码 `AGENT_OUTER_PLAN_RUNTIME_REMOVED`（检查位置与上一行 `AGENT_RUNTIME` 相同，另加外层计划的入口）。注意：阶段 7 之前拼错的值会静默落到 native，现在拒绝启动；`server/.env` 里如果写了 `AGENT_OUTER_PLAN_RUNTIME=native`，要删掉。现状：V1 外层执行计划（各阶段按校验后计划的顺序执行：内置 Skill 与 Capability → custom Skills → document loop → Web 兜底）一律由 LangGraph 底层 Pregel 图调度（`rag/langgraph/execution-plan-graph.js`：按计划形状只编译一次，请求状态放在 `config.configurable`；未选中 Skill 的五个内置阶段静态剪掉；阶段体不变，不带 checkpointer，仍由 step 持久化续跑），`/chat/stream` 只有一条路径，经 `graph.stream(streamMode ["updates","custom"])` 中继（`rag/langgraph/agent-stream.js`，SSE 字节与删除前的 native 分支一致，答案 token 仍不出服务器；阶段内发出的事件到达客户端的延迟实测 0–1 ms，不攒批）。代价是知情接受的，10% 的压测硬门没有重测也没有通过：进程内每次运行多约 0.29 ms CPU（0.605 → 0.894 ms，2026-11-13 实测）；阶段 5 的压测（pgvector、owner 路径、模型 0 ms、并发 1）是每请求 CPU 中位数 5.68 → 6.68 ms（+17.6%），p95 9.3 → 10.5 ms（+13%），阶段 7 没有重跑压测；真实模型下一次回答约 2.4 s，这部分开销看不出来。回答 agent 请求的进程加载 `@langchain/*`（实测一次性约 115 ms、RSS 82 → 143 MB；默认的 LLM 规划器本来就加载 LangChain core，其上只多约 50 ms、21 MB；`node server.js` 启动的单体和 agent 角色在开始监听后就在后台加载，不等第一个请求）；api 边缘层、ingest worker、检索层、模型网关不加载。等价证据：删除之前从原生一侧冻结的 golden（`server/test/fixtures/graph-goldens/` 下 `langgraph-execution-plan-graph`、`langgraph-chat-stream`、`langgraph-routes`，提交 3313b40b），现在这些套件只在 LangGraph 上跑一次并对照 golden。没有运行时回退开关，恢复原生循环只能 `git revert` 阶段 7 的删除提交。split 部署下每个 tier 都做同样的启动检查。 |
| `AGENT_UNIFIED_GRAPH_ROLLOUT` | 未设置（`guarded`、`shadow` 已删除） | **不再选择任何东西**（ADR 0001 阶段 10，2026-11-14）：v3 统一图（把整个请求规划成一张图的第二种回答方式）已删除，每个请求都由外层执行计划回答。只接受未设置、空值、纯空白或 `off`（去首尾空白、不区分大小写）；`guarded`、`shadow` 和其他任何取值（拼错的值以前静默当作 `off`）都让 `server.js`、`startServiceRole`、`createAppServices` 和每个把计划或图交给 LangGraph 的入口拒绝，错误码 `AGENT_UNIFIED_GRAPH_ROLLOUT_REMOVED`（检查位置与上面两行相同）。从没开过 v3 的部署不用改配置；`server/.env` 里如果写了 `guarded` 或 `shadow`，要先删掉或改成 `off`。开过 `guarded` 的部署可能还存着 v3 的 run。2026-12-22 起没有专门处理它们的代码：它们的 v2 checkpoint 封不回去，通用检查拒绝它们，不续跑，不运行节点，不决定审批门。已经结束的（完成、失败、取消）不动；续接任何一个已存 run 的请求都新建一个 run，原 run 不动。没结束的由启动恢复交给人，原因是 `checkpoint_digest_mismatch`（`AGENT_RUN_RECOVERY_MODE=manual` 时是 `server_startup_recovery`），已经收尾成向用户提问的也在内。例外是被更早一次启动恢复领取过、之后没有落定的 run：启动恢复跳过它，它一直停在 `running`，不进恢复列表，也不能取消。对已存 run 的审批门做决定、重试它的步骤都返回 409（响应体只有消息，没有错误码），什么都不写。人只能取消列出来的 run（`AGENT_RUN_RECOVERY_MODE=off` 时没有启动恢复，不会列出来）。想让停在审批门上的 run 得到决定，要在升级之前批准或拒绝；升级时先停旧版本再起新版本。逐条行为和查数据库的 SQL 见 [ADR 0001](adr/0001-langgraph-runtime.md) 的“2026-12-22：删除已存 v3 run 的专用代码”。 |
| `AGENT_UNIFIED_GRAPH_CAPABILITIES` | 不再读取 | **已删除**（ADR 0001 阶段 10，2026-11-14）：原来是 v3 统一图可以直接调用的 Capability 白名单。v3 统一图删除后没有任何代码读取它，设了也没有效果，不会拒绝启动。 |
| `RAG_PROMPT_VERSION` | `v3` | Prompt 版本；`server/.env.example` 当前显式设置为 `v2`。实际用到的模板以 `id@version#fingerprint` 记录在 LLMOps 事件、`agentObservability.promptTemplates` 和评测报告里（见 `docs/agent-rag.md` 的“Prompt 模板版本”）。 |
| `STARTUP_HEALTH_STRICT` | `false` | 健康检查失败时是否阻止启动。 |

arXiv topic 导入使用公开 Atom API，不需要额外 API key；后端需要能访问 `https://export.arxiv.org/api/query` 和对应 PDF URL。

Web 界面只在用户点击文档列表里某份文档的“查找相关 arXiv 论文”（英文界面 “Find related arXiv papers”）时才请求文档的 arXiv 推荐，上传文档不会触发；直接调用 `GET /documents/:docId/arxiv/suggestions` 的 API 客户端同样会查询 arXiv（对话里的 arXiv 导入另走 `arxiv.import_topic` 审批门）。这一次请求让后端把该文档清理后的主题（最多 4 个词，取自文档 profile 的标签和摘要关键词，已去掉私密实体和内部术语；一个词都不剩时不发请求）作为检索词发给 `https://export.arxiv.org/api/query`，并记录一条 `external_recommendation` task。返回的论文默认一篇都不勾选，用户勾选并点 Import 之后才下载和导入。删除或清空文档（包括移进回收站）时，会删除该文档的这条 task。只有能上传文档的用户看得到这个按钮，从 arXiv 导入的文档没有这个按钮。

## Evaluation evidence 配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `EVAL_TARGET_COMMIT_SHA` | 当前 `HEAD` | CI 可显式绑定评测 target SHA；若设置值与 checkout 的 `HEAD` 不一致，runner 会失败而不是生成错误 lineage。 |
| `EVAL_EVIDENCE_PROFILE` | 各 runner 的默认 profile | 写入公开 `evidence.profile`；完整发布 workflow 固定为 `release`。 |

`eval:robust-suite` 会在同一次运行内自行传递 suite ID、run ID 和 config hash，不需要手工设置 suite 环境变量。严格发布 freshness 默认是 `24` 小时，可用 `npm run release:gate -- --max-age-hours <hours>` 临时覆盖；target commit 也可通过 `--target-commit <sha>` 显式指定。完整 CLI 和 lineage 合同见 [evaluation.md](evaluation.md#release-evidence-gate)。

把 Skill graph 设为 `guarded` 不等于通过上线门禁。`rollout:readiness` 会同时要求运行环境为 `guarded`、真实模型的 `planner_dynamic_skill_graph` case 通过，以及两次真实 HTTP `/chat` 的 guarded DAG smoke 通过；`release:gate` 还校验同一目标提交的报告 lineage。

## Model/provider registry

`server/rag/model-providers/` 是 provider/model registry 和 runtime route resolver。`server/rag/openai.js` 通过它选择 chat/embedding model name；LLM intent/execution planner 会把公开 `modelRoute` 写入 observability；LLMOps metrics 也复用同一份公开 `modelRoute` 作为 completion/embedding/rerank 的聚合维度；cross-encoder rerank 在 `RAG_CROSS_ENCODER_MODEL` 未显式配置时，可以从 registry route 读取 model name。

默认 registry 从现有变量生成 OpenAI routes：

| Route | Capability | 默认模型来源 |
| --- | --- | --- |
| `chat.default` | `chat` | `OPENAI_CHAT_MODEL` |
| `embedding.default` | `embedding` | `OPENAI_EMBEDDING_MODEL` |
| `planner.intent.default` | `intent_planner` | `OPENAI_PLANNER_MODEL` 或 `OPENAI_CHAT_MODEL` |
| `planner.execution.default` | `execution_planner` | `OPENAI_PLANNER_MODEL` 或 `OPENAI_CHAT_MODEL` |

每个 model contract 记录 stable model id、provider model name、capabilities、latency、pricing 和 workspace policy tags。Route resolution 支持 primary/fallback model，以及 workspace policy 的 allowed/blocked model/provider ids 和 required policy tags。后续接线多 provider 或 fallback 时，应复用这个 registry，而不是在 OpenAI、planner、embedding、rerank 模块各自解析一套模型配置。

公开 `modelRoute` metadata 只包含 route/model/provider id、状态、candidate/fallback/rejected model ids，不包含 API key、secret ref value、transport、prompt、pricing rate 或内部 model name。当前 registry 负责模型选择，LLMOps metric contract 负责把公开 route、latency、status、输入/输出规模、token usage/source、estimated cost/pricing source 和 report-only latency SLO 写入 observability；annotation、alert 和单次调用的预算由 `server/rag/llmops-policy.js` 按 `RAG_LLMOPS_*` 处理（见下面的 Observability）。

## 存储配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `POSTGRES_DATABASE_URL` | 空 | 文档、会话记忆和长期记忆共用连接。 |
| `POSTGRES_SSL_ENABLED` | `false` | PostgreSQL 是否启用 SSL。关闭时什么都不变：不传 ssl 选项，连接串里自己的 `sslmode`（若有）按 node-pg 的规则生效。 |
| `POSTGRES_SSL_MODE` | `verify-full` | SSL 开启时怎样校验服务端证书，作用于运行时连接池、角色拆分的 owner 池、LISTEN 专用连接和只读副本的读池、轮询池。`verify-full`：校验证书链和主机名；`verify-ca`：只校验证书链、不比对主机名，必须配 `POSTGRES_SSL_CA_FILE`（公共 CA 签出的链证明不了是谁的服务器）；`no-verify`：不校验（这个变量出现之前的行为，显式退回）。其他值在建池时拒绝（`POSTGRES_SSL_MODE_INVALID`），SSL 关闭时也校验，不会静默回退。**默认行为变化**：以前开 SSL 就是不校验，现在默认 `verify-full`，自签证书要配 CA 文件或显式设 `no-verify`。SSL 开启时连接串（包括 `POSTGRES_MIGRATION_DATABASE_URL` 和每个副本 URL）不能再带 `ssl`、`sslmode`、`sslrootcert`、`sslcert`、`sslkey`、`uselibpqcompat`：node-pg 会让这些参数整个覆盖显式的 ssl 选项，`?sslmode=no-verify` 就能悄悄关掉校验，所以直接拒绝（`POSTGRES_SSL_CONNECTION_STRING_CONFLICT`，报错只点名变量，不带 URL）。要用连接串里的 TLS 设置，就关掉 `POSTGRES_SSL_ENABLED`。`/health` 在 SSL 开启时多一项 `checks.postgresTls`：`verify-*` 为 ok，`no-verify` 为 warning，任何连接会被拒绝时为 error。 |
| `POSTGRES_SSL_CA_FILE` | 空 | PEM 格式的 CA 证书文件，建池时读取，替代 Node 自带的受信 CA（`verify-full` 和 `verify-ca`）；`no-verify` 忽略它。读不到（`POSTGRES_SSL_CA_FILE_UNREADABLE`）或里面没有证书（`POSTGRES_SSL_CA_FILE_INVALID`）都拒绝建池，报错不带路径。 |
| `LONG_MEMORY_DATABASE_URL` / `LONG_MEMORY_POSTGRES_SSL_ENABLED` | 空 / `false` | `POSTGRES_DATABASE_URL` 和 `POSTGRES_SSL_ENABLED` 的旧名，只在新名没有设置时读取。它们管的是全部 PostgreSQL 存储，不只是长期记忆。 |
| `POSTGRES_ROW_LEVEL_SECURITY` | `enforce` | 行级安全。`enforce` 让带访问范围的请求和后台任务在租户角色下执行，数据库拒绝其他租户的行；`off` 时语句不切到租户角色：不开角色拆分时保持 owner 连接（策略仍在，但 owner 绕过）。无法识别的值按 `enforce` 处理。`enforce` 下 `@@` 用不上 GIN，租户的全文检索交给以表所有者身份运行的函数排序候选：默认的 BM25（以及开着剪枝的 `ts_rank_cd` 多文档检索）走迁移 030 的 `<表>_sparse_search`，只有 `ts_rank_cd` 且剪枝关闭时的多文档检索走迁移 014/033 的 `<表>_sparse_rank`。两个函数都只排租户在文档表里能看到的文档，返回的行仍由策略过滤；健康检查会确认租户角色能执行用到的函数。 |
| `POSTGRES_TENANT_ROLE` | `archive_rag_tenant` | 行级安全使用的租户角色名（小写标识符）。迁移会创建它，并把它授予应用登录角色。出现以下任一情况，健康检查 `checks.rowLevelSecurity` 都报 error：它是 SUPERUSER 或 BYPASSRLS；它拥有、或通过成员关系拥有当前 schema 里的某张表；它能读写一张没有 `tenant_isolation` 策略的表。迁移 016 的 index version 注册表和 pointer 表，以及扩展自带的关系（例如 `pg_stat_statements` 默认授权给 PUBLIC 的视图）不算在内。报 error 后，`/ready` 返回 503；`STARTUP_HEALTH_STRICT=true` 时服务拒绝启动。 |
| `POSTGRES_ROW_LEVEL_SECURITY_OFF_CONFIRMED` | 空 | 开着 API auth 又设了 `POSTGRES_ROW_LEVEL_SECURITY=off` 时，`checks.rowLevelSecurity` 报 error；只有设为 `true`（不区分大小写）才放行，此时报 `disabled` 并带 `acknowledged: true`。auth 关闭时不起作用。 |
| `POSTGRES_TENANT_CONTEXT` | `lenient` | `strict`：在 `POSTGRES_ROW_LEVEL_SECURITY=enforce` 下，一条没有绑定任何上下文（请求、任务、系统或租户）的语句直接报 `ARCHIVE_RAG_TENANT_CONTEXT_MISSING`，不再以 owner 身份执行，异步上下文丢失时也不会绕过策略。`lenient` 保持原行为。其他值拒绝启动。评测脚本在顶层直接调用 store，不要在评测读取的 `.env` 里设 `strict`。 |
| `POSTGRES_MIGRATION_DATABASE_URL` | 空 | 设置后开启数据库角色拆分：这个 owner 登录只用来跑迁移和 DDL（建、删、清空索引版本表等），外加 `npm run audit:verify` 读取 `schema_migrations`，每个进程最多 2 个连接；`POSTGRES_DATABASE_URL` 换成一个不拥有任何表、NOSUPERUSER、NOBYPASSRLS、建议 NOINHERIT 的运行时登录。系统和不带租户的语句切到 `POSTGRES_SYSTEM_ROLE` 执行，租户语句切到租户角色（`POSTGRES_ROW_LEVEL_SECURITY=off` 时切到 `POSTGRES_SYSTEM_ROLE`），什么都没绑定的语句以运行时登录执行、因没有表权限而报错，上下文丢失时不再读到所有租户。每个进程（各 tier、ingest worker、CLI、MCP）都要同时配两个 URL。 |
| `POSTGRES_SYSTEM_ROLE` | `archive_rag_system` | 迁移 035 创建的 NOLOGIN 系统角色（小写标识符，不能与租户角色相同），带每张 RLS 表的 `system_access` 策略。迁移需要 `CREATEROLE`，否则由 DBA 先执行 `CREATE ROLE archive_rag_system NOLOGIN`。不开拆分时也会创建，但不起作用。 |
| `POSTGRES_POOL_MAX` | `10` | 主库连接池上限（node-pg 默认值）。 |
| `POSTGRES_CONNECTION_TIMEOUT_MS` | `0` | 建立连接和等待空闲连接的上限；`0` 为 node-pg 默认的不限。生产环境建议 5000–10000。 |
| `POSTGRES_STATEMENT_TIMEOUT_MS` / `POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `0` / `0` | 租户语句、租户事务（以及副本读）的 `statement_timeout` 和 `idle_in_transaction_session_timeout`，在原有的租户设置步骤里以绑定参数设置，不增加往返。`0` 保留数据库自身的值。系统工作（迁移、建索引、恢复扫描）不受影响。 |
| `DOCUMENTS_POSTGRES_TABLE` | `rag_documents` | 文档表。 |
| `SESSION_MEMORY_POSTGRES_TABLE` | `rag_session_memory` | 会话记忆表。 |
| `LONG_MEMORY_POSTGRES_TABLE` | `long_memory_items` | 长期记忆表。 |
| `RAG_LONG_MEMORY_ENABLED` | PostgreSQL configured -> `true`，否则 `false` | 是否启用长期记忆；显式设为 `false` 会覆盖 PostgreSQL 默认开启。 |
| `RAG_AGENT_EXPERIENCE_MEMORY_ENABLED` | long memory enabled -> `true`，否则 `false` | 是否启用 Agent experience memory；只作为规划提示，不作为文档证据，依赖 long memory。 |
| `TASK_STORE_PROVIDER` | `auto` | task/job 存储；`auto` 在 PostgreSQL 配好时使用 `postgres`，否则使用 `memory`。 |
| `TASKS_POSTGRES_TABLE` | `rag_tasks` | task/job 当前快照表。 |
| `TASK_EVENTS_POSTGRES_TABLE` | `rag_task_events` | task/job 审计事件表。 |
| `AGENT_RUN_STORE_PROVIDER` | `auto` | Agent run 存储；`auto` 在 PostgreSQL 配好时使用 `postgres`，否则使用 `memory`。 |
| `AGENT_RUN_RECOVERY_MODE` | PostgreSQL-backed run store 时为 `auto`，否则 `manual` | Agent run 启动恢复模式。`auto`（PostgreSQL-backed run store 的默认值）自己只做一件事：续跑符合条件的 custom Skill 图（外层计划恰好只有 `custom_skills`，其他条件见 [agent-rag.md](agent-rag.md)；已删除的 v3 图不续跑）。其余中断的 run 一般转人工。已标过人工、仍在等待的 run 会被跳过、状态不变；续跑的领取记录里没有租约 epoch 的 custom Skill 图（例如加执行租约之前的版本写下的）也会被跳过、状态不变，所以可能一直停在 `running`。带租约 epoch 的领取，在原执行者的租约过期后不再挡住下一次扫描（领取之后已经停下来等用户的 run 除外）：仍符合续跑条件的图重新领取并续跑，否则转人工并记下原因。标过人工之后又被批准或重试、执行中再次中断的 run，在原执行者的租约过期后由下一次扫描重新转人工。租约见 [agent-leases.md](agent-leases.md)。它不单独重放任何 step（单步重放在 ADR 0001 阶段 9 删除，此前只有旧 V1 chain 的 `custom_skill` step 能走到）。非持久化 run store 默认 `manual`。`document_rag`、`follow_up_retrieval`、`research_question` 都调用真实 `ragService.chat`，中断后不重放、一般转人工，包括旧记录未持久化 replay metadata 的情况。三类都传 `memoryWrites: false`（agent 请求结束后统一记一次用户的交流）；但注入的 `ragService` 或旧的文档 Skill 不一定遵守这个选项，所以三类 step 的 replay 元数据都保持不变；显式 `manual` 只标记 recoverable run 等待人工处理（同样跳过上面两种），`auto` 遇到审批、没有图可续或图对不上账的 run 一般回落人工，`off` 跳过 agent run 的启动恢复（后台任务不受这个设置影响，启动时照样重新调度）。失败步骤仍可显式 `retry_failed_step`，哪类 step 可以由 replay safety matrix 决定（`custom_skill` 是图节点，不可以；`web_search`、`arxiv_import` 要走审批后的 `capability_call` step，也不可以）；重试不写记忆。 |
| `AGENT_RUNS_POSTGRES_TABLE` | `rag_agent_runs` | Agent run 当前快照表。 |
| `AGENT_RUN_EVENTS_POSTGRES_TABLE` | `rag_agent_run_events` | Agent run 审计事件表。 |
| `WORKSPACE_ARTIFACT_STORE_PROVIDER` | `auto` | Workspace artifact 存储；`auto` 在 PostgreSQL 配好时使用 `postgres`，否则回退到 `memory`。 |
| `WORKSPACE_ARTIFACTS_POSTGRES_TABLE` | `rag_workspace_artifacts` | 生成报告、摘要和文档集合 artifact 的持久化表。 |
| `ADMIN_AUDIT_STORE_PROVIDER` | `auto` | Admin audit 存储；`auto` 在 PostgreSQL 配好时使用 append-only PostgreSQL event store，否则使用内存 ring buffer。 |
| `ADMIN_AUDIT_EVENTS_POSTGRES_TABLE` | `rag_admin_audit_events` | Admin authorization audit append-only 事件表。 |
| `ADMIN_AUDIT_RETENTION_DAYS` | `90` | PostgreSQL admin audit retention；设为 `0` 可关闭自动裁剪。 |
| `RAG_DATA_DIRECTORY` | `server/data/rag` | `local` 向量库的索引文件和单机模式的文档所在的目录。它的上一级目录还放 trace（`rag-observability/`）和租户密钥。 |
| `UPLOADS_DIRECTORY` / `UPLOAD_SESSION_DIRECTORY` | `server/uploads` / `server/upload-sessions` | 上传文件的工作目录，和分片上传会话的目录。这两项和 `RAG_DATA_DIRECTORY` 的默认目录还不存在、源码目录又不可写时，改用系统的用户数据目录。 |
| `DOCCOMPARE_STANDALONE` | 空（关） | 只认 `1`：单机模式，不用 PostgreSQL。文档和本地向量索引存成 `RAG_DATA_DIRECTORY` 里的文件；会话、任务、agent run、artifact 和 admin audit 只在内存里，重启就丢；长期记忆关闭。它会覆盖 `POSTGRES_DATABASE_URL`、`VECTOR_STORE_PROVIDER` 和各个 `*_STORE_PROVIDER`。没有行级安全，只适合单租户；检索层和独立入库 worker 不能在这个模式下运行。 |
| `DOCUMENT_STORE_PROVIDER` / `SESSION_MEMORY_STORE_PROVIDER` | `postgres` / `postgres` | 只告诉健康检查装的是哪种文档注册表（`postgres` 或 `filesystem`）和会话记忆（`postgres` 或 `memory`），不切换存储。单机模式会自动设好，不用手动改。 |

Agent experience memory 只进入 planner hints，不进入 citations/evidence。写入策略集中在后端：成功 run 只有在完成、未等待审批/澄清、且有文档证据或 claim support 时才会写入规划经验；负反馈只把 `citation_error`、`hallucination`、`incomplete` 写成严格核验证据的提示；普通 helpful feedback 不写。每个 user/workspace 最多保留 40 条经验，旧记录会在新写入后裁剪。`/chat` 的 `agentObservability.experienceMemory.write` 和 `/feedback` 的 `agentExperienceMemory` 会报告 `status`、`writeAttempted`、`skippedReason`、`storedCount`、`prunedCount` 和已脱敏的 `storedRecords`。

### 数据库行级安全

各个 store 在应用层按 user/workspace 过滤。迁移 `013_enable_tenant_row_level_security.sql` 让 PostgreSQL 也执行同样的规则，这样即使某条查询漏写了过滤条件，也读不到、写不进其他租户的行。

- **覆盖的表**：文档、切块、任务、任务事件、Agent run、run 事件、审批快照、workspace artifacts、长期记忆（迁移 013），ingest jobs 及其阶段产物（015/017），会话记忆（031），admin audit（032：租户只读本 workspace 的事件，没有 workspace 时只读自己的；只能追加以自己名义的记录，不能改也不能删），答案反馈（034）。文档、切块、ingest jobs 及其阶段产物沿用 `documentMatchesAccessScope` 的规则（owner 和 workspace 都为空的行对任何租户不可见）；admin audit 按上面括号里的规则；其余表按 `(user, workspace)` 精确匹配；长期记忆按同一用户匹配，迁移 045/046 起还看 workspace（见下面的 `LONG_MEMORY_SCOPE`）。
- **会话记忆**：session id 由客户端选择，本身不是租户边界。开启 API auth 时，`rag/memory.js` 把会话存在 `tenant:` + sha256(userId \0 workspaceId \0 sessionId) 下，所有 session store（PostgreSQL、内存、standalone）都一样，所以两个租户用同一个 sessionId 是两个会话，同一用户在两个 workspace 也是两个会话；读、写、`DELETE /sessions/:sessionId` 都按调用方的 scope 推导同一个 key（没传 scope 的调用用当前数据库租户）。迁移 031 再加 `owner_user_id` / `workspace_id` 列和 `tenant_isolation` 策略，PostgreSQL store 按当前数据库租户写 owner 列，一条语句追加这一轮并只留最近 6 条（同一会话同时写入的几轮都会保留），租户角色即使直接写 SQL 也读不到、改不了、删不掉别的租户的会话行。关闭 auth 时仍用原始 sessionId（客户端可以在 chat 里指定用户、DELETE 时不指定，两者要指向同一会话；网页界面从不发送 userId）；没有租户的调用方（auth 关闭，或既无 user 也无 workspace 的凭据）传来以 `tenant:` 开头的 sessionId 时不对应任何会话，否则拿到别人的 user、workspace 和 sessionId 就能直接按推导出的 key 读写那个会话。split 部署里各 tier 的 `API_AUTH_ENABLED` 要一致，否则后台任务（存储的 scope 不带 `authenticated`）推导的 key 会不同。迁移前写入的会话行 owner 为空：租户看不到，只有 owner 路径（例如 auth 关闭且不带 userId 和 workspace、系统工作）能读；升级后租户丢失升级前会话的上下文，这些行由在系统上下文（`runAsDatabaseSystem`）里运行的 6 小时 TTL 清理删除。租户对这种不可见行的 upsert 会被策略拒绝，此时该轮不记录、回答照常返回。
- **四种上下文**：`tenant`（切到租户角色）、`system`（`runAsDatabaseSystem`）、`unscoped`（请求或任务的范围里没有租户，例如 auth 关闭、单个共享 token 或平台 admin 路由上既没有 user 也没有 workspace 的请求）、`unbound`（什么都没绑定）。不开角色拆分时后三种都以 owner 身份执行（开启时见上面的 `POSTGRES_MIGRATION_DATABASE_URL`）；`POSTGRES_TENANT_CONTEXT=strict` 时 `unbound` 直接报错。
- **`_sparse_rank` 函数**：迁移 033 重建了每张切块表的 `_sparse_rank`，在租户角色下先按文档表的策略收窄 doc id，直接拿别的租户的 id 调用也排不出任何结果。
- **生效方式**：鉴权之后的中间件把请求的访问范围放进 `AsyncLocalStorage`。`rag/postgres.js` 看到租户时，把这条语句放进一个短事务：`SET LOCAL ROLE` 切到租户角色，并设置 `archive_rag.user_id` / `archive_rag.workspace_id`，事务结束后自动恢复，不会残留在连接池里。
- **后台任务**：任务执行和启动时的 Agent run 恢复，都以该记录自己的范围作为租户。
- **以 owner 身份执行的工作**（`runAsDatabaseSystem`，不开角色拆分时；开启时见上面的 `POSTGRES_MIGRATION_DATABASE_URL`）：迁移、进程级缓存加载（文档 registry）、pgvector 表结构检查和状态统计、跨租户的恢复扫描。
- **不带范围的请求**：鉴权关闭且既不带 user 也不带 workspace（例如 `x-user-id` / `x-workspace-id`）的请求没有租户，不开角色拆分时仍以 owner 身份执行，与之前一样；开启时切到 `POSTGRES_SYSTEM_ROLE`。
- **权限要求**：应用登录角色需要 `CREATEROLE`（或由 DBA 预先创建租户角色并授予它）。迁移 035 还要建系统角色 `POSTGRES_SYSTEM_ROLE`（默认 `archive_rag_system`），即使不开角色拆分也一样；迁移登录没有 `CREATEROLE` 时，升级前由 DBA 执行 `CREATE ROLE archive_rag_system NOLOGIN`，否则迁移会带提示失败、服务不启动。表的 owner 不受策略约束（`ENABLE`，而不是 `FORCE ROW LEVEL SECURITY`）。
- **新表**：新增的应用表必须在迁移里 `GRANT` 给租户角色；需要隔离的表还要加 `tenant_isolation` 策略。否则租户请求访问它会报权限错误，即失败时拒绝访问。
- **健康检查**：`checks.rowLevelSecurity` 以一个探测租户真实执行一次，确认能切到租户角色、上面列出的每张表（含会话记忆表和各索引版本的切块与 BM25 统计表）都带策略；任一条件不满足即报 `error`。

**切换到角色拆分**：(1) 建运行时登录，例如 `CREATE ROLE app LOGIN NOINHERIT PASSWORD '...'` 并授予 CONNECT；新库可以直接用 `deploy/postgres/create-split-roles.sql`（`-v owner_password=... -v runtime_password=...`）。(2) 所有进程把 `POSTGRES_MIGRATION_DATABASE_URL` 设为原来的 owner URL，`POSTGRES_DATABASE_URL` 设为运行时登录。(3) 重启：首次启动时迁移把租户角色和系统角色授予运行时登录（owner 需要对这两个角色有 ADMIN，或是超级用户，或由 DBA 预先授予）。(4) 确认 `checks.rowLevelSecurity.roleSplit.status` 为 `ok`。回滚：去掉 `POSTGRES_MIGRATION_DATABASE_URL`，把 `POSTGRES_DATABASE_URL` 改回 owner。不开拆分时，健康检查的 `roleSplit` 字段给出 warning（登录角色就是表的 owner），不影响整体状态。

已知边界：

- 租户靠异步上下文传递。如果某个中间件从流回调里继续请求链（例如 multer 的内存存储），上下文会丢失；上传路由在 multer 之后重新绑定了租户。默认（`lenient`）且不开角色拆分时，丢失上下文的查询回落到 owner 身份，只剩应用层过滤；`POSTGRES_TENANT_CONTEXT=strict` 时这类查询直接报错。
- 这层防护针对“漏写过滤条件”这类应用 bug，不防 SQL 注入：注入的语句可以执行 `RESET ROLE`。
- 开启后，租户设置和语句用扩展协议流水线一次往返发出（`rag/postgres.js` 的 `PipelinedQuery`）；用 pg 的 native 绑定时退回 4 次往返（BEGIN、租户设置、语句本身、COMMIT）。

Workspace artifacts 是 agent 生成结果的独立存储层，不进入文档 registry、向量索引或 RAG evidence。PostgreSQL migration `009_create_workspace_artifacts.sql` 为 `userId/workspaceId/idempotencyKey` 建立唯一约束；memory provider 只适合本地开发，进程重启后数据会丢失。单个 artifact 限制为：正文 512 KiB、结构化 payload 256 KiB、100 条 citation manifest、500 个 docIds；列表接口默认返回 50 条，最大 100 条。

### 读副本

默认关闭。不设 `POSTGRES_READ_REPLICA_URLS` 时什么都不变，所有语句都在主库执行。怎么起一个副本、怎么验证，见 [deployment.md](deployment.md#读副本可选)。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `POSTGRES_READ_REPLICA_URLS` | 空 | 读副本地址，逗号分隔，`postgres://` 或 `postgresql://`。必须是同一个数据库的流复制热备（hot standby）。按位置编号为 `replica-0`、`replica-1`……；健康检查和指标里只显示 host:port，不显示地址本身（里面可能有密码）。任一条无效，或者只写了逗号、没有地址时，所有标记为只读的语句直接报错，`checks.readReplicas` 报 `error`，不会悄悄退回主库。 |
| `POSTGRES_READ_REPLICA_MAX_LAG_MS` | `2000` | 副本延迟超过这个值就不用它（整数，≥ 0）。 |
| `POSTGRES_READ_REPLICA_LAG_POLL_MS` | `500` | 测延迟的轮询间隔（≥ 10）。 |
| `POSTGRES_READ_REPLICA_POOL_MAX` | `10` | 每个副本的读连接池大小；在途读满了就跳过这个副本。 |
| `POSTGRES_READ_REPLICA_CONNECT_TIMEOUT_MS` | `2000` | 连副本的超时，也是延迟监控每次轮询的超时。 |
| `POSTGRES_READ_REPLICA_CIRCUIT_FAILURE_THRESHOLD` | `3` | 连续几次"不可用"错误后打开这个副本的熔断。 |
| `POSTGRES_READ_REPLICA_CIRCUIT_COOLDOWN_MS` | `5000` | 熔断打开多久后放一次探测请求。 |

数值变量必须是整数且不小于下限，否则和无效地址一样报错。测试专用：`PGVECTOR_TEST_REPLICA_URL`（与 `PGVECTOR_TEST_DATABASE_URL` 一起，超级用户）打开 `test/postgres-replica.integration.test.mjs`，缺一个就跳过。

- **哪些读会去副本**：只有同时满足三个条件的语句：调用方明确标记为只读；在生效的租户下执行（走租户流水线，所以副本上的行级安全就是主库重放过来的同一套策略）；不在 `withPostgresTransaction` 里。目前只有 pgvector 的稠密检索（含迭代扫描，这时 `set_config` 作为同一次往返的前置语句，不再开事务）和稀疏检索（BM25 / 剪枝函数、`ts_rank_cd` 租户函数、普通语句）会标记，而且只在没有传入调用方连接、并且本进程的文档注册表认识每一个被检索文档时才标记。
- **一直留在主库的**：写入、迁移、`LISTEN`、advisory lock、索引版本指针、所有 owner/system 语句、文档注册表的加载和刷新、`GET /documents`、`GET /documents/:id/file`、run 和任务的读接口。没有访问范围的请求（例如鉴权关闭且既不带 user 也不带 workspace）和 `POSTGRES_ROW_LEVEL_SECURITY=off` 时，语句都不在租户角色下执行（不开角色拆分时是 owner 身份），配了副本也不会分流，健康检查也不会提示这一点。
- **一致性**：
  - 新鲜度 guard：和检索在同一次往返里先在副本上执行。它要求副本上每个被检索文档的 `content_version` 不低于本进程注册表从主库读到的版本，索引指针的 generation 不低于这次检索所用版本的 generation。不满足时副本跳过这条语句，改由主库回答，计为 `version_behind`。这依赖 pgvector 的写入、替换和删除都把文档行和分块放在同一个事务里提交。
  - 锚点：每次 `/chat` 和任务开始前，先从主库刷新这个租户的注册表；刷新失败时，这次请求的所有读都走主库（计为绕过原因 `registry_unverified`）。拆分部署下，开启副本时检索层会从主库重读请求里的每个 docId。
  - 有界陈旧度：监控按 `POSTGRES_READ_REPLICA_LAG_POLL_MS` 采样主库的 flush LSN 和每个副本的重放 LSN，延迟取"副本已重放过的最新主库样本"的年龄。测不出延迟的副本不用。主库 LSN 倒退（主备切换）时重新采样。
- **回退**：副本延迟超限、不可达、不在 recovery、熔断打开、在途读满，都跳过；副本上任何错误都回退主库并按原因计数，请求本身不会因为副本失败。多个副本时选在途读最少的，相同时轮流。
- **健康检查**：只有设置了这个变量、并且本进程自己检索（例如没设 `RETRIEVAL_SERVICE_URL` 的单体）时，才出现 `checks.readReplicas`；拆分部署里检索层的 `/health` 没有这一项。副本延迟、宕机、熔断最多报 `warning`，`/ready` 仍是 200；只有配置无效才报 `error`。

已知边界：

- 副本上的语句只有连接超时和 `POSTGRES_STATEMENT_TIMEOUT_MS` 的语句超时（`0` 保留数据库自身的值），也不受请求截止时间限制。已建立的连接被黑洞时，在途的读会一直等到 TCP keepalive 发现；监控会把副本标成不可达，新的读不再选它。
- 副本上的 BM25 用的是副本当时的按租户统计；guard 只证明被检索的文档是新的，同一租户其他文档的写入可能还没重放，分数可能和主库略有差异（在延迟上限以内）。
- `vector:reindex --apply` 原地重写分块但不升 `content_version`，重建期间落后的副本可能对重新向量化的文档返回空的稠密结果，直到追上（受延迟上限约束，不受 guard 约束）。
- 不检查副本是否真的跟随这个主库（`system_identifier`）。误配成别的集群的备库时，带 guard 的读会因为找不到文档而回退，不会读错数据，但会被计为 `version_behind`。
- 延迟计算假设 `synchronous_commit` 是 `on`。

## 文档格式

默认接收 PDF、Word（.docx）、PowerPoint（.pptx）和 Excel（.xlsx）。文件是什么格式只看它的字节；文件名和浏览器给的 MIME 类型只用来先筛一遍。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RAG_DOCUMENT_FORMATS` | `pdf,docx,pptx,xlsx` | 新上传（`POST /upload`、分片上传）、`PUT /documents/:docId` 替换、它们背后的异步入队和 `archive-ingest` 接受哪些格式。逗号分隔的 `pdf`、`docx`、`pptx`、`xlsx`，不区分大小写，去掉首尾空白，重复的忽略；留空或只写空白等于未设置。有未知取值、或一个格式都没写（例如只写 `,`）时应用拒绝启动（`RAG_DOCUMENT_FORMATS_INVALID`）；运行中被改成这样的值时上传接口返回 500 和这个 `code`，不会改按别的格式集合收文件。它只管新的字节：已经存下的文档不管是什么格式，都按登记时的格式重新解析（索引版本构建、`vector:reindex --from documents`、回收站恢复、已经排队的入库任务）。设成 `pdf` 时，每个入口的检查、报错信息和保存的文件名都和加入 Office 格式之前完全一样。 |
| `RAG_OFFICE_MAX_UNCOMPRESSED_BYTES` | `268435456`（256 MiB） | 一个 Office 文件里所有 ZIP 条目解压后的总字节数上限。先查 ZIP 目录里声明的大小，压缩炸弹在解压前就被拒；解压时再按实际字节数查一次，因为目录可以谎报。超出返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`。 |
| `RAG_OFFICE_MAX_ZIP_ENTRIES` | `10000` | ZIP 条目数上限，超出返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`。 |
| `RAG_OFFICE_MAX_COMPRESSION_RATIO` | `200` | 单个条目解压后与压缩后大小之比的上限，只查解压后超过 1 MiB 的条目（很小的部件，比如一串空格，压缩比本来就很高）。可以是小数。超出返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`。 |
| `RAG_XLSX_MAX_CELLS` | `2000000` | 一个工作簿所有可见工作表里非空单元格的总数上限。超出时整个工作簿被拒（413 `DOCUMENT_SPREADSHEET_TOO_LARGE`），不会截断后入库。SheetJS 解析之前还有一道预检：可见工作表里的单元格元素（按 SheetJS 自己的匹配方式数，带命名空间前缀的、空的带样式单元格和合并区域都算）超过这个上限的两倍时直接拒绝。SheetJS 把解析出的每个单元格都放在内存里（实测数值单元格约 130 字节），内存小的容器可以调低它。 |
| `RAG_OFFICE_MAX_XML_BYTES` | `16777216`（16 MiB） | 一个解析器同时放进内存的 XML 上限：Word 文档所有 XML 部件加起来（mammoth 先读完全部部件再转换），演示文稿和工作簿则是每个 XML 部件单独算（工作表另由 `RAG_XLSX_MAX_CELLS` 约束）。mammoth 和 PowerPoint 读取器建出的树分别约是所读 XML 的 60–115 倍和 25–50 倍（实测），只靠总大小上限时几 MB 的文件就能把堆耗尽。Word 和 PowerPoint 在上传检查时就按它拒绝，工作簿在解析时。超出返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`。默认值下 mammoth 最多可能要约 2 GB 堆，适合 64 位主机的默认 V8 堆；内存小的容器应调低。 |
| `RAG_OFFICE_MAX_TEXT_CHARS` | `67108864` | 一个 Office 文件所有页加起来最多提取的字符数。表格的表头标签每行都重复，共享字符串和数字格式也会让同一段文字出现很多次，没有这个上限时几 KB 的文件能展开成几百 MB 的文字（每段都要向量化）。表格行在写出时就计数，Excel 单元格的原始文字在复制前计数，超过即停。超出返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`。 |
| `RAG_OFFICE_PARSE_WORKERS` | `1` | Office 文件在 worker_threads 池里解析：压缩包检查和 mammoth / SheetJS / PowerPoint 读取器都在 worker 里跑。这是池的大小，最大 64（超过按 64；负数或非数字按 1）。`0` 在调用线程里解析，和以前完全一样。<br>文件仍在调用线程里读取和解密，明文复制一份交给 worker；worker 和进程共用环境变量，运行中改的上限立即生效。页面、元数据和拒绝（状态码、`code`、信息）与调用线程里解析时相同。为此 Word 文档的 XML 嵌套也和 PowerPoint 一样限制在 256 层：worker 的栈比主线程大，不设这道上限时，嵌套极深的文档在调用线程里会因栈溢出被拒，在 worker 里却能读。<br>效果：大文档解析不再占住事件循环。worker 内存耗尽只结束这个 worker，这份文档返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`，异步入库不重试，下一份文档在新 worker 上解析。<br>其他失败：worker 崩溃返回 500 `OFFICE_PARSE_WORKER_FAILED`，超时返回 504 `OFFICE_PARSE_TIMEOUT`，应用关停时还在解析的返回 503 `OFFICE_PARSE_POOL_STOPPED`，异步入库会重试这三种。<br>空闲 worker 不会让进程不退出。单文件打包的构建没有 worker 文件，要设成 0。代价见 docs/evaluation.md「Office 解析放进工作线程」。 |
| `RAG_OFFICE_PARSE_TIMEOUT_MS` | `0`（不限） | worker 解析一份文档的时间上限。超时就终止这个 worker，返回 504 `OFFICE_PARSE_TIMEOUT`。调用线程里解析时没有超时。 |
| `RAG_OFFICE_PARSE_WORKER_MAX_OLD_GENERATION_MB` | `0`（Node 默认） | 每个 Office 解析 worker 的 V8 老生代上限（`resourceLimits.maxOldGenerationSizeMb`）。解析时超出它的文档返回 413 `DOCUMENT_ARCHIVE_TOO_LARGE`，进程不受影响。内存小的容器应设它。<br>注意：进程带 `--max-old-space-size`（命令行或 `NODE_OPTIONS`）时，Node 把这个值用到每个 worker 上，这个设置就不起作用了（Node 24 实测：设成 64 的 worker 拿到了和主线程一样的上限）。池子启动时会打一次警告。这时每个 worker 都能长到和主线程一样大，容器要按（1 + worker 数）份堆留内存，或者去掉这个参数。<br>实测（进程不带 `--max-old-space-size`，只把这个变量设成 48）：一个 20 万单元格的工作簿返回 413，进程照常运行。进程的堆限制在 48 MB、在调用线程里解析同一个工作簿时，整个进程崩溃。不设上限时，两种模式都能解析它。 |

- `RAG_OFFICE_MAX_*` 和 `RAG_XLSX_MAX_CELLS` 这六个变量必须是不小于 1 的整数（压缩比可以是不小于 1 的小数）。它们是防压缩炸弹的上限，没有"`0` 表示不限"。值不合法时应用拒绝启动（`RAG_OFFICE_LIMIT_INVALID`）。三个 `RAG_OFFICE_PARSE_*` 变量和 `PDF_PARSE_*` 一样，负数或非数字按默认值，不会拒绝启动。
- 启动时检查 `RAG_DOCUMENT_FORMATS` 和这六个上限的是 `createAppServices`：单体、api 层、agent 层，以及会建 app 的评测脚本；单独运行的 `npm run worker:ingest` 启动时也全部检查，因为它要按 `RAG_DOCUMENT_FORMATS` 判断排队文件该怎么读（见下面"已经排队的入库任务"），所以 worker 要和 API 用同一个值。`archive-ingest` 在读任何文件之前检查 `RAG_DOCUMENT_FORMATS`。`vector:index` 和 `vector:reindex` 不读 `RAG_DOCUMENT_FORMATS`，几个上限也要等读到 Office 文件时才读，值不合法时那份文件失败。
- 格式判断：PDF 是前 1024 字节里出现 `%PDF`，和以前一样；启用了任何 Office 格式时，以 ZIP 头或 OLE2 头开头的文件一律不算 PDF。Office 文件是一个 ZIP，按 `_rels/.rels` 指向的主部件在 `[Content_Types].xml` 里登记的类型区分 Word、PowerPoint 和 Excel；没有 `[Content_Types].xml` 的 ZIP 不算支持的格式。文档登记的 MIME 类型是 `application/pdf` 和三种 OOXML 文档类型。
- 压缩包检查（`server/rag/office/zip-guard.js`）：Office 文件在任何解析器读它之前先过这一关，上传检查时一次、解析时再一次，所以同步上传的 Office 文件会解压两次，两次都受上面几个上限约束。`[Content_Types].xml` 和 `_rels/.rels` 每次上传检查都要解析，各自固定不超过 4 MiB（真实文件在 10000 个条目时也不到 1.5 MB），超出返回 413。除了下表列出的情况，它还拒绝 ZIP64、结尾记录有歧义、本地文件头和中央目录不一致、只差大小写的同名条目、含反斜杠的条目名，以及 store 和 deflate 以外的压缩方式（都是 400 `DOCUMENT_ARCHIVE_INVALID`）：mammoth（内部用 JSZip）和 yauzl 读中央目录，而解析器之间对这些情况可能读出不同的内容。
- Excel 工作簿：SheetJS 不直接读上传的 ZIP，读的是用校验过的部件重建的工作簿（可见工作表、共享字符串、样式，以及服务端自己写的 `[Content_Types].xml`、工作簿部件和关系），所以它不会去读批注、绘图、图表和外部链接，也不会自己挑另一个工作簿部件。超链接标签在交给 SheetJS 之前改名（覆盖整张表的超链接会让它给每个单元格建对象）。长度超过 255 个字符（Excel 本身的上限）或同一节里出现多个 `@` 的数字格式直接拒绝（400 `DOCUMENT_ARCHIVE_INVALID`）：SheetJS 对每个单元格都要按格式重新分析一遍，一个 9 KB 的工作簿配上 10 万字符的格式就耗尽了堆。SheetJS 解析时不再给单元格生成显示文本，而是由服务端逐个单元格调用 SheetJS 自己的格式化函数，得到的文字和以前一样，但不会同时保留所有单元格的格式化结果（一个 310 KB、190 万个单元格、套用 254 字符日期格式的工作簿以前要约 5 GB 堆）。
- 已经排队的入库任务不记录格式：按当前设置读取，只有一个例外。以 ZIP 或 OLE2 头开头、前 1024 字节里又有 `%PDF` 的文件，在只启用 `pdf` 时算 PDF，启用 Office 格式时不算。只启用 `pdf` 的服务器读取排队任务时，凡是能通过它的 PDF 检查的文件都按 PDF 读，和加入 Office 格式之前一样，Office 解析器碰不到它收下的字节。
- 拒绝时返回 `{ code, error }`，信息里不引用文件内容：

| 情况 | 状态码 | `code` |
| --- | --- | --- |
| 字节不属于任何启用的格式；直接上传时文件名和 MIME 类型都不是支持的格式；分片上传的文件名不是支持的格式 | 400 | `DOCUMENT_FORMAT_UNSUPPORTED`。只启用 `pdf` 时这三种情况仍分别是原来的 "The uploaded file is not a valid PDF."、"A PDF file is required." 和 "Only PDF files are supported."，没有 `code` |
| 认得出格式，但 `RAG_DOCUMENT_FORMATS` 没有启用它 | 415 | `DOCUMENT_FORMAT_DISABLED` |
| OLE2 文件：旧版 .doc / .ppt / .xls，或任何设了打开密码的 Office 文件（加密会把整个包装进 OLE2） | 415 | `DOCUMENT_FORMAT_LEGACY_OFFICE` |
| 启用宏的文件、模板（.dotx / .potx / .xltx）、幻灯片放映（.ppsx）和其他 Office 文件类型 | 415 | `DOCUMENT_FORMAT_OFFICE_VARIANT` |
| 条目太多、解压后太大（声明的或实际的）、压缩比太高、`[Content_Types].xml` 或 `_rels/.rels` 超过 4 MiB、XML 超过 `RAG_OFFICE_MAX_XML_BYTES`、提取的文字超过 `RAG_OFFICE_MAX_TEXT_CHARS`、解析时 worker 的内存超出上限 | 413 | `DOCUMENT_ARCHIVE_TOO_LARGE` |
| 读不了的 ZIP、不安全的条目名（`..`、绝对路径）、加密的条目、`.xml` 或 `.rels` 部件里有 DTD（`<!DOCTYPE` / `<!ENTITY`）、Word 或 PowerPoint 的 XML 嵌套超过 256 层、缺主部件、超长或重复 `@` 的数字格式、mammoth / SheetJS / PowerPoint 读取器读不了 | 400 | `DOCUMENT_ARCHIVE_INVALID` |
| 工作簿的非空单元格超过 `RAG_XLSX_MAX_CELLS`，或解析前的单元格元素超过它的两倍 | 413 | `DOCUMENT_SPREADSHEET_TOO_LARGE` |
| 没有可提取的文字 | 422 | 无。PDF 的信息不变，其他格式把 "PDF" 换成 "document" |

- 文件名检查在字节检查之前：用 .doc、.docm、.ppsx 这类扩展名上传的文件在文件名这一步就返回 400 `DOCUMENT_FORMAT_UNSUPPORTED`。415 的 `DOCUMENT_FORMAT_LEGACY_OFFICE` 和 `DOCUMENT_FORMAT_OFFICE_VARIANT` 针对的是名字是 .docx / .pptx / .xlsx（或浏览器报的是这三种 MIME 类型）、字节却是旧格式或变体的文件，最常见的是设了打开密码的 .docx / .pptx / .xlsx。请求里没有文件时，启用了 Office 格式返回 400 "A document file is required."，只启用 `pdf` 时仍是 "A PDF file is required."。
- 引用位置：PowerPoint 的每张幻灯片、Excel 的每个可见工作表、Word 的每个章节（按文档用到的最高一级标题切分，第一个标题之前的文字算第 1 节）各算一"页"。这时引用的 `pageNumber` 数的是幻灯片在演示文稿里的位置（隐藏的幻灯片不入库，但占着序号）、工作表在工作簿里的位置（隐藏的工作表同样占序号）或章节的序号，并另带 `locationUnit`（`slide`、`sheet`、`section`）和 `locationLabel`（幻灯片标题、工作表名、章节标题）；PDF 的引用没有这两个字段。`GET /documents/:docId/file` 按登记的 MIME 类型返回，Office 文件作为附件下载，PDF 仍内联显示。
- 表格：三种格式的表格都是每行一行。Word 和 PowerPoint 的表格第一行作表头；Excel 工作表的表头是前 20 个非空行里自动识别出的一行，它上面的行不标注，识别不出时整张表都不标注。表头之后的单元格写成 "表头: 值"。超过 200 个字符的表头单元格不当标签用（改用列字母），它的全文只在表头那一行出现一次。PowerPoint 的项目符号按 PowerPoint 的继承规则判断（段落自己的属性、形状的列表样式、版式和母版里对应的占位符、母版的文本样式），普通内容页里从母版继承项目符号的正文也会写成 "- " 开头的列表行。
- 不提取的内容：Word 的页眉页脚和批注；PowerPoint 的图表、SmartArt、图片和公式；Excel 的图表（包括图表工作表）和单元格批注，公式只取文件里缓存的结果，不重新计算；任何格式里的图片都不做 OCR。
- 在哪里解析：Office 文件默认在 worker 里解析（`RAG_OFFICE_PARSE_WORKERS`），大工作簿或大文档不再占住事件循环，堆耗尽也只结束 worker。上面的 XML 和文字上限照旧在解析之前挡着。上传时判断格式的那次压缩包检查仍在请求线程里做；它只解压和校验，不建文档树。

## 上传入库

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RAG_INGEST_MODE` | `sync` | `sync`：上传请求里完成解析、向量化和写索引，返回 201 和文档（原有行为）。`async`：只做原有校验（按 `RAG_DOCUMENT_FORMATS` 检查文件格式、大小、分片会话），把文件字节存进入库任务，返回 202 `{jobId, docId, fileName, status: "queued"}`，由 worker 执行同一个 `ingestDocument`。无法识别的值按 `sync` 处理。 |
| `RAG_INGEST_WORKER_ENABLED` | `true` | `async` 下 API 进程是否同时运行 worker。设为 `false` 时入库交给 `npm run worker:ingest` 进程。没有 PostgreSQL（队列在内存里）或向量库是 `local` 时忽略 `false`，并打印错误。 |
| `RAG_INGEST_WORKER_CONCURRENCY` | `2` | 每个进程同时处理的任务数。 |
| `RAG_INGEST_WORKER_POLL_MS` | `1000` | 空闲 worker 两次查看队列的最长间隔。任务入队或被归还时会立即唤醒：同一进程内直接唤醒，其他进程通过 PostgreSQL `LISTEN/NOTIFY`。这个间隔只是兜底，唤醒丢失时（LISTEN 连接断开、重试退避到期、租约过期）最多晚一个间隔领取。 |
| `RAG_INGEST_JOB_LEASE_MS` | `60000` | 任务租约。运行期间约每三分之一租约续一次；进程停止续约、租约过期后，下一个 worker 接手，尝试次数加一。 |
| `RAG_INGEST_JOB_MAX_ATTEMPTS` | `3` | 每个入库阶段（解析、切块、向量化、写索引）默认的最多尝试次数（`RAG_INGEST_<STAGE>_MAX_ATTEMPTS` 可按阶段覆盖）。408/409/425/429、5xx 和网络错误按 5 s、10 s、20 s……（每次随机取其一半到全部；上限 5 分钟，且不短于 Retry-After）重新排队；其他 4xx（如 422"PDF 中没有可提取的文字"）在解析和切块阶段直接失败。 |
| `RAG_INGEST_MAX_PENDING_JOBS_PER_TENANT` / `RAG_INGEST_MAX_PENDING_BYTES_PER_TENANT` | `50` / 1 GiB | 每个租户排队中和运行中的任务上限，超出时上传返回 429；0 表示不限。检查和插入是同一条语句，并发上传可能略微超出。 |
| `RAG_INGEST_JOB_RETENTION_MS` | 7 天 | 已完成任务的保留时长，由 worker 空闲时清理；0 永久保留。 |
| `INGEST_JOBS_POSTGRES_TABLE` | `rag_ingest_jobs` | 任务表名（迁移 015）。 |
| `RAG_INGEST_<STAGE>_MAX_ATTEMPTS` | 同 `RAG_INGEST_JOB_MAX_ATTEMPTS` | 单个阶段的最多尝试次数。`<STAGE>` 取 `PARSE`、`CHUNK`、`EMBED` 或 `INDEX`。 |
| `RAG_INGEST_<STAGE>_RETRY_BASE_MS` / `RAG_INGEST_<STAGE>_RETRY_MAX_MS` | `5000` / `300000` | 单个阶段重试等待的起点（每次翻倍）和上限。 |
| `RAG_INGEST_STAGE_OUTPUT_MAX_BYTES` | `67108864`（64 MiB） | `async` 任务每个阶段的输出（页面文本、切块、每个嵌入空间的向量）最多多少字节，超过时这份文档以 413 失败。`0` 不限。 |
| `RAG_INGEST_EMBED_BATCHING` | `true` | `async` 任务的向量化请求等不到并发名额时，把同一进程里几个任务的文本合成一个请求；构建索引版本时也这样。`false` 时每个任务各发各的。 |
| `RAG_INGEST_EMBED_BATCH_MAX_ITEMS` / `RAG_INGEST_EMBED_BATCH_MAX_TOKENS` | `512` / `240000` | 一个合并请求最多多少条文本、多少 token（估算值）。 |
| `RAG_INGEST_EMBED_BATCH_LINGER_MS` | `25` | 只在入库并发不设上限（见 `RAG_LLM_INGEST_MAX_CONCURRENCY`）时用：等多久凑一批再发。`0` 不等。 |
| `RAG_INGEST_DEDUP` | `true` | 同一租户（user 和 workspace 都相同）再次上传相同字节时，返回已有文档，不再入库一份。`false` 时每次都入库。 |

- 任务状态：`GET /ingest-jobs/:jobId` 返回 `{jobId, docId, fileName, status, attemptCount, error, createdAt, startedAt, finishedAt}`，成功时带上与 201 相同的 `document`。`status` 为 `queued`、`running`、`succeeded` 或 `failed`。`error` 只给入库对上传本身的错误（413/415/422，以及标明可以给客户端看的错误，例如 Office 文件解析时的 400 `DOCUMENT_ARCHIVE_INVALID`），其他错误统一为 "Indexing failed on the server."，完整错误只写 worker 日志。按 access scope 过滤，查别的租户的任务返回 404。
- 任务表启用行级安全，策略与 `rag_documents` 相同，计入 `/health` 的 `checks.rowLevelSecurity`。
- worker 以系统上下文（`runAsDatabaseSystem`，不开角色拆分时即数据库 owner 身份）领取任务：一条 `UPDATE ... FOR UPDATE SKIP LOCKED`，先选当前运行任务最少的租户，再按创建时间；领取后以任务所属租户的身份入库。之后的续约、成功、失败和归还都以 `job_id + claimed_by + attempt_count` 为条件，失去租约的 worker 覆盖不了新一次尝试。
- 重试前由数据库判定文档是否已提交（不信任本进程的注册表缓存）：上一次尝试已写入文档行和分块、但没来得及标记成功时，重试直接记为成功，不会重复入库。前一次尝试持有租约时进程死掉的任务会单独运行，避免一个让进程崩溃的 PDF 耗掉同批其他任务的尝试次数。
- 任务结束后 `file_bytes` 置空（进死信队列 `dead_letter` 的任务除外：它保留字节和各阶段的输出，对外显示为 `failed`）；每次尝试的临时 PDF 写在上传目录的 `ingest-tmp/` 下，续租时刷新修改时间，超过两倍租期没刷新的由清理删除。
- 入队唤醒：入队语句本身调用 `pg_notify('<任务表名>_enqueued', <实例 id>)`，事务提交时才发出；被上限拒绝（429）的上传不发。通知只含随机实例 id，不含任务信息。每个运行 worker 的进程持有一个专用 LISTEN 连接：不走连接池、和运行时连接池用同一个登录（不开角色拆分时即 owner）、开启 TCP keepalive，后台建立、不阻塞启动，断开后按 0.5 s 起、上限 30 s 退避重连，重连后主动查一次队列。经过 PgBouncer 事务池时收不到通知，只能靠轮询。
- 跨实例文档可见性：文档注册表在 PostgreSQL 时（默认），不论 `sync` 还是 `async`，API 实例按 docId 查不到或要删除文档时先从数据库按 id 重读，`GET /documents` 和每个 `/chat` 开头先按请求租户重读文档表，确认 arXiv 导入（直接导入和 task 确认；split 部署里 task 确认由 agent 层执行，它确认的是 api 层上传的文档）先按 id 重读那份文档；同一租户的并发请求共用一次查询，但只共用在它们到达之后才开始的那次。别的实例上传或删除的文档因此在这里立即可见，清空文档以数据库实际删除的行为准。重读不会覆盖本进程事务中尚未提交的入库、删除或清空。文件注册表（standalone）和内存注册表不做这些读取。
- 前端收到 202 后轮询任务状态，间隔从 1 秒增长到 5 秒，最多 10 分钟；网络错误、429、5xx 继续轮询（遵守 Retry-After），只有任务 `failed` 或 404 才判定失败。
- 分阶段入库、重试、死信、合批和去重的细节见 [data-lifecycle.md](data-lifecycle.md#异步入库流水线分阶段)。

## 请求和上传上限

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `CHAT_MAX_QUESTION_CHARS` | `8000` | `/chat`、`/chat/stream` 问题的最大长度（去掉首尾空白后），超过返回 400。 |
| `CHAT_MAX_DOC_IDS` | 进程内检索：不限；配了 `RETRIEVAL_SERVICE_URL` 或 `AGENT_SERVICE_URL`：`1000` | 每个请求最多的 docId 数，`0` 为不限。前端会把当前范围内的所有文档都发过来，所以单体默认不设上限；拆分部署默认与检索层自己的 `RETRIEVAL_SERVICE_MAX_DOC_IDS` 一致，转发给 agent 层的 api 边缘也用 `1000`，在边缘就拒绝 agent 层会拒绝的请求，而不是转发过去。 |
| `CHAT_MAX_ID_CHARS` | `256` | 单个 docId 和 sessionId 的最大长度。任务、触发器和 agent run 路由的 id（路径参数、gateId、sessionId、userId、幂等键及其 `x-idempotency-key` / `x-request-id` 头、列表过滤参数）也用它。 |
| `TASK_MAX_PAYLOAD_BYTES` | `262144`（256 KiB） | 任务、触发器、agent run 路由里自由格式 JSON 的上限：动作的请求体、触发器的 event/input/request、`/agent-tasks` 除 docIds 以外的部分，按 JSON 序列化后的 UTF-8 字节数计，`0` 不限（2 MB 的解析上限仍在）。嵌套超过 32 层一律拒绝。`/agent-tasks` 的问题按 `CHAT_MAX_QUESTION_CHARS`、docIds 按 `CHAT_MAX_DOC_IDS` / `CHAT_MAX_ID_CHARS` 限制，`userPreferences` 最多 64 条、每条不超过问题长度。超限返回 400 `{ error }`，与 `/chat` 相同；拆分部署的 api 边缘用同一套校验，在转发前拒绝。 |
| `UPLOAD_SESSION_MAX_PER_TENANT` | `200` | 每个 (user, workspace) 同时打开的分片上传会话数；超出时 `POST /upload/init` 返回 429 `UPLOAD_SESSION_LIMIT_EXCEEDED`，`limit: "sessions"`。续传不受限。`0` 不限。按进程计数，多个进程共用一个会话目录时可能各多出一个。 |
| `UPLOAD_SESSION_MAX_BYTES_PER_TENANT` | 10 GiB | 该租户所有打开会话声明的大小加上新文件的总和上限，超出返回 429，`limit: "bytes"`。`0` 不限。 |
| `UPLOAD_SESSION_CLEANUP_INTERVAL_MS` | `900000` | API 进程运行期间清理过期上传会话的间隔（以前只在启动时清理一次）。`0` 只在启动时清理。 |
| `UPLOAD_SESSION_TTL_MS` | `86400000`（24 小时） | 分片上传会话最后一次写入后，过多久算过期、可以被清理。不是正整数时按默认。 |

pgvector 稀疏检索最多使用查询里前 64 个不同的词。

## 跨站请求、CORS 和按 IP 限流

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `ARCHIVE_RAG_LISTEN_HOST` | `127.0.0.1`（镜像里是 `0.0.0.0`） | 后端进程监听的地址，单体和四个拆分角色都读它；留空或只写空白等同于没设置。默认只有本机连得上：API 鉴权默认关闭，监听所有网卡时，同一网络里的机器不带凭据就能调用上传、删除、审批等接口。要让别的机器访问，先开鉴权，再设 `0.0.0.0` 或某块网卡的地址。镜像和 Compose 里每个跑后端的服务都把它设成 `0.0.0.0`，服务的 `environment` 优先于 `server/.env`，所以用 Compose 时写在 `server/.env` 里的值不起作用；谁能连到发布的端口由 `ARCHIVE_RAG_BIND_HOST` 决定（见 [deployment.md 的"端口与网络暴露"](deployment.md#端口与网络暴露)）。启动日志那一行里的 `host` 是实际绑定的地址。 |
| `ALLOWED_ORIGINS` | 空（`server/.env.example` 写的是 `http://localhost:3000`） | 逗号分隔的前端来源，例如 `https://archive.example.com`。CORS 只对这些来源放行，跨站检查也用这份列表。为空时只放行本机来源（`localhost`、`127.0.0.1`、`[::1]`，任意端口）；以前为空时对任意来源放行。放在反向代理后面时，把对外地址写进来（见下面的跨站检查）。 |
| `RATE_LIMIT_ENABLED` | `false`（`server/.env.example` 写的是 `true`） | 是否按客户端 IP 限流，窗口是 1 分钟。 |
| `RATE_LIMIT_GLOBAL_MAX` | `300` | 每个 IP 每分钟的请求总数。探针（`/health`、`/ready`、`/livez`）、`/auth/config` 和静态前端挂在限流之前，不算在内，其他路由都算。 |
| `RATE_LIMIT_CHAT_MAX` | `30` | chat 类：`POST /chat`、`/chat/stream`、`POST /agent-tasks`，以及任务动作、触发器派发、agent run 的动作、步骤重试和恢复动作，也就是所有会启动或续跑 agent 的请求。 |
| `RATE_LIMIT_UPLOAD_MAX` | `120` | ingest 类：直传和分片上传（每个分片算一次）、上传状态查询、替换文档、从回收站恢复、两条 arXiv 导入。 |
| `RATE_LIMIT_DESTRUCTIVE_MAX` | `5` | 批量删除：`POST /documents/clear` 和 `POST /admin/tenants/erase`。单个 DELETE（删一篇文档、关一个会话、清空长期记忆的 `DELETE /memory`）只受全局上限，和以前一样。 |

按 IP 限流和 `TENANT_RATE_LIMIT_*`（见下面的“多租户治理”）用同一份路由分类（`server/rag/tenant-limits.js`），两套计数各算各的，一套按客户端 IP，一套按租户；唯一的差别是按租户限流把每个 DELETE 都算作 destructive。以前按 IP 限流只认 `/chat`、`/upload`、`/documents/clear`、`/admin/tenants/erase` 四个路径前缀，`POST /agent-tasks`、任务和 agent run 的动作、替换和恢复文档、arXiv 导入等只受全局上限约束。

跨站检查没有开关，分两部分：

- 浏览器发来的改数据请求（带 `Origin` 或 `Sec-Fetch-Site` 头，方法不是 GET、HEAD、OPTIONS）：带 `Origin` 时，它必须与 API 同源或在 `ALLOWED_ORIGINS` 里，`null` 来源一律拒绝；不带 `Origin` 而 `Sec-Fetch-Site` 是 `cross-site` 时也拒绝。拒绝返回 403 `CROSS_SITE_REQUEST_REFUSED`。浏览器对 GET、HEAD 以外的请求都带 `Origin`，所以用户在同一个浏览器里打开的其他网页不能借本机服务清空文档、上传文件或发起提问；提问只有 POST（`/chat`、`/chat/stream`）。curl、脚本、MCP、层间调用和探针不带这两个头，不受这条影响。
- 鉴权关闭时（本地默认），每个请求的 `Host` 都必须是本机名（`localhost`、`127.0.0.1`、`[::1]`）、IP 地址或 `ALLOWED_ORIGINS` 里某个来源的主机名，否则返回 403 `HOST_NOT_ALLOWED`，用来挡 DNS rebinding：重新解析到 127.0.0.1 的攻击页面只能用它自己的域名，它的同源 GET 不带 `Origin`，浏览器对非本机的 http 地址也不发 `Sec-Fetch-*` 头，所以这条检查不分是不是浏览器。要用别的域名访问（局域网主机名、反向代理的域名），开启鉴权（见 [deployment.md](deployment.md) 的“有意在局域网开放”）。
- 鉴权开启时不检查 `Host`。重新解析过来的页面读不到真实来源保存的凭据，调用 API 只会得到 401。例外是后端同时托管前端（`FRONTEND_BUILD_DIRECTORY`）、构建时又设了 `VITE_API_AUTH_TOKEN`：静态文件不用鉴权，这个页面可以下载前端包、取出 token，再读写数据；下一条的同源判断也拦不住它，因为它的 `Origin` 和 `Host` 相同。
- 同源判断比较 `Origin` 的主机和请求的 `Host`；设了 `TRUST_PROXY` 时用反向代理传来的 `X-Forwarded-Host`。放在反向代理后面时，把对外地址（例如 `https://archive.example.com`）写进 `ALLOWED_ORIGINS`：nginx 默认把 `Host` 改成上游地址，不写进去，页面发出的每个写请求都会得到 403 `CROSS_SITE_REQUEST_REFUSED`。

`GET /health` 和 `/ready` 不鉴权、也在限流之前，所以同时到达的请求合并成一次检查，结果再复用 1 秒，高频探测不会占满数据库连接。

## 多租户治理

第 3、4 阶段新增的设置。除特别注明外，默认都是关闭或不限，不设置时行为与之前一致。把这些开关和第 1、2 阶段的开关全部打开的完整示例是 `deploy/demo/hardened.env`（只用于演示，token 和密码是公开的演示值），用法见 [demo-tenant-isolation.md](demo-tenant-isolation.md)。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `TENANT_MEMBERSHIP` | `off` | `enforce`：开启 API auth 时，请求的 workspace 必须登记在租户注册表里（迁移 036）、状态为 active，且有用户时该用户必须是成员；否则返回 403（`WORKSPACE_MEMBERSHIP_REQUIRED`、`WORKSPACE_SUSPENDED`、`WORKSPACE_DELETING`、`WORKSPACE_NOT_REGISTERED`）。没有 workspace 列表的凭据不能再靠 `x-workspace-id` 随意指定 workspace。成员角色会合并进 `workspaceRoles`。注册表不可用时返回 503，不会放行。单个共享 token、auth 关闭、访问范围里没有 workspace 的请求不受影响；没有固定 workspace 也没有 workspace 列表的凭据在 `/admin/usage`、`/admin/audit` 上指定 workspace 时也不检查。凭据既没有固定 workspace 也没有 workspace 列表时，`GET /auth/me` 会把该用户状态为 active 的成员资格加进 `workspaceIds`，前端据此显示 workspace 切换。被拒绝的请求只有在请求者确实属于该 workspace 时（workspace 暂停、角色超限）才记在 (用户, workspace) 名下，其余记在用户自己名下、没有用户时只计指标，不会因为客户端随意写 `x-workspace-id` 而在用量账本里多出行。新登记的 workspace id 只能是可打印 ASCII（它放在请求头里）。其他值拒绝启动。 |
| `TENANT_REGISTRY_CACHE_TTL_MS` | `5000` | 成员和 workspace 查询在进程内的缓存时间，`0` 关闭缓存。本进程写入时立即失效，其他进程最多晚一个 TTL。 |
| `TENANT_REGISTRY_CACHE_SCOPE` | `shared` | `tenant`：workspace 查询按发起请求的用户分别缓存（在途查询也不共享）。`shared` 时所有调用方共用一条缓存，非成员测 403 的耗时就能知道别人在 TTL 内是否用过这个 workspace id。成员查询本来就按 (workspace, user) 缓存。其他值拒绝启动。 |
| `LONG_MEMORY_SCOPE` | `user` | `workspace`：长期记忆里的笔记（"记住…"/"remember that …"）和 agent experience 按当前 workspace 存取，在另一个 workspace 里读不到；只有固定枚举的偏好（回答语言、回答风格）仍按用户保存，存成固定文本。workspace 取自调用方的 access scope，没有时取当前数据库租户，与会话记忆同一套规则；auth 关闭时仍按用户保存。租户没有 workspace（个人范围）时，笔记存为个人行（迁移 046 的 `personal` 列），任何 workspace 都读不到、删不掉，只在个人范围里可见。迁移 045 加了 `workspace_id` 列，迁移 046 把 RLS 策略改为"同一用户，且 workspace 等于当前 workspace，或 workspace 为空且不是个人行"，不论开关都生效（默认 `user` 下每行都是空且不是个人行，等同于原策略）。用户级偏好行固定来源 `user_explicit`、置信度 1，不保存调用方传来的值。租户擦除和导出在 `workspace` 下按 (用户, workspace) 匹配：workspace 选择器覆盖该 workspace 所有用户的记忆，workspace+用户覆盖这一对，只有用户覆盖其 workspace 为空的行（用户级和个人行）；`user` 下指定用户时仍是该用户的全部行，只有 workspace 时覆盖带这个 workspace 的行（`workspace` 下写入的）。其他值拒绝启动。 |
| `RAG_EMBEDDING_CACHE_SCOPE` | `shared` | `tenant`：查询嵌入缓存按租户（user, workspace 一对，或系统/未绑定等非租户上下文）分区，和在途合并的分区相同。`shared` 时缓存命中不调模型、明显更快，一个租户可以靠计时得知别的租户最近是否问过一模一样的问题。代价是每个租户对同一文本各调一次模型。其他值拒绝启动，嵌入调用也会直接失败，不会退回共享缓存。 |
| `WORKSPACES_POSTGRES_TABLE` / `WORKSPACE_MEMBERS_POSTGRES_TABLE` | `rag_workspaces` / `rag_workspace_members` | 注册表的两张表。用 `npm run tenant:registry` 或 `/admin/workspaces` 接口管理（权限 `admin.tenants.read\|write`，角色 `admin.tenant_manager`）。 |
| `TENANT_RATE_LIMIT_ENABLED` | `false` | 认证之后按租户（workspace，没有时按用户，再没有按 IP）和成本类别限流，超出返回 429 `TENANT_RATE_LIMITED`。`RAG_SHARED_STATE=redis` 时跨实例共享。 |
| `TENANT_RATE_LIMIT_WINDOW_MS` | `60000` | 固定窗口长度。 |
| `TENANT_RATE_LIMIT_CHAT_MAX` / `_INGEST_MAX` / `_DESTRUCTIVE_MAX` / `_DEFAULT_MAX` | `120` / `600` / `60` / `1200` | 每个窗口各类请求的上限（destructive 包括所有 DELETE、清空文档和租户删除 `POST /admin/tenants/erase`；ingest 包括各种上传、上传状态查询、替换和恢复文档、arXiv 导入）；`0` 关闭该类限制。 |
| `TENANT_MAX_CONCURRENT_RUNS` | `0` | 每个租户在本进程同时运行的 agent 请求数上限，超出返回 429 `TENANT_CONCURRENCY_LIMITED`。 |
| `TRUST_PROXY` | 空 | 交给 Express 的 `trust proxy`：跳数、`true`/`false` 或地址列表，非法值拒绝启动。`true` 会把客户端自己能写的 X-Forwarded-For 当成真实 IP，建议用跳数或列表。 |
| `RAG_LLM_MAX_QUEUE` | `0` | 每个租户在一个模型调用 guard 上最多排队的调用数，超出返回 429 `MODEL_CALL_QUEUE_FULL`。排队本身已默认按租户公平轮转，单租户时与以前一致。 |
| `RAG_LLM_INGEST_MAX_CONCURRENCY` | 空 | 不设时入库 embedding 和查询共用同一个 guard（一个并发上限、一个熔断器），靠按租户公平排队避免查询排在整批入库后面。设成数字（`0` 为不限）时入库单独一条通道、有自己的上限和熔断器，此时同一端点上两条通道的并发会叠加。 |
| `MODEL_QUOTA_ENABLED` | `false` | 在本进程按 workspace 执行模型配额（沿用 `MODEL_GATEWAY_QUOTA_*` 的上限），适用于不经过模型网关的调用；超出返回 429 `MODEL_GATEWAY_QUOTA_EXCEEDED`。 |
| `TENANT_USAGE_LEDGER` | 开启（有数据库时） | 按小时汇总每个租户的模型 token、费用、chat 次数、入库字节和文档数（迁移 037），异步写入，不增加 `/chat` 的语句数。`GET /admin/usage` 查询（权限 `admin.usage.read`）。`off` 关闭。每次按租户的拒绝（本表里各个 429/403/413/503 错误码，以及入库排队上限的 `INGEST_PENDING_LIMIT_EXCEEDED` / `INGEST_WORKSPACE_PENDING_LIMIT_EXCEEDED`）也按被拒的租户记一条 `refused_<错误码小写>`（成员关系的拒绝只在请求的 workspace 已登记、且不在删除中时记在这个 workspace 下，否则只记在用户名下），用 `GET /admin/usage?metric=refusals`（可加 `reason=<错误码>`）按拒绝次数列出租户，每行带按错误码的 `refusals`；同样的拒绝按错误码计入指标 `archive_rag_tenant_refusals_total{reason}`（`METRICS_ENABLED=true` 时，没有租户标签）。 |
| `TENANT_USAGE_FLUSH_MS` / `TENANT_USAGE_POSTGRES_TABLE` | `60000` / `tenant_usage` | 写入间隔和表名。 |
| `TENANT_MAX_DOCUMENTS` / `TENANT_MAX_DOCUMENT_BYTES` | `0` / `0` | 每个 workspace（没有时按用户）的文档数和文件字节上限，在提交文档的写事务里检查，超出返回 `TENANT_STORAGE_QUOTA_EXCEEDED`。 |
| `RAG_INGEST_MAX_PENDING_JOBS_PER_WORKSPACE` / `RAG_INGEST_MAX_PENDING_BYTES_PER_WORKSPACE` | `0` / `0` | 整个 workspace 排队和运行中的入库任务上限，在原有的按用户上限之外再检查。 |
| `TENANT_MAX_RUNNING_TASKS` / `TENANT_MAX_QUEUED_TASKS` | `0` / `0` | 每个 (user, workspace) 运行中和排队中的后台任务上限；超出运行上限的任务继续排队，超出排队上限时 `POST /agent-tasks` 返回 429 `TENANT_TASK_LIMITED`。 |
| `AGENT_RUN_RETENTION_DAYS` / `TASK_RETENTION_DAYS` | `0` / `0` | 已结束的 agent run（含事件和审批快照）和任务的保留天数，`0` 永久保留；运行中和等待中的从不删除。 |
| `WORKSPACE_ARTIFACT_RETENTION_DAYS` / `FEEDBACK_RETENTION_DAYS` / `RAG_OBSERVABILITY_RETENTION_DAYS` | `0` | 已归档 artifact、PostgreSQL 里的反馈、按天轮转的 observability JSONL 的保留天数。注册表里 workspace 的 `retention_policy` 可以按 workspace 覆盖，键为 `agentRuns`、`tasks`、`workspaceArtifacts`、`feedback`，值为 0–36500 的整数天，其他写法会被注册表拒绝。创建时设置，之后用 `PATCH /admin/workspaces/<workspaceId>`（body `{"retentionPolicy": {...}}`，整体替换，`{}` 或 `null` 清空；只有平台凭据，权限 `admin.tenants.write`）或 `npm run tenant:registry -- set-retention <workspaceId> --retention-policy '<json>'` 修改。清理任务每一轮开始时直接读表，不经过 `TENANT_REGISTRY_CACHE_TTL_MS` 的缓存，所以每个实例最晚在下一轮（`RETENTION_SWEEP_INTERVAL_MS`）用上新策略。 |
| `TENANT_USAGE_RETENTION_DAYS` | `0` | 用量账本（迁移 037）行的保留天数，按行所在小时的起点计，`0` 永久保留。覆盖所有租户和所有指标，包括 `refused_*` 拒绝计数；由 API 层清理，不受 workspace `retention_policy` 影响。 |
| `RETENTION_SWEEP_INTERVAL_MS` / `RETENTION_SWEEP_BATCH_SIZE` | `3600000` / `500` | 清理间隔和每条删除语句的行数。多实例时用 advisory lock 避免重复清理。 |
| `DOCUMENT_DELETE_REDACTION` | `off` | `on`：删除文档时，把本租户已结束的 run、引用它的 artifact 和反馈引用里的原文替换成 `[source document deleted]`，保留 id。当时还在运行、等待用户或执行租约仍有效的 run 会跳过，保留原文，之后不会补做。不论开关，删除文档总会取消它排队中的入库任务，并删掉所有索引版本里的切块。开着文档回收站时，脱敏推迟到清除回收站那一刻。 |
| `DOCUMENT_TRASH_RETENTION_HOURS` | `0` | 文档回收站（迁移 042）。`0` 时 `DELETE /documents/:docId` 和 `POST /documents/clear` 照旧立即硬删除。大于 0 时改为移入回收站：切块立刻从所有索引版本删掉（检索不到），入库任务立刻取消，文档行和 PDF 字节保留并记下删除时间和删除者；`GET /documents/trash` 列出本租户的回收站，`POST /documents/:docId/restore` 从保存的字节重新切块、重新 embedding 并恢复（内容版本 +1）；保留期清理（API 层，按整小时，最多 87600）把超过这个时长的文档连同字节删掉，这时才做 `DOCUMENT_DELETE_REDACTION` 的脱敏。只支持 `VECTOR_STORE_PROVIDER=pgvector` 加 PostgreSQL 文档注册表，其他组合拒绝启动（`DOCUMENT_TRASH_UNSUPPORTED`）。存储配额继续计入回收站里的文档，直到清除；`RAG_INGEST_DEDUP` 下上传与回收站里相同的字节会新建文档，恢复时若本租户已有相同字节的另一个文档则返回 409 `DOCUMENT_RESTORE_DUPLICATE`。改回 `0` 不会清除已在回收站里的文档，它们仍隐藏、可恢复，直到再次调大或擦除租户。 |
| `ADMIN_AUDIT_DATA_EVENTS` | `off` | `on`：记录数据访问事件（下载、删除、清空、替换文档，清空记忆和会话，平台 admin 的跨租户读取，租户擦除），只记 id 和计数；删除类操作先写意图记录，写不进去时返回 503 `AUDIT_UNAVAILABLE`、不执行。 |
| `API_AUTH_OIDC_ALLOW_PLATFORM_ROLES` | `true` | `false`：丢弃 OIDC token 或 group 映射带来的 `admin.*` 角色和权限，客户的 IdP 不能授予平台角色。 |

- **租户擦除和导出**：传了但为空的 `userId` 返回 400（不传才表示整个 workspace）。CLI 默认不擦本地向量索引和非 PostgreSQL 注册表里的文档（运行中的服务会把它们写回），确认所有服务都已停止后加 `--servers-stopped`。`POST /admin/tenants/erase`（默认只预览，`dryRun: false` 才执行；有运行中的工作时返回 409，可加 `force`）和 `GET /admin/tenants/export`（NDJSON），或 `npm run tenant:erase -- --workspace <id> [--user <id>] [--apply]` / `npm run tenant:export -- --workspace <id> --output <file>`。两个接口只有持有 `admin.tenants.erase`（导出为 `admin.tenants.export`）权限的平台身份、开启 API auth 时可用，admin.owner 角色带这两个权限。擦除覆盖所有存储，审计记录保留，并写一条擦除 tombstone。其他进程内存里的缓存擦不到。
- **审计防篡改**：迁移 041 起每条审计记录接在它所在链（按 workspace，没有时按用户）的上一条后面，`npm run audit:verify` 在同一个快照里检查哪一条开始断开。迁移之前的记录不在链上；滚动升级期间旧实例写的无哈希记录，在迁移 041 执行后 24 小时内（`--upgrade-grace-hours`，或用 `--upgrade-window-end <ISO>` 指定）计为升级记录而不是断链，所以旧版本实例要在这个窗口内全部停掉。
- **升级顺序**：拆分部署用单个共享 token 时，先升级 api 入口再升级 agent tier。`compose.services.yml` 的模型网关现在也连数据库，用来写用量账本。
- **保留期清理**：读不到按 workspace 的保留期策略时（包括系统角色丢了权限），这一轮不删任何数据库记录，下一轮再试，不会退回全局期限。文档回收站不受按 workspace 的策略影响，读不到策略时照样清除。
- **长期记忆按 workspace（`LONG_MEMORY_SCOPE=workspace`）**：开启前写入的记忆 workspace 为空，仍是用户级，在该用户的每个 workspace 里都能看到，直到删除。逐条删 `DELETE /memory/:memoryId`，或在任一 workspace 里 `DELETE /memory` 清空（会删掉这个 workspace 能看到的全部：本 workspace 的行和用户级的行，包括偏好）；也可以对"不在任何 workspace 的该用户"做一次租户擦除（`--user <id>`，不带 `--workspace`）。改回 `user` 后，带 workspace 的行在租户请求里只在自己的 workspace 可见（RLS），按用户的擦除仍会全部覆盖，但只按 workspace 的擦除不再覆盖长期记忆。
- **备份脚本的变量**：`server/scripts/backup-postgres.sh`、`restore-postgres.sh`、`verify-backup.sh`（`npm run backup:postgres|backup:restore|backup:verify`）只从 `--database-url` 或环境变量 `BACKUP_DATABASE_URL` 取数据库地址，不读 `server/.env`；`PG_BIN_DIR` 指定 `pg_dump`/`pg_restore` 所在目录（默认最新的 Postgres.app，再找 PATH）；不经脚本、直接运行 `node backup-tools.mjs` 时，用 `PG_DUMP` 和 `PG_RESTORE` 指定这两个程序（默认从 PATH 找）；`TAR` 指定打包用的程序（默认 `tar`），两种方式都有效；`--with-files` 打包 `UPLOADS_DIRECTORY`、`UPLOAD_SESSION_DIRECTORY` 和数据目录，排除 `TENANT_KEYSTORE_DIR`。用法见 [operations.md](operations.md#备份与恢复)。

### 租户文件加密（第 5 阶段）

默认关闭。关闭时写入的字节和以前完全一样；读取时不管开关，都能识别密文和旧的明文。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `TENANT_ENCRYPTION` | `off` | `on`：租户文件字节写入时做信封加密（每个对象一把随机数据密钥，AES-256-GCM，数据密钥由租户密钥包裹）。覆盖 `rag_documents.file_bytes`（以及无数据库时文件注册表里的文档文件）、`rag_ingest_jobs.file_bytes`、`rag_ingest_jobs_outputs.payload`（PDF、页面和切块文本、向量）、上传会话的分块文件。一次请求或一次入库尝试内的临时文件（multer 收到的上传、合并后的分块上传、`ingest-tmp/`、arXiv 下载、reindex 和索引版本构建的临时副本）用只存在于本进程内存里的密钥加密，进程结束后就无法读取。其他值拒绝启动。 |
| `TENANT_KMS_PROVIDER` | `local` | 密钥管理实现。目前只有 `local`：本机上的密钥文件，**仅用于演示**。生产环境应换成云 KMS 或 HSM（同一个接口，见 `server/rag/kms/index.js`），本仓库没有实现。 |
| `TENANT_KEYSTORE_DIR` | `RAG_DATA_DIRECTORY` 的上一级目录下的 `tenant-keystore` | 每个租户密钥一个文件（文件名是作用域的哈希，不含原始 id），目录 0700、文件 0600。 |
| `TENANT_KMS_MASTER_KEY_FILE` | 同一目录下的 `tenant-kms-master.key` | 包裹所有租户密钥的主密钥，首次使用时以 0600 创建；其他用户可读时拒绝使用。 |

- **密钥作用域**：一个 workspace 一把；不属于任何 workspace 的记录按用户一把；没有任何归属的记录（例如关闭 auth 或用单个共享 token、请求里既没有 user 也没有 workspace 时写入的）共用一把 `unscoped` 密钥。擦除 workspace 时销毁该 workspace 的密钥；擦除不在任何 workspace 里的用户时销毁该用户的密钥；只擦除 workspace 里的某一个用户时只删行、不销毁密钥（密钥是整个 workspace 共用的，结果里列为 `kept`）。
- **密文绑定**：每个信封的 AAD 都包含记录的 workspace、用户、对象类型和对象 id，由读取方从行本身取得。把一行的密文复制到另一个租户或另一个文档的行里，会以带错误码的 500 失败，不会返回乱码。改动任何一个字节、密钥被销毁或找不到，也一样以错误码失败（`TENANT_ENVELOPE_AUTH_FAILED`、`TENANT_KEY_DESTROYED` 等）。
- **备份**：密钥库和主密钥都不在 PostgreSQL 里，所以数据库备份里没有可用的密钥；擦除后销毁密钥，旧备份里这个租户的文件字节也就无法再解密。密钥库本身不要和数据库备份放在一起，也不要用同样长的保留期备份它。多实例或拆分部署时，所有读写租户文件的进程（api、入库 worker、agent tier、CLI）必须看到同一个密钥库和主密钥。
- **不加密的部分**：切块文本、向量、tsvector、run 快照、反馈和记忆仍是明文，因为检索和 agent 要直接读它们；内存版入库队列也不加密（不落盘）。擦除会删除这些数据，但更早的数据库备份里仍然有，所以数据库备份的保留期必须有上限。`content_sha256` 和 `file_size` 记录的是明文的哈希和大小；入库排队的字节上限按存储的字节计算（每个信封多约 200 字节）。
- **运维命令**：`npm run tenant:keys -- status [--workspace <id> | --user <id> | --unscoped]`；`rotate`（新版本用于新写入，旧版本仍可读）；`rewrap`（把已有信封的数据密钥改由最新版本包裹，只改头部，不重新加密内容；它挡不住已经同时拿到旧版本密钥和数据库副本的人，因为数据密钥没变）；`encrypt-existing`（在系统路径上把 PostgreSQL 里的旧明文逐行加密，跳过正被写入的行和运行中的入库任务，可重复执行；`--apply` 需要先打开 `TENANT_ENCRYPTION`；不覆盖无数据库时的文件注册表，那些文件在文档再次写入时加密）；`destroy`（必须加 `--apply`）。除 `status` 外默认只预览。
- **健康检查**：只有打开 `TENANT_ENCRYPTION` 时才出现 `checks.tenantEncryption`（排在最后，仅在承担 api 或 agent 的进程里），报告密钥库和主密钥是否可读；有密钥却没有可用的主密钥、密钥文件损坏、主密钥权限过宽时为 error。
- **本地实现的限制**：销毁密钥时先用零覆盖密钥文件再换成只记录版本号的墓碑文件；在 APFS、btrfs、ZFS 这类写时复制文件系统或 SSD 上，旧数据块可能仍然存在，而且它们由仍然存在的主密钥包裹，所以本地实现的"粉碎"只是尽力而为。

## Vector store

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `VECTOR_STORE_PROVIDER` | `pgvector` | 严格白名单：`pgvector`（默认，chunk 与向量存在 PostgreSQL）、`local`（本地 JSON 索引，显式 opt-in）、`qdrant`（显式 opt-in）。其他值在启动健康检查、ingest 和检索时都直接报错，不会静默回落到 `local`。拆分部署、多实例和独立入库 worker 也只用 `pgvector`：Qdrant 的稀疏词表在每个进程里，跨进程入库后稀疏分数对不上（见 deployment.md）。多租户只支持 `pgvector`：`local` 和 `qdrant` 只靠调用方传入的 docId 过滤，没有行级安全，配了 `API_AUTH_TOKENS`、JWT 或 OIDC 时 `checks.vectorStore` 报 warning；Qdrant 收到空的 docId 列表时返回空结果，不再搜整个 collection。 |
| `DOCUMENT_CHUNKS_POSTGRES_TABLE` | `rag_document_chunks` | pgvector chunk/向量表；外键级联到 `DOCUMENTS_POSTGRES_TABLE`。 |
| `RAG_EMBEDDING_DIMENSIONS` | 由模型推导 | pgvector 列宽。留空时按 `OPENAI_EMBEDDING_MODEL` 推导（`text-embedding-3-small`=1536、`-large`=3072、`ada-002`=1536，未知模型 1536）。列宽或模型与库中已有 chunk 不一致时 ingest/检索明确失败并要求 `npm run vector:reindex`。 |
| `RAG_PGVECTOR_TEXT_SEARCH_CONFIG` | `simple` | 稀疏路（PostgreSQL FTS）使用的 text search configuration。chunk 文本先用应用内 tokenizer 切分（汉字逐字，中文没有停用词表；其他文字按字母、附加符号和数字连成词，小写、去英文停用词）再建 tsvector，因此默认 `simple`。2026-11-17 之前 tokenizer 只认 ASCII 和 U+4E00–U+9FFF，之前写入、含其他文字（带重音的拉丁字母、西里尔、韩文、假名等）的文档要跑一次 `npm run vector:reindex -- --from documents --apply`（重新切块和向量化，挑空闲时跑）；Qdrant 要等下一次上传或删除重写稀疏向量。怎样打分由下一行 `RAG_SPARSE_SCORING` 决定，默认是 BM25。 |
| `RAG_SPARSE_SCORING` | `bm25` | pgvector 稀疏路的打分：`bm25`（Okapi BM25，统计按索引版本和 (owner_user_id, workspace_id) 作用域维护，迁移 029/030；`sparseBackend` 为 `postgres_bm25`）或 `ts_rank_cd`（PostgreSQL 的 cover density 排序，没有集合统计，`sparseBackend` 为 `postgres_fts_ts_rank_cd`，不能称为 BM25）。不区分大小写；其他值直接报错，不会回退到另一种。统计不论选哪种都实时维护，切换不用重建；迁移 029 之前写入的库先跑一次 `npm run vector:sparse-length` 回填 chunk 长度。默认 `bm25` 是用户的决定：QASPER dev 单篇设置下，默认 hybrid 路由的证据召回（hitAtAll）与 `ts_rank_cd` 没有显著差异（−0.0012 [−0.0122, +0.0097]），不能说 BM25 更好。local 稀疏路本来就是 BM25，不受本变量影响。见 [retrieval-tuning.md](retrieval-tuning.md#bm25-与常见词剪枝)。 |
| `RAG_BM25_K1` | `1.2` | BM25 的词频饱和参数 k1，≥ 0（`0` 忽略词频），负数或非数字按默认。pgvector 和 local 两条 BM25 共用。 |
| `RAG_BM25_B` | `0.75` | BM25 的长度归一化参数 b，取值 0–1，超出范围或非数字按默认。两条 BM25 共用。 |
| `RAG_SPARSE_PRUNE_DF_FRACTION` | `0.1` | 常见词剪枝，两种打分都适用，只在被搜文档合计超过 1000 个 chunk 时生效（代码常量 `PGVECTOR_SPARSE_PRUNE_MIN_CHUNKS`）：作用域内出现在超过这个比例 chunk 里的词算常见词，不再参与生成候选，但仍参与打分。`off`、`false`、`0`、负数或 ≥ 1 关闭（穷举打分），非数字按 0.1。开着剪枝时 `ts_rank_cd` 的多文档检索也走 `<表>_sparse_search`。合成数据压测（10 万 chunk、2000 篇、行级安全、查全表）里，100 条混合查询中含常见词的 11 条 p50/p95：`ts_rank_cd` 135/180 → 39/49 ms，BM25 281/389 → 40/51 ms；QASPER 全部论文设置下没有测出 hybrid 证据召回的损失。见 [retrieval-tuning.md](retrieval-tuning.md#bm25-与常见词剪枝)。 |
| `RAG_SPARSE_COMMON_TERM_CAP` | `2000` | 开着剪枝时，只含常见词的查询（一个或几个词）每一轮最多取这么多候选：先取同时含全部常见词的 chunk，再取含任一常见词的，按物理顺序而不是相关度；常见词的文档频率之和不超过上限时，结果与穷举相同。`off`、`false`、`0` 或负数不设上限（这类查询按穷举打分），非数字按 2000。代价在召回：合成数据上单个常见词查询剪枝后 top-10 与穷举的重合 `ts_rank_cd` 0.32、BM25 0.29；QASPER 里这类题只有 3 + 19 道，对证据召回的影响等于没测。 |
| `RAG_PGVECTOR_INDEX_TYPE` | `hnsw` | `hnsw` 或 `ivfflat`，都用 cosine 距离。 |
| `RAG_PGVECTOR_HNSW_M` / `RAG_PGVECTOR_HNSW_EF_CONSTRUCTION` | `16` / `64` | HNSW 建索引参数。 |
| `RAG_PGVECTOR_ITERATIVE_SCAN` | `relaxed_order` | 稠密检索对每次查询设置的 pgvector 迭代扫描模式：`relaxed_order`、`strict_order` 或 `off`。文档过滤在 HNSW 取回 `ef_search` 个候选之后才生效，所以不开迭代扫描时，走 HNSW 的过滤查询可能返回不满 topK 条；打开后会继续扫描索引，直到凑满 LIMIT 或达到 `hnsw.max_scan_tuples`（默认 20000）。`relaxed_order` 的输出顺序由外层 SQL 重新排好。设置作为查询的前置语句，和查询在同一个隐式事务里一次往返发出（用 pg 的 native 绑定时退回 BEGIN … COMMIT）。需要 pgvector 0.8 以上，更老的版本自动保持原来的 SQL；IVFFlat 索引用 `ivfflat.iterative_scan`。`off` 是回退开关。 |
| `RAG_PGVECTOR_IVFFLAT_LISTS` | `100` | IVFFlat `lists`。 |
| `INDEX_VERSIONS_POSTGRES_TABLE` | `rag_index_versions` | 索引版本的注册表（迁移 016）。指针表和构建进度表的名字由它派生。 |
| `RAG_INDEX_VERSION_POINTER_TTL_MS` | `2000` | 每个进程把“当前活动版本”缓存多久。切换版本后，各实例最迟过这么久用上新版本，不用重启。 |
| `RAG_INDEX_VERSION_DUAL_WRITE_GRACE_MS` | `86400000`（24 小时） | 切换后旧版本继续收到写入的时长。这段时间内回滚不丢数据，之后拒绝回滚。不会低于指针 TTL 的两倍。 |
| `RAG_INDEX_VERSION_BUILD_LEASE_MS` | `60000` | 构建租约，每写一个文档续一次。过期后别的进程才能接着构建。 |
| `RAG_INDEX_VERSION_BUILD_BATCH_SIZE` / `RAG_INDEX_VERSION_BUILD_CONCURRENCY` | `16` / `4` | 构建时每页列出多少个待处理文档，同时处理多少个。 |
| `RAG_INDEX_VERSION_RETIRE_LOCK_TIMEOUT_MS` / `RAG_INDEX_VERSION_RETIRE_DROP_ATTEMPTS` / `RAG_INDEX_VERSION_RETIRE_RETRY_DELAY_MS` | `200` / `25` / `400` | 删除旧版本的表时，每次最多等锁多少毫秒、最多试几次、两次之间隔多少毫秒（带抖动）。 |
| `QDRANT_URL` | `http://127.0.0.1:6333` | Qdrant 地址。 |
| `QDRANT_API_KEY` | 空 | Qdrant API key。 |
| `QDRANT_COLLECTION` | `rag_chunks` | Qdrant collection 名称。 |
| `QDRANT_DISTANCE` | `Cosine` | Qdrant 向量距离。 |

`local` provider 会把 dense vector index 写到 `server/data/rag/vector-index.json`，本地 sparse index 写到 `server/data/rag/sparse-index.json`。

索引版本的构建、切换、回滚和退役见 [data-lifecycle.md](data-lifecycle.md#索引版本零停机重建-pgvector-索引)。

## Retrieval 配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RAG_CHUNK_STRATEGY` | `structured` | `structured`、`sentence` 或 `simple`。`sentence` 沿用 structured 的标题与分节规则，节内按整句装箱：整块（含重复的标题）不超过 `RAG_CHUNK_SIZE`，只有单句超长时才在分句/词边界切开；overlap 只取上一块末尾、总长不超过 `RAG_CHUNK_OVERLAP` 的整句；列表项和表格行不与正文合并，chunk 不跨页。其他值（包括拼错的）在入库时直接报错，健康检查出现 `checks.chunking` 错误；空值等于默认值。`structured` 在 1dcc8467（2026-10-04）里改过：超长段落的切分和段落重叠重写，块从此不超过 `RAG_CHUNK_SIZE`（切块器版本 2，见 docs/evaluation.md「按句子装块」末尾）。入库的块和索引版本都记录切块配置的指纹（策略、块大小、重叠、切块器版本、PDF 解析设置），改了这几个设置后，活动版本和当前配置不一致时健康检查给 warning。 |
| `RAG_CHUNK_SIZE` | `900` | Chunk 最大长度。 |
| `RAG_CHUNK_OVERLAP` | `180` | Chunk overlap。 |
| `RAG_RETRIEVAL_TOP_K` | `10` | QA 路径每个检索查询的召回数量；答案模型的上下文也按它补齐（门控放行的块全部在前，其余候选按检索顺序补到这个数；问题被拆成几个子查询时放行的块可能超过它，这时不再补）。2026-10-29 从 6 改为 10：QASPER dev 上证据进入候选 +0.080、进入模型上下文 +0.046（区间不含 0），200 题答案 F1 没有检出下降，作答时模型多读约 1,700 字符（输入 token 中位数 1,254 → 1,753）；不可回答题的门控拦截率 0.531 → 0.515。Agent `/chat` 的事实题（fact 意图）不带 topK，主检索、follow-up、自定义 Skill 调用和答案上下文都读这个值，和 rag 面一致（原来自带 4，见 evaluation.md 的“事实题检索条数对齐与跨语言检索”）；时间线、比较、分析意图按 `agent-query-planner.js` 的 `INTENT_OPTIONS` 自带 topK（9、8、10），不读它。门控拒答后补缺规划器的补充检索和 `research_brief` 的逐问子调用（`research_question`）也读这个值。见 evaluation.md 的“候选数 topK 6 → 8 / 10”。 |
| `RAG_COMPARE_TOP_K_PER_DOC` | `3` | 每次对比查询为每份文档检索的候选数。Agent 计划可覆盖此值。 |
| `RAG_MAX_COMPARISON_SOURCES` | `8` | 一次对比给回答模型的来源总数。每份文档至少占一个名额，超限会提示缩小范围。跨文档对比至少需要 2 个名额。Agent 另有 12 份文档的上限。 |
| `RAG_QUERY_DECOMPOSITION_ENABLED` | `true` | 是否拆分复杂 evidence requirements。 |
| `RAG_QUERY_DECOMPOSITION_MAX_REQUIREMENTS` | `4` | 单次最多拆分需求数。 |
| `RAG_MIN_RELEVANCE_SCORE` | `0.32` | 置信度门控最低相关分。 |
| `RAG_MIN_QUERY_TERM_COVERAGE` | `0.51` | Query term coverage 门槛。 |
| `RAG_NEAR_DUPLICATE_GUARD_ENABLED` | `true` | 检索到的原文文字相同时不调模型，直接回答没有实质差异；并在对比 prompt 里列出近重复和冲突信号，避免编造差异。 |
| `RAG_SEMANTIC_CACHE` | `off` | 进程内的语义答案缓存（实验性）。`on`、`true`、`1`、`yes`、`memory`（不区分大小写）开启，其他值都是关。查找在路由和查询向量之后、检索之前：同一租户、同一文档集和文档版本、同一索引版本、同一提示词和模型等组成的键内，查询向量余弦达到阈值且通过词法守卫（`rag/semantic-cache-guard.js`）时，直接返回已存的答案，跳过检索、QA 门控和答案模型；弃答不缓存，没有 accessScope 的调用不走缓存。评测报告记录它，`quality:current` 和 `release:gate` 遇到开着缓存的报告以 `semantic_cache_enabled` 判失败。本地 qwen2.5:7b + nomic-embed-text 上，守卫 v2 在类内对照 0/30、留出 confirm 集 0/59 误命中（单侧 95% 上界 9.5%、5.0%），不能写成"已证明安全"。见 [retrieval-tuning.md](retrieval-tuning.md#语义答案缓存)。 |
| `RAG_SEMANTIC_CACHE_THRESHOLD` | `0.97` | 命中所需的查询向量余弦下限，取值 (0, 1]，其他值按默认。只靠向量不够，命中还要通过词法守卫。 |
| `RAG_SEMANTIC_CACHE_MAX_ENTRIES` | `500` | 条目数上限，超出按 LRU 淘汰；`0` 或非法值按默认。 |
| `RAG_SEMANTIC_CACHE_MAX_BYTES` | `33554432`（32 MiB） | 按存储的响应 JSON 计的字节上限，超出按 LRU 淘汰，比整个预算还大的答案不存；`0` 或非法值按默认。 |
| `RAG_SEMANTIC_CACHE_TTL_MS` | `3600000`（1 小时） | 条目有效期；`0` 不过期，只靠 LRU 和失效移除；负数或非法值按默认。 |
| `RAG_EMBEDDING_QUERY_ADAPTER` | 空（关） | 查询侧线性 embedding 适配器文件的路径（`npm run adapter:train` 训练），相对路径按进程工作目录解析；空、`0`、`false`、`no`、`off`、`none` 表示关闭。只改查询向量、不改文档向量，不用 reindex；只在单篇 QA 路由自己的检索（恰好一篇文档、hybrid RRF、查询向量在适配器训练所用的 embedding 空间里）上生效，`/chat` 的 agent 路径目前用不到。适用范围内却用不上（文件缺失或损坏、空间不一致等）时退回未适配并告警一次，请求不失败；`checks.queryAdapter` 对不可读或格式不对的文件报 error（`STARTUP_HEALTH_STRICT=true` 时拒绝启动）；空间不一致、路由不是 hybrid、融合不是 RRF、向量库不支持（Qdrant）时状态仍是 ok，但带 `warnings`；后三种说明不会生效。默认关、可选：QASPER dev 上（nomic-embed-text）hybrid 证据进入候选 0.692 → 0.738（+0.046 [0.024, 0.069]），但答案 F1 持平（0.2576 → 0.2562，不显著），不能说它提升了回答；换 embedding 模型或语料要重新训练。训练产物在 `server/evaluation/generated/`，不进 Git 和 Docker 镜像，部署时要挂载。见 [retrieval-tuning.md](retrieval-tuning.md#查询侧-embedding-适配器)。 |
| `RAG_EMBEDDING_CACHE_ENABLED` | `true` | 是否在进程内缓存查询向量，同一个文本不重复调用 embedding 模型。只有 `0`、`false`、`no`、`off` 会关闭它。 |
| `RAG_EMBEDDING_CACHE_MAX` / `RAG_EMBEDDING_CACHE_TTL_MS` | `256` / `600000`（10 分钟） | 查询向量缓存的条数上限和有效期，超出条数时淘汰最久没用的。按租户分区见 `RAG_EMBEDDING_CACHE_SCOPE`。 |

## Hybrid 和 rerank

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RAG_HYBRID_ENABLED` | `true` | 文档 RAG 默认真正跑两路召回：dense（pgvector cosine / local / qdrant）与 sparse（PostgreSQL FTS / local BM25 / qdrant sparse）各自独立检索后融合。设为 `false` 只跑 dense 一路，这是 opt-out。 |
| `RAG_RETRIEVAL_ROUTE` | `hybrid` | 评测用来单独测一路检索：`dense` 只跑稠密，`sparse` 只跑稀疏；`hybrid` 按 `RAG_HYBRID_ENABLED` 决定。其他值让检索直接报错，不退回默认。 |
| `RAG_SPARSE_TOP_K` | `8` | 融合前稠密和稀疏两路各自至少取多少个候选，实际取它和本次 topK 中较大的一个。 |
| `RAG_HYBRID_FUSION` | `rrf` | `rrf`（默认，RRF 分数按 `(k+1)` 归一到 0–1 以匹配 `RAG_MIN_RELEVANCE_SCORE`）或 `weighted`。rerank 始终在 fusion 之后。 |
| `RAG_HYBRID_DENSE_WEIGHT` | `0.65` | Weighted fusion 的 dense 权重。 |
| `RAG_HYBRID_SPARSE_WEIGHT` | `0.35` | Weighted fusion 的 sparse 权重。 |
| `RAG_RRF_K` | `60` | RRF 平滑常数。 |
| `RAG_RETRIEVAL_SCORING_MODE` | `combined` | 只在单跑稠密时起作用（`RAG_HYBRID_ENABLED=false` 或 `RAG_RETRIEVAL_ROUTE=dense`）。`dense` 只按向量相似度打分；其他值都按 `combined`，取向量分、查询词覆盖率和两者加权和中的最大值。 |
| `RAG_VECTOR_WEIGHT` / `RAG_KEYWORD_WEIGHT` | `0.82` / `0.18` | `combined` 打分里向量分和查询词覆盖率的权重，和 weighted fusion 的权重无关。`0`、负数和非数字按默认。 |
| `RAG_RERANK_ENABLED` | `false` | 是否启用 rerank。 |
| `RAG_RERANK_PROVIDER` | `heuristic` | `heuristic`、`cross-encoder` 或代码内注入的 `custom`。启发式重排在 QASPER 上没有收益。有重排服务时推荐 `cross-encoder` 加 BAAI/bge-reranker-v2-m3：dev 上证据进入模型上下文 +0.063（topK 6 时测得），可回答题的拒答率下降 4.4 个百分点（见 evaluation.md 的“交叉编码器重排”）；代价是不可答题更少被拦下（见 README 的结果表）。重排服务不可用时，该次查询退回融合排序并打印警告，不会失败。 |
| `RAG_RERANK_CANDIDATE_MULTIPLIER` | `3` | Rerank 候选放大倍数：每个检索查询取 `RAG_RETRIEVAL_TOP_K` × 这个数个融合候选；一个检索步骤里几个查询的候选合并去重后，按原问题只重排一次（对比路径每个文档一次），留下 topK × 查询数个。agent 的补检索那一步例外，每个查询仍按自己的文字各重排一次。交叉编码器的权重 0.6 和概率门槛是在 topK 6（18 选 6）上调的。默认 topK 改为 10（30 选 10）后，概率门槛在 2026-11-12 重测过，仍选 0.02；权重没有重调。 |
| `RAG_RERANK_WEIGHT` | `0.6` | Rerank 分数与粗排分数混合权重。 |
| `RAG_CROSS_ENCODER_ENDPOINT` | 空 | Cross-encoder HTTP endpoint，请求 `{query, texts}`、返回 `{scores}`，和 Hugging Face TEI 的 `/rerank` 格式相同。一次最多发 32 段（TEI 的默认上限），超过时分批同时发送，整次重排共用 `RAG_CROSS_ENCODER_TIMEOUT_MS` 一个超时。不经模型网关时任何一批失败就整次退回融合顺序；经网关且有多个上游时，连接被拒会换一个上游整次重发。本地用 `npm run rerank:cross-encoder` 启动，地址是 `http://127.0.0.1:8081/rerank`。 |
| `RAG_CROSS_ENCODER_TIMEOUT_MS` | `30000` | 一次重排的总超时，分批发出的请求共用。 |
| `RAG_QA_MIN_RERANK_PROBABILITY` | `0.02` | 开启交叉编码器重排后，单文档问答是否作答，由重排模型给出的相关概率决定，不再看问题词覆盖率。只对带重排分数的结果生效：没开重排或重排失败时，仍用词面门控。设为 `off` 可关闭。0.02 是在 QASPER train 上按事先定的代价规则选出的。top-K 6 时测的 dev 结果：可回答题被拒答从 37.8% 降到 13.9%，F1 不变；但不可回答题的识别率从 80% 降到 45%（见 evaluation.md 的"重排概率做拒答门控"）。2026-11-12 在 top-K 10 下重测：代价公式不变，这次让词面门控也一起参选，仍选 0.02。dev 上和不开重排比，可回答题放行 0.600 → 0.893，不可回答题拦截 0.589 → 0.337。阈值 0.2 时拦截率和不开重排时没检出差异，放行更多；但这是事后看到的，没做过答题确认（见"重排在 top-K 10 下重测"）。 |
| `RAG_CROSS_ENCODER_SCORES` | `logits` | 重排服务返回的分数格式：`logits`（本仓库的端点）或 `probabilities`（Hugging Face TEI 的默认）。拒答门控会把它换算成概率。 |
| `RAG_CROSS_ENCODER_MODEL` | 空 | 传给 cross-encoder endpoint 的可选模型名。 |

仓库自带的重排服务（`npm run rerank:cross-encoder`）自己还读五个变量，后端不读：`RAG_CROSS_ENCODER_HOST`（默认 `127.0.0.1`）、`RAG_CROSS_ENCODER_PORT`（`8081`）、`RAG_CROSS_ENCODER_DEVICE`（`auto`，依次选 CUDA、MPS、CPU）、`RAG_CROSS_ENCODER_BATCH_SIZE`（`8`）和 `RAG_CROSS_ENCODER_MAX_LENGTH`（`384` 个 token，更长的输入会被截断）。

## Auth 和 access scope

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `API_AUTH_ENABLED` | `false` | 是否启用 API token 鉴权。 |
| `API_AUTH_TOKEN` | 空 | 单用户/本地开发 token。`server/.env.example` 里留空；用 `API_AUTH_TOKENS`、JWT 或 OIDC 时保持为空。以前的示例带过公开的占位值 `change-me-for-local-dev`，鉴权开启时它会让服务拒绝启动。 |
| `API_AUTH_TOKENS` | 空 | 多用户 token 映射。 |
| `API_AUTH_REQUIRE_WORKSPACE` | `false` | 鉴权请求是否必须解析出 workspace scope；多租户部署建议设为 `true`。没有 workspace 列表的平台身份在平台管理路由（`TENANTLESS_PLATFORM_PATHS`：`/admin/workspaces`、`/admin/tenants/*`、`/admin/usage`、`/admin/audit`、`/admin/status` 等）上不受此限制，健康探针的权限判断也不要求 workspace；`GET /auth/me` 对任何凭据都不要求，并在开启时返回 `workspaceRequired: true`，前端据此不提供"不选工作区"、默认选第一个 workspace；其他路由照常要求。 |
| `API_AUTH_JWT_ENABLED` | `false` | 是否允许 `Authorization: Bearer <jwt>` 走 HS256 JWT 验证。静态 token 仍优先匹配。 |
| `API_AUTH_JWT_HS256_SECRET` / `API_AUTH_JWT_SECRET` | 空 | JWT HS256 secret；`API_AUTH_JWT_ENABLED=true` 时必须配置，且至少 32 个字符。 |
| `API_AUTH_JWT_ISSUER` | 空 | 可选 issuer 校验，对应 JWT `iss`。 |
| `API_AUTH_JWT_AUDIENCE` | 空 | 可选 audience 校验，对应 JWT `aud`。 |
| `API_AUTH_JWT_USER_CLAIM` | `sub` | 映射为 `accessScope.userId` 的 claim path。支持点号路径。 |
| `API_AUTH_JWT_WORKSPACE_CLAIM` | `workspace_id` | 映射为固定 `accessScope.workspaceId` 的 claim path。 |
| `API_AUTH_JWT_WORKSPACES_CLAIM` | `workspaces` | 映射为允许 workspace 列表的 claim path；请求 workspace 必须落在该列表内。 |
| `API_AUTH_JWT_ROLES_CLAIM` | `roles` | 映射为 admin role IDs 的 claim path。 |
| `API_AUTH_JWT_PERMISSIONS_CLAIM` | `permissions` | 映射为 admin permission IDs 的 claim path。 |
| `API_AUTH_REVOKED_TOKEN_HASHES` | 空 | 逗号分隔的 JWT SHA-256 token hash 撤销列表。 |
| `API_AUTH_REVOKED_JTIS` | 空 | 逗号分隔的 JWT `jti` 撤销列表。 |
| `ARCHIVE_MCP_USER_ID` / `ARCHIVE_MCP_WORKSPACE_ID` | 空 / 空 | 归档 MCP server（`server/archive-mcp-server.js`）代表的用户和 workspace。它不经过 API 鉴权，能看到哪些文档、数据库按哪个租户隔离，都只看这两项。两项都空、而鉴权是多租户的（`API_AUTH_ENABLED=true`，并且设了 `API_AUTH_TOKENS`、JWT、OIDC 或 `API_AUTH_REQUIRE_WORKSPACE`）时拒绝启动（`ARCHIVE_MCP_SCOPE_REQUIRED`）。`npm run archive:ingest` 也用它们作 `--user-id` 和 `--workspace-id` 的默认值。 |

鉴权开启后，`GET /health`、`/ready`、`/livez` 仍然公开、状态码不变，但只有单个共享的 `API_AUTH_TOKEN` 或持有 `admin.status.read` 的调用方才拿到完整报告，其他人只拿到 `{status}`，并带 `Cache-Control: no-store`。认证之后的 API 响应默认都带 `Cache-Control: private, no-store` 和按身份头（Authorization、x-api-key、x-workspace-id、x-user-id）的 `Vary`（个别路由改写 `Cache-Control`，例如 `/chat/stream` 是 `no-cache, no-transform`）。

鉴权开启后，一个请求如果既没有 user 也没有 workspace，会被返回 403（“This request needs a user or workspace scope”）。典型情况是 `API_AUTH_TOKENS` 里允许多个 workspace、又没有 userId 的 token，请求时没带 `x-workspace-id`。以前这种请求会被当成“所有租户”，能列出、读取并清空所有人的文档。有三个例外：一是单个共享的 `API_AUTH_TOKEN`（单租户模式，行为不变）；二是平台管理路由，例如 `GET /admin/status`、`GET /admin/audit`、`GET /admin/index-versions`、`POST /admin/actions/:action`、`/admin/workspaces`、`/admin/tenants/erase`、`/admin/tenants/export` 和 `GET /admin/usage`，但只对没有 workspace 列表的平台 admin token 放行，这些路由另有 admin 权限检查；三是 `GET /auth/me`，对任何凭据都放行。另外，`API_AUTH_TOKENS` 里一个既没有 userId、workspaceId、workspaces，也没有 roles、permissions、workspaceRoles，又没开 `allowClientUserId` 的条目，会让服务拒绝启动（`API_AUTH_TOKEN_WITHOUT_SCOPE`）。

鉴权开启时，还有两种配置会让服务拒绝启动：`API_AUTH_TOKEN` 或 `API_AUTH_TOKENS` 里的某个 token 仍是旧版 `server/.env.example` 带的公开占位值 `change-me-for-local-dev`（`API_AUTH_TOKEN_PLACEHOLDER`；只用 `API_AUTH_TOKENS`、JWT 或 OIDC 时把 `API_AUTH_TOKEN` 清空即可）；开了 `API_AUTH_JWT_ENABLED`，而 HS256 secret 没配或短于 32 个字符（`API_AUTH_JWT_SECRET_TOO_SHORT`，与内部服务密钥的下限相同；以前没配时服务照样启动，只在健康检查里报错）。HS256 JWT 必须带数字形式的 `exp`：缺 `exp`，或 `exp`、`nbf`、`iat` 不是数字，都返回 401，和 OIDC 的校验一致。以前缺 `exp` 的 token 永不过期。

多人部署可以继续使用 `API_AUTH_TOKENS`：

```env
API_AUTH_ENABLED=true
API_AUTH_REQUIRE_WORKSPACE=true
API_AUTH_TOKENS={"alice-token":{"userId":"alice","workspaceId":"workspace-a"},"ops-token":{"userId":"ops","allowedWorkspaceIds":["workspace-a","workspace-b"]}}
```

也可以接入外部身份服务签发的 HS256 JWT：

```env
API_AUTH_ENABLED=true
API_AUTH_REQUIRE_WORKSPACE=true
API_AUTH_JWT_ENABLED=true
API_AUTH_JWT_HS256_SECRET=replace-with-issuer-secret
API_AUTH_JWT_ISSUER=https://issuer.example
API_AUTH_JWT_AUDIENCE=archive-rag
```

启用带 `userId/workspaceId` 的 principal 后，文档列表、chat、删除和 PDF 文件流都会按访问范围过滤。使用 PostgreSQL 时，数据库行级安全会再检查一遍（见下文“数据库行级安全”）。`workspaceId` / `workspace_id` 表示固定 workspace；`allowedWorkspaceIds` 或 JWT `workspaces` 表示允许的 workspace 列表，请求里的 `x-workspace-id` / `workspaceId` 必须落在该列表内。旧的无 scope 文档不会出现在 scoped 用户视图中，需要重新上传或迁移 owner/workspace 元数据。

请求里能不能自己指定用户（header `x-user-id`，或 body / query 里的 `x-user-id` / `userId`），取决于凭证：

- 凭证自带 `userId`（带 `userId` 的 `API_AUTH_TOKENS` 条目、HS256 JWT、OIDC）：始终按这个用户处理，请求里的 userId 会被忽略。
- 不开鉴权、单个 `API_AUTH_TOKEN`、或者 `API_AUTH_TOKENS` 条目写了 `"allowClientUserId": true`：按请求里的 userId 处理，和以前一样。只认 JSON 的 `true`，字符串 `"true"` 不算。
- 其他不带 `userId` 的凭证（例如只写了 `workspaceId` 的 `API_AUTH_TOKENS` 条目）：不代表任何用户；请求里一旦写了非空的 userId，就返回 403。例外是 `userId` 指别人而不是调用方的参数，例如 `GET /admin/audit` 的 `userId` 查询参数（筛选条件），以及 `/admin/tenants/erase`、`/admin/tenants/export` 的 body 或 query 里的 `userId`（要处理的用户）。

这是一个不兼容的变化：以前不带 `userId` 的 token 条目可以用 `x-user-id` 冒充任何用户，读写、删除他的文档和长期记忆。依赖这种用法的部署，要给条目加上 `userId`，或者明确写 `"allowClientUserId": true`：

```env
API_AUTH_TOKENS={"shared-token":{"workspaceId":"workspace-a","allowClientUserId":true}}
```

网页界面不发送 `userId`，它代表的用户只由凭证决定。凭证不带 `userId` 时（不开鉴权、单个 `API_AUTH_TOKEN`、不带 `userId` 的 token 条目）它不代表任何用户，浏览器里的对话和反馈也就不读写长期记忆和 Agent experience memory（两者都按用户存）。以前只为网页界面加的 `"allowClientUserId": true` 可以去掉：网页界面用不到它，它却仍允许持有者冒充任何用户。

Admin 端点还会读取 token principal 或 JWT claims 上的 `roles` / `roleIds` 和 `permissions` / `permissionIds`。内置角色包括 `admin.viewer`、`admin.quality_operator`、`admin.recovery_operator`、`admin.operator`、`admin.owner`；也可以直接授予 `admin.status.read`、`admin.audit.read`、`admin.actions.recovery_scan`、`admin.actions.quality_refresh`、`admin.actions.recover_tasks` 等权限：

```env
API_AUTH_TOKENS={"admin-token":{"userId":"admin","workspaceId":"workspace-a","roles":["admin.operator"]}}
```

`GET /admin/audit` 默认只返回当前 token workspace 下的 compact authorization events；支持 `limit`、`offset`、`userId`、`workspaceId`、`actionId`、`permissionId`、`result=allowed|denied`、`from` 和 `to` 查询参数。事件只包含 compact principal、request 和 authorization decision，不保存 token、payload、prompt 或 raw trace。

### OIDC

`API_AUTH_OIDC_ENABLED=true`（需要同时 `API_AUTH_ENABLED=true`）让 `requireApiAuth` 接受外部 IdP 签发的 access token（`Authorization: Bearer`，也可以放在 `x-api-key`）。不设置时行为与之前完全一致。分流规则：静态 token 先匹配；OIDC 开启时，`API_AUTH_JWT_ENABLED` 开着的情况下 HS* JWT 仍走 HS256 校验器，其余 JWS 一律走 OIDC（OIDC 拒绝 HS*/none）。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `API_AUTH_OIDC_ENABLED` | `false` | 是否接受 OIDC access token。 |
| `API_AUTH_OIDC_ISSUER` | 空 | 启用时必填。必须与 discovery 文档的 `issuer` 完全一致；https，只有 loopback 主机允许 http。缺失时配置状态为 error，API 返回 500。 |
| `API_AUTH_OIDC_AUDIENCE` | 空 | 启用时必填。token 的 `aud` 必须包含它。请用 API 自己的 audience，不要填 SPA 的 client id（否则 ID token 也能当 access token 用，除非 `API_AUTH_OIDC_REQUIRE_TYP=true`）。 |
| `API_AUTH_OIDC_CLIENT_ID` | 空 | 非空时 token 的 `azp`（或 `client_id`）必须等于它；也通过 `GET /auth/config` 告诉 SPA。Okta 的 `cid`、Azure v1 的 `appid` 不被接受。 |
| `API_AUTH_OIDC_SCOPES` | `openid profile email` | 只展示给 SPA。 |
| `API_AUTH_OIDC_ALGORITHMS` | `RS256,PS256,ES256,EdDSA` | 允许的签名算法；其他值被忽略，有效列表为空时返回 500。alg 必须与 JWK 的 kty/crv（以及 JWK 自带的 alg）一致，RSA 密钥至少 2048 位，带 `crit` 头的 token 被拒绝。 |
| `API_AUTH_OIDC_CLOCK_SKEW_SEC` | `60` | `exp`/`nbf`/`iat` 的时钟偏差，最大 600。`exp` 必须存在。 |
| `API_AUTH_OIDC_JWKS_TTL_MS` | `600000` | discovery 和 JWKS 的缓存时间。从 JWKS 删除的密钥最多在一个 TTL 内失效。 |
| `API_AUTH_OIDC_JWKS_MIN_REFRESH_MS` | `30000` | 遇到未知 `kid` 时最多每个窗口刷新一次 JWKS（并发请求共用同一次刷新），防止伪造 kid 打爆 IdP。0 关闭限速，不建议。 |
| `API_AUTH_OIDC_HTTP_TIMEOUT_MS` | `5000` | 拉取 discovery/JWKS 的超时。IdP 不可达时继续用上一份可用密钥；一份都没有时返回 503。 |
| `API_AUTH_OIDC_REQUIRE_TYP` | `false` | 为 `true` 时 token 头的 `typ` 必须是 `at+jwt` 或 `application/at+jwt`。 |
| `API_AUTH_OIDC_USER_CLAIM` | `sub` | 映射为 `accessScope.userId`。所有 claim 名都支持点号路径。 |
| `API_AUTH_OIDC_WORKSPACE_CLAIM` | `workspace_id` | 固定 workspace。 |
| `API_AUTH_OIDC_WORKSPACES_CLAIM` | `workspaces` | 允许的 workspace 列表，`x-workspace-id` 必须落在其中。没有 workspaces 也没有 workspace_id 的 token 可以通过 `x-workspace-id` 选任意 workspace，所以生产环境应让 IdP 为每个用户签发该 claim。 |
| `API_AUTH_OIDC_ROLES_CLAIM` | `roles` | 全局角色（例如 Keycloak 的 `realm_access.roles`）。 |
| `API_AUTH_OIDC_GROUPS_CLAIM` | `groups` | 组 claim，经 `API_AUTH_OIDC_GROUP_ROLE_MAP` 映射成角色后并入 roles。 |
| `API_AUTH_OIDC_GROUP_ROLE_MAP` | 空 | JSON `{"group": "role" \| ["role", ...]}`；非法 JSON 返回 500。组名区分大小写。 |
| `API_AUTH_OIDC_PERMISSIONS_CLAIM` | `permissions` | 直接授予的权限 id。 |
| `API_AUTH_OIDC_WORKSPACE_ROLES_CLAIM` | `workspace_roles` | 按 workspace 授予的角色：对象 `{"ws": ["role"] \| "a,b"}` 或数组 `[{"workspaceId": "ws", "roles": [...]}]`。静态 `API_AUTH_TOKENS` 条目也可以写 `workspaceRoles` / `workspace_roles`。 |

`API_AUTH_REVOKED_JTIS` 和 `API_AUTH_REVOKED_TOKEN_HASHES` 同样适用于 OIDC token。失败统一返回 401 `{"error":"Unauthorized."}`、503 `{"error":"OIDC provider is unavailable."}` 或配置错误时的 500，响应体从不包含 token。

`GET /auth/config`（公开，`Cache-Control: no-store`，在限流和鉴权之前）返回 `{mode, oidc}`：`mode` 为 `disabled`（auth 关闭）、`token`（auth 开、OIDC 关）或 `oidc`；`oidc` 只在启用时为 `{issuer, clientId, scopes, audience}`，不含任何密钥。

开发用 IdP（`npm run oidc:dev`，即 `server/dev-oidc-provider.mjs`，只用于开发和测试）读取这些变量：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `DEV_OIDC_PORT` | `5556` | 监听端口（只绑定 127.0.0.1），也可用 `--port`。 |
| `DEV_OIDC_USERS_FILE` | 空（内置 alice/bob/carol） | 用户 JSON 数组 `[{sub, name?, email?, username?, claims: {workspace_id, workspaces, roles, groups, permissions, workspace_roles}}]`，也可用 `--users`。 |
| `DEV_OIDC_CLIENT_ID` | `archive-rag-spa` | 唯一登记的 public client。 |
| `DEV_OIDC_AUDIENCE` | `archive-rag-api` | access token 的 `aud`。 |
| `DEV_OIDC_REDIRECT_URIS` | 空（任意 loopback http(s) URI） | 逗号分隔的允许回调地址。 |
| `DEV_OIDC_ACCESS_TOKEN_TTL_SEC` | `600` | access token 有效期。 |

### RBAC

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RBAC_MODE` | `off` | `off` 不改变任何行为；`enforce` 时每个路由都要有 `RBAC_ROUTE_TABLE` 里声明的权限，不在表里的路由一律 403。其他值拒绝启动。 |
| `RBAC_DEFAULT_ROLE` | `workspace.member` | 主体在当前 workspace 没有任何 workspace 权限时补上的角色，让开启 enforce 后的现有静态 token 用户继续可用；它不会抬高显式授予的角色（例如 viewer）。`none` 关闭。必须是策略里存在的角色。OIDC 部署建议在所有用户都有角色后设为 `none`。 |
| `RBAC_POLICY_JSON` | 空 | 覆盖或新增角色：`{"roles":{"<role>":["perm",...]}}`、扁平 `{"<role>":[...]}` 或 `{"<role>":{"permissions":[...]}}`。未知权限 id 或非法 JSON 拒绝启动。 |
| `RBAC_POLICY_FILE` | 空 | 同上，从文件读取；与 `RBAC_POLICY_JSON` 只能设一个。 |

权限：`documents.read`、`documents.write`、`documents.delete`、`chat.ask`、`tasks.run`、`memory.read`、`memory.write`、`quality.feedback`，加上全部 `admin.*` 权限（例如 `admin.status.read`、`admin.audit.read`、`admin.actions.*`、`agent_runs.recovery.action`、`agent_tasks.action`）。批准只要 `tasks.run`：有它的角色可以经批准写入待办、摘要，也可以导入 arXiv 论文和链接，不需要 `documents.write`。角色：`workspace.viewer`（read、chat）、`workspace.member`（再加 write、tasks、memory、feedback）、`workspace.admin`（再加 delete；作为全局角色时还有 `admin.status.read`），以及原有的 `admin.viewer`、`admin.quality_operator`、`admin.recovery_operator`、`admin.operator`、`admin.owner`（全部权限）。

有效权限 = 全局 roles/permissions 的权限 ∪ 当前 workspace 的 `workspaceRoles` 的权限（只取 workspace 类权限，`admin.*` 只能来自全局角色或权限）∪ 默认角色（仅在前两者没有任何 workspace 权限时）。RBAC 只决定能做什么动作，不改变文档可见性：文档仍按 owner/workspace 过滤。`GET /auth/me` 返回 `{userId, workspaceId, workspaceIds, roles, permissions, authProvider, rbacMode}`（当前 workspace 的有效权限，`no-store`，不含 token）。拒绝时返回 403 `{"code":"RBAC_PERMISSION_DENIED","error":"Forbidden.","permission":<id>|null}`，并写入 admin audit（只含 id）。

本地开发示例：

```env
API_AUTH_ENABLED=true
API_AUTH_OIDC_ENABLED=true
API_AUTH_OIDC_ISSUER=http://127.0.0.1:5556
API_AUTH_OIDC_AUDIENCE=archive-rag-api
API_AUTH_OIDC_CLIENT_ID=archive-rag-spa
API_AUTH_OIDC_REQUIRE_TYP=true
RBAC_MODE=enforce
```

## 拆分部署

默认不需要设置下面任何一项：不设 `ARCHIVE_RAG_ROLE`、也不设三个服务地址时，进程就是原来的单体。怎么跑拆分部署见 [deployment.md](deployment.md#拆分部署可选)。

### 角色和服务地址

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `ARCHIVE_RAG_ROLE` | `all` | 这个进程跑哪一层：`all`（单体）、`api`（公网入口）、`agent`（Agent 编排）、`retrieval`（检索）、`model-gateway`（模型网关）。忽略大小写和首尾空格；其他值在启动时直接报错，不会退回单体。 |
| `AGENT_SERVICE_URL` | 空 | agent 层的副本地址，逗号分隔。设置后，`/chat`、`/chat/stream`、任务、触发器、agent run 及其操作、`/capabilities` 和 `POST /admin/actions/:action` 转发到 agent 层。`api` 角色必须设置。目前只支持一个 agent：列多个地址时启动打警告，因为后台任务的调度队列和租户并发上限的检查都只在各自进程里，多个 agent 同时认领任务时可能超过租户上限（见 deployment.md「给某一层加副本」）。执行租约只保护单个 run 的状态写入（见 [agent-leases.md](agent-leases.md)）。一个主机名解析出同一协议族的多个地址时（例如 Compose 的 `--scale agent=2`），api 的 `/health` 里 `checks.agentService` 报 `warning`；负载均衡后面的多个 agent 查不出来，解析出多个地址的负载均衡后面即使只有一个 agent 也会报。 |
| `RETRIEVAL_SERVICE_URL` | 空 | 检索层的副本地址，逗号分隔。设置后，文档问答和对比的检索（查询 embedding、稠密 + 稀疏、融合、重排）交给检索层，本进程不再读分块表。`agent` 角色不设时在本进程检索，启动时打印警告。 |
| `MODEL_GATEWAY_URL` | 空 | 模型网关的副本地址，逗号分隔。设置后，chat、embedding 和交叉编码器重排都经网关调用；配置了自定义 provider 的调用仍在本进程执行。 |

- 地址只能是 http 或 https，不能带用户名密码、查询串或 `#`；可以带路径前缀，末尾的 `/` 会去掉，重复的地址只保留一个。任一条无效时启动报错。
- 每一层都不会调用自己：`agent` 角色忽略 `AGENT_SERVICE_URL`，`retrieval` 忽略 `RETRIEVAL_SERVICE_URL`，`model-gateway` 忽略 `MODEL_GATEWAY_URL`，并各打印一条警告。所以同一份环境变量可以发给所有角色。
- `all` 角色设置了哪个地址，就把哪部分工作交出去。例如只设 `MODEL_GATEWAY_URL`，就是"单体 + 独立模型网关"。
- 拆分部署只用 `VECTOR_STORE_PROVIDER=pgvector`。`api`、`agent`、`retrieval` 角色，以及设了 `AGENT_SERVICE_URL` 或 `RETRIEVAL_SERVICE_URL` 的 `all`，配 `qdrant` 时启动打警告：Qdrant 的稀疏词表（词的编号和 BM25 统计）在每个进程里，只随本进程的写入更新，一个进程入库后，另一个进程的稀疏检索仍按旧编号打分。`local` 由检索层直接拒绝。

### 内部身份

层与层之间的调用带一个短期签名 token（`x-archive-service-token` 头），audience 是目标层，issuer 是调用方的角色，租户（userId、workspaceId）只从 token 里读，请求体里的租户字段一律不认。公网入口在读任何请求头之前，先删掉所有 `x-archive-service-` 开头的头。签名方式由 `INTERNAL_SERVICE_AUTH` 决定：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `INTERNAL_SERVICE_AUTH` | `hmac` | `hmac`：所有层共用 `INTERNAL_SERVICE_KEYS` 做 HS256 签名（原来的方式）。`ed25519`：每个进程只持有自己的 Ed25519 私钥，用登记在 issuer 名下的公钥验证，HS256 token 一律拒绝。`mixed`：用 Ed25519 签名，同时接受两种 token，只用于从 `hmac` 滚动切换到 `ed25519` 的过渡。其他值启动报错，所有签名和校验也都报错，不会退回别的方式。 |
| `INTERNAL_SERVICE_KEYS` | 空 | `hmac` 和 `mixed` 用的 HMAC 密钥，格式 `kid1:secret1,kid2:secret2`。kid 由字母、数字、`.`、`_`、`-` 组成，最长 64；密钥是第一个冒号之后的全部内容，至少 32 个字符，不能含逗号。第一个密钥签名，所有密钥都能验证。`hmac` 下，除 `all` 以外的角色、以及设置了任一服务地址的进程都必须配置，而且所有层要用同一份；`mixed` 下被调用的层也必须配置，用来验证还没切换的调用方。 |
| `INTERNAL_SERVICE_SIGNING_KEY` | 空 | `ed25519` / `mixed` 下本进程的 Ed25519 私钥：PKCS8 PEM（可以用字面的 `\n` 换行）或 base64 DER。凡是会调用别的层的进程（设了任一服务地址的进程，例如 api、agent，以及设了 `MODEL_GATEWAY_URL` 的 retrieval 和 `all`）都必须配置；模型网关不调用别人，不需要。只发给这一个进程。 |
| `INTERNAL_SERVICE_SIGNING_KEY_ID` | 公钥指纹 | 私钥的 kid，默认 `ed25519-` 加公钥 SPKI 的 SHA-256 前 20 个十六进制字符。 |
| `INTERNAL_SERVICE_TRUSTED_KEYS` | 空 | 受信公钥列表，格式 `issuer:kid:base64spki,...`；issuer 只能是 `agent`、`all`、`api`、`ingest-worker`、`model-gateway`、`retrieval`。一把公钥只对它登记的 issuer 有效：用 retrieval 的私钥冒充 api 签名会被拒（401 `SERVICE_TOKEN_KEY_ISSUER`）。`ed25519` / `mixed` 下被调用的层（agent、retrieval、model-gateway）必须配置。 |
| `INTERNAL_SERVICE_REQUEST_BINDING` | 不设 | token 是否必须绑定到这次请求。不设时 Ed25519 token 必须绑定，HS256 token 带了绑定才校验；`required` / `optional` 对两种都生效。其他值让拆分角色拒绝启动，单体只给警告。 |
| `INTERNAL_SERVICE_REPLAY_CACHE` | `ed25519`、`mixed` 下开，`hmac` 下关 | 防重放：每个 token 只接受一次，直到过期。取值 `on`/`true`/`1`/`yes` 或 `off`/`false`/`0`/`no`；其他值让拆分角色拒绝启动，单体只给警告。 |
| `INTERNAL_SERVICE_REPLAY_CACHE_MAX_ENTRIES` | `100000` | 每个进程的防重放缓存上限。满了以后淘汰最老的条目，这些 token 的重放窗口随之重新打开。 |
| `INTERNAL_SERVICE_ISSUER` | 角色名 | 只能设为 `ingest-worker`，而且只能用在 `ARCHIVE_RAG_ROLE` 为 `all` 的独立入库 worker 上（`npm run worker:ingest`）。这样 worker 按调用策略只能调用模型网关；不设时它以 `all` 签名。 |
| `INTERNAL_SERVICE_TOKEN_TTL_MS` | `60000` | 内部 token 的有效期，限制在 1 秒到 1 小时之间。 |
| `INTERNAL_SERVICE_TOKEN_CLOCK_SKEW_MS` | `5000` | 校验 token 时容忍的时钟偏差，限制在 0 到 60 秒之间。 |

- **调用策略**：谁能调用谁写在 `server/rag/service-identity.js` 的 `SERVICE_CALL_POLICY` 一张表里，在接收方执行，三种模式都生效：agent 只接受 `all`、`api`；retrieval 只接受 `agent`、`all`（健康探测另外接受 `api`）；model-gateway 接受 `agent`、`all`、`api`、`ingest-worker`、`retrieval`。默认 `hmac` 下这也是新行为：以前模型网关接受任何 issuer，检索层的探测接口也接受任何 issuer。代码里现有的调用方都在表内。
- **请求绑定**：service client 每次尝试都重新签一个 token，写入方法（`htm`）、路径加查询串的 SHA-256（`htu`，查询串里可能有问题文本，所以只传摘要）和非空请求体的 SHA-256（`bdh`）。接收方核对方法和路径，请求体由 JSON 解析器的校验钩子核对；带 `bdh` 的 token 只接受 `application/json` 请求。拦截到的 token 换一个接口或换一个请求体都用不了。内部链路上如果有改写路径或请求体的反向代理，三种模式下都会被拒。
- **防重放**：按进程记录已接受的 token id。设了 `RAG_SHARED_STATE=redis` 时用 `SET NX PX` 在同一层的副本之间共享；Redis 出错时退回本进程判断。失败转移和重试每次都用新 token，不受影响。
- **算法固定**：每把 key 只用一种算法，HS256 和 EdDSA 互不验证；签名必须是规范的 64 字节。HMAC 仍用常量时间比较，过期和时钟偏差检查不变。
- **启动校验**：以下配置启动时直接拒绝：会调用别的层却没有私钥；被调用的层对任何一个合法调用方都没有受信公钥；本进程的 kid 在受信列表里绑定到别的 issuer 或别的公钥；`mixed` 下被调用的层没有 `INTERNAL_SERVICE_KEYS`；HMAC 和 Ed25519 的 kid 重复。一把公钥绑定多个 issuer、`ed25519` 下还留着 `INTERNAL_SERVICE_KEYS` 只给警告。报错里只有变量名和 kid，没有密钥。校验只要求"至少信任一个合法调用方"，比如网关只信任 api 的公钥也能启动，agent 和检索层调用它时才会在运行时得到 401。`npm run worker:ingest` 和 `chat-mcp.js` 不做这项校验，配置错误要到第一次调用网关时才暴露。
- **生成密钥**：`node server/service-keys.mjs generate <issuer> [--kid <id>]`、`compose`、`public <issuer>`，只往标准输出打印，不写文件。生成、分发和轮换步骤见 [deployment.md](deployment.md#内部身份与密钥)。
- 这不是 mTLS，层间也没有加密。`hmac` 下每一层都持有同一组密钥，issuer 是调用方自己写的；`ed25519` 下每层只能以自己的身份签名。两种模式下内部端口都只能放在内网。

### 调用、超时和停机

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `INTERNAL_SERVICE_TIMEOUT_MS` | `60000` | 层间调用的默认总预算，包括换副本重试和读取响应体，作为 `x-archive-service-deadline-ms` 发给对方。转发 `/chat/stream` 时只限制等响应头的时间。 |
| `INTERNAL_SERVICE_UNHEALTHY_COOLDOWN_MS` | `5000` | 副本连接失败或返回 502/503/504（调用模型网关时 502/503/504 不算）后，多长时间内优先选别的副本。只剩这一个副本时照样会用它。 |
| `AGENT_SERVICE_TIMEOUT_MS` | `300000` | 公网入口等 agent 层回答一个转发请求的时间，也是一次 `/chat/stream` 的总时长上限；限制在 1 秒到 1 小时之间。它作为截止时间发给 agent 层，agent 层按它限制自己发出的检索和模型调用，到点时在下一个安全点取消运行（`deadline_exceeded`，见下面的"截止时间、取消和依赖故障"）。入口超时返回 504。注意：转发的管理动作（例如 `quality-refresh`）、步骤重试和恢复动作也受这个上限约束，到点时进行中的模型调用会被中止，以前它们会继续跑完。 |
| `SERVICE_SHUTDOWN_GRACE_MS` | `25000` | `node server.js` 的每个角色（包括单体）收到 SIGTERM/SIGINT 后，给进行中的请求多长时间结束，之后关闭剩下的连接并退出；限制在 0 到 10 分钟之间。 |

- 选副本：选进行中请求最少的，相同时轮流。每次调用每个副本最多试一次。连接没建立起来（ECONNREFUSED 等）时任何请求都换下一个副本；请求已经发出之后，只有幂等的请求才换副本。已经发出的 `/chat` 和任务操作不会再发给第二个副本，避免一次提问跑两遍。
- 截止时间：一个请求绑定了截止时间时（见下面的"截止时间、取消和依赖故障"），远程检索和经网关的模型调用的预算取"自己的超时"和"剩余时间"中较小的一个，发给下一层的截止时间头随之缩短。
- trace：配置了 OpenTelemetry 时，调用带 `traceparent`，跨层是同一条 trace。用 `node server.js` 启动的各角色默认用同一个服务名，要在后端区分，给每个角色设不同的 `OTEL_SERVICE_NAME`。

### 检索层

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RETRIEVAL_SERVICE_TIMEOUT_MS` | `0` | 调用方一次远程检索的预算；`0` 表示用 `INTERNAL_SERVICE_TIMEOUT_MS`。 |
| `RETRIEVAL_SERVICE_MAX_DOC_IDS` | `1000` | 检索层一次请求最多接受的文档数。超出返回 400。 |
| `RETRIEVAL_SERVICE_MAX_QUERIES` | `32` | 一次请求最多的检索查询数。 |
| `RETRIEVAL_SERVICE_MAX_QUERY_CHARS` | `32000` | 单条查询的最大字符数。单体对问题长度没有这个限制，超长问题在拆分模式下会返回 400。 |
| `RETRIEVAL_SERVICE_MAX_TOP_K` | `500` | topK 上限。`RAG_RETRIEVAL_TOP_K` 不要配得比它大。 |

- 检索层监听 `PORT`，默认 5002。它需要 PostgreSQL，并且拒绝 `VECTOR_STORE_PROVIDER=local` 和 standalone 模式，因为那样它搜的是自己进程里的旧副本。
- 检索相关的 `RAG_*`、`OPENAI_EMBEDDING_*`、`RAG_EMBEDDING_QUERY_ADAPTER` 等由检索层读取，但 agent 层仍读 `RAG_RETRIEVAL_TOP_K` 等少数几项；开 `RAG_SEMANTIC_CACHE` 时调用方也读适配器文件，用作缓存键里的适配器指纹，所以两层要挂同一个文件。两层要用同一份配置，目前没有自动检查。

### 模型网关

网关进程读取的变量：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `MODEL_GATEWAY_PORT` | `PORT`，再是 `5003` | 网关监听的端口。 |
| `MODEL_GATEWAY_CHAT_UPSTREAMS` | `OPENAI_BASE_URL`，再是 `OPENAI_API_BASE`，再是 `https://api.openai.com/v1` | chat 上游副本，逗号分隔，写法和 `OPENAI_BASE_URL` 相同。 |
| `MODEL_GATEWAY_EMBEDDING_UPSTREAMS` | 同上 | embedding 上游副本。 |
| `MODEL_GATEWAY_RERANK_UPSTREAMS` | `RAG_CROSS_ENCODER_ENDPOINT` | 重排上游副本，写完整地址（如 `http://reranker:8081/rerank`）。为空时 `/rerank` 返回 503 `MODEL_GATEWAY_BACKEND_NOT_CONFIGURED`。 |
| `MODEL_GATEWAY_QUOTA_REQUESTS_PER_MINUTE` | `0` | 每个 workspace 每分钟的请求数上限；`0` 关闭。 |
| `MODEL_GATEWAY_QUOTA_TOKENS_PER_MINUTE` | `0` | 每个 workspace 每分钟的 token 上限；`0` 关闭。 |
| `MODEL_GATEWAY_QUOTA_DAILY_TOKENS` | `0` | 每个 workspace 每个 UTC 日的 token 上限；`0` 关闭。 |

- 其余沿用原有变量，由网关读取：`OPENAI_API_KEY`、`OPENAI_CHAT_MODEL`、`OPENAI_CHAT_FALLBACK_MODEL`、`RAG_LLM_REQUEST_TIMEOUT_MS`、`RAG_LLM_MAX_CONCURRENCY`、`RAG_LLM_MAX_TOKENS_FIELD`、`RAG_LLM_CIRCUIT_*`、`RAG_SHARED_STATE` / `REDIS_URL`、`RAG_CROSS_ENCODER_MODEL`、`RAG_CROSS_ENCODER_TIMEOUT_MS`。并发上限和熔断按"上游副本 + 模型"计算，每个副本各有一份。
- 配额：窗口是固定的（当前分钟、当前 UTC 日）；没有 workspace 时按用户计；系统调用不受限。token 在模型回答后才扣，所以进行中的调用可能让 workspace 超出一次。`RAG_SHARED_STATE=redis` 时所有网关副本共享计数，否则每个网关进程各算各的。超出时返回 429 `MODEL_GATEWAY_QUOTA_EXCEEDED`，带 `Retry-After`。
- chat 走网关自己的模型注册表，请求里的 `model` 字段被忽略，所以调用方和网关的模型变量要一致；`RAG_STRUCTURED_OUTPUT_ENABLED` 两边都要开。embedding 用调用方指定的模型，任务前缀、固定的 embedding 空间和查询适配器都在调用方处理。

调用方（api、agent、retrieval 或 `all`）读取的变量：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `MODEL_GATEWAY_TIMEOUT_MS` | `600000` | 一次经网关的模型调用的总预算，包括网关里的重试、退避和切换备用模型，作为截止时间发给网关；网关在截止时间到了或调用方断开时停止重试、取消上游请求。重排不用它，仍用 `RAG_CROSS_ENCODER_TIMEOUT_MS`。 |

- 经网关时，调用方自己不重试、不切换模型、不做并发上限和熔断，只在网关副本连不上时换一个副本。网关连不上返回 503 `MODEL_GATEWAY_UNAVAILABLE`，预算用完返回 504 `MODEL_GATEWAY_TIMEOUT`，应答不是网关的格式返回 502 `MODEL_GATEWAY_PROTOCOL_ERROR`；重排失败时照旧退回融合排序。
- 调用方不需要 `OPENAI_API_KEY`，`/health` 的 `openai` 项显示 `gateway: true`。Web 回答路径（`chat-mcp.js`）在网关模式下也不再要求本进程有这个 key。
- LLMOps 计量：网关每次尝试记一条带 `model_gateway_metered` 标注和租户的事件，这是权威数据；调用方每次调用只记一条 `model_gateway_mirror` 镜像事件，用量取网关的计量值，运行级的 token 和成本上限因此照常生效。汇总时要跳过镜像事件，`observability:report` 已经这样做，所以网关和调用方的事件可以放在一起统计。

## 截止时间、取消和依赖故障

单体和拆分部署都适用。提问（`/chat`、`/chat/stream`）默认最多 5 分钟，批准、重试等动作默认不限；拆分部署的 agent 层总是带着公网入口的截止时间（`AGENT_SERVICE_TIMEOUT_MS`），不再加这个默认值。客户端断开时默认照常跑完，但工作台的提问都要求断开就取消。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `AGENT_REQUEST_TIMEOUT_MS` | 未设置 | 本进程里一个 Agent 请求（`/chat`、`/chat/stream`、`POST /agent-runs/:runId/actions/:action`）从到达起的截止时间，单位毫秒；`0` 表示不限。没设或值无效时，提问用 `300000`（5 分钟），动作不限；本地模型慢、一次回答超过 5 分钟时要调大。拆分部署的 agent 层同时收到上游的截止时间时，取较早的那个。可以设很大的值：超过 `setTimeout` 上限（约 24.8 天）时分段计时，不会立即触发。 |
| `AGENT_CANCEL_ON_DISCONNECT` | `off` | 设为 `on`/`true`/`1`/`yes` 时，客户端断开（包括在路由绑定之前就断开）会取消这次运行，运行以 `canceled` 结束。关闭时客户端断开后运行照常跑完，除非这次提问的请求体带了 `cancelOnDisconnect: true`。工作台总是带着它，所以“停止”按钮和重新加载页面都会结束正在进行的回答。 |

- **取消什么**：绑定后，请求里的出站调用预算取 min(自身超时, 剩余时间)，并带上取消信号：远程检索、模型网关客户端、直连模型的 chat 和 embedding（重试的退避也可中断，中断后不再重试）、交叉编码器重排、Web 搜索。自定义 provider 的 `completeText` 能收到信号，`embedTexts` / `embedQuery` 收不到。
- **在哪里停**：运行只在安全点停下：每个执行阶段开始前、每个步骤或图节点启动前、Skill 执行入口、finalize 之前。会写工作区的 Capability（`approvalPolicy.writesWorkspace`）一旦开始就脱离取消信号跑完，步骤记为完成，副作用保留，运行在下一个安全点结束。数据库语句不读取消信号，所以每个步骤的结果都会被记录。后台任务不继承请求的截止时间或取消信号；agent 任务的每次迭代自己绑定一个取消，任务被取消（或失去认领）时触发：run 在下一个安全点结束，记为已取消（`AGENT_CLIENT_CANCELLED`），已批准的产物在下一项开始前停下，正在写的那项写完。
- **结束状态**：超时的运行记为 `failed`，`run.error` 带 `code: AGENT_DEADLINE_EXCEEDED`、`reason: deadline_exceeded`、`retryable: true`；客户端离开的运行记为 `canceled`，`AGENT_CLIENT_CANCELLED`，`retryable: false`。启动恢复不会接手这两种运行。运行里已经有 Capability 调用完成时，超时或依赖故障都记为 `retryable: false`，应答也不带 `Retry-After`，因为重试会再写一次。
- **熔断**：调用方自己取消的模型调用（超时或客户端离开）既不算失败也不算成功，不会把模型熔断。
- **应答**：超时返回 504 `{code: "AGENT_DEADLINE_EXCEEDED", reason, retryable: true, agentRunId}`，不带 `Retry-After`；客户端已离开时记 499。`/chat/stream` 以 `error` 事件（同样的字段加 `status`）和 `done` 结束，没有 `result`。

依赖故障（默认就生效，不需要开关）：

- 主文档检索步骤因为依赖不可用而失败时，`/chat` 现在返回 503 `AGENT_DEPENDENCY_UNAVAILABLE`（依赖超时时 504 `AGENT_DEPENDENCY_TIMEOUT`），带 `Retry-After`（依赖给了就用它的，否则 5 秒）和 `{code, error, dependency, causeCode, retryAfterSeconds, retryable: true, agentRunId}`，运行记为 `failed` 且 `retryable: true`。以前这种情况会转去请求 Web 搜索审批，返回 200 的 clarification。
- 算作依赖故障的只有：拆分部署里某一层不可达或超时、模型网关不可用或超时、模型上游不可用、熔断打开、检索层报告自己的依赖故障、直连模型返回 5xx 或 408 或连不上、PostgreSQL 连接类错误（SQLSTATE 08xxx、57P01–57P03、53300、连接断开）。判断只看错误码和状态码，不看错误信息；应答里也不带原始错误信息。4xx、429、协议错误不算，保持原来的应答。
- 同样按故障处理的还有：自定义 Skill 阶段的每个结果都因故障失败、research brief 的每个问题都因故障失败。普通的证据不足仍返回 200 的 clarification。后台任务遇到依赖故障时任务直接失败，不再暂停等 Web 审批。
- 拆分部署时，公网入口把 agent 层的 503/504 原样转发，并按应答体的 `retryAfterSeconds` 补上 `Retry-After`；入口自己因为 agent 层不可达返回的 503/504 带 `Retry-After: 5`。

已知边界：

- 会写工作区的 Capability 越过截止时间跑完后，运行以 `deadline_exceeded` 失败，标记为不可重试。
- 检索层不会因为调用方断开而停止，只在自己的截止时间到时停。
- 直连模型连接失败时 `dependency` 是 `dependency`，不是 `model`；状态码和 code 是对的。
- agent 层因为依赖故障返回 503 时，入口仍会把这个 agent 副本当成不健康，跳过 `INTERNAL_SERVICE_UNHEALTHY_COOLDOWN_MS`（只有一个副本时照样会用它）。

## Observability

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `RAG_OBSERVABILITY_ENABLED` | `false` | 是否写入 RAG / AgentRAG JSONL trace。 |
| `RAG_OBSERVABILITY_INCLUDE_CONTEXT` | `false` | Trace 是否记录完整 chunk 文本。 |
| `RAG_OBSERVABILITY_EVENTS_PATH` | 空 | 把 trace 写到指定的 JSONL 文件，而不是默认的 `server/data/rag-observability/events.jsonl`；评测用它把一次运行的事件单独保存。 |
| `FEEDBACK_DIRECTORY` | `server/data/feedback` | 答案反馈 JSONL 存储目录，只在没有数据库时使用。配了 PostgreSQL 时反馈存进 `FEEDBACK_POSTGRES_TABLE`（迁移 034，带行级安全）；升级后用 `npm run feedback:import`（默认只预览，加 `-- --apply` 写入，可重复执行）把旧文件导入。 |
| `FEEDBACK_POSTGRES_TABLE` | `rag_feedback` | 答案反馈表（最长 45 字节的简单标识符）。 |
| `RAG_LLMOPS_POLICY_ENABLED` | `true` | 是否给 chat 和 embedding 调用的 `llmops_metric` 事件加上标注、告警和预算结论。`false` 时都不加，也不拦截。 |
| `RAG_LLMOPS_MAX_COST_USD_PER_EVENT` / `RAG_LLMOPS_MAX_TOKENS_PER_EVENT` | 空 / 空 | 单次调用的费用（美元）和 token 预算。不设就没有预算。 |
| `RAG_LLMOPS_ENFORCEMENT_MODE` | `record` | `record` 只把是否超预算写进事件；`block` 在调用前按输入的估算量检查，超出的调用不发出，以 429 失败。其他值按 `record`。 |
| `RAG_LLMOPS_ALERT_ERRORS` / `RAG_LLMOPS_ALERT_LATENCY_SLO` / `RAG_LLMOPS_ALERT_BUDGET_EXCEEDED` | 都是 `true` | 调用失败、延迟超过 SLO、超出预算时，是否写告警。告警只写进事件，不往外发。 |
| `RAG_LLMOPS_ALERT_ESTIMATED_USAGE` / `RAG_LLMOPS_ALERT_PRICING_UNAVAILABLE` | 都是 `false` | 用量是估算的、模型没有定价时，是否写告警。 |

默认 trace 只保存 metadata、score、`excerptHash` 和短 preview。启用后，completion、embedding 和 cross-encoder rerank 还会写入 `llmops_metric` 事件，用于 `observability:report` 汇总 operation / model route 的 count、平均延迟和 error rate；这些事件不包含 prompt 原文或 secret。只有本地调试且能接受完整 chunk 文本落盘时，才建议设置：

```env
RAG_OBSERVABILITY_INCLUDE_CONTEXT=true
```

生成可读汇总报告：

```bash
cd server
npm run observability:report
```

### OpenTelemetry trace

JSONL trace 适合离线汇总；要在界面里看"一次请求里每一步花了多久"，打开 OpenTelemetry：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `OTEL_TRACING_ENABLED` | `false` | 为 `true` 时 `server.js` 启动 OpenTelemetry SDK（`server/otel.js`）并按 OTLP/HTTP 导出。关闭时代码里的 span 调用是空操作，`/chat` 响应不变。 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `http://localhost:4318` | 标准 OTLP 变量，由导出器自己读取。前者是基地址（自动追加 `/v1/traces`），后者是完整地址。 |
| `OTEL_EXPORTER_OTLP_HEADERS` | 无 | 标准 OTLP 变量，例如认证头。 |
| `OTEL_EXPORTER_OTLP_PROTOCOL` / `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` | `http/protobuf` | `http/protobuf` 或 `http/json`。Phoenix 的 `/v1/traces` 只接受 protobuf，对 JSON 返回 415；gRPC 未接入，会回落到 `http/protobuf` 并打印警告。 |
| `OTEL_SERVICE_NAME` | `luc1ferxx-archive-rag` | trace 后端里显示的服务名。 |

LangSmith 追踪不能开：它会把问题、prompt 和文档正文发给第三方，`LANGCHAIN_VERBOSE` 则把它们打印进日志。`LANGSMITH_TRACING`、`LANGSMITH_TRACING_V2`、`LANGCHAIN_TRACING`、`LANGCHAIN_TRACING_V2`、`LANGCHAIN_VERBOSE` 里任何一个是 `true`，`server.js` 就拒绝启动（`LANGSMITH_TRACING_ENABLED`）。

一次 `/chat` 是一条 trace：根 span `invoke_agent archive_rag`，下面是 `agent.plan intent` / `agent.plan execution` / `agent.plan skill_graph` 三个规划 span、每个 Skill 一个 `execute_tool <skillId>` span，Skill 发出的每次模型调用是它下面的 `chat <model>` 或 `embeddings <model>` span（CLIENT，带 `gen_ai.usage.input_tokens` / `output_tokens`、LLMOps 估算成本和重试事件）。Agent 步骤是 `agent.step` 事件，只有类型、标签和状态。属性遵循 OpenTelemetry GenAI 语义约定，**不记录问题、prompt、模型输出或文档内容**。开启后 `agentObservability.traceId` 给出这次请求的 trace id，根 span 上有 `agent.run.id`，可以从运行记录找到 trace，也可以反过来。

接 Phoenix（本地，镜像需自行拉取）：

```bash
docker run -p 6006:6006 arizephoenix/phoenix
```

```env
OTEL_TRACING_ENABLED=true
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:6006/v1/traces
```

接 Langfuse（云或自托管；接受 protobuf 和 JSON，不支持 gRPC；认证是 `public key:secret key` 的 base64）：

```env
OTEL_TRACING_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <base64(pk-lf-...:sk-lf-...)>
```

不接后端也能看：`cd server && npm run trace:demo` 在内存里跑一次合同审查请求并把 span 树打印出来；加 `-- --real` 用配置好的模型端点（例如本地 Ollama），加 `-- --otlp` 同时导出到上面配置的后端。

### Prometheus 指标

默认关闭。打开后每个进程（单体、四个拆分角色、`npm run worker:ingest`）在单独的端口上提供 `GET /metrics`，应用端口不提供。怎么接 Prometheus 和告警规则见 [deployment.md](deployment.md#指标与告警可选) 和 [operations.md](operations.md)。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `METRICS_ENABLED` | `false` | 只有 `true`（不分大小写）才打开记录和监听；`1`、`on` 不算。关闭时每个埋点只多一次布尔判断，不监听任何端口。 |
| `METRICS_PORT` | `9464` | 指标监听端口；`0` 表示由系统分配，实际端口打印在启动日志里（`[metrics] serving /metrics on http://HOST:PORT`）。只在打开时检查：不是 0–65535 的整数，或端口被占用，都拒绝启动。同一台机器上的多个进程要各用一个端口或 `0`。 |
| `METRICS_HOST` | `127.0.0.1` | 监听地址。Prometheus 在另一个容器或主机上时设 `0.0.0.0`，并同时设 `METRICS_TOKEN`；不设 token 时启动会打印警告。 |
| `METRICS_TOKEN` | 空 | 设置后，抓取必须带 `Authorization: Bearer <token>`（常量时间比较），否则返回 401。 |

- 只接受 `GET` 和 `HEAD /metrics`（查询串忽略），其他方法 405，其他路径 404。格式是 Prometheus 文本格式 0.0.4，没有用客户端库。
- 指标族例如：HTTP 请求数、耗时、在途数（按方法、Express 路由模板、状态类别，429 和 `aborted` 单独一类）；Agent 运行（按结果和原因）、运行耗时、步骤；模型调用次数、耗时、token、估算成本（按 `metering`：`direct`、`gateway`、`mirror`；跨进程汇总时排除 `mirror`）；模型调用守卫的在途、排队和熔断状态；网关配额拒绝；检索各路由的耗时和候选数、重排降级、语义缓存；入库队列深度（最多 15 秒查一次）、各阶段耗时和失败；PostgreSQL 连接池和按 SQLSTATE 类别的语句错误；读副本的读取、回退和延迟；层间调用的次数、故障转移、副本数；进程 CPU、内存、堆和事件循环 p99。
- 标签规则：序列里没有 `role`、`instance`、`job`，这些由抓取配置加；租户、用户、文档、问题、URL、主机之类的标签名在注册时就被拒绝。每个指标族最多 1000 组标签，超出的观测记到一个所有标签都是 `_overflow` 的序列里，并计入 `archive_rag_metrics_series_overflow_total`。
- 读数类指标（连接池、队列、守卫状态、副本）在每次抓取前读取，有超时；失败时保留上一次的值，并计入 `archive_rag_metrics_collector_errors_total`。

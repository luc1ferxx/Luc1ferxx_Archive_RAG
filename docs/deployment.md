# 部署

## 一键部署（Docker Compose）

```bash
docker compose --profile app up -d --build
```

- 启动 `app`（API + 前端，一个镜像）和 `postgres`（PostgreSQL 16 + pgvector）。
- 浏览器打开 http://localhost:5001：前端由 API 服务直接托管，页面按同源地址调用 API。
- 数据位置：
  - 文档、分块、向量、运行记录在 PostgreSQL 的 `pgdata` 卷里；
  - 上传过程中的临时文件和本地数据在 `appdata` 卷里（容器内 `/data`）；上传的原始文件也存在 PostgreSQL 里。
- 数据库迁移在启动时自动执行。`docker compose ps` 里 `app` 显示 `healthy` 表示 `/ready` 返回 200，也就是健康报告里每一项检查都通过（`/health` 无论结果如何都返回 200，不能当健康检查用）。显示 `unhealthy` 时进程仍在运行，用 `curl -s http://localhost:5001/ready` 看是哪一项报 `error`。开启 API auth 后，不带凭据只返回 `{status}`，要带上单个共享的 `API_AUTH_TOKEN`，或者带有 `admin.status.read` 的 token（例如 admin.viewer 角色）：`curl -s -H "x-api-key: <token>" http://localhost:5001/ready`。
- 所有发布的端口默认只绑定 `127.0.0.1`，只能从本机访问，见下面的"端口与网络暴露"。

### 端口与网络暴露

| 服务 | 宿主机端口 | 默认绑定 |
| --- | --- | --- |
| `app`（`--profile app`） | 5001 | `127.0.0.1` |
| `postgres` | 5432 | `127.0.0.1` |
| `redis`（`--profile shared-state`） | 6379 | `127.0.0.1` |
| `docling`（`--profile layout`） | 5010 | `127.0.0.1` |
| `compose.services.yml` 的 `api` | `ARCHIVE_RAG_API_PORTS`，默认 5001 | `127.0.0.1` |
| `compose.demo.yml` | 不新增端口（`demo-model` 只在 compose 网络内） | — |

- **为什么默认只绑本机**：默认配置不适合放到网络上：PostgreSQL 是超级用户 `postgres`，密码也是 `postgres`；Redis 没有密码；API 默认不开鉴权。而在 Linux 上，Docker 发布的端口会绕过 ufw / firewalld，防火墙规则挡不住。
- **有意在局域网开放**：所有发布的端口都绑定 `ARCHIVE_RAG_BIND_HOST`（默认 `127.0.0.1`）。按下面的顺序做：
  1. 设数据库密码。`POSTGRES_PASSWORD` 同时用于 `postgres` 服务和 compose 里所有的数据库地址，不设时仍是 `postgres`。密码会原样拼进连接 URL，所以只用 URL 安全的字符，例如 `openssl rand -hex 24` 生成的值。
  2. 在 `server/.env` 里开启 API 鉴权（`API_AUTH_ENABLED=true`，加上 `API_AUTH_TOKENS`，见 [configuration.md](configuration.md)；或者用 OIDC，见下面的"OIDC 登录和 RBAC"）。旧的 `server/.env` 里如果还有 `API_AUTH_TOKEN=change-me-for-local-dev`（以前的示例带的公开值），清空它（多租户部署要清空：它不受租户隔离，见 [tenant-isolation.md](tenant-isolation.md)）或换成长随机值；HS256 secret 至少 32 个字符。否则服务拒绝启动。
  3. 带上这两个变量启动：

     ```bash
     export POSTGRES_PASSWORD="$(openssl rand -hex 24)"   # 保存好，以后每次启动都要带同一个值
     ARCHIVE_RAG_BIND_HOST=0.0.0.0 docker compose --profile app up -d
     ```

  `0.0.0.0` 表示所有网卡；只想在一块网卡上开放时，写那块网卡的地址（例如 `192.168.1.20`）。
- **用什么地址访问**：鉴权关闭时，服务只认本机名（`localhost`、`127.0.0.1`、`[::1]`）、IP 地址和 `ALLOWED_ORIGINS` 里的主机名，用其他域名访问会得到 403 `HOST_NOT_ALLOWED`（挡 DNS rebinding）；要用域名访问，就开启鉴权（上面第 2 步）。前端和 API 不同源时，前端的来源要写进 `ALLOWED_ORIGINS`，否则改数据的请求会得到 403 `CROSS_SITE_REQUEST_REFUSED`。见 [configuration.md](configuration.md) 的“跨站请求、CORS 和按 IP 限流”。
- **这个变量对所有发布的端口一起生效**：开放 app 时，5432 的 PostgreSQL 和（启用时）6379 的 Redis 也会对外。Redis 仍然没有密码。只想开放应用时，保持默认的 `127.0.0.1`，在宿主机上用反向代理（nginx、Caddy 等）转发到 `127.0.0.1:5001`；这时同样要开启鉴权，并把对外地址（例如 `https://archive.example.com`）写进 `ALLOWED_ORIGINS`：nginx 默认把 `Host` 改成 `127.0.0.1:5001`，不写进去，页面发出的每个写请求都会被当成跨站，得到 403。
- **进程自己监听的地址是另一个变量**：`ARCHIVE_RAG_BIND_HOST` 只管 Compose 发布的端口绑在宿主机的哪个地址上。后端进程监听 `ARCHIVE_RAG_LISTEN_HOST`，默认 `127.0.0.1`：不在容器里跑后端（`npm run server`）时只有本机连得上，要让别的机器访问，先开鉴权（上面第 2 步），再把它设成 `0.0.0.0` 或某块网卡的地址，启动日志那一行会写出实际绑定的地址。镜像和 Compose 里每个跑后端的服务都把它设成 `0.0.0.0`，服务的 `environment` 盖过 `server/.env`，所以用 Compose 时写在 `server/.env` 里的值不起作用；谁能连到发布的端口仍由 `ARCHIVE_RAG_BIND_HOST` 决定。
- **`POSTGRES_PASSWORD` 只在数据卷第一次初始化时生效**：`pgdata` 卷已经存在时，改这个变量不会改掉库里的密码，应用会因为密码不对连不上。已有数据时先在库里改密码（`docker compose exec postgres psql -U postgres -c "ALTER USER postgres PASSWORD '<新密码>'"`），再用同一个值带上 `POSTGRES_PASSWORD` 重启。不在容器里跑后端（`npm run server`）时，`server/.env` 里 `POSTGRES_DATABASE_URL` 的密码也要一起改。

### 模型配置

`server/.env` 存在时会整个读进容器，模型地址和 key 都写在那里，写法和本地开发一样。数据库地址由 compose 覆盖，指向 `postgres` 服务，不用改。

用宿主机上的 Ollama：

```bash
OPENAI_BASE_URL=http://host.docker.internal:11434/v1
OPENAI_API_KEY=ollama
OPENAI_CHAT_MODEL=qwen2.5:7b
OPENAI_EMBEDDING_MODEL=nomic-embed-text
RAG_EMBEDDING_DIMENSIONS=768
RAG_ANSWER_MAX_TOKENS=1024
```

`RAG_ANSWER_MAX_TOKENS` 限制每次生成文档答案的长度。应用默认不设；本地 7B 在 `RAG_ANSWER_TEMPERATURE=0` 时出现过一直生成到超时。

### 版面解析（可选）

```bash
PDF_PARSER=docling docker compose --profile app --profile layout up -d
```

- 另起一个 `docling` 服务：docling-serve CPU 版，压缩后约 2 GB，自带模型；
- 应用会把 PDF 交给它解析。它能按多栏的阅读顺序输出正文，并把表格还原成带列名的行；
- 服务不可用时默认退回 pdf.js（`DOCLING_FALLBACK=none` 时上传失败），并在 `/health` 的 `checks.pdfParser` 里报错；
- 镜像标签是 `latest`，没有固定版本。`PDF_PARSER=auto` 和页段请求是在 docling-serve-cpu 1.37.0（docling 2.138.0，`ghcr.io/docling-project/docling-serve-cpu@sha256:5a8367f3f657c26755605c3b2255546674833209a18afc2011598f4c045c6db3`）上验证的（[evaluation.md](evaluation.md)「真实 docling-serve 上的验证」）；之前的"版面解析"评测没有记录版本。要可复现的部署，把 `docker-compose.yml` 里的标签换成这个 digest 或确定的版本；
- 效果和代价见 [evaluation.md](evaluation.md) 的"版面解析"。

**只把需要的页交给 Docling（`PDF_PARSER=auto`）**：

```bash
PDF_PARSER=auto docker compose --profile app --profile layout up -d
```

- 每页先用 pdf.js 解析，同时采集页面信号。默认只有表格页（`layout` 路由，不做 OCR）和扫描页、纯图片页、乱码页（`ocr` 路由，强制 OCR）送 docling-serve，其余页保留 pdf.js 文本。规则和阈值见 [configuration.md](configuration.md) 的 `PDF_PARSER` 和 `PDF_AUTO_*`；
- `PDF_PARSER` 要像上面那样写在命令前：compose 给 `app` 的 `environment` 里有 `PDF_PARSER: ${PDF_PARSER:-pdfjs}`，会盖过 `server/.env` 里的同名项。`PDF_AUTO_*`、`DOCLING_*`（`DOCLING_SERVE_URL` 除外）和 `PDF_PARSE_*` 不在 `environment` 里，写在 `server/.env` 就行；
- 上线前可以先看自己的 PDF 会怎么分，不需要 docling-serve：`cd server && npm run pdf:route -- <file.pdf|目录>`（`--json` 输出 JSON，`--thresholds-from-env` 改用 `server/.env` 里的 `PDF_AUTO_*`，否则用默认阈值）。它只打印页码、路由、原因和信号，不打印页面文本；
- docling-serve 不可用时，送过去的页保留 pdf.js 文本（`DOCLING_FALLBACK=pdfjs`，默认）或让上传失败（`none`）；超时或连不上时，同一文档还在排队的请求直接放弃，不再一个个等超时。`/health` 的 `checks.pdfParser` 会报错，并给出 `routes`、`doclingMaxConcurrency`、`doclingPageBatchSize`；`PDF_AUTO_ROUTES=none` 时不探测 docling-serve；
- **并发要和 docling-serve 对齐**：`DOCLING_MAX_CONCURRENCY`（默认 2）是每个应用进程同时发往 docling-serve 的请求数，`docling` 和 `auto` 共用；docling-serve 自己默认 2 个本地 worker（`DOCLING_SERVE_ENG_LOC_NUM_WORKERS`，`docker-compose.yml` 没有设置）。多出来的请求只会在 docling-serve 内部排队，并在那里耗掉 `DOCLING_TIMEOUT_MS`。给 `docling` 服务加 worker 时把 `DOCLING_MAX_CONCURRENCY` 一起调大；多个应用实例或 ingest worker 共用一个 docling-serve 时，上限按进程算，各进程的值加起来不要超过它的 worker 数。`DOCLING_TIMEOUT_MS` 从请求拿到名额时开始算，排队时间不算；
- **每个分页请求都上传整个文件**：auto 下默认每段连续的、路由相同的路由页是一个 `page_range` 请求（`DOCLING_PAGE_BATCH_SIZE` 大于 0 时再按页数拆），docling-serve 只转换这一段，但请求里带的是整份 PDF。表格页分散的长文档会把同一个文件上传很多次；应用和 docling-serve 不在同一台机器上时要考虑这部分流量。应用这边同一文档的请求共用一份文件副本，排队中的请求不持有副本。

**pdf.js 放到 worker 线程（`PDF_PARSE_WORKERS`）**：

- 默认 0：pdf.js 在处理请求的线程里解析，一个大 PDF 会卡住同进程的其他请求。设成 2–4 后，文档按 `PDF_PARSE_PAGES_PER_TASK`（默认 32 页）切成页段，由 worker_threads 并行解析，文本和页面信号与进程内逐字节相同；`pdfjs`、`docling` 失败退回 pdf.js 时和 `auto` 都走这里；
- 收益只在多个 PDF 同时解析时出现：逐个解析没有变快，同时解析时总耗时下降，主线程的最长停顿从几十毫秒降到个位数。`auto` 的 pdf.js 那一遍要读图片，比只取文本慢约 2.8 倍，更值得开。数字见 [evaluation.md](evaluation.md) 的"按页分流和并行解析"；
- 每个 worker 有一份自己的 pdf.js，内存按 worker 数增长。`PDF_PARSE_WORKER_MAX_OLD_GENERATION_MB` 给每个 worker 设 V8 老生代上限，超出时那个任务失败（`PDF_PARSE_WORKER_FAILED`，500），worker 被替换；`PDF_PARSE_TIMEOUT_MS` 限制一个页段的解析时间（`PDF_PARSE_TIMEOUT`，504）。异步入库（`RAG_INGEST_MODE=async`）按解析阶段的重试次数重试这两类 5xx，用完后进 `dead_letter`；
- 关停时应用终止 worker，还在解析的任务以 `PDF_PARSE_POOL_STOPPED`（503）失败，异步入库队列会重试；空闲的 worker 不会拖住进程退出；
- Docker 镜像是普通的 Node 目录，可以用。**单文件可执行文件打包的构建没有 worker 文件（`rag/pdf-parse-worker.js`），必须保持 0。**

### 交叉编码器重排（可选，推荐）

```bash
docker compose -f docker-compose.yml -f compose.rerank.yml --profile app --profile rerank up -d --build
```

- **默认不开。什么时候值得开**：2026-11-21 在 QASPER agent 面测了一轮，重排服务跑在本机 MPS 上（见 [evaluation.md](evaluation.md) 的"重排门控在 agent 面上测一轮"）：
  - 收益：可回答的题答出 61 → 84/176，可答题 F1 +0.039，引用证据召回 +0.097，都显著；
  - 代价：不可回答的题被答出 3 → 9/24；新答的 49 题里，评审判 16 题答错或答了不可回答的题；全部题的 F1 没有检出差异（+0.005）；多语言 25 道可答题答对 19 → 18；
  - 时间：整轮折合每题多约 5.8 秒，包括重排（每题约 3.6 次调用）和因此多出来的补检索、作答。同一天按事先定的规则测过降本后的做法（evaluation.md 的"重排降本第二版"），可答题仍答出 84/176，每题约 2.1 次调用（超过 32 段的调用现在分批发送，按那一轮的日志推算是每题约 2.7 次 HTTP 请求），每题多约 4.4 秒。和降本前比，那一轮可答题的 F1 只是没测出显著变差，不能说没变差（差值的区间下界约 −0.02）；
  - 有 GPU 或 MPS 的机器上推荐开。应用不进容器时，按下面"不用 Docker"起重排服务，再在 `server/.env` 里设 `RAG_RERANK_ENABLED=true`、`RAG_RERANK_PROVIDER=cross-encoder`、`RAG_CROSS_ENCODER_ENDPOINT=http://127.0.0.1:8081/rerank`，这三项和评测时的重排设置相同；
  - 上面这条命令起的重排容器只能用 CPU。现在首轮的几个查询合并后只重排一次，几个查询重复的候选只打一次分；补检索那一步仍每个查询各重排一次，但同一题里已经按原问题打过分的段落不再打分（缺口检索的单查询补充搜索仍按自己的查询打分），每题约 65 个候选要打分。2026-11-21 在 Apple M5 Pro 的 Docker Desktop 里实测（见 [evaluation.md](evaluation.md) 的"重排容器的 CPU 实测"）：重排服务每题约 12 秒（15 核）到 25 秒（4 核）。粗算再加上答出的题变多带来的作答和补检索（本机 GPU 上 qwen2.5:7b 时约 2 秒，取决于大模型），每题共多约 14 到 27 秒；这是估算，没有跑过端到端的 CPU 评测。x86 服务器没测过，开之前先在自己的机器上试。
- **会多起一个 `reranker` 服务，配置和评测时完全一致：**
  - 服务脚本：`server/evaluation/neural-cross-encoder-endpoint.py`；
  - 依赖：`server/evaluation/neural-reranker-requirements.txt` 里固定的版本；
  - 模型：`BAAI/bge-reranker-v2-m3`（由 `RAG_CROSS_ENCODER_MODEL` 指定），max_length 384，batch 8（这两项是脚本的默认值，评测时没有改）；
  - 返回原始 logits。
- **镜像**：由 `server/evaluation/cross-encoder-service/Dockerfile` 构建，基础镜像是 python:3.14-slim，torch 装 CPU 版。`Dockerfile.dockerignore` 只把脚本和依赖文件放进构建上下文，模型缓存和评测数据不会被发送。2026-11-21 在 Apple Silicon（linux/arm64）上构建过：下载约 258 MB，构建 46 秒，镜像 1.58 GB。x86_64 还没构建过。如果 PyTorch 的 CPU 源上没有对应的 torch wheel，构建会在 pip 这一步失败，这时加 `--build-arg TORCH_INDEX_URL=https://pypi.org/simple` 再构建。
- **`compose.rerank.yml` 做什么**：给 `app` 设置下面这几项，并等 `reranker` 的健康检查通过后再启动 `app`：

  ```bash
  RAG_RERANK_ENABLED=true
  RAG_RERANK_PROVIDER=cross-encoder
  RAG_CROSS_ENCODER_ENDPOINT=http://reranker:8081/rerank
  RAG_CROSS_ENCODER_MODEL=BAAI/bge-reranker-v2-m3
  RAG_CROSS_ENCODER_SCORES=logits
  ```

  这些设置单独放一个文件，是因为 compose 的 `environment` 会覆盖 `server/.env`。部署时不带这个文件，`server/.env` 里的重排设置就照常生效。
- **两个参数都要带**：只加 `-f compose.rerank.yml`、不加 `--profile rerank`，compose 会报 `service "app" depends on undefined service "reranker"`。
- **其余重排参数读 `server/.env`**，没写就用代码默认值。评测时的取值就是默认值：
  - `RAG_RERANK_WEIGHT=0.6`
  - `RAG_RERANK_CANDIDATE_MULTIPLIER=3`
  - `RAG_QA_MIN_RERANK_PROBABILITY=0.02`
- **模型缓存**：挂载 `server/evaluation/generated/huggingface`，和本机 `npm run rerank:cross-encoder` 共用一个目录，本机下载过的模型不会再下载。新机器第一次启动要下载约 2.3 GB，下载完才开始监听。健康检查留了 30 分钟的启动时间，这段时间里 `up` 会一直等。
- **速度**：
  - 容器里只能用 CPU。评测里"18 个候选约 0.4 秒"是在 Apple MPS 上测的。
  - 同一台 Apple M5 Pro 不进容器、只用 CPU 时，18 个候选约 2.8 秒（英文）到 4.5 秒（900 字的中文分块）。
  - 同一台机器的容器里实测（真实分块，平均约 520 个字符）：分到 15 核时每个候选约 0.18 秒，30 个候选约 5.4 秒；限制到 4 核时每个候选约 0.38 秒。
  - 服务逐个处理请求，并发的请求在服务里排队。
  - 超时默认 `RAG_CROSS_ENCODER_TIMEOUT_MS=30000`，管的是一次重排的全部请求：超过 32 段时分批同时发送，共用这一个超时。一次重排 90 段（agent 三个查询的首轮）在 15 核约 16 秒，4 核约 34 秒；150 段分别约 27 秒和 57 秒。按这个速度推算，4 核时连 90 段都会超时，核少的机器在 `server/.env` 里调到 90000 或更大。超时或服务不可用时查询不会失败，但这一步既不重排，拒答门控也退回词面门控，拒答会变多。
  - **拆分部署调超时要两个一起调**：一次远程检索的预算 `RETRIEVAL_SERVICE_TIMEOUT_MS` 默认 60000（取自 `INTERNAL_SERVICE_TIMEOUT_MS`），而且包含重排。它必须大于重排超时，例如重排 90000、检索 120000。否则预算先到，整次检索返回 504，查询会失败，不会退回融合顺序。
- **拒答门控**：开启重排后，"要不要回答"改由重排模型的相关概率决定（`RAG_QA_MIN_RERANK_PROBABILITY=0.02`）。拒答少得多，但也会有更多不可回答的问题被答出来。想保留原来更严的词面门控，设为 `off`。
- **不用 Docker**：在 `server/` 目录下先 `npm run rerank:cross-encoder:setup`，再 `RAG_CROSS_ENCODER_MODEL=BAAI/bge-reranker-v2-m3 npm run rerank:cross-encoder`。有 CUDA 或 MPS 时会用 GPU。
- **只起重排服务、给本机评测用**：`cd server && npm run rerank:cross-encoder:docker`。用同一个镜像，监听 `127.0.0.1:8081`。
- **换成 Hugging Face TEI**：`/rerank` 接口格式相同，但 TEI 默认返回概率，要同时设 `RAG_CROSS_ENCODER_SCORES=probabilities`，否则拒答门控会按错误的分数判断。另外，首轮的几个查询合并后才重排，一次重排最多 top-K × 3 × 这一步的查询数段：agent 首轮 3 个查询时 90 段，每多一个跨语言改写多 30 段；不走 agent 计划时问题拆分最多 5 个查询，150 段；加上改写最多约 240 段。应用把一次重排拆成每批最多 32 段、同时发出，正好不超过 TEI `--max-client-batch-size` 的默认值 32，不用改这个设置；但不能调到 32 以下，否则请求会被拒，整次重排退回融合顺序（日志里有告警）。TEI 里每一段各占一个并发名额（`--max-concurrent-requests` 默认 512），同时在途的段数超过它会立刻失败，同样退回融合顺序。并发多时把它调到不小于"同时进行的重排数 × 每次的段数"：例如经模型网关、默认 8 个并发、每次 240 段时是 1920。分批只对着假服务测过，没有跑过真的 TEI。

### 多实例共享状态（可选）

```bash
docker compose --profile app --profile shared-state up -d   # 先在 server/.env 里设 RAG_SHARED_STATE=redis
```

- 单体也建议只跑一个实例。共享 PostgreSQL 后，[AgentRun 租约](agent-leases.md) 可以保护单次执行。后台任务调度、租户并发检查和 api 层的部分状态仍依赖本进程，详见下文“给某一层加副本”。多进程检索使用 pgvector。

### 异步入库（可选）

```bash
docker compose --profile app up -d   # 先在 server/.env 里设 RAG_INGEST_MODE=async
```

- 上传在校验后立即返回 202，解析、向量化和写索引由 worker 完成。默认每个 API 进程同时运行 worker（每进程 2 个任务）。
- 把入库放到单独的进程：API 进程设 `RAG_INGEST_WORKER_ENABLED=false`，另外运行一个或多个 `cd server && npm run worker:ingest`，环境变量和 API 相同（数据库、模型、`PDF_PARSER`、`RAG_DOCUMENT_FORMATS`、Office 文件的 `RAG_OFFICE_*` 和 `RAG_XLSX_MAX_CELLS` 上限、上传目录；这几个格式设置不合法时 worker 拒绝启动），只跑 worker、不监听应用端口（`METRICS_ENABLED=true` 时另开指标端口）。多个 worker 通过 `SKIP LOCKED` 领取任务，同一个任务在租约有效期内不会再交给另一个 worker。
- 跨进程入库要用 pgvector。`VECTOR_STORE_PROVIDER=local` 的索引在每个进程自己的内存和文件里：独立 worker 拒绝启动，API 进程忽略 `RAG_INGEST_WORKER_ENABLED=false`、在本进程运行 worker 并打印错误。Qdrant 的稀疏词表（词的编号和 BM25 统计）也在每个进程里，只随本进程自己的写入更新：独立 worker 入库后，API 进程的稀疏检索仍按旧的编号打分，直到重启；这个组合目前既不拒绝也不警告。没有 PostgreSQL 时队列在 API 进程内存里，同样只由本进程处理。
- 每个运行 worker 的进程额外保持一个不走连接池的 PostgreSQL 连接，用来 `LISTEN` 新任务的通知，算连接数时要算上。它必须直连数据库或经过会话池：PgBouncer 事务池下收不到 `NOTIFY`，worker 退回每 `RAG_INGEST_WORKER_POLL_MS` 轮询一次。
- 多实例部署时，每个实例按请求租户从 PostgreSQL 重读文档注册表（`GET /documents`、每个 `/chat` 开头、arXiv 查重），删除前按 id 重读，所以别的实例上传或删除的文档在这里立即可见；代价是每个 `/chat` 多一次按租户列出文档的查询。这对 `sync` 和 `async` 都成立。
- 停机：收到 SIGTERM 或 SIGINT 后停止领取新任务，给运行中的任务 5 秒；没完成的归还队列（不计入尝试次数），其他 worker 可以立即接手。进程被强制结束时，任务在租约过期后由其他 worker 重试。
- 从 `async` 切回 `sync` 前先等队列清空：`sync` 下 API 进程不运行 worker，剩下的任务要靠 `npm run worker:ingest`。

### Office 文档

- 默认就接收 Word（.docx）、PowerPoint（.pptx）和 Excel（.xlsx），不需要额外的服务：解析器（mammoth、SheetJS 和仓库自带的 PowerPoint 读取器）都在 Node 进程里运行。只想收 PDF 就设 `RAG_DOCUMENT_FORMATS=pdf`，上传的检查、报错和保存的文件名和以前完全一样。变量、拒绝码和不提取的内容见 [configuration.md 的"文档格式"](configuration.md#文档格式)。
- **SheetJS 来自仓库里的 tarball**：`server/vendor/xlsx-0.20.3.tgz` 是 SheetJS Community Edition 0.20.3（Apache-2.0，没有依赖，没有安装脚本），从 SheetJS 官方 CDN 下载（`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`，sha256 `8dc73fc3b00203e72d176e85b50938627c7b086e607c682e8d3c22c02bb99fe8`），`server/package.json` 以 `"xlsx": "file:vendor/xlsx-0.20.3.tgz"` 安装，代码里照常 `import ... from "xlsx"`。npm registry 上的 `xlsx` 包停在 0.18.5，带 CVE-2023-30533 和 CVE-2024-22363，修复只发布在 SheetJS 的 CDN 上：不要换成 registry 上的包，也不要运行 `npm install xlsx`（装上的就是那个旧版本）。
- **镜像构建**：`.dockerignore` 排除 `server/test`、`server/docs`（测试约 11 MB，和本地未跟踪的个人笔记；运行时不读它们）和 `server/backups`（`backup:postgres` 的默认输出，里面是所有租户的数据），所以容器里不能跑 `npm test`。Dockerfile 在 `npm ci` 之前 `COPY server/vendor ./vendor`，构建时不从网络下载 SheetJS；`.dockerignore` 不能排除 `vendor` 目录或 `.tgz` 文件。`test/deployment-contract.test.mjs` 检查这两点，以及 `server/package.json` 里每个 `file:` 依赖都是 `server/vendor/` 下真实存在的 `.tgz`。2026-11-11 用 4db859c6 实际构建过一次：镜像里的 npm 10.9.9 在 `--legacy-peer-deps` 下装上了这个 tarball；容器（Node 22.23.4）解析 .docx、.pptx、.xlsx 和 PDF 的结果与本机（Node 24）逐字相同；接上 pgvector 和演示用的假模型后，上传返回 201（伪装成 .docx 的 OLE2 文件返回 415），`/chat` 和 MCP `ask` 的引用带幻灯片、工作表和章节位置，下载拿回的字节与原文件一致（Office 文件按附件下载，PDF 内联显示）。
- **升级 SheetJS**：从 CDN 下载新版本的 tarball，算出它的 sha256 记在提交说明里（当前版本的见上），放进 `server/vendor/` 并删掉旧文件，改 `server/package.json` 里的 `file:` 路径，再在 `server/` 里运行 `npm install`，让锁文件记下新的 integrity。SheetJS 的版本号是 Excel 分块切块配置的一部分，新切出的分块的 `metadata.chunkProfileId` 会随之改变；已入库的工作簿仍是旧版本切出的分块，需要时用 `cd server && npm run vector:reindex -- --from documents --apply` 重建；索引版本记录的切块配置只含 PDF 设置，所以升级不会出现在 `chunk_profile_differs_*` 警告里。
- **资源**：Office 文件默认在 worker 线程里解析（`RAG_OFFICE_PARSE_WORKERS`，默认 1；`PDF_PARSE_WORKERS` 的 worker 池只管 pdf.js），解析耗尽 worker 的内存时只结束这个 worker，这份文档以 413 失败。设成 0 时在调用线程里解析，大工作簿或大文档解析期间会占住进程的事件循环，也没有 worker 的内存上限兜底：防止一个文件耗尽堆、让整个进程退出，靠的是解析前的几个上限。mammoth 建出的树约是所读 XML 的 60–115 倍，PowerPoint 读取器约 25–50 倍（实测），`RAG_OFFICE_MAX_XML_BYTES`（默认 16 MiB：Word 文档的 XML 合计、演示文稿的单个部件、工作簿里 SheetJS 整个读入的单个部件，例如共享字符串；工作表另由 `RAG_XLSX_MAX_CELLS` 约束）因此在默认值下最多可能要约 2 GB 堆，适合 64 位主机的默认 V8 堆；内存小的容器（V8 默认堆约为可用内存的四分之一）要调低它。SheetJS 把解析出的每个单元格都放在内存里（实测数值单元格约 130 字节）；`RAG_XLSX_MAX_CELLS` 的预检拒绝可见工作表里单元格元素超过上限两倍的工作簿，按这个数估算，默认设置下解析一个大工作簿可能要几百 MB 内存（没有端到端测过）。内存小的容器调低 `RAG_XLSX_MAX_CELLS`；`RAG_OFFICE_MAX_TEXT_CHARS` 限制一个文件最多展开成多少文字（也就限制了要向量化的量）。大的 Office 文件多时用 `RAG_INGEST_MODE=async`，把 worker 放到单独的进程（见上面的"异步入库"）。同步上传的 Office 文件会解压两次（上传检查一次、解析一次），两次都受 `RAG_OFFICE_*` 上限约束。
- **限制**：不收旧版 .doc / .ppt / .xls、设了打开密码的文件、启用宏的文件、模板和幻灯片放映（.ppsx）；只取文字，页眉页脚、批注、图表、SmartArt 和图片都不提取，也不做 OCR。工作台里 Office 文件没有内联预览，只提供下载和被引用的原文。检索和答案只测过一轮，用的是合成的工作簿、演示文稿和排成 Word 的 QASPER 论文，对话模型只有 qwen2.5:7b（[evaluation.md](evaluation.md) 的"Office 文件对比 Office 自己导出的 PDF"）：在单元格查找题上，工作簿直接上传比上传 Excel 导出的 PDF 答得更准；Word 正文和演示文稿正文没有检测到差异；PowerPoint 默认导出的 PDF 只有幻灯片、不含演讲者备注，所以备注要上传 .pptx 才检索得到（导出备注页的 PDF 没有测过）。

### 停机（`docker stop`、`docker compose down`、重新部署）

`app` 容器里 `node server.js` 是 PID 1（Dockerfile 用 exec 形式的 `CMD`），直接收到 docker 发的 SIGTERM。单体进程收到后：

1. 停止监听：新连接被拒绝，`/ready` 不再响应。
2. 等在途请求做完，最多 `SERVICE_SHUTDOWN_GRACE_MS`（默认 25 秒）：进行中的 `/chat`、`/chat/stream` 和上传会正常返回，agent run 正常完成，不会因为停机变成需要人工恢复。进程内的入库 worker 同时停止领取任务，运行中的任务最多再等 5 秒，没做完的归还队列。
3. 依次执行收尾：flush OpenTelemetry span、关闭指标端口、关闭数据库连接池，然后以 0 退出。

窗口到期后还没结束的请求会被断开。收到第二个 SIGTERM 或 Ctrl+C 时立即以 1 退出。收尾卡住时也以 1 退出，截止时间是 max(等待窗口, 有 worker 时的 5 秒) + 3 秒。

`docker-compose.yml` 给 `app` 设了 `stop_grace_period: 30s`，比默认的 25 + 3 秒长，docker 不会在收尾前就发 SIGKILL。调大 `SERVICE_SHUTDOWN_GRACE_MS` 时，要把 `stop_grace_period` 一起调大，至少比它多 3 秒以上。

限制：
- 进程内的后台 agent 任务停机时仍会被中断，下次启动时由启动恢复处理。
- 进程还在启动、没注册信号处理时收到的 SIGTERM，按默认行为立即退出。

### 其他说明

- 升级到包含分块丢字修复的版本后，已入库文档仍是旧分块：表格行、"Label:" 引导句和页尾标题行可能不在任何 chunk 里。运行 `cd server && npm run vector:reindex -- --from documents --apply` 按新切块器重建。新上传和 `PUT /documents/:docId` 替换自动使用新切块器。重复上传相同内容不会重建，入库去重会直接指向已有文档。
- 镜像构建时把 `VITE_DOMAIN` 设成 `same-origin`。构建参数 `VITE_API_AUTH_TOKEN` 会打进前端包、发给每个浏览器，只适合单个可信用户。多用户部署用 `API_AUTH_TOKENS`，由前端之外的方式分发 token。
- 镜像以非 root 用户 `node` 运行，可写的有 `/data`，以及管理页“质量刷新”写报告用的 `/app/server/evaluation/results` 和 `evaluation/generated`；回收站恢复、建索引版本等还会在系统临时目录（`os.tmpdir()`，默认 `/tmp`）里写临时文件。
- 多租户隔离演示：`docker compose -f docker-compose.yml -f compose.demo.yml --profile app up -d --build` 用 `deploy/demo/hardened.env` 打开全部租户隔离开关（只读这一个文件，不读 `server/.env`），PostgreSQL 在初始化时建好角色拆分的两个登录，app 以运行时登录连接，另起一个不发布端口的假模型。它是一个单独的 compose 项目（`luc1ferxx-archive-rag-demo`），容器名和数据卷（`pgdata-demo`、`appdata-demo`，本地 KMS 的主密钥也在后者里）都是自己的，所以 `docker compose -f docker-compose.yml -f compose.demo.yml --profile app down -v` 只删演示的数据，不碰默认部署的 `pgdata`、`appdata`。两者端口相同，不能同时运行。token 和密码都是公开的演示值，不发布新端口，不要配合 `ARCHIVE_RAG_BIND_HOST=0.0.0.0` 使用。详见 [demo-tenant-isolation.md](demo-tenant-isolation.md)。
- 镜像里的 npm 10 在安装服务端依赖时会要求 `@qdrant/js-client-rest` 的 peer 依赖 typescript。本机 npm 11 生成的锁文件里没有它，而运行时也用不到，所以 Dockerfile 用 `--legacy-peer-deps` 安装。

## 拆分部署（可选）

默认仍是一个进程：不设 `ARCHIVE_RAG_ROLE`、不设服务地址时，`node server.js` 和上面的一键部署都和原来完全一样。拆分是可选的，用来让某一层单独加副本。

### 分几层

同一个镜像、同一个入口 `node server.js`，用 `ARCHIVE_RAG_ROLE` 选角色：

| 角色 | 默认端口 | 做什么 | 调用谁（设了对应地址时） |
| --- | --- | --- | --- |
| `api` | `PORT`，否则 5001 | 公网入口：鉴权、限流、CORS、前端静态文件、上传、文档、入库任务（包括进程内的入库 worker）、管理接口。`/chat`、`/chat/stream`、任务、agent run 及其操作、管理动作转发给 agent 层。不跑 Agent，也不做启动恢复。 | agent 层；入库的 embedding 走模型网关 |
| `agent` | `PORT`，否则 5001 | Agent 编排：`runAgentRag`、后台任务、启动恢复、公网入口转来的管理动作。只接受内部签名身份（健康探测除外）。 | 检索层、模型网关 |
| `retrieval` | `PORT`，否则 5002 | 按调用方的租户（行级安全）做查询 embedding、稠密 + 稀疏检索、融合、重排。只接受内部签名身份（健康探测除外）。 | 模型网关 |
| `model-gateway` | `MODEL_GATEWAY_PORT`，否则 `PORT`，否则 5003 | OpenAI 兼容的模型服务：重试、退避、切换备用模型、并发上限、熔断、用量计量、按 workspace 的配额，并在多个上游副本之间分配请求。 | chat、embedding、重排的上游 |

- `api` 和 `agent` 有 `GET /livez`（只说明进程在）、`GET /health` 和 `GET /ready`，检索层有 `GET /health` 和 `GET /ready`，模型网关只有 `GET /health`，状态码都不需要身份（检索层和模型网关的完整报告要内部身份，见下）；设了 `METRICS_ENABLED=true` 时，每个角色还在单独的端口上提供 `/metrics`（见下面的"指标与告警"）。api 的 `/health` 多两项：`checks.serviceTopology`，以及逐个探测 agent 副本的 `checks.agentService`。agent 层不可达时这一项是 `warning`，不会让 `/ready` 变成 503，所以公网入口留在负载均衡里，文档和上传照常可用，Agent 相关接口返回 503。
- 检索层的 `GET /health`、`GET /ready` 和模型网关的 `GET /health` 对谁都返回同样的状态码，但完整报告（检索层：向量库、索引版本、query adapter、拓扑和密钥 id；网关：每个上游副本的在途数、熔断状态、配额设置和密钥 id）只给带有效内部身份 token 的请求：audience 是这一层，issuer 在 `SERVICE_CALL_POLICY` 允许探测这一层的列表里，系统 token 也算，按 `requireServiceIdentity` 的规则校验（请求绑定、防重放）。其他调用方（包括容器健康检查）只拿到 `{status}`。要看细节，用 service client 签名请求（`createServiceClient({ audience }).request({ path: "/health", system: true })`）。`GET /usage` 按租户列出用量，只接受系统身份、带 `admin` claim 或带 `admin.status.read` 权限的内部 token，不对公网开放。

### 前提

- **一个 PostgreSQL**：所有层用同一个 `POSTGRES_DATABASE_URL`。文档、分块、运行记录、任务、审计和入库队列都在里面，公网入口上传的文档靠它对检索层可见。内存存储不能跨层使用，拓扑检查不会发现这种配置。
- **共享的向量库**：`pgvector`（默认）。检索层拒绝 `VECTOR_STORE_PROVIDER=local` 和 standalone 模式。`qdrant` 不拒绝，但拆分后入库和检索不在同一个进程，它的稀疏分数会对不上（见下面"给某一层加副本"的"向量库"）：`api`、`agent`、`retrieval` 角色和设了 `AGENT_SERVICE_URL` 或 `RETRIEVAL_SERVICE_URL` 的 `all` 配了 `qdrant` 时，启动时的拓扑检查打警告。
- **内部身份**：二选一（`INTERNAL_SERVICE_AUTH`，详见下面的"内部身份与密钥"）：
  - `hmac`（默认）：所有层设同一个 `INTERNAL_SERVICE_KEYS`。生成一个：

    ```bash
    node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64url'))"
    ```

  - `ed25519`：每个会调用别的层的进程有自己的私钥，所有层共享一份受信公钥列表。用 `node server/service-keys.mjs` 生成。

- **同一份其余配置**：模型、`RAG_*`、embedding 前缀、查询适配器文件等在各层保持一致，目前没有自动检查。开语义缓存时，查询适配器文件也要挂到 agent 层（缓存键读调用方进程里的文件）。模型的 key 只需要给网关；其他层在设了 `MODEL_GATEWAY_URL` 后不再直接调用模型。
- 启动时先校验拓扑：角色未知、地址无效、`api` 没有 `AGENT_SERVICE_URL`、缺少可用密钥（`ed25519` 下还包括缺私钥、被调用的层没有任何合法调用方的公钥、`INTERNAL_SERVICE_REQUEST_BINDING` / `INTERNAL_SERVICE_REPLAY_CACHE` 写了无法识别的值），都会拒绝启动，报错里没有密钥。

### 在一台机器上跑起来

```bash
cd server
export INTERNAL_SERVICE_KEYS="<上面打印的整行，形如 k1:...>"
export AGENT_SERVICE_URL=http://127.0.0.1:5101
export RETRIEVAL_SERVICE_URL=http://127.0.0.1:5002
export MODEL_GATEWAY_URL=http://127.0.0.1:5003

ARCHIVE_RAG_ROLE=model-gateway PORT=5003 node server.js &
ARCHIVE_RAG_ROLE=retrieval     PORT=5002 node server.js &
ARCHIVE_RAG_ROLE=agent         PORT=5101 node server.js &
ARCHIVE_RAG_ROLE=api           PORT=5001 node server.js
```

- 上面是默认的 `hmac`。改用 `ed25519` 时，把 `INTERNAL_SERVICE_KEYS` 换成 `INTERNAL_SERVICE_AUTH=ed25519` 和共享的 `INTERNAL_SERVICE_TRUSTED_KEYS`，再给 api、agent、retrieval 三个进程各自设自己的 `INTERNAL_SERVICE_SIGNING_KEY`（模型网关不调用别人，不需要私钥；但它的环境里有 `AGENT_SERVICE_URL` 或 `RETRIEVAL_SERVICE_URL` 时，没有私钥会拒绝启动，所以启动它时不要带这两个变量）；步骤见下面的"内部身份与密钥"。
- 四个进程用同一份环境变量（`ed25519` 下私钥除外；没有私钥的模型网关还要去掉 `AGENT_SERVICE_URL`、`RETRIEVAL_SERVICE_URL`，见上一条）。每一层都会忽略指向自己的地址，`hmac` 下模型网关还会忽略 agent 和检索层的地址（启动时各打印一条警告），所以不用为每个角色单独准备一份。
- `server/.env` 照常读取；上面的 `export` 优先。`PORT` 写明比依赖默认值稳妥：`server/.env` 里如果设了 `PORT`，所有角色都会用它。
- 每个角色默认只监听 `127.0.0.1`（`ARCHIVE_RAG_LISTEN_HOST`，见上面的"端口与网络暴露"），启动日志那一行会写出绑定的地址。把某一层放到另一台机器上时，给它设 `0.0.0.0` 或那台机器的内网地址，否则别的层连不上它。
- 只拆一部分也可以：只设 `MODEL_GATEWAY_URL`、不设角色，就是"单体 + 独立模型网关"；`agent` 不设 `RETRIEVAL_SERVICE_URL` 时在本进程检索。
- 开 OpenTelemetry 时给每个角色设不同的 `OTEL_SERVICE_NAME`，否则在 trace 后端里它们是同一个服务名。

### 给某一层加副本

目前支持的范围：向量库用 pgvector，api 和 agent 各跑一个实例；检索层、模型网关和推理后端可以加副本。

- **检索层**：在另一个端口（或另一台机器，这时要给它设 `ARCHIVE_RAG_LISTEN_HOST`）再起一个 `retrieval` 进程，然后把它加进调用方的地址列表，例如 `RETRIEVAL_SERVICE_URL=http://127.0.0.1:5002,http://127.0.0.1:5012`，再重启调用方。没有服务发现，副本列表只从环境变量读。
- **agent 层**仍只跑一个实例，升级时先停旧进程，再启动新进程。后台任务有独立的认领与续约机制，但调度队列驻留在各进程内，租户并发上限检查与认领也只在本进程内串行化。多个调度器同时认领不同任务时可能超过租户上限。配置多个 `AGENT_SERVICE_URL` 地址仍会触发启动警告。
  - 使用同一 PostgreSQL 且所有写入进程均已升级时，启动恢复会跳过仍有有效租约的 AgentRun。租约过期后，恢复进程按检查点和步骤回执判断能否续跑，存储层拒绝旧执行者写回。内存租约只在共享同一存储对象的进程内生效。详见[租约与接管实验](agent-leases.md)。
- **api 层**：只跑一个。保存的 arXiv 推荐（recommendation snapshot）只在本进程内存里，换一个实例（或重启）就没有了，从它直接导入（`POST /documents/:docId/arxiv/import`）也随之被拒，返回 409 提示重新查询（检索后在 task 上确认的导入对照 task 里存的 token，由 agent 层执行，不受影响；导入剩下的候选按确认的那份 token 算出，存回 task，结果和单体部署一样）。agent 层执行的导入不会更新 api 层保存的推荐：它仍列出已导入的论文，从它再导入时这些论文按已索引跳过；上传认领按进程 PID 判断，多个 api 共享上传目录时会误判；按 IP 限流每个进程各算。
- **向量库**：拆分部署只用 pgvector。Qdrant 的稀疏词表存在进程内，入库和检索不在同一进程时可能对不上。
- **模型网关**：同样起多个网关进程，列进 `MODEL_GATEWAY_URL`。多个网关副本要共享并发上限、熔断和配额计数，设 `RAG_SHARED_STATE=redis`；不设时每个网关进程各算各的。
- **推理后端（embedding、重排）**：在网关上列多个上游，例如 `MODEL_GATEWAY_EMBEDDING_UPSTREAMS=http://gpu-a:11434/v1,http://gpu-b:11434/v1`、`MODEL_GATEWAY_RERANK_UPSTREAMS=http://r1:8081/rerank,http://r2:8081/rerank`。网关选进行中请求最少的健康副本，每个副本有自己的并发上限和熔断；连接被拒或熔断打开时立即换下一个副本。
- **入库**：仍在 api 层（或 `npm run worker:ingest` 独立 worker）执行，扩法见上面的"异步入库"。worker 设了 `MODEL_GATEWAY_URL` 时 embedding 也走网关，同样需要内部身份：`hmac` 下是 `INTERNAL_SERVICE_KEYS`；`ed25519` 下给 worker 单独一把私钥，并设 `INTERNAL_SERVICE_ISSUER=ingest-worker`、把它的公钥以 `ingest-worker` 登记进网关的 `INTERNAL_SERVICE_TRUSTED_KEYS`，这样按调用策略它只能调用网关。不设 `INTERNAL_SERVICE_ISSUER` 时 worker 以 `all` 签名。
- 调用方怎么选副本：进行中请求最少的优先；连不上或返回 502/503/504 的副本在 `INTERNAL_SERVICE_UNHEALTHY_COOLDOWN_MS` 内被跳过（还有健康副本时；都不健康时照样会用；调用模型网关时 502/503/504 不算）。已经发出的 `/chat` 和任务操作不会重发到另一个副本。

### 用镜像部署

- 同一个镜像，给每个容器设不同的 `ARCHIVE_RAG_ROLE`，`CMD` 不用改。镜像里预设了 `PORT=5001` 和 `ARCHIVE_RAG_LISTEN_HOST=0.0.0.0`，所以每个角色在自己的容器里都监听所有网卡的 5001。镜像的健康检查只判断进程是否存活：按角色选端口（网关先看 `MODEL_GATEWAY_PORT`，其余看 `PORT`，和进程自己选端口的规则一样），`all`、`api`、`agent` 探测 `/livez`；`retrieval` 和 `model-gateway` 的应用没有 `/livez`，探测它们自己的 `/health`。要按就绪状态摘流量，在编排里另配 `/ready`（模型网关没有 `/ready`）。
- 只有 api 容器需要对外发布端口；其他层放在内部网络，服务地址写容器名，例如 `AGENT_SERVICE_URL=http://agent:5001`。
- `compose.services.yml` 把四个角色作为四个服务跑，用同一个镜像，只有 api 发布端口：

  ```bash
  export INTERNAL_SERVICE_KEYS="k1:<32 个字符以上的密钥>"
  docker compose -f docker-compose.yml -f compose.services.yml up -d --build
  ```

  改用 `ed25519`：

  ```bash
  eval "$(node server/service-keys.mjs compose)"   # 导出 INTERNAL_SERVICE_AUTH=ed25519、三把私钥和受信公钥
  docker compose -f docker-compose.yml -f compose.services.yml up -d --build
  ```

  - 内部身份只从 shell 读取，文件里没有默认值。`INTERNAL_SERVICE_SIGNING_KEY_API`、`_AGENT`、`_RETRIEVAL` 分别只映射到对应服务的 `INTERNAL_SERVICE_SIGNING_KEY`；`INTERNAL_SERVICE_TRUSTED_KEYS` 所有服务共用。
  - 缺密钥时 compose 不会在解析阶段报错，而是容器启动时拓扑校验拒绝启动、进程退出，`restart: unless-stopped` 会一直重启它。看到某个层反复重启，先查 `docker compose logs <服务>`。
  - 这几项变量也可能从 `server/.env` 流进各个层（`env_file`）：`INTERNAL_SERVICE_SIGNING_KEY_ID`、`INTERNAL_SERVICE_ISSUER`、`INTERNAL_SERVICE_REQUEST_BINDING`、`INTERNAL_SERVICE_REPLAY_CACHE`；model-gateway 服务没有覆盖 `INTERNAL_SERVICE_SIGNING_KEY`，`server/.env` 里如果有这个值会被网关继承。不要在 `server/.env` 里放私钥。
  - 它是追加在基础文件上的 override，不能和 `--profile app` 同时用（两者都占 5001）。api 只跑一个容器（见上面的"给某一层加副本"），`ARCHIVE_RAG_API_PORTS` 只用来换宿主机端口。
  - api 的端口和基础文件里的端口一样绑定 `ARCHIVE_RAG_BIND_HOST`（默认 `127.0.0.1`），各层的数据库地址用同一个 `POSTGRES_PASSWORD`，见上面的"端口与网络暴露"。
  - `--scale` 起的副本共用一个 DNS 名（例如 `--scale retrieval=2` 的 `http://retrieval:5002`），service client 把它当成一个副本，负载靠 Docker DNS 在建连时分散。要用按副本的最少在途选择和故障转移，得在地址里逐个列出副本。只有检索层和模型网关能这样扩，api 和 agent 各跑一个。
  - `--scale agent=2` 时 `AGENT_SERVICE_URL=http://agent:5001` 仍只有一个地址，启动时的拓扑检查看不出来。api 的 `/health` 会解析这个主机名（最多等 250 毫秒，同一个名字同时只解析一次；解析器更慢时这次不报）：同一协议族解析出多个地址时，`checks.agentService` 报 `warning`（`warnings: ["several_agents_behind_one_name"]`，启动时的健康摘要里是 `agentService=warning`）。一个 IPv4 加一个 IPv6 地址算一台主机。前面放了负载均衡（或 Kubernetes 的 ClusterIP Service）、只解析出一个地址时查不出来；反过来，负载均衡本身解析出多个地址时（例如跨多个可用区的云负载均衡、DNS 轮询），后面即使只有一个 agent 也会报，这时以负载均衡的目标数为准。
  - 2026-11-20 在 ca7184a0 上真正构建并启动过一次（hmac、静态 token、宿主机 Ollama 作上游）：五个服务都 healthy，上传、问答、arXiv 搜索→确认→导入都走通，`--scale agent=2` 时 `/health` 报告警（见 [evaluation.md](evaluation.md)）。CI 的 `container-build` job 用 `docker compose config` 检查它能解析，并构建它用的应用镜像，但不启动它；文本由 `test/deployment-contract.test.mjs` 固定（不调用 docker）。
- 仓库里没有 Kubernetes 清单。

### 内部身份与密钥

`INTERNAL_SERVICE_AUTH` 选签名方式，变量的完整说明见 [configuration.md](configuration.md#内部身份)。

**`hmac`（默认）：换密钥**

第一个密钥签名，所有密钥都能验证。逐个重启期间，新旧配置的进程同时在跑，所以分三轮：

1. 把新密钥加到最后：`INTERNAL_SERVICE_KEYS=k1:<旧>,k2:<新>`，逐个重启所有层。这时仍用 `k1` 签名，`k2` 只用于验证。
2. 所有层都换完后，把新密钥挪到最前面：`k2:<新>,k1:<旧>`，再逐个重启。这时用 `k2` 签名，还没重启的进程也认得它。
3. 最后删掉 `k1`，再逐个重启一次。

如果第一步就把新密钥放在最前面，先重启的进程会用 `k2` 签名，还没重启的进程不认识它，这些调用会被拒绝（公网入口转发 Agent 请求时返回 502 `SERVICE_IDENTITY_REJECTED`）。

**`ed25519`：生成和分发**

```bash
cd server
node service-keys.mjs generate api          # 第一行 INTERNAL_SERVICE_SIGNING_KEY=...（只给 api），第二行 api:<kid>:<公钥>
node service-keys.mjs generate agent
node service-keys.mjs generate retrieval
node service-keys.mjs generate ingest-worker   # 只有独立入库 worker 调用网关时才需要
```

- 工具只往标准输出打印，不写文件；提示信息走标准错误。私钥放进密钥管理或部署用的 shell，不要写进受版本控制的文件或 `server/.env`。
- 每个私钥只发给对应的那一个进程，作为它的 `INTERNAL_SERVICE_SIGNING_KEY`。
- 所有公钥条目用逗号连起来，作为每一层的 `INTERNAL_SERVICE_TRUSTED_KEYS`。一把公钥只对它登记的 issuer 有效。
- 模型网关不调用别人，不需要私钥，但需要受信公钥。
- `node service-keys.mjs public <issuer>` 从环境变量里的 `INTERNAL_SERVICE_SIGNING_KEY` 重新算出公钥条目，用来核对。
- 用 `compose.services.yml` 时，`node server/service-keys.mjs compose` 一次打印全部 `export` 行（见上面的"用镜像部署"）。

**从 `hmac` 不停机切到 `ed25519`**

1. 按上面生成密钥，给每一层加上 `INTERNAL_SERVICE_TRUSTED_KEYS` 和自己的私钥，`INTERNAL_SERVICE_KEYS` 先保留。
2. 逐个把每一层切到 `INTERNAL_SERVICE_AUTH=mixed`，被调用方先切：model-gateway、retrieval、agent、api。`mixed` 的层用 Ed25519 签名，所以它调用的层必须已经能接受 Ed25519；它仍接受还没切换的调用方的 HS256 token。
3. 全部切完后，逐个切到 `ed25519`（顺序不限），最后删掉 `INTERNAL_SERVICE_KEYS`。

回退是反过来：先全部切到 `mixed`（顺序不限），再按调用方先切的顺序（api、agent、retrieval、model-gateway）切回 `hmac`。

**`ed25519`：换某一层的密钥**

1. 用 `generate` 生成新的一对，把新的公钥条目追加到每一层的 `INTERNAL_SERVICE_TRUSTED_KEYS`，逐个重启。kid 默认是公钥指纹，新旧条目不会重名。
2. 把这一层的 `INTERNAL_SERVICE_SIGNING_KEY` 换成新私钥，重启它。它用新 key 签名，旧 token 在有效期内仍然有效。
3. 等过了 token 有效期（`INTERNAL_SERVICE_TOKEN_TTL_MS`，默认 60 秒），从所有层删掉旧的公钥条目，再逐个重启。

**两种模式都适用**

- 谁能调用谁由 `server/rag/service-identity.js` 的 `SERVICE_CALL_POLICY` 决定，在接收方执行：agent 只接受 api 和 all；检索层只接受 agent 和 all（健康探测另外接受 api）；模型网关接受 agent、all、api、ingest-worker、retrieval。
- 每次调用的 token 都绑定方法、路径和请求体摘要。内部链路上不要放会改写路径或请求体的代理。
- `ed25519` 下默认开启防重放，每个 token 只接受一次；多个副本要共享这个判断，设 `RAG_SHARED_STATE=redis`。

### 限制

- 只在一台机器上跑过，没有多机、Kubernetes 清单、服务发现或自动扩缩；副本列表写在环境变量里，增减副本要重启调用方。
- 所有层共用一个 PostgreSQL，它既是共享瓶颈，也是单点。
- 层间身份不是 mTLS，层间也没有加密。默认 `hmac` 下每一层都握有同一组密钥，能以任何 issuer 签名，而且默认没有防重放（token 在有效期内可重放，但已绑定方法、路径和请求体）。`ed25519` 下每层只能以自己的身份签名，默认开启防重放；防重放缓存按进程有上限，满了会淘汰最老的条目，没有 Redis 时不在副本之间共享。无论哪种模式，内部端口都必须只在内网可达，层间 TLS 要自己在前面加。
- `ed25519` 只在四个独立进程的测试里跑通过（`test/service-identity-split.test.mjs`，检索层用的是 local 向量库，不是 PostgreSQL）；没有在 Docker 镜像或 PostgreSQL 上的检索层里跑过。老的几组拆分测试（`service-roles`、`retrieval-service`、`model-gateway` 等）手工签发不带绑定的 token，只在 `hmac` 下通过。
- 没有 Redis 时，网关的配额、并发上限和熔断都按网关进程计算，多个网关副本时总量会超出设定值。
- 公网入口的 `AGENT_SERVICE_TIMEOUT_MS` 现在也是 agent 层上运行的截止时间：到点时进行中的检索和模型调用被中止，运行在下一个安全点以 `deadline_exceeded` 结束。数据库语句不取消；检索层收到调用方断开不会停，只在自己的截止时间到时返回 504；排队等模型并发槽位的调用在取消时直接离队。检索层没有并发上限或准入控制。
- agent 层因为下游故障返回的 503（例如模型熔断）也会让入口把这个 agent 副本当作不健康：还有别的健康副本时跳过它 5 秒，只有这一个副本时照样会用它。
- 检索层或模型网关停掉时，`/chat` 返回 503 `AGENT_DEPENDENCY_UNAVAILABLE`（带 `Retry-After` 和 `dependency`），运行记为可重试的失败；单体里模型或数据库故障时也一样。以前这种情况返回 200，请用户批准 Web 搜索。
- 各进程的 `/metrics` 和 `deploy/prometheus/` 的告警规则没有在真实的 Prometheus 里加载过；`compose.services.yml` 没有设置 `METRICS_*`。
- 开启 API auth 时，api 和 agent 层的 `/health`、`/ready`、`/livez` 只对单个共享 `API_AUTH_TOKEN` 或带 `admin.status.read` 的凭据返回完整报告，其他人只拿到 `{status}`；检索层和模型网关的 `/health` 不看 API auth，只对带内部身份 token 的探测返回完整报告（见上面），其他人只拿到 `{status}`。内部端口仍不能对外暴露。api 的 `/health` 会探测每个 agent 副本。
- 拆分模式下检索请求有上限（`RETRIEVAL_SERVICE_MAX_*`），超长问题或配得过大的 topK 返回 400，单体没有这些限制。

## OIDC 登录和 RBAC（可选）

默认不启用：不设 `API_AUTH_OIDC_ENABLED` 和 `RBAC_MODE` 时，鉴权仍是静态 token / HS256 JWT / 关闭。所有变量见 `docs/configuration.md` 的“OIDC”和“RBAC”。

### 在本机跑开发 IdP

`server/dev-oidc-provider.mjs` 是一个只用于开发和测试的 OIDC provider：只绑定 127.0.0.1，`NODE_ENV=production` 时拒绝启动，所有状态在内存里，登录不校验密码（用 `login_hint` 或页面上的下拉框选用户）。它强制 Authorization Code + PKCE S256，code 一次性、60 秒有效；只有请求 `offline_access` 时才签发 refresh token，refresh token 轮换，复用旧的会吊销整组。不要把它接进 compose 或生产镜像。

```bash
cd server && npm run oidc:dev            # http://127.0.0.1:5556，启动时打印 admin secret
# 自定义用户：DEV_OIDC_USERS_FILE=./dev-oidc-users.json npm run oidc:dev
```

内置用户：`alice`（全局 `admin.operator`；workspace-a 的 `workspace.admin`，workspace-b 的 `workspace.viewer`）、`bob`（workspace-a 的 `workspace.member`）、`carol`（组 `archive-viewers`；workspace-b 的 `workspace.viewer`）。然后在 `server/.env`：

```env
API_AUTH_ENABLED=true
API_AUTH_OIDC_ENABLED=true
API_AUTH_OIDC_ISSUER=http://127.0.0.1:5556
API_AUTH_OIDC_AUDIENCE=archive-rag-api
API_AUTH_OIDC_CLIENT_ID=archive-rag-spa
API_AUTH_OIDC_REQUIRE_TYP=true
RBAC_MODE=enforce
```

`npm run dev` 打开 http://localhost:3000，前端从 `GET /auth/config` 读到 issuer 和 client id，点 Sign in 走 PKCE 登录。`POST /admin/rotate-keys`（带 `x-dev-oidc-admin-secret`，可选 `?drop_previous=1`）轮换签名密钥，用来演练 JWKS 轮换。

### 接真实 IdP

不论哪家 IdP，需要准备：

1. 一个 public client（SPA）：Authorization Code + PKCE，不用 client secret；登记回调地址 `http://localhost:3000/`（开发）或 `https://<你的域名>/`（单容器部署是 `http://localhost:5001/`）；允许 SPA 的 origin 跨域访问 discovery 和 token 端点。它的 client id 填 `API_AUTH_OIDC_CLIENT_ID`。
2. 一个代表 API 的 audience，填 `API_AUTH_OIDC_AUDIENCE`。不要用 SPA 的 client id 当 audience；如果 IdP 只能这样做，设 `API_AUTH_OIDC_REQUIRE_TYP=true`，前提是它签发 `typ: at+jwt`。
3. `API_AUTH_OIDC_ISSUER` 必须与 discovery 文档里的 `issuer` 一字不差，包括末尾斜杠。
4. 角色：全局角色放进 roles claim（或用组 + `API_AUTH_OIDC_GROUP_ROLE_MAP`），按 workspace 的角色放进 `workspace_roles`，允许的 workspace 放进 `workspaces`。没有 `workspaces` / `workspace_id` 的 token 在默认的 `TENANT_MEMBERSHIP=off` 下可以用 `x-workspace-id` 选任意 workspace，生产环境应保证每个用户都有该 claim，并在角色配齐后设 `RBAC_DEFAULT_ROLE=none`。
5. claim 名按点号拆成路径，所以名字里本身含点的 claim（例如 `https://archive.example.com/roles`）无法引用，请用不含点的名字。

**Keycloak**：issuer 是 `https://<host>/realms/<realm>`。给 SPA client 加一个 Audience mapper，把 `archive-rag-api` 写进 access token 的 `aud`（默认只有 `account`）；access token 的 `azp` 就是 SPA client id。realm 角色在 `realm_access.roles`，设 `API_AUTH_OIDC_ROLES_CLAIM=realm_access.roles`；组用 Group Membership mapper（关掉 full path）输出到 `groups`。`workspaces` / `workspace_roles` 用 User Attribute mapper（多值或 JSON 类型）。

**Auth0**：issuer 是 `https://<tenant>.auth0.com/`（带末尾斜杠）。在 APIs 里建一个 API，identifier 即 `API_AUTH_OIDC_AUDIENCE`；前端在 authorize 请求里带 `audience` 参数（`/auth/config` 返回 audience 时 SPA 会自动带上），否则 Auth0 会签发不透明 token。用 Post-Login Action 写入 `roles`、`workspaces`、`workspace_roles` 等不带命名空间的自定义 claim。access token 里有 `azp`。

**Azure AD / Entra ID**：issuer 是 `https://login.microsoftonline.com/<tenant-id>/v2.0`。为 API 注册一个应用，manifest 里设 `accessTokenAcceptedVersion: 2`（v1 token 用 `appid` 而不是 `azp`，会被拒绝），`aud` 就是这个 API 应用的 client id（GUID），把它填进 `API_AUTH_OIDC_AUDIENCE`；SPA 申请 `api://<api-app-id>/<scope>` scope（写进 `API_AUTH_OIDC_SCOPES`）。App roles 在 `roles` claim；组 claim 是对象 ID，`API_AUTH_OIDC_GROUP_ROLE_MAP` 的键要用 GUID。`workspaces` / `workspace_roles` 这类自定义 claim 需要 claims mapping policy 或目录扩展属性，做不到时可以只用全局 app roles 加 `RBAC_DEFAULT_ROLE`。

### RBAC 在部署里的位置

`RBAC_MODE=enforce` 时检查在 `requireApiAuth` 之后、路由之前。拆分部署里由 api edge 在转发前检查，agent 层不挂 RBAC，只信任 edge 签名的内部身份，所以 agent 层的端口不能暴露到公网。内部身份只带当前 workspace 的 `workspaceRoles`，其他 workspace 的授权不转发。

### OIDC 和 RBAC 的限制

- 浏览器端不校验 ID token 签名（public client），API 只认 access token。
- refresh token（如有）放在 sessionStorage，XSS 可读。
- workspace id 的权限匹配不区分大小写。token 列了允许的 workspace、又没有固定的 `workspace_id` 时，数据库租户统一用列表里的小写形式，请求头写成 `ACME` 也落在 `acme`；token 既没列也没固定 workspace 时按请求头原样使用，此时只差大小写的两个 workspace 是两个租户，按 workspace 授予的角色只在小写形式完全一致的那个里生效。仍建议 workspace id 统一用小写。
- 没有 `WWW-Authenticate` 头，健康报告也不含 JWKS 状态。
- `RBAC_MODE=enforce` 时不在路由表里的路径返回 403 而不是 404。

## 读副本（可选）

检索可以交给 PostgreSQL 的流复制热备。默认关闭；不设 `POSTGRES_READ_REPLICA_URLS` 时一切照旧。变量和一致性设计见 [configuration.md](configuration.md#读副本)。

### 副本的前提

- 副本是同一个数据库的流复制热备（`hot_standby=on`），由你自己用 PostgreSQL 的流复制搭好；仓库的 compose 文件里没有副本服务。
- 只有带访问范围的请求会分流（开启鉴权，或请求带 `x-user-id` / `x-workspace-id`），并且要保持 `POSTGRES_ROW_LEVEL_SECURITY=enforce`（默认）。没有访问范围的请求或关闭行级安全时，语句都在主库执行，配了副本也不会有任何分流，`/health` 也不会提示这一点。
- 只分流 pgvector 的检索语句（稠密和稀疏）。写入、迁移、文档列表、文件下载、运行和任务的读接口都留在主库。

### 打开

```bash
POSTGRES_READ_REPLICA_URLS=postgresql://app:<密码>@replica-1:5432/agentai,postgresql://app:<密码>@replica-2:5432/agentai
POSTGRES_READ_REPLICA_MAX_LAG_MS=2000
```

- 设置在做检索的进程上：单体，或拆分部署的检索层（agent 层没设 `RETRIEVAL_SERVICE_URL` 时也在本地检索）。拆分部署下检索层会从主库重读请求里的每个 docId，作为一致性的锚点。
- 检查：在本进程检索时（例如单体），`curl -s http://localhost:5001/health` 里的 `checks.readReplicas` 列出每个副本的状态、延迟、熔断和被排除的原因；拆分部署的检索层的 `/health` 没有这一项。副本落后、宕机或熔断时只报 `warning`，`/ready` 仍是 200，读取交给其他可用副本或主库；只有配置写错才报 `error`。
- 指标：`archive_rag_postgres_reads_total{target}`、`archive_rag_postgres_replica_fallbacks_total{reason}`、`archive_rag_postgres_replica_lag_seconds{replica}`（需要 `METRICS_ENABLED=true`）。

### 在本机试

```bash
cd server
bash scripts/run-pgvector-replica-integration.sh
```

脚本用 Postgres.app 的 `initdb` 和 `pg_basebackup -R` 在 `$TMPDIR` 下起一个一次性主库（`wal_level=replica`）和一个流复制备库，端口由系统分配（不会用 5432 或 5434），跑 `test/postgres-replica.integration.test.mjs`，退出时停库并删除目录。可选 `KEEP_CLUSTER=1`（保留两个库）、`PG_BIN_DIR`、`PGVTEST_DB`。测试用 `pg_wal_replay_pause` 暂停副本重放，然后在一个实例上上传、替换、删除文档，在两个实例上 `/chat`，确认回答里没有缺失、过时或已删除的内容，回退都被计数，恢复重放后读取回到副本。

压测时加副本：`bash scripts/run-load-test-pgvector.sh --read-replica --tenant [其他参数]`，报告里多出路由计数和主备两个节点各自的语句数。

### 读副本的限制

- 只在一台机器上测过：主库和副本在同一台主机上，副本延迟和网络距离都和真实部署不同。
- 副本上的语句除了连接超时，应用只给它们设 `POSTGRES_STATEMENT_TIMEOUT_MS` 的语句超时（默认 0，不设），也不受请求截止时间限制。
- `vector:reindex --apply` 期间，落后的副本可能对重新向量化的文档返回空的稠密结果，直到追上（受延迟上限约束）。
- 不检查副本是否真的跟随这个主库。

## 截止时间和取消（可选）

```bash
AGENT_REQUEST_TIMEOUT_MS=120000     # 一个 Agent 请求最多 120 秒，到点时运行以 deadline_exceeded 结束，返回 504
AGENT_CANCEL_ON_DISCONNECT=on       # 客户端断开时取消运行（运行记为 canceled）
```

- 不设时，提问（`/chat`、`/chat/stream`）最多 5 分钟，批准、重试等动作不限；设了就对两者都生效，`0` 表示都不限。拆分部署的 agent 层总是带着入口的 `AGENT_SERVICE_TIMEOUT_MS`，不再加 5 分钟的默认值。
- 断开时取消默认关，但请求体带 `cancelOnDisconnect: true` 的提问自己要求取消；工作台的提问都带着它。
- 到点后，进行中的模型和检索调用被中止，运行在下一个安全点（阶段、步骤、图节点开始前，finalize 前）停下。已经开始的写工作区的 Capability 会跑完，不会被打断。
- 客户端看到的：超时 504 `AGENT_DEADLINE_EXCEEDED`；依赖故障 503/504 `AGENT_DEPENDENCY_*` 带 `Retry-After`；`/chat/stream` 以 `error` 和 `done` 结束。细节和已知边界见 [configuration.md](configuration.md#截止时间取消和依赖故障)。
- 依赖故障返回 503 是默认行为，不需要开关：以前模型或检索不可用时 `/chat` 返回 200 并请用户批准 Web 搜索。

## 指标与告警（可选）

### 打开指标

```bash
METRICS_ENABLED=true
METRICS_PORT=9464          # 默认值；同一台机器上的多个进程要各用一个端口，或设 0 由系统分配
METRICS_HOST=127.0.0.1     # 默认值；Prometheus 在别的容器或主机上时设 0.0.0.0
METRICS_TOKEN=<随机字符串>  # 绑定 0.0.0.0 时一定要设
```

- 每个进程在单独的端口上提供 `/metrics`，应用端口不提供。启动日志有一行 `[metrics] serving /metrics on http://HOST:PORT`。
- 检查：`curl -s -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:9464/metrics | head`。
- 变量和指标族见 [configuration.md](configuration.md#prometheus-指标)。

### 接 Prometheus

`deploy/prometheus/` 有三个文件：

| 文件 | 内容 |
| --- | --- |
| `prometheus.example.yml` | 抓取配置示例：job `archive-rag`，每个目标都要带 `role` 标签（`all`、`api`、`agent`、`retrieval` 或 `model-gateway`），token 从 `credentials_file` 读。 |
| `recording-rules.yml` | `/chat` 的可用性 SLI 和延迟 SLI，各 5m、30m、1h、6h 四个窗口。只算公网入口（`role=~"all\|api"`）。 |
| `alert-rules.yml` | SLO 燃烧率告警和运维告警，每条都有 severity、summary、description 和 runbook。 |

```bash
cp deploy/prometheus/*.yml /etc/prometheus/       # 按自己的目标改 prometheus.example.yml
echo -n "$METRICS_TOKEN" > /etc/prometheus/archive-rag-metrics-token
prometheus --config.file=/etc/prometheus/prometheus.example.yml
```

- 规则里的指标序列不带 `role`、`instance`、`job`，全部由抓取配置加；漏了 `role` 标签，SLI 选不到任何序列。
- 拆分部署时 `/chat` 在入口和 agent 层各记一次，规则只取入口。
- Docker 部署：`docker-compose.yml` 和 `compose.services.yml` 都没有设置 `METRICS_*`，也没有 Prometheus 服务；要在容器里抓取，给每个服务加 `METRICS_ENABLED=true`、`METRICS_HOST=0.0.0.0`、`METRICS_TOKEN`，并把 Prometheus 放进同一个 compose 网络（示例里的目标名 `app:9464`、`api:9464` 等就是按这个写的）。仓库里没有现成的 compose 配置。
- 告警怎么处理见 [operations.md](operations.md)。

### 指标和规则的限制

- 规则没有用 promtool 检查过，也没有在真实的 Prometheus 里加载和求值过；只经过 `test/metrics-rules.test.mjs` 里的 YAML 子集解析和"每个指标、标签都存在"的检查。
- 99.5% 可用性和 95% 在 20 秒内这两个目标是建议值，没有实测依据。
- 没有 Alertmanager 的路由和通知配置。
- 不设 `METRICS_TOKEN` 的回环监听不检查 Host 头；暴露内容里按设计没有租户数据。
- 事件循环 p99 在每次抓取时重置，两个 Prometheus 同时抓时各看到一半的窗口。

## CI 里的真实模型评测

`.github/workflows/real-model-eval.yml`：每周一定时跑，也可以手动触发，手动时可以指定对话模型，以及 QASPER 答题的题数。

- 在 GitHub 的 CPU 机器上装 Ollama，拉取 `nomic-embed-text` 和对话模型（默认 `qwen2.5:7b`）。模型有缓存，不需要任何 API key。装好后在日志里记下这台 runner 的 CPU 型号、逻辑 CPU 数、每颗 CPU 的物理核数、是否支持 AVX-512，以及 Ollama 版本。温度 0 的答案在两次 CI 运行之间不一样（见下），换了硬件的嫌疑最大。
- 五步评测：
  1. `verify:quality`：18 项端到端检查，任何一项阻断失败，整个 job 就失败；
  2. QASPER dev 抽样 200 题，测证据能否进入问答候选；召回低于 0.6 就失败（设定下限时实测为 0.655）；
  3. 答题之前检查 Ollama 认不认输出上限：`npm run probe:output-limit` 发一个上限 8 token 的请求，回复必须在 8 个 token 内因长度停下，否则 job 在这一步失败。条件和答题那步相同，题数为 0 时一起跳过。答题那步的上限只有在 Ollama 认 `max_tokens` 时才管用。本机 0.34.4 认 `max_tokens`、不认 `max_completion_tokens`；CI 固定的版本从此在每次答题的运行里都查一遍。不认的话，这一步要等探测的回复自己写完才失败（本机用 `max_completion_tokens` 时写了 723 个 token；CPU 上估计一两分钟，没测过），最多等一个请求超时。没有这一步，答题时遇到停不下来的回复，要等满一次请求超时；一次调用用满 60 秒后不再重发。检查通过后卸载对话模型（`ollama stop`），让答题和加这一步之前一样，从新加载的模型开始。否则在快的 runner 上，答题第一次调模型时还在 Ollama 默认 5 分钟的 keep-alive 之内，会接着用检查加载的模型进程和它的提示缓存；
  4. QASPER dev 答题，默认 40 题，只出报告，不设门槛。CPU 上 7B 模型大约一分钟答一题。2026-11-10 起这一步按答案侧评测口径跑：`RAG_ANSWER_TEMPERATURE=0`、`RAG_ANSWER_MAX_TOKENS=1024`，只设在这一步和下一步上，前面的步骤仍用端点默认（见 evaluation.md“答案温度 0 重测：带输出上限”）。没有上限时，温度 0 下曾有一道题生成到每次重试都超时。温度 0 在本机（Ollama 0.34.4）的两次运行里答案逐字相同；2026-11-10 的两次 CI 运行（0.40.3，只用 CPU）没有做到（见下）。所以这一步的指标有小的变化，不能当成效果；
  5. 让 Agent 答同一份抽样的前 10 题（`--surface agent --cases 10`），设置和上一步相同，题数为 0 时一起跳过。只出报告，不设门槛：这一步失败，或者跑满它自己的 90 分钟上限，都不改变 job 的结果。另设 `AGENT_RUN_MAX_DURATION_MS=0`：默认的 5 分钟总时长在 CPU 上可能几次模型调用就用完，之后不再调工具，结果就取决于机器快慢。2026-12-22 加的，加的时候没有在 CI 上跑过，耗时没测。
- 报告作为 `real-model-eval` artifact 上传；前面的步骤失败也会上传。
- 首次运行（2026-09-26）约 63 分钟通过：`verify:quality` 18/18，召回 0.655，和本机结果一致。
- 答题第一次按新口径跑（2026-11-10，手动运行 42909240063，27 分钟）：全部通过。`verify:quality` 18/18，召回 0.775，和前一天（2026-11-09）的每周定时运行逐项相同；答案报告记的是温度 0、上限 1024（`max_tokens`），截断 0。没有一个答案碰到上限，所以那次看不出 Ollama 0.40.3 认不认 `max_tokens`，于是加了第 3 步。
- 加上第 3 步后的第一次运行（2026-11-10，手动运行 42922531176，62 分钟），全部通过：
  - 第 3 步 12 秒通过（含加载模型）：0.40.3 写 8 个 token 后因长度停下，认 `max_tokens`。
  - `verify:quality` 18/18，召回 0.775，和前两次逐项相同。
  - 答题的设置和截断（0/0）同上。作答的还是同一组 15 题，但其中至少 9 题的答案和上一次不同：官方 F1 0.296 对 0.297，引用到标注证据的答案 7/15 对 5/15。
  - 原因还没定，有两种可能：
    - 更可能是换了硬件：这台 runner 慢了一倍多。证据召回那步入库 141 篇，用了 1486 秒对 685 秒；答题那步入库 35 篇，约 334 秒对 144 秒。
    - 第 3 步的检查请求不太可能是原因：它到第一个答题请求至少隔了 5 分 35 秒（第 1 题被门控拒答，不调模型），超过 Ollama 默认 5 分钟的 keep-alive，workflow 和应用都没改这个值。所以对话模型和其中的提示缓存多半已经卸载、重新加载，和第一次运行一样。但 Ollama 日志没留下，没法确认。
  - 从下一次运行起，日志里有 CPU 记录可以对照；检查之后也会卸载对话模型，第二种可能就排除了。

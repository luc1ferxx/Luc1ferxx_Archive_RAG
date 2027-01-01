import { translateCode } from "./components/workbenchFormatters";

// The agent's own sentences (what a step did, why it failed, what it asks
// before it goes on) are written once, in English, into the run record. This
// is their Chinese for the page. A sentence without an entry stays as it is;
// serverText.test.js reads the server's reference runs and names each one that
// has none.
//
// {text} is translated in turn, {label} and {labels} are step or Skill names,
// {gaps} are gap types, {field} is a contract clause, any other {name} is
// copied. "(s)" is optional, {sources} are source labels or nothing.
export const SENTENCES = [
  // The plan.
  ["Use selected documents and synthesize a grounded answer.", "根据所选文档回答，并核对依据。"],
  ["Search arXiv for the requested topic and ingest matching PDFs.", "在 arXiv 搜索这个主题，并导入匹配的 PDF。"],
  ["Execute a scoped workspace action through the capability registry.", "执行一项工作区操作。"],
  ["Compare selected documents, then review the comparison for cited risks and gaps.", "先对比所选文档，再根据对比审查风险和缺口。"],
  ["Summarize selected contract documents, then review them for cited risks and gaps.", "先概括所选合同，再审查风险和缺口。"],
  ["Extract a cited timeline, then compare selected documents for project changes.", "先提取时间线，再对比所选文档中的项目变更。"],
  ["Extract a cited chronological timeline from selected documents.", "从所选文档中提取带引用的时间线。"],
  ["Compare selected documents for cited common ground, differences, conflicts, and missing terms.", "对比所选文档的共同点、差异、冲突和缺失条款。"],
  ["Review selected documents for cited risks, gaps, conflicts, and exceptions.", "审查所选文档中的风险、缺口、冲突和例外。"],
  ["Summarize selected contract documents with cited key terms and obligations.", "概括所选合同的关键条款和义务。"],
  ["Create a structured research brief from selected documents.", "根据所选文档写一份研究简报。"],
  ["List the indexed workspace documents.", "列出工作区中已索引的文档。"],
  ["Search workspace document profiles for likely matching files.", "在工作区的文档概况中查找可能匹配的文件。"],
  ["Search the web because no document context is selected.", "没有选择文档，因此搜索网页。"],
  ["Use selected documents first, then web search for current context.", "先查所选文档，再用网页搜索补充最新信息。"],
  ["Verify each requested contract clause before risk review or a conditional approval.", "先逐条核实所问的合同条款，再审查风险或提交待批准的操作。"],
  ["Search {count} selected document(s).", "检索 {count} 个所选文档。"],
  ["Check citation count and document coverage before synthesis.", "写出回答前，检查引用数量和文档覆盖。"],
  ["Compose the final response from verified tool results.", "用核对过的结果写出最终回答。"],
  ["Execute {action} through the capability registry.", "执行 {action}。"],
  ["Use web context only after document evidence is checked.", "核对过文档依据之后，才使用网页内容。"],
  ["Use indexed document metadata without running document RAG.", "只用已索引的文档信息，不检索正文。"],
  ["Break the request into deterministic document-grounded questions.", "把请求拆成几个可以在文档中查证的问题。"],
  ["Compare common ground, differences, conflicts, and missing terms across {count} selected document(s).", "对比 {count} 个所选文档的共同点、差异、冲突和缺失条款。"],
  ["Build a cited chronology from {count} selected document(s).", "从 {count} 个所选文档中整理带引用的时间线。"],
  ["Review risks, gaps, and exceptions across {count} selected document(s).", "审查 {count} 个所选文档中的风险、缺口和例外。"],
  ["Summarize key contract terms across {count} selected document(s).", "概括 {count} 个所选文档的关键合同条款。"],
  ["Chained {count} skill(s): {labels}.", "依次运行 {count} 项技能：{labels}。"],

  // The searches a question is turned into.
  ["Planned {count} {intent} retrieval quer(y|ies) with {profile} topK profile.", "计划了 {count} 次检索。"],
  ["Planned {count} document-grounded research question(s).", "计划了 {count} 个研究问题。"],
  ["Find exact cited evidence for: {question}", "查找可直接引用的原文：{question}"],
  ["Compare differences, similarities, conflicts, and exceptions across selected documents for: {question}", "对比所选文档的异同、冲突和例外：{question}"],
  ["Find per-document cited evidence for each side of: {question}", "为每个文档分别查找依据：{question}"],
  ["Find dates, deadlines, effective periods, milestones, and event ordering for: {question}", "查找日期、期限、有效期、节点和先后顺序：{question}"],
  ["Find missing, unspecified, or uncertain dates related to: {question}", "查找缺失、未写明或不确定的日期：{question}"],
  ["Find key findings, obligations, risks, gaps, exceptions, and uncertainties for: {question}", "查找主要发现、义务、风险、缺口、例外和不确定之处：{question}"],
  ["Find source excerpts that support or qualify the analysis for: {question}", "查找支持或限定分析的原文：{question}"],
  ["Find source excerpts that directly support the final answer for: {question}", "查找直接支持最终回答的原文：{question}"],
  ["What are the most important facts, terms, and obligations related to {question}? Focus on these documents: {files}.", "与“{question}”有关的最重要的事实、条款和义务是什么？重点看：{files}。"],
  ["Which document evidence supports or qualifies the main findings about {question}? Focus on these documents: {files}.", "哪些文档内容支持或限定了关于“{question}”的主要结论？重点看：{files}。"],
  ["What conflicts, gaps, risks, or uncertainties should be called out about {question}? Focus on these documents: {files}.", "关于“{question}”，需要指出哪些冲突、缺口、风险或不确定之处？重点看：{files}。"],

  // What the steps found.
  ["Document RAG returned {count} citation(s).", "文档检索找到 {count} 条引用。"],
  ["Document RAG ran but reported insufficient evidence.", "文档检索没有找到足够的依据。"],
  ["Focused follow-up returned {count} citation(s).", "补充检索找到 {count} 条引用。"],
  ["Found {count} indexed document(s).", "共有 {count} 个已索引的文档。"],
  ["No indexed documents found.", "没有已索引的文档。"],
  ["Verified {verified} of {count} requested clause values.", "所问的 {count} 项条款值中，核实了 {verified} 项。"],
  ["The focused lookup found the missing {field} evidence.", "补查找到了缺失的依据（{field}）。"],
  ["{missing} of {count} requested {field} values are still missing after the focused lookup.", "补查之后，{count} 项中仍缺 {missing} 项（{field}）。"],
  ["No document call was left to look for {field} again.", "检索次数已用完，没有再次查找（{field}）。"],
  ["Wrote a summary from {count} source(s).", "根据 {count} 处来源写出了摘要。"],
  ["The selected documents did not support a summary.", "所选文档的内容不足以写出摘要。"],
  ["Evidence check passed with {count} citation(s) across {documents} cited document(s).", "依据检查通过：{count} 条引用，来自 {documents} 个文档。"],
  ["Evidence check needs attention: {text}", "依据检查发现问题：{text}"],
  ["Document RAG explicitly reported insufficient evidence.", "文档检索表示依据不足。"],
  ["Document answer is empty.", "文档回答为空。"],
  ["Document answer has no citations.", "文档回答没有引用。"],
  ["Document answer citations do not include checkable evidence text.", "文档回答的引用没有可核对的原文。"],
  ["Final answer is empty.", "最终回答为空。"],
  ["Final answer has no citations.", "最终回答没有引用。"],
  ["Final answer citations do not include checkable evidence text.", "最终回答的引用没有可核对的原文。"],
  ["Citations cover {cited} of {count} required documents.", "需要引用 {count} 个文档，只引用了 {cited} 个。"],
  ["{count} answer claim(s) lacks citation support.", "回答中有 {count} 句没有引用支持。"],
  ["{count} final answer claim(s) lacks citation support.", "最终回答中有 {count} 句没有引用支持。"],
  ["Answer claim lacks citation support.", "这一句没有引用支持。"],
  ["[Unverified claim {count}]", "[未核实的第 {count} 句]"],
  ["No evidence gaps require follow-up.", "没有需要补查的缺口。"],
  ["Identified {count} evidence gap(s) for follow-up: {gaps}.", "发现 {count} 处需要补查的缺口：{gaps}。"],
  ["Composed the final agent answer from completed tool results.", "根据各步骤的结果写出了最终回答。"],
  ["Final answer passed claim-level citation finalization with {count} supported claim(s).", "最终回答逐句核对通过，{count} 句有依据。"],
  ["Finalizer removed {count} unsupported claim(s) and returned an evidence-limited answer.", "去掉了 {count} 句没有依据的内容，只给出有限的回答。"],
  ["Finalizer removed {count} unsupported claim(s) from the final answer.", "从最终回答中去掉了 {count} 句没有依据的内容。"],
  ["Finalizer put the final answer together again from its supported claims.", "用有依据的句子重新组成了最终回答。"],
  ["Research brief findings passed claim-level citation finalization.", "研究简报的结论逐句核对通过。"],
  ["{label} completed with {count} citation(s).", "“{label}”已完成，{count} 条引用。"],
  ["{label} completed.", "“{label}”已完成。"],
  ["Research brief finalizer kept the structured brief and recorded unsupported finding gaps.", "研究简报保留了原有结构，并记下了没有依据的结论。"],
  ["Evidence passed with {count} usable source(s).", "依据检查通过：{count} 处可用来源。"],
  ["Evidence passed across {covered} of {count} selected documents.", "依据检查通过：{count} 份所选文档中，{covered} 份提供了依据。"],
  ["Evidence did not pass confidence checks.", "依据没有通过检查。"],
  ["Evidence did not pass comparison confidence checks.", "对比的依据没有通过检查。"],
  ["Goal completion checks passed.", "目标检查已通过。"],
  ["Goal completion checks are still running.", "目标检查仍在进行。"],
  ["Goal completion checks are waiting for user action.", "目标检查在等待你处理。"],
  ["Goal completion checks failed.", "目标检查没有通过。"],
  ["Goal completion is blocked by {count} check(s).", "目标被 {count} 项检查挡住。"],
  ["Task reached a terminal completed state", "任务已运行到完成"],
  ["All public plan steps completed", "计划的步骤全部完成"],
  ["No unresolved evidence gaps remain", "没有未解决的依据缺口"],
  ["Requested goal deliverables were created", "要求的交付物都已生成"],
  ["No pending approval or user action remains", "没有等待批准或处理的事项"],
  ["Research task phases completed when requested", "研究任务的各阶段已完成（如有要求）"],
  ["Workflow lifecycle contract is recorded when requested", "已记录工作流的约定（如有要求）"],
  ["No goal was provided.", "没有给出目标。"],
  ["Run the first agent step.", "运行第一步。"],
  ["Agent step completed.", "这一步已完成。"],
  ["Waiting for user input.", "等待你补充信息。"],
  ["Waiting for user input before continuing.", "等待你补充信息后继续。"],
  ["Waiting for the agent to finish the goal.", "等待智能体完成目标。"],
  ["Creating approved goal deliverables.", "正在生成批准的交付物。"],
  ["Delivery is paused until the required user action is resolved.", "等你处理之后才会继续交付。"],
  ["Final result is ready.", "最终结果已就绪。"],
  ["Goal failed before completion.", "目标没有完成就失败了。"],
  ["Agent task queued.", "任务已排队。"],
  ["Agent task queued after approval.", "批准后，任务已重新排队。"],
  ["Agent task queued with user clarification.", "收到补充说明，任务已重新排队。"],
  ["Agent task queued to create approved deliverables.", "任务已排队，准备生成批准的交付物。"],
  ["Agent task is creating approved deliverables.", "任务正在生成批准的交付物。"],
  ["Agent task is waiting for deliverable approval.", "任务在等待交付物的批准。"],
  ["Agent task is waiting for capability approval.", "任务在等待操作的批准。"],
  ["Agent task is waiting for clarification.", "任务在等待你的补充说明。"],
  ["Agent task completed.", "任务已完成。"],
  ["Agent task completed with deliverables.", "任务已完成，并生成了交付物。"],
  ["Agent task completed, but one or more deliverables failed.", "任务已完成，但有交付物没有生成。"],
  ["One or more goal deliverables failed.", "有交付物没有生成。"],
  ["Agent task completed {count} iteration(s).", "已运行 {count} 轮。"],
  ["Agent task reached the iteration limit.", "任务已达到轮数上限。"],
  ["Agent task failed.", "任务失败。"],

  // What it asks, and what became of an approval.
  ["Approve {label}?", "批准“{label}”吗？"],
  ["{label} requires approval before execution.", "“{label}”要等你批准后才执行。"],
  ["{label} was delegated to the approved capability call.", "“{label}”已批准，交给下一步执行。"],
  ["{label} was skipped because approval was denied.", "审批被拒绝，没有执行“{label}”。"],
  ["Capability call was skipped because approval was denied.", "审批被拒绝，没有执行该操作。"],
  ["Capability call completed.", "操作已完成。"],
  ["The agent could not verify the answer from the selected document evidence.", "所选文档的内容不足以核实这个回答。"],
  ["I could not verify the answer from the selected documents. Which specific section, term, date, or document should I focus on?", "无法根据所选文档核实回答。请告诉我应该看哪一节、哪个条款、哪个日期或哪份文档。"],
  ["I could not verify the answer from the selected documents.", "无法根据所选文档核实回答。"],
  ["I do not have enough citation-backed evidence to answer reliably.", "没有足够的引用依据，无法可靠地回答。"],
  ["I do not have enough citation-backed evidence to identify a concrete difference reliably.", "没有足够的引用依据，无法可靠地指出具体差异。"],
  ["I couldn't find enough grounded evidence in the uploaded documents to answer reliably.", "上传的文档里没有找到足够的依据，无法可靠地回答。"],
  ["I couldn't find enough grounded evidence that specifically addresses {names} in the uploaded documents.", "上传的文档里没有找到明确提到 {names} 的依据。"],
  ["I couldn't find enough grounded evidence in the selected documents to compare them.", "所选文档里没有找到足够的依据，无法对比。"],
  ["I couldn't find enough grounded evidence in the selected documents.", "所选文档里没有找到足够的依据。"],
  ["I couldn't find enough grounded evidence that specifically addresses {names} in the selected documents to compare them.", "所选文档里没有找到明确提到 {names} 的依据，无法对比。"],
  ["I couldn't find enough grounded evidence that specifically addresses {names} in the selected documents.", "所选文档里没有找到明确提到 {names} 的依据。"],
  ["I only found strong evidence in {found} of the {count} selected documents, so the comparison would be unreliable.", "{count} 份所选文档中只有 {found} 份有足够的依据，对比不可靠。"],
  ["I only found strong evidence in {found} of the {count} selected documents.", "{count} 份所选文档中只有 {found} 份有足够的依据。"],
  ["I only found strong evidence that specifically addresses {names} in {found} of the {count} selected documents, so the comparison would be unreliable.", "{count} 份所选文档中只有 {found} 份明确提到 {names}，对比不可靠。"],
  ["I only found strong evidence that specifically addresses {names} in {found} of the {count} selected documents.", "{count} 份所选文档中只有 {found} 份明确提到 {names}。"],
  ["Comparing {required} documents requires at least one source per document. The source limit is {count}. Please select at most {limit} documents or compare them in smaller groups.", "对比 {required} 份文档时，每份至少要有一处来源，来源上限是 {count}。请最多选择 {limit} 份，或分几组对比。"],
  ["Comparing documents requires a source limit of at least 2. Please raise the comparison source limit.", "对比文档要求来源上限至少是 2，请调高对比的来源上限。"],
  ["The retrieved excerpts of these documents are not all the same, but the ones that differ exceed the comparison source limit. Select fewer documents or ask about one item.", "这些文档检索到的段落并不完全相同，但有差异的段落超过了对比的来源上限。请少选几份文档，或只问其中一项。"],
  ["The answer model reached its output limit before it wrote an answer.", "模型还没写出回答就达到了输出上限。"],
  ["I couldn't synthesize an answer from the retrieved document evidence.", "没能根据检索到的内容写出回答。"],
  ["The comparison request needs at least two selected documents.", "对比至少需要选择两份文档。"],
  ["Which two or more documents should I compare? Select the documents, then send the comparison request again.", "要对比哪几份文档？请先选择文档，再重新发送。"],
  ["The request needs selected document context before the agent can answer.", "这个请求需要先选择文档。"],
  ["Which document should I use for this request? Select at least one document, then send the request again.", "要使用哪份文档？请至少选择一份，再重新发送。"],
  ["Web search not used.", "没有使用网页搜索。"],
  ["Web search not used: document evidence was sufficient.", "没有使用网页搜索：文档依据已经足够。"],
  ["Web search not used: agent budget exhausted.", "没有使用网页搜索：本次运行的预算已用完。"],
  ["Web search not used for this direct agent skill.", "这项技能不使用网页搜索。"],
  ["Web search not used: {step} retry completed.", "没有使用网页搜索：这次只重试了一个步骤。"],

  // Failures.
  ["Skipped {label}: {text}", "跳过了“{label}”：{text}"],
  ["Document RAG failed: {text}", "文档检索失败：{text}"],
  ["Document RAG failed.", "文档检索失败。"],
  ["Focused follow-up failed: {text}", "补充检索失败：{text}"],
  ["Capability call failed: {text}", "操作失败：{text}"],
  ["Web search failed: {text}", "网页搜索失败：{text}"],
  ["arXiv import failed: {text}", "arXiv 导入失败：{text}"],
  ["Workspace action failed: {text}", "工作区操作失败：{text}"],
  ["Document discovery failed: {text}", "文档查找失败：{text}"],
  ["Research brief failed: {text}", "研究简报失败：{text}"],
  ["RAG unavailable: {text}", "文档回答不可用：{text}"],
  ["Web search unavailable: {text}", "网页搜索不可用：{text}"],
  ["arXiv import unavailable: {text}", "arXiv 导入不可用：{text}"],
  ["Workspace action unavailable: {text}", "工作区操作不可用：{text}"],
  ["Workspace inventory unavailable: {text}", "文档清单不可用：{text}"],
  ["Document discovery unavailable: {text}", "文档查找不可用：{text}"],
  ["{label} failed: {text}", "“{label}”失败：{text}"],
  ["{label} failed.", "“{label}”失败。"],
  ["Retry queued for {label}.", "已安排重试“{label}”。"],
  ["Web search is not configured: SERPAPI_KEY is not set.", "没有启用网页搜索：没有设置 SERPAPI_KEY。"],
  ["Error performing web search: SerpAPI answered with an error.", "网页搜索出错：SerpAPI 返回了错误。"],
  ["Error performing web search: the request to SerpAPI failed.", "网页搜索出错：没能连上 SerpAPI。"],
  ["{budget} budget exhausted ({used}/{limit}).", "次数或用量已达上限（{used}/{limit}）。"],
  ["Capability execution failed.", "操作执行失败。"],
  ["Unable to run custom skill.", "技能没有运行成功。"],
  ["Unable to answer from the document.", "没能根据文档回答。"],
  ["Unable to answer from web search.", "没能通过网页搜索回答。"],
  ["Unable to run follow-up document evidence lookup.", "补充检索没有运行成功。"],
  ["Unable to generate research brief.", "没能生成研究简报。"],
  ["Unable to import arXiv papers.", "没能导入 arXiv 论文。"],
  ["Unable to list indexed documents.", "没能列出已索引的文档。"],
  ["Failed to answer the question.", "没能回答这个问题。"],
  ["Failed to update agent run.", "没能更新这次运行。"],
  ["Failed to retry agent run step.", "没能重试这个步骤。"],
  ["The request deadline passed before the answer was complete.", "超过了时间上限，回答没有写完。"],
  ["The client disconnected before the answer was complete.", "回答写完之前已停止或断开。"],
  ["A service this answer depends on is unavailable ({code}). Try again shortly.", "回答所依赖的服务暂时不可用（{code}），请稍后再试。"],
  ["A service this answer depends on is unavailable. Try again shortly.", "回答所依赖的服务暂时不可用，请稍后再试。"],
  ["A service this answer depends on is not answering in time ({code}). Try again shortly.", "回答所依赖的服务没有及时响应（{code}），请稍后再试。"],
  ["A service this answer depends on is not answering in time. Try again shortly.", "回答所依赖的服务没有及时响应，请稍后再试。"],
  ["Agent run is not waiting for user input.", "这次运行已不再等待你的决定。"],
  ["Agent run not found.", "找不到这次运行。"],
  ["Pending approval gate not found.", "找不到待批准的操作。"],
  ["Approval gate not found.", "找不到待批准的操作。"],
  ["Approval action does not match the current approval object.", "待批准的内容已经变化，请重新核对。"],
  ["Approval execution snapshot is missing; request approval again.", "批准的内容没有保存下来，请重新提出请求。"],
  ["Unsafe agent run retry requires explicit confirmation.", "重试可能重复执行操作，需要明确确认。"],
  ["The provided URL is invalid.", "这个网址无效。"],
  ["A valid http or https URL is required.", "需要一个 http 或 https 网址。"],
  ["Only http and https URLs can be imported.", "只能导入 http 或 https 网址。"],
  ["URLs with embedded credentials are not allowed.", "网址中不能带用户名或密码。"],
  ["Local and private network hosts cannot be imported from.", "不能从本机或内网地址导入。"],
  ["Private, loopback, and reserved IP addresses cannot be imported from.", "不能从本机、内网或保留地址导入。"],
  ["The URL leads to a private, loopback, or reserved IP address.", "这个网址指向本机、内网或保留地址，不能导入。"],
  ["The host \"{host}\" was not found.", "找不到网站 {host}。"],
  ["The address answered with HTTP {status}.", "网址返回了错误（HTTP {status}）。"],
  ["The address redirects more than {count} times.", "网址跳转超过 {count} 次。"],
  ["The address could not be reached ({code}).", "无法连接这个网址（{code}）。"],
  ["The download took longer than {count} seconds.", "下载超过了 {count} 秒。"],
  ["The file is larger than the {count} MB an import may have.", "文件超过了导入上限 {count} MB。"],
  ["The address sends the file compressed in a way that cannot be read (\"{encoding}\").", "网址用了无法解压的压缩方式（{encoding}）。"],
  ["The page has more text than one document may hold.", "网页的文字太多，一份文档放不下。"],
  ["The address returned an empty file.", "网址返回的是空文件。"],
  ["The address returned \"{type}\". Supported are PDF, Office files (.docx, .pptx, .xlsx), web pages, Markdown and plain text.", "网址返回的是“{type}”。支持 PDF、Office 文件（.docx、.pptx、.xlsx）、网页、Markdown 和纯文本。"],
  ["The page holds no text to import. A page that builds its text in the browser cannot be read.", "网页里没有可导入的文字。靠浏览器脚本生成内容的网页读不到。"],
  ["External import service is not configured.", "没有启用链接导入。"],
  ["No extractable text was found in the uploaded PDF.", "这个 PDF 里没有可提取的文字。"],
  ["No extractable text was found in the uploaded document.", "这份文档里没有可提取的文字。"],
  ["The uploaded file is not a valid PDF.", "这个文件不是有效的 PDF。"],
  ["The uploaded file is not a supported document (PDF, Word .docx, PowerPoint .pptx or Excel .xlsx).", "不支持这种文件。支持 PDF、Word .docx、PowerPoint .pptx 和 Excel .xlsx。"],
  ["Legacy or password-protected Office files are not supported; save the file as .docx, .pptx or .xlsx without a password.", "不支持旧版或带密码的 Office 文件，请另存为不带密码的 .docx、.pptx 或 .xlsx。"],
  ["Only Word .docx, PowerPoint .pptx and Excel .xlsx documents are supported: macro-enabled files, templates, slide shows and other Office file types are not; save the file as a .docx, .pptx or .xlsx document.", "只支持 Word .docx、PowerPoint .pptx 和 Excel .xlsx，不支持带宏的文件、模板、放映文件等。请另存为 .docx、.pptx 或 .xlsx。"],
  ["{format} documents are not accepted by this server (RAG_DOCUMENT_FORMATS).", "这个服务器不接收 {format} 文档（RAG_DOCUMENT_FORMATS）。"],
  ["The document is too large to read: {reason}.", "文档太大，无法读取：{reason}。"],
  ["The document cannot be read: {reason}.", "文档无法读取：{reason}。"],
  ["The workbook is too large to read: its visible sheets hold more than {count} non-empty cells (RAG_XLSX_MAX_CELLS); split it into smaller workbooks.", "工作簿太大，无法读取：可见工作表的非空单元格超过 {count} 个（RAG_XLSX_MAX_CELLS），请拆成几个小的工作簿。"],
  ["This upload would take the workspace over its document storage quota. Delete documents to make room.", "工作区的文档存储空间不够了，请先删除一些文档。"],
  ["The workspace already holds as many documents as its quota allows. Delete documents to make room.", "工作区的文档数量已到上限，请先删除一些文档。"],
];

// Titles of planned actions and of searches: only where one is the whole text.
const TITLES = new Map([
  ["Classify request", "判断请求类型"],
  ["Run document RAG", "检索文档"],
  ["Verify evidence", "核对依据"],
  ["Synthesize answer", "写出回答"],
  ["Import arXiv papers", "导入 arXiv 论文"],
  ["Run workspace action", "执行工作区操作"],
  ["Use web fallback", "改用网页搜索"],
  ["Inspect workspace metadata", "查看工作区的文档信息"],
  ["Run research questions", "逐个研究问题"],
  ["Compare documents", "对比文档"],
  ["Compare contract clauses", "对比合同条款"],
  ["Extract timeline", "提取时间线"],
  ["Review risks", "审查风险"],
  ["Summarize contract", "概括合同"],
  ["Original request", "原始请求"],
  ["Overview", "概览"],
  ["Request", "请求"],
  ["Exact citation evidence", "可直接引用的原文"],
  ["Cross-document differences", "文档之间的差异"],
  ["Per-document evidence", "每个文档各自的依据"],
  ["Dates and milestones", "日期和节点"],
  ["Chronology gaps", "时间线缺口"],
  ["Key findings", "主要发现"],
  ["Supporting evidence", "支持的依据"],
  ["Follow-up evidence repair", "补查依据"],
  ["Follow-up source support", "补查来源原文"],
]);

// The lines the server writes into a research brief, and only there.
export const BRIEF_LINES = [
  ["Executive Summary", "概要"],
  ["Key Findings", "主要发现"],
  ["Evidence By Document", "各文档的依据"],
  ["Conflicts Or Gaps", "冲突或缺口"],
  ["Recommended Next Questions", "建议继续问的问题"],
  ["The research brief ran {count} document-grounded lookup(s) for: {question}", "为“{question}”在文档中查证了 {count} 个问题。"],
  ["The research brief could not complete document-grounded lookups for: {question}", "没能在文档中查证“{question}”。"],
  ["The research brief was finalized to citation-backed findings.", "研究简报只保留了有引用依据的结论。"],
  ["1. No completed findings were returned.", "1. 没有得到结论。"],
  ["No document citations were returned by the research lookups.", "没有找到文档引用。"],
  ["- {file}: {count} citation(s) on page(s) {pages}.", "- {file}：{count} 条引用，第 {pages} 页。"],
  ["- {file}: {count} citation(s) on slide(s) {pages}.", "- {file}：{count} 条引用，第 {pages} 张幻灯片。"],
  ["- {file}: {count} citation(s) on sheet(s) {pages}.", "- {file}：{count} 条引用，工作表 {pages}。"],
  ["- {file}: {count} citation(s) in section(s) {pages}.", "- {file}：{count} 条引用，第 {pages} 节。"],
  ["- {file}: {count} citation(s).", "- {file}：{count} 条引用。"],
  ["- No explicit tool failures or abstentions were reported. Review citations for source-level nuance.", "- 没有失败或拒答的步骤。细节请看引用原文。"],
  ["- {text}: evidence was insufficient.", "- {text} 依据不足。"],
  ["- {text}", "- {text}"],
  ["{number}. {text}", "{number}. {text}"],
];

// The comparison the server writes itself when the documents say the same.
export const SAME_TEXT_LINES = [
  ["Summary:", "概要："],
  ["- No evidence-backed material differences were found across the selected documents based on the retrieved evidence.{sources}", "- 根据检索到的内容，所选文档之间没有有依据的实质差异。{sources}"],
  ["- The retrieved evidence aligns on the key facts below.{sources}", "- 检索到的内容在下面这些要点上一致。{sources}"],
  ["Per document:", "各文档："],
  ["Agreements:", "共同点："],
  ["- The retrieved passages align on the queried topic across the selected documents.{sources}", "- 检索到的段落在所问的内容上一致。{sources}"],
  ["Differences:", "差异："],
  ["- No conflicting values or conditions were detected in the retrieved evidence.{sources}", "- 检索到的内容里没有互相冲突的数值或条件。{sources}"],
  ["Gaps or uncertainty:", "缺口或不确定之处："],
  ["- Some selected documents lacked strong evidence: {files}.", "- 部分所选文档缺少足够的依据：{files}。"],
];

const VALUE_PATTERNS = { count: "\\d+", sources: "(?: \\[Source \\d+\\])*" };

const compile = ([english, chinese]) => ({
  chinese,
  pattern: new RegExp(
    `^${english
      .replace(/[.?*+^$()[\]\\|]/g, "\\$&")
      .replace("quer\\(y\\|ies\\)", "quer(?:y|ies)")
      .replaceAll("\\(s\\)", "(?:s|\\(s\\))?")
      .replace(/\{(\w+)\}/g, (_, name) => `(?<${name}>${VALUE_PATTERNS[name] ?? ".+?"})`)}$`,
    "u"
  ),
});

const SENTENCE_PATTERNS = SENTENCES.map(compile);
const BRIEF_PATTERNS = [...BRIEF_LINES.map(compile), ...SENTENCE_PATTERNS];
const SAME_TEXT_PATTERNS = SAME_TEXT_LINES.map(compile);

// Headings and fixed lines are the server's only in a text that it began.
const getPatterns = (text) => {
  if (/^Executive Summary\n(?:The research brief |I do not have enough citation-backed evidence )/.test(text)) {
    return BRIEF_PATTERNS;
  }

  return text.startsWith("Summary:\n- No evidence-backed material differences were found ") ? SAME_TEXT_PATTERNS : SENTENCE_PATTERNS;
};

const translateNames = (value, separator, group, t) => {
  const names = value.split(separator).map((name) => translateCode(group, name, t));

  return names.includes(null) ? null : names;
};

// A value as the page writes it, or null when the sentence only looks like one
// of the server's: "The project completed." names no step.
const formatValue = (name, value, t) => {
  if (name === "text") return translateLine(value, t);
  if (name === "label") return translateCode("step", value, t);
  if (name === "labels") return translateNames(value, " -> ", "step", t)?.join(" → ") ?? null;
  if (name === "gaps") return translateNames(value, ", ", "gapType", t)?.join("、") ?? null;
  if (name === "field") return translateCode("field", value.replaceAll(" ", "_"), t) ?? value;
  return value;
};

const translateSentence = (sentence, t, patterns) => {
  for (const { chinese, pattern } of patterns) {
    const match = sentence.match(pattern);

    if (match) {
      const values = Object.fromEntries(
        Object.entries(match.groups ?? {}).map(([name, value]) => [name, formatValue(name, value, t)])
      );

      if (!Object.values(values).includes(null)) {
        return chinese.replace(/\{(\w+)\}/g, (_, name) => values[name]);
      }
    }
  }

  return null;
};

// One sentence, or several of them on one line (an evidence check's reasons).
// A line the page knows only in part stays as it is, and so does one with a
// source: "Self Check failed: low pressure [Source 1]." quotes a document.
function translateLine(line, t, patterns = SENTENCE_PATTERNS) {
  if (patterns === SENTENCE_PATTERNS && /\[Source \d/.test(line)) return line;

  const whole = translateSentence(line, t, patterns);
  if (whole !== null) return whole;

  const sentences = line.replace(/([.?]) (?=[A-Z\d])/g, "$1\n").split("\n");
  // A single one was looked up above; a second time would double the work with
  // every " failed: " in it.
  if (sentences.length === 1) return line;

  const translated = sentences.map((sentence) => translateSentence(sentence, t, SENTENCE_PATTERNS));

  return translated.includes(null) ? line : translated.join("");
}

const translations = new Map();

/** A text of the server on the Chinese page in Chinese; any other text as it is. */
export const translateServerText = (text, t) => {
  if (typeof text !== "string" || t("locale.code") !== "zh") return text;

  if (!translations.has(text)) {
    const patterns = getPatterns(text);

    translations.set(
      text,
      TITLES.get(text) ?? text.split("\n").map((line) => translateLine(line, t, patterns)).join("\n")
    );
  }

  return translations.get(text);
};

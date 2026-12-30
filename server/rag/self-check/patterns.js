export const CHECKABLE_CITATION_FIELDS = [
  "evidenceText",
  "excerpt",
  "text",
  "pageContent",
  "content",
];

export const SOURCE_LABEL_PATTERN = /\[(?:source|来源)\s*\d+\]/gi;
export const SOURCE_LABEL_CAPTURE_PATTERN = /\[(?:source|来源)\s*(\d+)\]/gi;
// One bracket naming several sources, as models commonly write them:
// [Source 1 Source 3], [Source 1, Source 3], [Sources 1, 3], [Source 1 and 3],
// [来源 1、来源 3]. Consecutive numbers need a separator or a source word between
// them, so [Source 12] is never read as sources 1 and 2.
export const GROUPED_SOURCE_LABEL_PATTERN =
  /\[(?:source|来源)s?\s*\d+(?:\s*(?:[,，、;；&]|and|和|及)\s*(?:(?:source|来源)s?\s*)?\d+|\s*(?:source|来源)s?\s*\d+)+\s*\]/gi;
// "(Source 1)", "(Source 1, Source 3)": a model does not always write square brackets.
export const ROUND_SOURCE_LABEL_PATTERN =
  /[(（]((?:source|来源)s?\s*\d+(?:\s*(?:[,，、;；&]|and|和|及)\s*(?:(?:source|来源)s?\s*)?\d+)*)\s*[)）]/gi;
// The name of the file behind its number, as models copy it from the context: [Source 2: report.pdf; Source 1, notes.docx, page 3].
// Read inside one pair of brackets: a lookbehind for the bracket takes minutes over a long run of spaces.
export const NAMED_SOURCE_LABEL_PATTERN =
  /((?:^\[|[;；,，]\s*)(?:source|来源)\s*\d+)\s*[:：,，]\s*(?:(?!(?:source|来源)\s*\d)[^;；])+\.(?:pdf|docx|pptx|xlsx)(?:[,，]?\s*(?:pages?|p\.|第)\s*\d+\s*页?)?/gi;
export const NUMBER_PATTERN =
  /(?<![\w.+-])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?(?![\w%]|\.\d)/g;
export const NUMERIC_CONSTRAINT_PATTERNS = [
  /\b(?:at\s+least|at\s+or\s+above|greater\s+than\s+or\s+equal\s+to|higher\s+than\s+or\s+equal\s+to|minimum(?:\s+of)?|no\s+fewer\s+than|up\s+to|at\s+most|at\s+or\s+below|less\s+than\s+or\s+equal\s+to|lower\s+than\s+or\s+equal\s+to|maximum(?:\s+of)?|no\s+more\s+than|limit\s+of|limited\s+to|capped\s+at|within|more\s+than|greater\s+than|higher\s+than|over|above|exceeding|less\s+than|fewer\s+than|lower\s+than|under|below)\s+(?:about|approx(?:imately)?(?:\s+equal\s+to)?|around|ca\.?|circa|close\s+to|near|roughly)\s+[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/gi,
  /\b(?:at\s+least|at\s+or\s+above|greater\s+than\s+or\s+equal\s+to|higher\s+than\s+or\s+equal\s+to|minimum(?:\s+of)?|no\s+fewer\s+than|up\s+to|at\s+most|at\s+or\s+below|less\s+than\s+or\s+equal\s+to|lower\s+than\s+or\s+equal\s+to|maximum(?:\s+of)?|no\s+more\s+than|limit\s+of|limited\s+to|capped\s+at|within|more\s+than|greater\s+than|higher\s+than|over|above|exceeding|less\s+than|fewer\s+than|lower\s+than|under|below)\s+[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/gi,
  /\b(?:only|just|exactly|equal\s+to)\s+[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/gi,
  /(?:\b(?:about|approx(?:imately)?(?:\s+equal\s+to)?|around|ca\.?|circa|close\s+to|near|nearly|almost|roughly)\s+|[~≈]\s*)[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/gi,
  /(?:<=|>=|[<>=≤≥≦≧])\s*[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/g,
  /±\s*[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/g,
  /\b(?:except(?:ing)?|excluding|outside(?:\s+of)?)\s+(?:(?:between|from)\s+)?[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s*(?:[-–—]|and|through|to)\s*[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/gi,
  /\b(?:between|from)\s+[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s+(?:and|through|to)\s+[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/gi,
  /(?<![\w.+-])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s*(?:[-–—]|to|through)\s*[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?(?![\w%]|\.\d)/gi,
  /(?<![\w.])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s*(?:\+|(?:[a-z]+\s+){0,3}(?:or|and)\s+(?:above|below|more|fewer|greater|higher|less|lower|longer|over))(?!\d)/gi,
  /(?<![\w.])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s+(?:[a-z]+\s+){0,3}(?:at\s+least|at\s+most|no\s+(?:fewer|more)\s+than)\b/gi,
  /(?<![\w.])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s+(?:[a-z]+\s+){0,3}(?:about|approx(?:imately)?|around|circa|nearly|roughly)\b/gi,
  /(?<![\w.])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s+(?:[a-z]+\s+){1,3}(?:only|just)\b(?=\s*(?:[.!?。！？,;，；]|$))/gi,
  /(?<![\w.])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s+(?:[a-z]+\s+){0,3}(?:max(?:imum)?|tops?|minimum|min)\b/gi,
  /(?:最多|至多|不超过|至少|不少于|少于|低于|超过|高于|恰好|仅)(?:允许|可以|为|是)?\s*[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/g,
  /(?:最多|至多|不超过|至少|不少于|少于|低于|超过|高于)(?:允许|可以|为|是)?\s*(?:约|大约|大概|近)(?:为|是)?\s*[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/g,
  /(?:约|大约|大概|近)(?:为|是)?\s*[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?/g,
  /(?<![\w.])[+-]?[$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?%?\s*(?:个?工作日|天|日|周|月|年|小时|分钟|个|人|次|项|元|席|页)?\s*(?:及|或)?(?:以上|以下|以内|左右|内|起)/g,
];
export const NUMERIC_CONSTRAINT_SURFACE_TERMS = new Set([
  "at",
  "equal",
  "exactly",
  "fewer",
  "just",
  "least",
  "less",
  "limit",
  "limited",
  "maximum",
  "minimum",
  "more",
  "most",
  "only",
  "than",
  "to",
  "up",
  "within",
  "above",
  "about",
  "almost",
  "approx",
  "approximately",
  "around",
  "below",
  "capped",
  "ca",
  "circa",
  "close",
  "except",
  "excepting",
  "excluding",
  "exceeding",
  "greater",
  "higher",
  "max",
  "min",
  "nearly",
  "near",
  "outside",
  "over",
  "roughly",
  "tops",
  "under",
  "lower",
  "longer",
  "上",
  "下",
  "不",
  "于",
  "以内",
  "以",
  "仅",
  "低",
  "及",
  "右",
  "大",
  "多",
  "最",
  "少",
  "左",
  "恰",
  "或",
  "概",
  "约",
  "至",
  "超",
  "近",
  "过",
  "高",
  "好",
]);
export const MONTH_PATTERN =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:,\s*\d{4})?\b/gi;
export const DATE_PATTERN = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g;
export const CODE_PATTERN = /\b[A-Z0-9]{2,}(?:-[A-Z0-9]{1,})+\b/g;
// A Latin terminator ends a sentence only before whitespace ("3.5", "v1.2").
// 。！？ end one with or without it, as in the chunker (sentence-splitter.js).
// What closes with the sentence stays with it: quotes and brackets (at most
// three: an unbounded lookbehind is quadratic on a long run of them), Markdown
// emphasis before whitespace ("**…。** "; before a word it opens the next
// sentence), and a "[" that follows ("！[来源 1]！").
// A closer after ？ or ！ does not end the sentence, and no sentence starts with
// a comma: a quote or a title holds ？！ mid-sentence ("“……吗？”一节规定……",
// "《……？》认为……"), and the predicate split off there was checked without its
// subject.
// shortcut: a quote that does end its sentence at ？！ stays one sentence with
// the next ("“……！”报销在三天内到账": cited apart they are refused, a claim
// mixing them passes), and "“……。”适用于乙方" is still cut after the quote;
// punctuation cannot tell these apart, revisit if a Chinese eval shows either.
export const SENTENCE_CLOSERS = "\"')\\]}”’»」』）】》";
const CJK_SENTENCE_END_SOURCE = `[。！？][${SENTENCE_CLOSERS}]{0,3}`;
const EMPHASIS_MARK = "[*_~`]";
const CLOSING_EMPHASIS_SOURCE = `${EMPHASIS_MARK}+(?=\\s|$)`;
// Keep this alternative last: it can match nothing, and then hides a
// separator that starts at the same place ("。但", "。；").
export const CJK_SENTENCE_SPLIT_SOURCE = `(?<=(?:。[${SENTENCE_CLOSERS}]{0,3}|[！？])(?:${CLOSING_EMPHASIS_SOURCE})?)(?![。！？${SENTENCE_CLOSERS}\\[]|\\s*[，、,]|${CLOSING_EMPHASIS_SOURCE})\\s*`;
// Only where a sentence ends: not in "50 lbs. if it is insured".
export const SENTENCE_SPLIT_PATTERN = new RegExp(`(?<=[.!?])\\s+(?!\\p{Ll})|${CJK_SENTENCE_SPLIT_SOURCE}`, "gu");
export const CLAIM_SPLIT_PATTERN = new RegExp(
  `(?<=[.!?])\\s+|[;；]+|${CJK_SENTENCE_SPLIT_SOURCE}`,
  "gi"
);
export const SOURCE_AFTER_PUNCTUATION_PATTERN = new RegExp(
  `([.!?]|${CJK_SENTENCE_END_SOURCE}${EMPHASIS_MARK}*)\\s*((?:\\[(?:source|来源)\\s*\\d+\\]\\s*)+)`,
  "gi"
);
// Protect the abbreviation in "No. 12" or "No. A-25", not a standalone
// "No." followed by another sentence that has a citation of its own.
export const DOTTED_ABBREVIATION_PATTERN =
  /\b(?:(?:[A-Za-z]\.){2,}|(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St)\.|No\.(?=\s*(?:[A-Za-z]+[-/]?)?\d))/g;
export const PROTECTED_PERIOD = "";
// Followed by the rest of their sentence, almost whatever it starts with (isNoTitle).
export const NEVER_LAST_ABBREVIATION_PATTERN =
  /^(?:Mr|Mrs|Ms|Messrs|Dr|Prof|Rev|Hon|Gen|Col|Maj|Capt|Lt|Sgt|Sen|Rep|Gov|St|Mt|Figs?|Eqs?|Sec|vs|Vs|VS|[Cc]f|[Vv]iz|[Ee]\.g|[Ii]\.e)$/;
// "approx. EUR 500", "excl. VAT", "5 p.m. CET", "Art. IV", "Co. Ltd.", without the first period.
export const ABBREVIATION_BEFORE_CAPITALS_PATTERN =
  /^(?:(?:[Aa]pprox|[Cc]a|[Ee]st|[Ee]xcl|[Ii]ncl) \p{Lu}{2,}(?!\p{Ll})|(?:[Mm]ax|[Mm]in) (?:AUD|CAD|CHF|CNY|DKK|EUR|GBP|JPY|NOK|PLN|RMB|SEK|USD)(?!\p{L})|[ap]\.m (?:[CEMP][DS]?T|[CE]ET|[BIJ]ST|WES?T|CEST|EEST|AE[DS]T|GMT|HKT|SGT|UTC)\b|(?:Arts?|App|[Cc]h(?:ap)?|[Cc]l|[Pp]aras?|[Ss]ecs?|[Ss]ect|[Vv]ols?) [IVXLC]+(?![\p{L}'’])|(?:Co|Pte|Pty) (?:Inc|LLC|Ltd|LTD)\b)/u;
// Next to the ones the chunker knows (sentence-splitter.js), which has rules of its own for "etc.".
// "Sun." is a day, "in the sun." is not.
export const MORE_ABBREVIATIONS =
  "arts cl est etc excl exp ft hrs incl llc max min mio paras plc pte pty sq Mar Mon Tue Tues Wed Thu Thur Thurs Fri Sat Sun".split(" ");
// A number or "(b)" belongs to these words. Behind any other abbreviation it can start the
// next sentence: "... Acme Inc.\n(b) The seller ...", "etc. 10 days later ...".
export const TAKES_NUMBER_PATTERN =
  /^(?:alg|appx?|approx|arts?|avg|ca|cf|ch|chap|cl|cor|def|eds?|eg|eqs?|est|excl|exp|figs?|ie|incl|lem|max|min|paras?|pp|prop|refs?|resp|rev|sect?|secs|tab|thm|viz|vols?|vs|a\.k\.a|e\.g|i\.e|v\.s|w\.r\.t)$/i;
// But these end one: "for 30 min.", "30 calendar days max.", "with the SEC.", "in San Diego, CA.", "opens the app."
export const TAKES_NO_NUMBER_PATTERN =
  /(?:\d\S*(?:\s+(?:\p{L}+\s+)?\p{L}{3,}s)?\s*(?:max|min|sec)|(?<!\p{LC})(?:ART|CA|CF|ED|EST|SEC|app|state[\s-]of[\s-]the[\s-]art|(?:contemporary|fine|modern)\s+art|(?:browser|new)\s+tab))$/u;
export const DATE_ABBREVIATION_PATTERN =
  /^(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)$/i;
// "(b)", "b)", "b.)", "(bb)", "(ii)", "(2)(b)", "（二）", and the letters a PDF gives for bullets
export const CLAUSE_MARK_PATTERN =
  /^(?:(?:(?:[(（]\d{1,2}(?:\.\d{1,2})*[)）])?[(（](?:[一二三四五六七八九十]{1,3}|(\p{LC})\1?|[ivxIVX]+)|(\p{LC})\2?|[ivxIVX]+)\.?[)）]|[(（]N[Oo]\.\s?\d{1,2}[)）]|[lnoqü](?!\S))/u;
// "(2) The seller", "[2]The", "(R2) The", "(1b) the seller", "(2) seller: ...", but not "Acme Inc. (1) and
// Beta Ltd. (2) agree", "Smith et al. [2] showed" or "The tenant M. (45) paid"
export const NUMBERED_CLAUSE_PATTERN =
  /^(?:(?:\[(?:\d[\d,;\s–-]*|\p{L}[^\]\s]{0,12}\d\p{L}?)\](?:[,，]?\s(?=\[))?){1,4}|[(（]\p{LC}{0,3}-?\d{1,3}(?:\.\d{1,2})*\p{LC}?\.?[)）])\s*(?:["'“‘„«「『《【*_\p{Lu}\p{Lo}\d\p{Sc}]|(?:an?|the)$|\S+[:：]$)/u;
// "(1) tenants pay for paint, etc. (2) landlords pay ..."
export const NUMBERED_ITEM_PATTERN = /^[(（]\d{1,2}(?:\.\d{1,2})*\p{LC}?[)）]\s*(?!and\b)\p{Ll}/u;
// Before the last of "Acme Inc. (1) and Beta Ltd. (2) agree".
export const NUMBERED_NAMES_PATTERN = /[)）] and [^()（）]*$/;
// "2.", "2)", "4.2", "4.2.", "二、", "第二条", "乙方为 ...", "采购商：", but not "应：" or "地址："
export const NUMBER_MARK_PATTERN =
  /^(?:[甲乙丙丁]方|\p{Script=Han}{0,7}(?:[方人商者行]|公司|单位|机构)为?[：:]|\d{1,2}(?:(?:\.\d{1,2})*[.)）、](?!\d)|(?:\.\d{1,2})+$)|[一二三四五六七八九十]{1,3}、|第[一二三四五六七八九十百\d]{1,4}[条款])/u;
// At the start of a line only: "b.", "ii.", "违约金为 ..."
export const LINE_MARK_PATTERN = /^(?:(?:\p{Ll}|[ivx]+)\.$|\p{Script=Han})/u;
export const CLAIM_PREDICATE_PATTERN =
  /\b(?:is|are|was|were|be|been|being|may|must|can|cannot|can't|will|shall|should|has|have|had|allow(?:ed|s|ing)?|permit(?:s|ted|ting)?|prohibit(?:ed|s|ing)?|require(?:d|s|ing)?|include(?:d|s|ing)?|provide(?:d|s|ing)?|limit(?:ed|s|ing)?|specif(?:y|ies|ied)|state(?:d|s|ing)?|use(?:d|s|ing)?|refer(?:red|s|ring)?|receive(?:d|s|ing)?|exist(?:ed|s|ing)?|complete(?:d|s|ing)?|differ(?:s|ed|ent)?)\b/i;
export const SUPPORT_TOKEN_OVERLAP_THRESHOLD = 0.6;
export const STRUCTURAL_SECTION_HEADING_PATTERN =
  /^(?:risk review|contract summary|document comparison|common ground|agreements?|differences?|missing terms?|parties|key terms?|obligations?|deadlines?|unknowns?|risks?|gaps?|gaps? or uncertainty|conflicts?(?: or exceptions?)?|exceptions?|evidence limits?|executive summary|key findings|summary|per document|evidence by document|recommended next questions|摘要|逐文档|共同点|差异|缺口或不确定性)$/i;
export const COMPARISON_RELATION_PATTERN =
  /(?:\b(?:all|both|each|either|differ(?:s|ent)?|while|whereas|only|same|aligns?|conflicts?|versus|vs)\b|(?:两份|所有|各)(?:文档|政策|手册|来源).*都|而|但是?|然而|相比|相较)/i;
export const CONTRAST_RELATION_PATTERN =
  /(?:\b(?:but|differ(?:s|ent)?|however|unlike|while|whilst|whereas|yet|versus|vs)\b|而|但是?|然而|相比|相较)/i;
export const AGREEMENT_RELATION_PATTERN =
  /(?:\b(?:both|all(?:\s+(?:\w+|\d+)){0,2}|each)\s+(?:documents?|polic(?:y|ies)|handbooks?|sources?|agreements?|contracts?)\b|(?:两份|所有|各)(?:文档|政策|手册|来源).*都)/i;
export const BARE_BOTH_AGREEMENT_PATTERN =
  /^\s*(?:[-*]\s*)?both\s+(?:allow(?:ed|s|ing)?|permit(?:s|ted|ting)?|prohibit(?:ed|s|ing)?|require(?:d|s|ing)?|include(?:d|s|ing)?|provide(?:d|s|ing)?|limit(?:ed|s|ing)?|state(?:d|s|ing)?|specif(?:y|ies|ied)|use(?:d|s|ing)?|complete(?:d|s|ing)?)\b/i;
export const EITHER_DOCUMENT_RELATION_PATTERN =
  /\beither\s+(?:documents?|polic(?:y|ies)|handbooks?|sources?|agreements?|contracts?)\b/i;
export const EXCLUSIVE_RELATION_PATTERN =
  /\b(?:only|solely|exclusively|alone)\b/i;
export const GENERIC_EXCLUSIVE_DOCUMENT_PATTERN =
  /\bonly\s+(?:(?:the\s+)?(?:first|second|former|latter|one)\s+)?(?:documents?|polic(?:y|ies)|handbooks?|sources?|agreements?|contracts?)\b/i;
export const SOURCE_SCOPED_EXCLUSIVE_PATTERN =
  /^\s*[-*]?\s*only\s+(?:is|are|was|were|allows?|permits?|prohibits?|requires?|includes?|provides?|limits?|states?|specifies?)\b/i;
export const NO_DIFFERENCE_RELATION_PATTERN =
  /\b(?:no\b.*\bdifferences?\b|no\b.*\b(?:conflicting values?|conflicts?)\b.*\b(?:retrieved|cited|evidence)\b|retrieved evidence aligns on (?:the )?key facts)\b/i;
export const EVIDENCE_SCOPED_NO_DIFFERENCE_PATTERN =
  /\b(?:no\b.*\b(?:material differences?|conflicting values?|conflicts?)\b.*\b(?:retrieved|cited|evidence)|retrieved evidence aligns on (?:the )?key facts)\b/i;
// The sentences the server itself writes above passages that versions of one
// text do not word the same (answer-writer.js). They hold whenever the
// documents were not shown to be the same; no document has to say them.
export const OTHER_WORDING_CLAIMS = {
  complete: "The cited evidence is worded the same except for the passages below, which may change its meaning",
  partial: "The cited evidence is worded in another way at least in the passages below, which may change its meaning",
  reordered: "The cited evidence has the same sentences in another order, which may change its meaning",
};
export const COMPARISON_SCAFFOLD_TERMS = new Set([
  "all",
  "both",
  "either",
  "differ",
  "differs",
  "each",
  "agreements",
  "contracts",
  "handbooks",
  "only",
  "sources",
  "whereas",
  "while",
  "两",
  "份",
  "文",
  "档",
  "都",
  "各",
]);
export const CONTRAST_STYLE_TERMS = new Set([
  "clearly",
  "explicitly",
  "expressly",
  "formally",
  "specifically",
]);
export const NEGATED_PERMISSION_PATTERN =
  /\b(?:not\s+(?:allowed|permitted)|cannot|can't|must\s+not|mustn't|may\s+not|needn't|shouldn't)\b/gi;
export const NEGATED_PROHIBITION_PATTERN =
  /\b(?:not|never)\s+(?:prohibited|forbidden|disallowed)\b/i;
export const ALLOW_MODALITY_PATTERN =
  /(?:\b(?:allow(?:ed|s|ing)?|permit(?:s|ted|ting)?|may)\b|允许|可以)/i;
export const PROHIBIT_MODALITY_PATTERN =
  /(?:\b(?:prohibit(?:ed|s|ing)?|forbid(?:s|den|ding)?|disallow(?:ed|s|ing)?)\b|禁止|不得|不能|不可)/i;
export const NEGATED_REQUIREMENT_PATTERN =
  /(?:\b(?:not\s+(?:required|necessary|mandatory|compulsory)|does?\s+not\s+require|needn't|optional|voluntary|waived|unnecessary|independent(?:ly)?\s+of|free\s+from|exempt(?:ed)?\s+from|without\b[^.!?。！？;；]*\b(?:approval|permission|requirement))\b|无需|不需要|非必须|可选|自愿|豁免)/gi;
export const DOUBLE_NEGATIVE_REQUIREMENT_PATTERN =
  /\b(?:cannot|can't|may\s+not|must\s+not|mustn't|should\s+not|shouldn't)\b[^.!?。！？;；]*\bwithout\b[^.!?。！？;；]*\b(?:approval|permission|requirement)\b/i;
export const REQUIRE_MODALITY_PATTERN =
  /(?:\b(?:require(?:d|s|ing)?|must|shall|mandatory|compulsory|mandate(?:d|s|ing)?|need(?:ed|s|ing)?|necessary|obligat(?:e|ed|es|ing|ion|ory))\b|要求|需要|必须|应当)/i;
export const RECOMMEND_MODALITY_PATTERN = /\b(?:should|ought\s+to|recommended)\b/i;
export const NEGATIVE_POLARITY_PATTERN =
  /(?:\b(?:no\s+longer|no|not|never|without|absent|missing|lacks?|cannot|can't|mustn't|needn't|shouldn't|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|hasn't|haven't|hadn't)\b|不|未|无|禁止|不得|不能|不可|没有|缺少)/i;
// The "No." of "clause No. 5" denies nothing, nor does "Without prejudice to Art. 5, ...".
export const NO_NEGATION_PATTERN =
  /\bno\.(?=\d)|(?<![?:？：]\s*)\bno\.(?=\s*(?:(?:[a-z]+[-/]?)?\d|of\b))|^\W*without\s+(?:prejudice\s+to|limiting)\b/gi;
export const MODALITY_CLAUSE_SPLIT_PATTERN = new RegExp(
  `(?<=[.!?])\\s+|\\n+|[;；]+\\s*|(?:[,，]\\s*)?\\b(?:but|however|whereas|while|whilst|yet)\\b\\s*|(?:[,，]\\s*)?(?:而|但是?|然而|相比之下|相较之下)\\s*|${CJK_SENTENCE_SPLIT_SOURCE}`,
  "gi"
);
export const MODALITY_CLAIM_TERMS = new Set([
  "allow",
  "allowed",
  "allows",
  "allowing",
  "permit",
  "permits",
  "permitted",
  "permitting",
  "prohibit",
  "prohibited",
  "prohibits",
  "prohibiting",
  "forbid",
  "forbids",
  "forbidden",
  "forbidding",
  "disallow",
  "disallowed",
  "disallows",
  "disallowing",
  "require",
  "required",
  "requires",
  "requiring",
  "must",
  "mandatory",
  "mandate",
  "mandated",
  "mandates",
  "mandating",
  "need",
  "needed",
  "needs",
  "needing",
  "necessary",
  "optional",
  "unnecessary",
  "independent",
  "independently",
  "obligate",
  "obligated",
  "obligates",
  "obligation",
  "obligatory",
  "shall",
  "should",
  "compulsory",
  "voluntary",
  "waived",
]);
export const DOCUMENT_ATTRIBUTION_PREPOSITIONS = new Set([
  "according",
  "from",
  "in",
  "under",
  "versus",
  "vs",
  "whereas",
  "while",
]);
export const DOCUMENT_ATTRIBUTION_VERBS = new Set([
  "allows",
  "limits",
  "permits",
  "provides",
  "require",
  "required",
  "requires",
  "refers",
  "restricts",
  "says",
  "sets",
  "specifies",
  "states",
  "uses",
]);
export const DOCUMENT_IDENTITY_TERMS = new Set([
  "agreement",
  "archive",
  "contract",
  "doc",
  "document",
  "handbook",
  "manual",
  "policy",
  "report",
  "source",
]);
export const CHINESE_DOCUMENT_IDENTITY_PATTERN =
  /(?:文档|政策|手册|合同|协议|报告|来源)/;
export const CHINESE_ATTRIBUTION_PREFIX_PATTERN = /(?:根据|按照|依照|在|从)$/;
export const CHINESE_ATTRIBUTION_VERB_PATTERN =
  /^(?:允许|要求|需要|必须|应当|规定|限制|禁止|不得|包含|包括|提供|说明|指出|采用|使用|为|有|无)/;
// A file name's extension is never a document's short alias: every sibling
// of the same format shares it ("contract-2024.pptx" and "budget-2024.pptx"
// would both answer to "pptx"). Covers every format the archive ingests (PDF,
// Word .docx, PowerPoint .pptx, Excel .xlsx) and their legacy and plain-text
// neighbours.
export const FILE_EXTENSION_TERMS = new Set([
  "doc",
  "docx",
  "md",
  "pdf",
  "ppt",
  "pptx",
  "rtf",
  "txt",
  "xls",
  "xlsx",
]);
export const CHINESE_MODALITY_SURFACE_PATTERN =
  /允许|可以|禁止|不得|不能|不可|要求|需要|必须|应当|无需|不需要|非必须|可选|自愿|豁免/g;
export const FACT_TERM_ALIASES = new Map([
  ["complete", "complete"],
  ["completed", "complete"],
  ["completing", "complete"],
  ["completion", "complete"],
  ["checklists", "checklist"],
  ["every", "each"],
  ["included", "include"],
  ["includes", "include"],
  ["including", "include"],
  ["referenced", "reference"],
  ["references", "reference"],
  ["referencing", "reference"],
  ["remotely", "remote"],
  ["stated", "state"],
  ["states", "state"],
  ["stating", "state"],
]);
export const REPORTIVE_STATED_WRAPPER_PATTERN =
  /\b(is|was)\s+stated\s+to\s+be\b/gi;
export const CLAIM_LEAD_LABEL_PATTERN =
  /^(?:risk|unsupported|unknown|gap|difference|agreement|parties|key terms?|obligations?|deadlines?|finding)\s*:\s*/i;

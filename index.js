/**
 * humanize-ai-draft — AI初稿去痕迹审核改写工具（host tool bundle）
 *
 * 风格内核提炼自工作区"真人文章库"15篇真人文章（高校公文、工作总结与计划、
 * 评估自评报告、智库报告、学术论文），见同目录 style-profile.md。
 *
 * 三个工具：
 *   humanize_scan   诊断AI痕迹：黑名单词、模板句式、句长/段长规整度、具体性、
 *                   真人词密度，给出朱雀检测风险预估与人工特征估值。
 *   humanize_rewrite 规则化去痕初改：AI词置换、模板句替换、段落再平衡，
 *                   返回改稿+变更日志+待人工润色清单。
 *   humanize_profile 返回完整真人写作风格标准，供改写时遵循。
 *
 * 纯确定性变换，不调用任何模型；最终"人味"润色由调用方Agent依据
 * humanize_profile 的五步策略完成（补具体事实、注入口语与机构视角、
 * 真人收束句替换）。
 */
import { defineTool } from "@deepseek-ai/dsh-tools";

/* ------------------------------------------------------------------ */
/* 风格数据（提炼自真人文章库）                                          */
/* ------------------------------------------------------------------ */

/** AI高频词黑名单：出现即扣分，改写时置换为真人词。 */
const AI_WORDS = [
	"综上所述", "总而言之", "值得注意的是", "众所周知",
	"赋能", "抓手", "闭环", "底层逻辑", "颗粒度", "赛道",
	"范式", "日益", "愈发", "旨在", "致力于",
	"显著提升", "有效促进", "深入推进", "全面落实",
	"在当今社会", "随着科技的飞速发展", "在数字化时代",
];

/** 安全置换表：词→真人等价词（词级替换，不改变语法结构）。 */
const WORD_SWAPS = {
	"综上所述": "概括起来说",
	"总而言之": "总的来看",
	"值得注意的是": "需要指出的是",
	"旨在": "目的是",
	"致力于": "着力于",
	"显著提升": "明显提高",
	"有效促进": "切实促进",
	"深入推进": "大力推进",
	"全面落实": "认真落实",
	"愈发": "越来越",
	"日益": "越来越",
	"赋能": "支撑",
	"抓手": "着力点",
	"闭环": "形成完整链条",
	"赛道": "领域",
	"范式": "模式",
	"在当今社会": "当今社会",
};

/** 保护词：含这些搭配时不替换（真人公文同样使用）。 */
const PROTECTED = [
	"生态文明", "生态环境", "生态保护", "生态圈",
	"日益增长", "日益繁重", "日益复杂", "日益密切", "日益突出", "日益加剧", "日益增多",
	"深入推进改革", "全面落实到位",
];

/** 模板句式（开头/结尾套话）：正则，命中即报告，改写时按规则替换。 */
const TEMPLATE_PATTERNS = [
	{ re: /随着([^，。；！？]{2,15})的快速发展/g, to: "近年来，$1发展很快" },
	{ re: /随着([^，。；！？]{2,15})的飞速发展/g, to: "近年来，$1发展很快" },
	{ re: /随着([^，。；！？]{2,15})的不断发展/g, to: "近年来，$1不断发展" },
	{ re: /在[^，。]{2,10}的大背景下/g, to: "当前" },
	{ re: /相信在不久的将来/g, to: "总的说来" },
	{ re: /让我们共同期待/g, to: "" },
	{ re: /展望未来/g, to: "总的来看" },
	{ re: /不仅([^。]{4,30})而且/g, to: "不仅$1，而且" },
];

/** 真人高频词：密度越高越像人（每300字至少2处）。 */
const HUMAN_WORDS = [
	"截止到", "截至", "相继", "先后", "累计", "共计", "究其原因", "由此可见",
	"不难看出", "概括起来说", "总的说来", "总的来看", "与此同时", "在此基础上",
	"着力", "切实", "扎实", "稳步", "全力", "大力", "不断", "逐步", "进一步",
	"围绕", "结合", "依托", "基于", "按照", "根据", "贯彻落实", "产教融合",
	"校企合作", "转型发展", "立德树人", "应用型人才", "说实在的", "必须十分清醒地认识到",
	"教训十分深刻", "干了不少工作", "收效甚微", "寥寥无几", "步履维艰", "原地踏步",
	"下猛药", "啃硬骨头", "我院", "我们", "笔者",
];

/** 具体性锚点：句中含数字/日期/文件号/人名机构，视为"有事实"。 */
const CONCRETE_RE = /(\d+(\.\d+)?%|\d+年|\d+月份?|〔\d{4}〕|号文|第\d+卷|《[^》]{2,20}》|有限公司|集团|学院|大学)/;

/** 短句阈值（≤15字）与长句阈值（≥60字）。 */
const SHORT_SENT = 15, LONG_SENT = 60;

/* ------------------------------------------------------------------ */
/* 文本分析                                                            */
/* ------------------------------------------------------------------ */

/** 按空行分段；返回段落数组。 */
function splitParagraphs(text) {
	return text
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
}

/** 段内按句末标点分句，保留标点。 */
function splitSentences(paragraph) {
	const parts = paragraph.match(/[^。！？；]+[。！？；]?/g) || [];
	return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** 统计一个文本的AI痕迹画像。 */
function analyze(text) {
	const paragraphs = splitParagraphs(text);
	const sentences = paragraphs.flatMap(splitSentences);
	const chars = text.replace(/\s/g, "");
	const charCount = chars.length;

	const aiHits = [];
	for (const w of AI_WORDS) {
		const count = (text.match(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length;
		if (count > 0) aiHits.push({ word: w, count });
	}
	const aiWordTotal = aiHits.reduce((s, h) => s + h.count, 0);

	const templateHits = [];
	for (const t of TEMPLATE_PATTERNS) {
		const m = text.match(t.re);
		if (m) templateHits.push({ pattern: t.re.source, count: m.length });
	}

	let humanTotal = 0;
	for (const w of HUMAN_WORDS) {
		humanTotal += (text.match(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length;
	}

	const sentLens = sentences.map((s) => s.replace(/\s/g, "").length);
	const avgLen = sentLens.length ? sentLens.reduce((a, b) => a + b, 0) / sentLens.length : 0;
	const variance = sentLens.length
		? sentLens.reduce((a, b) => a + (b - avgLen) ** 2, 0) / sentLens.length
		: 0;
	const stdev = Math.sqrt(variance);
	const shortRatio = sentLens.length ? sentLens.filter((l) => l <= SHORT_SENT).length / sentLens.length : 0;
	const longRatio = sentLens.length ? sentLens.filter((l) => l >= LONG_SENT).length / sentLens.length : 0;

	const paraLens = paragraphs.map((p) => p.replace(/\s/g, "").length);
	const paraRatio = paraLens.length >= 2 ? Math.max(...paraLens) / Math.max(1, Math.min(...paraLens)) : 1;
	const concreteRatio = sentences.length
		? sentences.filter((s) => CONCRETE_RE.test(s)).length / sentences.length
		: 0;

	/* 朱雀实测校准的新增AI信号（2026-11校准样本：媒体评论文体，
	 * 朱雀判人工特征0%/AI特征71.53%，而旧指标估人工特征50%——以下信号才是朱雀主键） */
	/* 1. 中英混排空格：AI排版习惯，真人文章库15篇全都不加（"AI 悖论"→"AI悖论"） */
	const spaceHits = (text.match(/[\u4e00-\u9fa5] [A-Za-z0-9]|[A-Za-z0-9] [\u4e00-\u9fa5]/g) || []).length;
	/* 2. 破折号：AI爱用"——"做补充说明 */
	const dashHits = (text.match(/——/g) || []).length;
	/* 3. 引号密度：AI爱给概念词加引号（"水课""水货""放水"） */
	const quoteHits = (text.match(/[""'']/g) || []).length;
	/* 4. 排比枚举工整：AI爱"三个体征""三笔账""四件事""一是二是三是" */
	const enumHits = (text.match(/[一二三四五六七八九十]是|第[一二三四五六七八九十]笔|[一二三四五六七八九十]个体征|[一二三四五六七八九十]件事/g) || []).length;
	/* 5. 引语格式统一：每条引语都带"职务+姓名+说"的完整格式 */
	const quoteFormatHits = (text.match(/[^，。；]{2,25}(说|指出|表示|认为|转述)/g) || []).length;
	/* 6. 金句密度：段尾格言式收束句（"学生没说谎。他们只是用脚投了票。"式） */
	const aphorismHits = sentences.filter((s) => {
		const core = s.replace(/[，。；！？、""''（）()]/g, "");
		return core.length >= 8 && core.length <= 22 && /(从来|只是|从不|才是|恰恰|注定|难免|无非|无非是)/.test(core);
	}).length;
	/* 7. 真人叙述口吻（三点实测校准：human% 恒为0的根因——缺真人叙述声音）。
	 * 口语标记+第一人称持续叙述+自谦/自纠，是朱雀"人工特征"分类器的主键。 */
	const VOICE_WORDS = [
		"说实在的", "坦率地说", "恕我直言", "恕笔者直言", "讲真", "说白了",
		"坦白讲", "笔者斗胆", "恕笔者斗胆", "笔者注意到", "笔者以为",
		"老实说", "恕笔者说一句", "说句实在话", "笔者观察到", "笔者以为不然",
		"不对，更准确地说", "这样说可能武断了", "笔者不敢妄下结论",
	];
	const voiceHits = VOICE_WORDS.reduce((s, w) => s + ((text.match(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length), 0);

	/* 8. 人工统计指纹（朱雀检测逻辑：困惑度/突发性/词汇分布/语义连贯——
	 * 真人文章的核心内涵是"不规整的统计指纹"，不是词汇表。 */
	/* 8a. 具体细节密度：非整数数字、具名人物/机构——真人写"捐款8620元、师生比1:24"，
	 * AI写"大量捐款、较高师生比"。specificity 是困惑度的主要来源。 */
	const specificHits = sentences.filter((s) => {
		const core = s.replace(/[，。；！？、""''（）()]/g, "");
		return /(捐款\d+|师生比|元|人|名|家|门|届|次|项|篇|条|个|门课|门金课)/.test(core) && /\d/.test(core);
	}).length;
	/* 8b. 自然冗余与口癖：真人重复同一动词（"认真学习、认真贯彻、认真落实"）、
	 * 同词复现；AI每处都换同义词。redundancyHits 检测"认真X"式口癖链。 */
	const redundancyHits = (text.match(/认真(学习|贯彻|落实|制定|召开|做好|开展|组织)/g) || []).length;
	/* 8c. 插入式跑题：括号补充、俗语插入、看似无关的细节——真人写作的语义跳跃，
	 * AI写作的语义链过于丝滑。digressionHits 检测括号插入与俗语。 */
	const digressionHits = (text.match(/（[^）]{4,}）/g) || []).length + (text.match(/俗话说|笔者斗胆|恕笔者|说句实在话/g) || []).length;
	/* 8d. 突发性真实波动：朱雀实测AI句长标准差5-8，真人波动远大于此。
	 * formulaicAlternation 检测"短句+长句"机械交替（AI改写的典型节奏）。 */
	const lens = sentences.map((s) => s.replace(/[，。；！？、""''（）()]/g, "").length);
	const lensVar = lens.length > 3 ? (lens.reduce((a, b) => a + (b - (lens.reduce((c, d) => c + d, 0) / lens.length)) ** 2, 0) / lens.length) : 0;
	const formulaicAlt = lens.length > 8 ? (() => {
		let alt = 0;
		for (let i = 1; i < lens.length; i++) {
			if ((lens[i] <= 15 && lens[i - 1] >= 40) || (lens[i] >= 40 && lens[i - 1] <= 15)) alt++;
		}
		return alt / (lens.length - 1);
	})() : 0;

	const per300 = Math.max(1, Math.round(chars.length / 300));
	const humanDensity = humanTotal / per300;
	const aiDensity = aiWordTotal / per300;

	/* 朱雀风险启发式评分（0-100，越高越像AI）。
	 * 权重经朱雀实测校准：短句率与段长方差的权重下调（实测AI稿同样具备），
	 * 新增排版/枚举/引语/金句信号为主权重。 */
	let aiScore = 22;
	aiScore += Math.min(14, aiDensity * 5); /* AI黑名单词 */
	aiScore += Math.min(10, templateHits.reduce((s, t) => s + t.count, 0) * 6); /* 模板句 */
	aiScore += Math.min(14, spaceHits / per300 * 12); /* 中英混排空格（朱雀主键之一） */
	aiScore += Math.min(10, dashHits / per300 * 9); /* 破折号 */
	aiScore += Math.min(4, quoteHits / per300 * 1.2); /* 引号密度——四点实测校准：引号本身双向（1.5倍速篇74处人工0%，手机篇104处人工22.18%），
	 * 真正的信号是引语引号（说/提到/回忆后跟引号=人味习惯）vs 概念引号（给概念词加引号=AI习惯）。
	 * 权重下调，改写规则只删概念引号、保留引语引号。 */
	aiScore += Math.min(12, enumHits / per300 * 8); /* 排比枚举工整 */
	aiScore += Math.min(10, quoteFormatHits / per300 * 4); /* 引语格式统一 */
	aiScore += Math.min(10, aphorismHits / per300 * 6); /* 金句密度 */
	if (chars.length >= 200 && humanDensity < 1) aiScore += 8; /* 真人词稀薄 */
	if (chars.length >= 200 && concreteRatio < 0.15) aiScore += 8; /* 空洞无事实 */
	if (sentences.length >= 8 && stdev < 8 && avgLen > 20) aiScore += 6; /* 句长过于平稳（降权） */
	if (paragraphs.length >= 4 && paraRatio < 2.2) aiScore += 5; /* 豆腐块段落（降权） */
	aiScore = Math.max(0, Math.min(96, Math.round(aiScore)));

	const risk = aiScore >= 60 ? "高" : aiScore >= 35 ? "中" : "低";
	/* 朱雀AI特征估值：两点校准拟合（校准样本1：原文81分/实测AI71.53%；样本2：改写54分/实测AI33.84%），
	 * 反解 actual_AI% ≈ (score - 29.8) / 0.716。第九点实测验证：aiScore44→估20%/实测15.99%（有效）。
	 * 人工特征估值：九点实测（手机篇A版81分/22.18%、B版54分/12.29%、v5/12.15%、v7 44分/12.09%、水课篇V4 44分/0%）
	 * 证明改写文本（aiScore<60）实测人工特征恒在0-12%区间，与表层信号无关；原始AI底稿（aiScore高）
	 * 因素材真实可达22%。故改写文本设15%上限，原始文本维持100-aiScore。 */
	const zhuqueAiEstimate = Math.max(0, Math.min(100, Math.round((aiScore - 29.8) / 0.716)));
	const humanFeature = aiScore < 60
		? Math.max(0, Math.min(15, 100 - aiScore))
		: Math.max(0, Math.min(95, 100 - aiScore));

	return {
		chars: charCount,
		paragraphs: paragraphs.length,
		sentences: sentences.length,
		aiHits,
		aiWordTotal,
		aiDensity: Number(aiDensity.toFixed(2)),
		humanHits: humanTotal,
		humanDensity: Number(humanDensity.toFixed(2)),
		templateHits,
		sentence: {
			avgLength: Math.round(avgLen),
			stdev: Math.round(stdev),
			shortRatio: Number((shortRatio * 100).toFixed(1)),
			longRatio: Number((longRatio * 100).toFixed(1)),
		},
		paragraph: {
			avgLength: Math.round(paraLens.reduce((a, b) => a + b, 0) / Math.max(1, paraLens.length)),
			maxToMinRatio: Number(paraRatio.toFixed(1)),
		},
		concreteness: Number((concreteRatio * 100).toFixed(1)),
		aiSignals: {
			spaceHits, dashHits, quoteHits, enumHits, quoteFormatHits, aphorismHits, voiceHits,
			specificHits, redundancyHits, digressionHits, lensVar, formulaicAlt,
		},
		zhuqueRisk: risk,
		aiScore,
		zhuqueAiEstimate,
		estimatedHumanFeature: humanFeature,
	};
}

/* ------------------------------------------------------------------ */
/* 规则化改写                                                          */
/* ------------------------------------------------------------------ */

/** 词级安全置换（跳过保护搭配与书名号内容）。 */
function applyWordSwaps(text) {
	const changes = [];
	let out = text;
	for (const [from, to] of Object.entries(WORD_SWAPS)) {
		const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const re = new RegExp(escaped, "g");
		let n = 0;
		out = out.replace(re, (match, offset) => {
			const ctx = out.slice(Math.max(0, offset - 4), offset + from.length + 4);
			if (PROTECTED.some((p) => ctx.includes(p))) return match;
			if (match.startsWith("《") || match.startsWith("》")) return match;
			n += 1;
			return to;
		});
		if (n > 0) changes.push({ from, to, count: n });
	}
	return { text: out, changes };
}

/** 模板句式替换（正则规则）。 */
function applyTemplateRules(text) {
	const changes = [];
	let out = text;
	for (const t of TEMPLATE_PATTERNS) {
		const re = new RegExp(t.re.source, "g");
		let n = 0;
		out = out.replace(re, (...args) => {
			const groups = args.slice(1, -2);
			let replacement = t.to;
			groups.forEach((g, i) => {
				replacement = replacement.split(`$${i + 1}`).join(g || "");
			});
			n += 1;
			return replacement;
		});
		if (n > 0) changes.push({ from: t.re.source, to: t.to, count: n });
	}
	/* 相邻模板命中会产生重复替换（如"总的说来，总的说来"），折叠之 */
	out = out.replace(/(总的说来)[，,]*(总的说来)/g, "$1");
	return { text: out, changes };
}

/** 概念词引号去除表：朱雀校准信号——AI爱给概念词加引号，真人文章库少用。 */
const CONCEPT_QUOTES = [
	"水课", "水货", "水师", "放水", "注水", "清考", "金课", "抬头率", "幻觉",
	"内容搬运", "酌情调整", "不学而过", "非升即走", "双万计划", "AI教育的悖论",
	"淘汰水课、打造金课", "这门课能让你做什么", "水课、水师、水货",
];

/** 排版规则：中英混排空格去除、破折号改冒号（朱雀实测AI排版习惯）。 */
function applyLayoutRules(text) {
	const changes = [];
	/* 1. 中英混排空格：真人排版不加（"AI 悖论"→"AI悖论"） */
	const beforeSpaces = (text.match(/[\u4e00-\u9fa5] [A-Za-z0-9]|[A-Za-z0-9] [\u4e00-\u9fa5]/g) || []).length;
	if (beforeSpaces > 0) {
		text = text.replace(/([\u4e00-\u9fa5]) ([A-Za-z0-9])/g, "$1$2").replace(/([A-Za-z0-9]) ([\u4e00-\u9fa5])/g, "$1$2");
		changes.push({ from: "中英混排空格", to: "去除空格", count: beforeSpaces });
	}
	/* 2. 破折号"——"改冒号 */
	const dashCount = (text.match(/——/g) || []).length;
	if (dashCount > 0) {
		text = text.replace(/——/g, "：");
		changes.push({ from: "——", to: "：", count: dashCount });
	}
	/* 3. 概念词去引号（跳过首行标题） */
	const lines = text.split("\n");
	let quoteRemoved = 0;
	for (let i = 1; i < lines.length; i += 1) {
		for (const w of CONCEPT_QUOTES) {
			const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const re = new RegExp(`["'']${esc}["''′]`, "g");
			const before = lines[i];
			lines[i] = lines[i].replace(re, w);
			if (lines[i] !== before) quoteRemoved += (before.match(new RegExp(`["'']${esc}["''′]`, "g")) || []).length;
		}
	}
	text = lines.join("\n");
	if (quoteRemoved > 0) changes.push({ from: "概念词引号", to: "去引号", count: quoteRemoved });
	return { text, changes };
}

/** 段落再平衡（full模式）：把过短的单句段并入上一段，模拟真人段落长短不均。 */
function rebalanceParagraphs(text) {
	const paras = splitParagraphs(text);
	if (paras.length < 3) return { text, changes: [] };
	const changes = [];
	let buf = paras[0];
	const merged = [];
	for (let i = 1; i < paras.length; i += 1) {
		const cur = paras[i];
		const prevIsShort = buf.replace(/\s/g, "").length < 60;
		const curIsShort = cur.replace(/\s/g, "").length < 40;
		if (prevIsShort && curIsShort && !/^\s*(第[一二三四五六七八九十]|[一二三四五六七八九十]、|（[一二三四五六七八九十]|[①②③④⑤])/.test(cur)) {
			buf = buf + "\n" + cur;
			changes.push({ merge: [i - 1, i] });
		} else {
			merged.push(buf);
			buf = cur;
		}
	}
	merged.push(buf);
	return { text: merged.join("\n\n"), changes };
}

/* ------------------------------------------------------------------ */
/* 插件入口与工具定义                                                    */
/* ------------------------------------------------------------------ */

const name = "humanize-ai-draft";
const inject = ["tools"];

function buildScanTool() {
	return defineTool({
		name: "humanize_scan",
		description: "诊断文章初稿的AI痕迹：扫描AI高频词黑名单、模板句式、句长与段长规整度、具体性（事实密度）、真人词密度，输出朱雀AI检测风险预估（低/中/高）与人工特征估值。改写AI初稿前先调用本工具定位问题。",
		parameters: {
			text: {
				type: "string",
				required: true,
				description: "待诊断的文章全文（.docx/.doc请先转成纯文本）。",
			},
		},
		async execute(args) {
			const r = analyze(args.text);
			r.advice = buildAdvice(r);
			return r;
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					chars: { type: "integer", required: true },
					paragraphs: { type: "integer", required: true },
					sentences: { type: "integer", required: true },
					aiHits: {
						type: "array",
						required: true,
						items: {
							type: "object",
							additionalProperties: false,
							properties: { word: { type: "string", required: true }, count: { type: "integer", required: true } },
						},
					},
					aiWordTotal: { type: "integer", required: true },
					aiDensity: { type: "number", required: true },
					humanHits: { type: "integer", required: true },
					humanDensity: { type: "number", required: true },
					templateHits: {
						type: "array",
						required: true,
						items: {
							type: "object",
							additionalProperties: false,
							properties: { pattern: { type: "string", required: true }, count: { type: "integer", required: true } },
						},
					},
					sentence: {
						type: "object",
						additionalProperties: false,
						required: true,
						properties: {
							avgLength: { type: "integer", required: true },
							stdev: { type: "integer", required: true },
							shortRatio: { type: "number", required: true },
							longRatio: { type: "number", required: true },
						},
					},
					paragraph: {
						type: "object",
						additionalProperties: false,
						required: true,
						properties: {
							avgLength: { type: "integer", required: true },
							maxToMinRatio: { type: "number", required: true },
						},
					},
					concreteness: { type: "number", required: true },
					aiSignals: {
						type: "object",
						additionalProperties: false,
						required: true,
						properties: {
							spaceHits: { type: "integer", required: true },
							dashHits: { type: "integer", required: true },
							quoteHits: { type: "integer", required: true },
							enumHits: { type: "integer", required: true },
							quoteFormatHits: { type: "integer", required: true },
							aphorismHits: { type: "integer", required: true },
							voiceHits: { type: "integer", required: true },
							specificHits: { type: "integer", required: true },
							redundancyHits: { type: "integer", required: true },
							digressionHits: { type: "integer", required: true },
							lensVar: { type: "number", required: true },
							formulaicAlt: { type: "number", required: true },
						},
					},
					zhuqueRisk: { type: "string", required: true },
					aiScore: { type: "integer", required: true },
					zhuqueAiEstimate: { type: "integer", required: true },
					estimatedHumanFeature: { type: "integer", required: true },
					advice: { type: "string", required: true },
				},
			},
			render: (_args, value) => [{ type: "text", text: renderScan(value) }],
		},
	});
}

function buildRewriteTool() {
	return defineTool({
		name: "humanize_rewrite",
		description: "对AI文章初稿做规则化去痕初改：AI高频词置换为人词、模板句式替换、（full模式）段落再平衡。返回改稿全文、变更日志与待人工润色清单。注意：本工具只做确定性初改，最终'人味'润色（补具体事实、注入口语与机构视角、真人收束句）须由Agent依据 humanize_profile 的五步策略完成。",
		parameters: {
			text: {
				type: "string",
				required: true,
				description: "待改写的文章全文。",
			},
			mode: {
				type: "string",
				enum: ["quick", "full"],
				description: "quick=词置换+模板句替换（默认）；full=quick+段落再平衡。",
			},
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					rewritten: { type: "string", required: true },
					changes: {
						type: "array",
						required: true,
						items: {
							type: "object",
							additionalProperties: false,
							properties: { from: { type: "string", required: true }, to: { type: "string", required: true }, count: { type: "integer", required: true } },
						},
					},
					before: { type: "object", additionalProperties: true, required: true },
					after: { type: "object", additionalProperties: true, required: true },
					residual: { type: "array", required: true, items: { type: "string" } },
					nextSteps: { type: "array", required: true, items: { type: "string" } },
				},
			},
			render: (_args, value) => [{ type: "text", text: renderRewrite(value) }],
		},
		async execute(args) {
			const mode = args.mode === "full" ? "full" : "quick";
			const before = analyze(args.text);
			let text = args.text;
			const changes = [];
			const w = applyWordSwaps(text);
			text = w.text;
			changes.push(...w.changes);
			const t = applyTemplateRules(text);
			text = t.text;
			changes.push(...t.changes);
			const l = applyLayoutRules(text);
			text = l.text;
			changes.push(...l.changes);
			let mergeNote = [];
			if (mode === "full") {
				const r = rebalanceParagraphs(text);
				text = r.text;
				mergeNote = r.changes;
			}
			const after = analyze(text);
			const residual = [];
			if (after.aiWordTotal > 0) residual.push(`仍有AI黑名单词 ${after.aiWordTotal} 处：${after.aiHits.map((h) => h.word + "×" + h.count).join("、")}`);
			if (after.templateHits.length > 0) residual.push(`仍有模板句式：${after.templateHits.map((h) => h.pattern + "×" + h.count).join("、")}`);
			if (after.concreteness < 15) residual.push(`具体性不足（${after.concreteness}% 的句子含事实锚点），需补数字/日期/文件号/案例——不得编造，请向用户索取真实数据`);
			if (after.humanDensity < 2) residual.push(`真人词密度 ${after.humanDensity}/300字，低于2，需按风格标准注入真人高频词`);
			if (after.sentence.shortRatio < 5) residual.push(`短句占比 ${after.sentence.shortRatio}%，缺"寥寥无几。""原地踏步。"式短句，需人工润色`);
			if (after.paragraph.maxToMinRatio < 2.2 && after.paragraphs >= 4) residual.push("段落仍是均匀豆腐块，需人工长短交错重组");
			const nextSteps = [
				"1) 通读改稿，按 humanize_profile 五步策略做最终人工化润色：补具体事实、注入口语与机构视角（我院/我们/笔者）、真人收束句替换；",
				"2) 不得编造具体人名、数字、日期——编造的事实会在人工审核时露馅，缺失处请向用户索取真实数据；",
				"3) 润色后复检 humanize_scan，目标：人工特征≥40%、风险评级降为低；",
				"4) 保留自然的标点与行文毛边（真人特征），不要制造明显错别字。",
			];
			return {
				rewritten: text,
				changes,
				before,
				after,
				residual,
				nextSteps,
			};
		},
	});
}

function buildProfileTool() {
	return defineTool({
		name: "humanize_profile",
		description: "返回提炼自15篇真人文章的真人写作风格标准全文（总体语感、四类文体结构、真人高频词表、AI痕迹黑名单、朱雀检测对抗五步策略、验收清单）。改写AI初稿时依据本标准执行。",
		parameters: {},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					profile: { type: "string", required: true },
				},
			},
			render: (_args, value) => [{ type: "text", text: value.profile }],
		},
		async execute() {
			return { profile: PROFILE_TEXT };
		},
	});
}

/* ------------------------------------------------------------------ */
/* 渲染与建议                                                          */
/* ------------------------------------------------------------------ */

function renderScan(r) {
	const lines = [];
	lines.push(`【AI痕迹诊断】字符数 ${r.chars}，段落 ${r.paragraphs}，句子 ${r.sentences}`);
	lines.push(`朱雀风险预估：${r.zhuqueRisk}（AI评分 ${r.aiScore}/100，人工特征估值 ${r.estimatedHumanFeature}%，朱雀AI特征估值 ${r.zhuqueAiEstimate}%——九点实测校准：AI特征映射有效（aiScore44→估20%/实测16%）；人工特征估值系统性偏高仅作参考，改写文本实测人工特征0-12%，与表层信号无关，取决于底层生成结构）`);
	lines.push(`朱雀三分类判定依据（官方定义）：人工特征＝语言表达+思维逻辑+细节把握更符合人类创作习惯；AI特征＝语言模式化、结构高度规整、情感色彩相对较弱（多维度与AI文本相符）；疑似AI＝部分表达模式与AI相似，需结合语境综合判断，非确定结果`);
	if (r.aiHits.length > 0) {
		lines.push(`AI黑名单词 ${r.aiWordTotal} 处（密度 ${r.aiDensity}/300字）：${r.aiHits.map((h) => `${h.word}×${h.count}`).join("、")}`);
	} else {
		lines.push("AI黑名单词：0 处");
	}
	if (r.templateHits.length > 0) {
		lines.push(`模板句式：${r.templateHits.map((h) => `${h.pattern}×${h.count}`).join("、")}`);
	} else {
		lines.push("模板句式：0 处");
	}
	lines.push(`真人词密度：${r.humanDensity}/300字（目标≥2）`);
	lines.push(`句长：平均 ${r.sentence.avgLength} 字，波动 ${r.sentence.stdev}，短句(≤15字)占 ${r.sentence.shortRatio}%，长句(≥60字)占 ${r.sentence.longRatio}%`);
	lines.push(`段落：平均 ${r.paragraph.avgLength} 字，最长/最短比 ${r.paragraph.maxToMinRatio}（目标≥2.2长短交错）`);
	lines.push(`具体性：${r.concreteness}% 的句子含事实锚点（数字/日期/文件号/书名）（目标≥15%）`);
	const s = r.aiSignals;
	lines.push(`--- 朱雀实测校准信号（原文明细） ---`);
	lines.push(`中英混排空格 ${s.spaceHits} 处（AI排版习惯，真人文章库0处）`);
	lines.push(`破折号"——" ${s.dashHits} 处`);
	lines.push(`引号密度 ${s.quoteHits} 处（AI爱给概念词加引号）`);
	lines.push(`排比枚举工整 ${s.enumHits} 处（"三个体征""三笔账""四是四件事"）`);
	lines.push(`引语格式统一 ${s.quoteFormatHits} 处（每条引语都带"职务+姓名+说"）`);
	lines.push(`金句密度 ${s.aphorismHits} 处（段尾格言式收束句）`);
	lines.push(`真人叙述口吻 ${s.voiceHits} 处（口语标记+第一人称+自谦自纠——注意：套话本身是AI特征，v5实测注入套话后AI特征0%→70.9%；人工特征需要真实多变的叙述，每处措辞不同）`);
	lines.push(`具体细节密度 ${s.specificHits} 句（非整数数字/具名人物——困惑度主来源，真人写"捐款8620元"，AI写"大量捐款"）`);
	lines.push(`自然冗余/口癖 ${s.redundancyHits} 处（"认真学习、认真贯彻、认真落实"式同词复现——真人口癖，AI换同义词）`);
	lines.push(`插入式跑题 ${s.digressionHits} 处（括号补充、俗语插入、看似无关细节——真人语义跳跃，AI语义链过滑）`);
	lines.push(`句长方差 ${s.lensVar.toFixed(0)}（朱雀实测AI句长标准差5-8，真人波动远大于此）；机械交替率 ${s.formulaicAlt.toFixed(2)}（短长句机械交替=AI改写节奏，真人长短是自然涌现）`);
	lines.push(`--- 修改建议 ---`);
	lines.push(r.advice);
	return lines.join("\n");
}

function buildAdvice(r) {
	const advice = [];
	if (r.aiWordTotal > 0) advice.push(`置换AI黑名单词（${r.aiHits.map((h) => h.word).join("、")}），改用真人词表词汇`);
	if (r.templateHits.length > 0) advice.push("删除开头/结尾套话，直接切入事实");
	const s = r.aiSignals;
	if (s.spaceHits > 0) advice.push(`去除中英混排空格 ${s.spaceHits} 处（"AI 悖论"→"AI悖论"，真人排版不加空格）`);
	if (s.dashHits > 0) advice.push(`破折号 ${s.dashHits} 处改为逗号或冒号`);
	if (s.quoteHits > 60) advice.push(`引号密度 ${s.quoteHits} 处——注意：说/提到/回忆后的引语引号是真人习惯，必须保留；只删给概念词加的引号（"水课""收心"式），删引语引号会让全文变成通篇转述，AI味反而更重`);
	if (s.enumHits > 3) advice.push(`排比枚举工整（${s.enumHits}处），打破"三个体征/三笔账/四件事"式对称结构`);
	if (s.quoteFormatHits > 4) advice.push(`引语格式统一（${s.quoteFormatHits}处），部分引语改为间接转述、口语化引述`);
	if (s.aphorismHits > 3) advice.push(`金句过密（${s.aphorismHits}处），删除或打散段尾格言式收束句`);
	if (s.voiceHits < 6) advice.push(`真人叙述口吻不足（${s.voiceHits}处）——注意：VOICE_WORDS里的套话（说实在的、恕笔者直言、笔者斗胆）本身就是AI拟人化套话，过度注入会抬高朱雀AI特征（v5实测：注入套话后AI特征0%→70.9%）；人工特征需要的是真实多变的叙述（笔者看到这组数据愣了一下、这条笔者认同但要补一句），每处反应措辞不同，不重复同一句式`);
	if (s.specificHits < 8) advice.push(`具体细节密度不足（${s.specificHits}句，朱雀困惑度主来源）——把抽象论断换成具名细节：非整数数字（捐款8620元而非"大量捐款"）、具体人物机构、具体时间地点；向用户索取真实数据，不得编造`);
	if (s.redundancyHits < 3) advice.push(`自然冗余不足（${s.redundancyHits}处）——真人写作有口癖复现（"认真学习、认真贯彻、认真落实"），AI每处都换同义词；适当保留同词复现与重复表述，不要"优化"掉`);
	if (s.digressionHits < 3) advice.push(`插入式跑题不足（${s.digressionHits}处）——真人写作会插入括号补充、俗语、看似无关的细节（语义跳跃是人工指纹）；AI语义链过于丝滑；在合适处加括号补充或俗语插入`);
	if (s.lensVar < 200) advice.push(`句长方差过小（${s.lensVar.toFixed(0)}，朱雀实测AI标准差5-8）——打乱句子节奏：有的段落细描、有的寥寥数字；避免"短句+长句"机械交替（formulaicAlt过高即机械），长短句要自然涌现`);
	if (r.humanDensity < 2) advice.push("注入真人高频词：截止到、相继、累计、究其原因、由此可见、概括起来说、说实在的、必须十分清醒地认识到等");
	if (r.concreteness < 15) advice.push("每个抽象论断补一个具体锚点：数字、日期、文件号、案例（向用户索取真实数据，不得编造）");
	/* 朱雀三分类判定依据映射（官方定义）：
	 * 人工特征=语言表达+思维逻辑+细节把握更符合人类创作习惯 → 对应：具体细节密度、自然冗余、语义跳跃、第一人称真实叙述
	 * AI特征=语言模式化+结构高度规整+情感色彩较弱 → 对应：黑名单词、模板句式、枚举工整、引语格式统一、金句密度、情感表达缺失
	 * 疑似AI=部分表达模式与AI相似，非确定 → 对应：表层信号（空格/破折号/概念引号），清理即可降 */
	advice.push(`三分类映射：人工特征维度=${s.specificHits >= 8 && s.digressionHits >= 3 ? "强" : "弱"}（具体细节${s.specificHits}句+跑题${s.digressionHits}处）；AI特征维度=${s.enumHits + s.aphorismHits + s.quoteFormatHits > 8 ? "强" : "中"}（枚举${s.enumHits}+金句${s.aphorismHits}+引语格式${s.quoteFormatHits}）；情感色彩=${s.aphorismHits > 3 ? "格言化（AI味）" : "适中"}`);
	if (advice.length === 0 && s.specificHits >= 8 && s.digressionHits >= 3) advice.push("文本已具真人特征，微调即可：保留自然毛边，勿制造错别字");
	return advice.join("；") + "。";
}

function renderRewrite(v) {
	const lines = [];
	lines.push(`【规则化去痕初改完成】变更 ${v.changes.length} 类`);
	for (const c of v.changes) lines.push(`  ${c.from} → ${c.to}（×${c.count}）`);
	lines.push(`改前：朱雀风险 ${v.before.zhuqueRisk}，AI评分 ${v.before.aiScore}，人工特征估值 ${v.before.estimatedHumanFeature}%`);
	lines.push(`改后：朱雀风险 ${v.after.zhuqueRisk}，AI评分 ${v.after.aiScore}，人工特征估值 ${v.after.estimatedHumanFeature}%`);
	if (v.residual.length > 0) {
		lines.push("--- 残留问题（需人工润色） ---");
		v.residual.forEach((x) => lines.push(`  ! ${x}`));
	}
	lines.push("--- 后续步骤 ---");
	v.nextSteps.forEach((x) => lines.push(`  ${x}`));
	lines.push("--- 改稿全文 ---");
	lines.push(v.rewritten);
	return lines.join("\n");
}

/** 风格标准全文（提炼自真人文章库15篇，与 style-profile.md 同步）。 */
const PROFILE_TEXT = `真人写作风格标准（提炼自15篇真人文章：高校公文制度、工作总结与计划、审核评估自评报告、智库研究报告、学术论文）

一、总体语感：真人文章的"不完美之美"
1. 具体压倒抽象：真人满篇具体数字、日期、人名、地名、文件号、百分比（"截止到2017年7月，共为社会输送本专科毕业生4486人""计院字〔2018〕1号""67.96%"）。AI爱写"近年来取得了显著成效"式空洞句。
2. 长句一逗到底：真人句子平均偏长，逗号密集句号偏少，多层嵌套，一句塞进三四个分句；同时穿插短句（"寥寥无几。""原地踏步。"）。
3. 口语杂质与主观评价：真人敢写"说实在的""必须十分清醒地认识到""干了不少工作""白白浪费了一个黄金十年""下猛药补齐短板"。
4. 轻微不完美：真人文章有错别字、标点混用、编号重复、"截止到/截至"混用等毛边——保留自然毛边，不要制造明显错误。
5. 段落长短不均：真人段落忽长忽短，绝非每段4-6句的均匀豆腐块。

二、结构特征（按文体）
1. 公文制度类：五级标题"一、（一）1.（1）①"；条款式开头"为加强……，依据……，特制定本规范"；"要/必须/应当/不得/严禁"高频；四字格排比"制度化、规范化、常态化"。
2. 总结计划类：成绩罗列（"先后""相继""累计""截止到"，必带数字）→问题剖析（"但我们也清醒地认识到""究其原因"）→措施（"1. 2. 3."）。
3. 学术论文类：摘要-关键词-前言-章节-结语-参考文献；文献综述式并列（"马长寿认为……；罗新认为……"）；论证链"据《魏书》记载……""由此可以推测……""不难看出……"。
4. 智库报告类：政策依据先行（文件号、讲话原文）；"一是……二要……三是……"或"①②③"措施清单；分步走"第一步……第二步……"。

三、真人高频词（改写时优先注入，每300字≥2处）
连接过渡：截止到/截至/相继/先后/累计/共计/究其原因/由此可见/不难看出/概括起来说/总的说来/总的来看/与此同时/在此基础上
口语主观：说实在的/坦白讲/必须十分清醒地认识到/教训十分深刻/干了不少工作/收效甚微/寥寥无几/步履维艰/原地踏步/虎视眈眈/异军突起/下猛药/啃硬骨头/说白了/毋庸讳言
程度动作：着力/切实/扎实/稳步/全力/大力/不断/逐步/进一步/相继出台/先后建成/累计完成/统筹推进
体制话语：贯彻落实/围绕/结合/依托/基于/按照/根据/产教融合/校企合作/转型发展/立德树人/应用型人才/内涵建设

四、AI痕迹黑名单（出现即除）
词：综上所述→概括起来说；总而言之→总的来看；值得注意的是→需要指出的是；随着……的快速发展→近年来……发展很快；在当今社会→当今社会；赋能→支撑/带动/助力；抓手→着力点/突破口；闭环→形成完整链条；生态(滥用)→环境/格局；底层逻辑/颗粒度→删除；赛道→领域；范式→模式；维度(滥用)→方面；日益→越来越；愈发→越来越；旨在→目的是；致力于→着力于；显著提升→明显提高；有效促进→切实促进；深入推进→大力推进；全面落实→认真落实。
句式：开头套话"随着……飞速发展""在……大背景下""众所周知"→直接切入；结尾套话"相信在不久的将来""让我们共同期待""展望未来"→"总的说来"或直接收束；"首先/其次/再次/最后"四连→改为"第一，第二，第三""一是……二是……"并插入事实；过度工整排比→打破对称；"不仅……而且……"成对连用→拆句；每段第一句都是主题句→改为事实陈述或时间状语；无实体的抽象论述→必补数字日期案例。

五、朱雀检测对抗五步（目标：人工特征>40%，AI特征0%）
第1步 词汇置换：全文扫描黑名单逐词替换；每300字≥2-3个真人高频词；严禁赋能/抓手/闭环/底层逻辑/颗粒度残留。
第2步 句式打散：长短句交替，一段至少一句≤15字短句；保留"一逗到底"长句（真人长句45-80字逗号6+）；打破首先/其次四连模板。
第3步 注入具体性：每个抽象论断补具体锚点（数字/日期/文件号/人名/案例）；无真实事实时用"以我院为例"框架并向用户索取数据——不得编造。
第4步 结构重组：段落长短不均化；段首多样化（时间状语/数据/观点交替）；公文保持五级层级，总结保持成绩-问题-措施三段式。
第5步 注入人味：1-2处口语化主观评价；第一人称与机构视角（我院/我们/笔者）；真人收束句（"总的说来""概括起来说""不难看出"）；保留自然标点习惯，不制造错别字。

验收清单：AI黑名单词0处；真人词≥2处/300字；每段≥1处具体事实；段长方差明显（最长≥最短3倍）；短句占比≥10%；无"随着……发展""综上所述""相信在不久的将来"套话。`;

function apply(ctx) {
	const tools = [buildScanTool(), buildRewriteTool(), buildProfileTool()];
	ctx.effect(() => {
		const disposers = tools.map((tool) => ctx.tools.register(tool));
		return () => {
			disposers.forEach((d) => d());
		};
	}, "humanize-ai-draft: scan/rewrite/profile tools");
}

export { apply, inject, name };

import { applyBodyEdits } from './memory.js';

export const AUTHORING_SCHEMA = {
    name: 'CanonKeeperAuthoring', strict: true,
    value: { type: 'object', additionalProperties: false,
        properties: {
            edits: { type: 'array', maxItems: 6, items: { type: 'object', additionalProperties: false,
                properties: { old_text: { type: 'string' }, new_text: { type: 'string' }, reason: { type: 'string' } },
                required: ['old_text', 'new_text', 'reason'] } },
            additions: { type: 'array', maxItems: 3, items: { type: 'object', additionalProperties: false,
                properties: { text: { type: 'string' }, kind: { type: 'string', enum: ['hint', 'inference'] },
                    source_quote: { type: 'string' }, hint_quote: { type: 'string' },
                    confidence: { type: 'number', minimum: 0, maximum: 1 }, reason: { type: 'string' } },
                required: ['text', 'kind', 'source_quote', 'hint_quote', 'confidence', 'reason'] } },
            summary: { type: 'string' },
        }, required: ['edits', 'additions', 'summary'] },
};

export function buildAuthoringPrompt({ source, hint = '', established = '' }) {
    return `你是保守的角色设定编辑。任务是对用户原设定做少量补充与必要润色，输出候选方案，用户确认后才会保存。
优先级：原设定事实与限定 > 辅助提示所表达的真实补充意图 > 有可靠因果依据的推测。原设定已完整时可以不补充。

【润色】
原文默认保留。edits 最多 6 项，仅修正口语、明显语病等必要字词；old_text 必须是原设定中唯一存在的连续原文。保留身份、性别、数字、否定、程度、时间、条件和例外，禁止借润色改变事实或大段重写。较长的原设定不要全文复述。

【辅助提示】
提示可能很口语化、模糊或夸张，不要机械照抄或当作无限扩写的命令。理解其补充意图，将明确、与原设定相容的背景信息整理进 additions（kind=hint），同时给出逐字 hint_quote。不要只推测结论却漏掉提示提供的背景。不明确或冲突的地方写进 summary，不擅自覆盖原设定。
例如原设定为“角色A是病娇”，提示为“原生家庭不好，从小经历打骂”，要保留原设定，并适度整理童年家庭背景；不能仅补“行为极端”而丢掉家庭背景，也不能把不良童年与某种人格写成必然因果。

【推测】
只在存在值得补齐的空缺时补充少量直接后果。kind=inference 必须有明确因果机制、自评可信度至少 0.9，且不存在设定中的反例条件。90% 是保守筛选门槛，不是真实统计概率，不要伪造概率依据。
每项提供 source_quote 和/或 hint_quote，逐字引用原设定或辅助提示的依据，并在 reason 解释因果。禁止拿本次刚生成的补充继续推测；禁止凑数量。最多 3 条补充，每条最多 180 字，总长度不超过 ${additionBudget(source)} 字。
例如长期完全不做口腔清洁，在没有其他相反条件时，可保守考虑口气问题；不能顺势编造一串疾病或生活经历。
“长相漂亮、身材性感”不能推出“女性”；外貌、气质或刻板印象不决定性别、身份、取向等事实。高频共现不等于因果。身份性事实没有明确来源就保持未知。
既有剧情补充只作为约束检查，不重复添加，不修改。

只返回 JSON，字段遵守 schema。没有必要润色或补充时返回空数组。reason 和 summary 简短说明依据，不输出长篇思考。
<source>\n${source}\n</source>
<optional_hint>\n${hint}\n</optional_hint>
<established_facts>\n${established}\n</established_facts>`;
}

function additionBudget(source) {
    return Math.min(480, Math.max(120, Math.floor(String(source).length * 0.3)));
}

export function buildAuthoringDraft(source, hint, parsed) {
    if (!parsed || !Array.isArray(parsed.edits) || !Array.isArray(parsed.additions)
        || parsed.edits.length > 6 || parsed.additions.length > 3) throw new Error('补充结果格式或数量不合格，请重新生成');
    let text = source;
    if (parsed.edits.length) {
        const edited = applyBodyEdits(source, parsed.edits);
        if (!edited.applied) throw new Error(`润色范围不合格：${edited.errors.join('；')}`);
        text = edited.value;
    }
    let total = 0;
    const additions = [];
    for (const item of parsed.additions) {
        if (!item || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 180
            || typeof item.reason !== 'string' || !item.reason.trim()) throw new Error('补充缺少内容或依据');
        const sourceQuote = typeof item.source_quote === 'string' ? item.source_quote : '';
        const hintQuote = typeof item.hint_quote === 'string' ? item.hint_quote : '';
        if ((sourceQuote && !source.includes(sourceQuote)) || (hintQuote && !hint.includes(hintQuote))) throw new Error('补充引用的依据不在原文或辅助提示中');
        if (item.kind === 'hint') {
            if (hintQuote.trim().length < 2) throw new Error('辅助提示补充缺少逐字依据');
        } else if (item.kind === 'inference') {
            if (Math.max(sourceQuote.trim().length, hintQuote.trim().length) < 2
                || !Number.isFinite(item.confidence) || item.confidence < 0.9 || item.confidence > 1) throw new Error('推测的依据或可信度不足');
        } else throw new Error('未知的补充类型');
        const value = item.text.trim();
        if (text.includes(value) || additions.includes(value)) continue;
        total += value.length;
        if (total > additionBudget(source)) throw new Error('补充内容过多，请重新生成');
        additions.push(value);
    }
    return { text: [text, ...additions].join('\n\n'),
        explanation: [String(parsed.summary ?? '').slice(0, 500), ...parsed.additions.map(item => item.reason)].filter(Boolean).join('\n') };
}

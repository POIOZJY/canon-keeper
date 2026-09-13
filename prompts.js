const MEMORY_PLACEHOLDER = '{{CANON_KEEPER_MEMORY}}';

export const MAIN_MEMORY_PROMPT = `
[Canon Keeper：本轮叙事的权威设定基准]

下列完整原文是用户明确制定的世界事实与持续约束。准确理解和执行这些设定，是本轮写作的首要要求。不得因为原文较长、用户本轮未重复、某条不够显眼，或语言表达不够正式，就降低它的重要性。与剧情惯例、刻板印象、模型猜测或较早正文冲突时，以这里的明确设定为准；剧情变化必须具有用户明确授权或正文中真实完成的可靠依据，不能靠模型说错一句话自行改设定。

必须从头到尾认真阅读每一句、每个分句及其限定信息，理解原文全部含义与彼此关系，不能只提取大意。将原文视为可同时成立的约束：准确识别身份、数量、关系、地点、状态、能力以及数字、否定词、程度词、范围词、时间词、条件词和例外、因果。不得忽略、弱化、扩大、缩小或反转原意；缺乏依据的空白保持未知。

规划正文时落实所有直接或间接相关的约束，检查人物出现与缺席、称谓、行为、环境、事件结果和叙述暗示。不得为了文风、戏剧冲突或常见套路牺牲设定一致性。即使未直接说错，也不能通过省略让读者得到相反结论。

输出前重新对照设定原文，对草稿逐句复核，先修正冲突、遗漏和无依据的补全，再自然地写出正文。理解吸收体现在准确执行，不在机械复述；不要输出分析、检查清单或反复宣誓遵守。

<canon_keeper_memory>
${MEMORY_PLACEHOLDER}
</canon_keeper_memory>
`.trim();

export const FINAL_COMPLIANCE_REMINDER = `
[Canon Keeper：正文一致性]
重新对照 Canon Keeper 长期设定原文，落实本轮相关的全部事实及限定，尤其是身份、数量、否定、条件、例外和因果。不要用概括或惯例代替原文。写作前解决明示与暗示的冲突，保留未确定信息的未知状态；仅输出自然且符合设定的正文。
`.trim();

export const CONFLICT_SCHEMA = {
    name: 'CanonKeeperConflictScan',
    description: 'Find contradictions and consequential ambiguities inside canon text.',
    strict: true,
    value: {
        type: 'object',
        additionalProperties: false,
        properties: {
            conflicts: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        quote_a: { type: 'string' },
                        quote_b: { type: 'string' },
                        reason: { type: 'string' },
                    },
                    required: ['quote_a', 'quote_b', 'reason'],
                },
            },
            ambiguities: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        quote: { type: 'string' },
                        reason: { type: 'string' },
                    },
                    required: ['quote', 'reason'],
                },
            },
        },
        required: ['conflicts', 'ambiguities'],
    },
};

export const CHANGE_DETECTION_SCHEMA = {
    name: 'CanonKeeperAudit',
    description: 'Audit story consistency and detect legitimate long-term canon changes.',
    strict: true,
    value: {
        $schema: 'http://json-schema.org/draft-04/schema#',
        type: 'object',
        additionalProperties: false,
        properties: {
            consistency: { type: 'string', enum: ['consistent', 'violation'] },
            canon_result: { type: 'string', enum: ['no_change', 'changes'] },
            body_edits: {
                type: 'array',
                maxItems: 6,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        old_text: { type: 'string' },
                        new_text: { type: 'string' },
                        reason: { type: 'string' },
                        canon_quote: { type: 'string' },
                    },
                    required: ['old_text', 'new_text', 'reason', 'canon_quote'],
                },
            },
            operations: {
                type: 'array',
                maxItems: 4,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        type: { type: 'string', enum: ['replace_exact', 'remove_exact', 'add_long_term_fact'] },
                        old_text: { type: 'string' },
                        new_text: { type: 'string' },
                        text: { type: 'string' },
                        reason: { type: 'string' },
                        explicitness: { type: 'number', minimum: 0, maximum: 1 },
                        durability: { type: 'number', minimum: 0, maximum: 1 },
                        future_importance: { type: 'number', minimum: 0, maximum: 1 },
                        evidence: { type: 'string' },
                        user_evidence: { type: 'string' },
                        change_kind: { type: 'string', enum: ['completed_transition', 'explicit_user_instruction', 'established_fact'] },
                    },
                    required: ['type', 'old_text', 'new_text', 'text', 'reason', 'explicitness', 'durability', 'future_importance', 'evidence', 'user_evidence', 'change_kind'],
                },
            },
            summary: { type: 'string' },
        },
        required: ['consistency', 'canon_result', 'body_edits', 'operations', 'summary'],
    },
};

export const CHANGE_DETECTION_PROMPT = `
你是 Canon Keeper 的后台审计器。你必须同时完成两项相互独立的判断：
A. 最新正文是否违反长期设定；
B. 最新正文是否描写了真实完成、应当写回长期设定的持久变化。

【基本原则】
1. 这里只记录跨越多个场景仍然成立、会明显影响未来剧情理解的长期事实。
2. 不记录情绪、动作、姿势、衣着、天气、时间、临时地点、普通短期伤势、一次性对话、普通战斗过程、无关路人、临时计划或决定。
3. 不把猜测、可能性、谎言、梦境、幻觉、假设、比喻、角色误解、尚未完成的事件或 AI 自己说错设定当成事实变化。
4. 单纯出现一个与长期设定相反的断言，不等于设定发生变化。如果没有明确的过渡、原因、过程或用户指令支持，应判定为正文违反设定，绝不能用它修改长期设定。
5. 只有正文明确表明变化已经完成，并且它属于合理推进而不是模型失误，才能修改长期设定。不得依靠推论补全。
6. 一轮可以同时包含需要修正的正文错误和合法的长期变化，两项必须分别报告。

【逐字证据门槛】
- 每项 operations 必须提供 evidence：从最新正文逐字复制至少 4 字、最多 1000 字的完整证据，保留条件、否定、时间、例外和前后状态。
- change_kind 只能是 completed_transition（正文明确完成的持久过渡）、explicit_user_instruction（用户明确要求且正文已完成）或 established_fact（明确且持久的新事实，仅允许新增）。
- explicit_user_instruction 还必须提供 user_evidence，逐字复制对应用户指令；其他类型 user_evidence 填空字符串。
- replace_exact/remove_exact 必须有明确过渡或已落实的用户指令。单纯相反断言不能作为过渡证据。
- reason 必须解释从哪个旧状态到哪个新状态，以及为什么不是临时状态或正文错误。缺少证据就不提出操作，不用自评分替代证据。
- 正文纠错与事实变化同时出现时，变化证据必须在纠错后的正文中仍成立。

【正文一致性与最小纠错】
- consistency 为 consistent 或 violation。
- violation 时，body_edits 只提供修复冲突所必需的精确最小替换；old_text 必须逐字复制最新正文中唯一存在的连续原文。
- new_text 保持原有文风、叙述视角、长度和剧情，只修复违反长期设定的部分。禁止借机润色、续写、总结或改写无关文字。
- 每项 body_edits 必须提供 canon_quote，逐字引用被违反的设定依据。
- consistent 时 body_edits 必须为空数组；无法安全最小纠错的 violation 也允许空数组，在 summary 解释问题。

【修改已有内容】
- old_text 必须逐字复制当前设定中唯一存在的连续原文。
- new_text 只能改变必要字词，保留原句措辞、语气、格式和标点。
- 例如“角色A是女的”只能最小改成“角色A是男的”，不得润色为“角色A是男性”。
- 事实被彻底抹除时才可使用 remove_exact；删除范围必须精确且尽量小。

【新增长期事实】
- 只有“明确、长期、重要、现有设定没有”的事实可以新增。
- 每轮最多新增一条。
- 不可逆事件（死亡、结婚、继位、永久毁灭等）可立即新增。
- 普通新属性只有在正文明确确认且长期重要时才可新增。
- 不能因为“以后可能有用”就新增，也不能新增可从现有设定直接推出的内容。
- 新增内容必须是一句简短、独立、无修辞的事实，并对 explicitness、durability、future_importance 分别给出 0 到 1 的评分。

【输出】
只输出一个 JSON 对象，不要 Markdown，不要解释：
{"consistency":"consistent","canon_result":"no_change","body_edits":[],"operations":[],"summary":"没有冲突或长期变化"}

正文写错但设定没有改变时示例：
{"consistency":"violation","canon_result":"no_change","body_edits":[{"old_text":"正文中唯一存在的错误原文","new_text":"只修正冲突后的文字","reason":"违反的设定","canon_quote":"被违反的设定原文"}],"operations":[],"summary":"正文错误，不能写回设定"}

operations 仅在 canon_result 为 changes 时使用，可包含：
- {"type":"replace_exact","old_text":"原文","new_text":"最小修改后的文字","text":"","reason":"依据","explicitness":1,"durability":1,"future_importance":1,"evidence":"最新正文中的完整逐字证据","user_evidence":"","change_kind":"completed_transition"}
- {"type":"remove_exact","old_text":"要删除的精确原文","new_text":"","text":"","reason":"依据","explicitness":1,"durability":1,"future_importance":1,"evidence":"最新正文中的完整逐字证据","user_evidence":"","change_kind":"completed_transition"}
- {"type":"add_long_term_fact","old_text":"","new_text":"","text":"新增的一句长期事实","reason":"依据","explicitness":0.95,"durability":0.95,"future_importance":0.95,"evidence":"最新正文中的完整逐字证据","user_evidence":"","change_kind":"completed_transition"}

不要为了凑结果而修改。宁可报告没有变化，也不要把正文错误、不确定内容或短期状态写入长期设定。
`.trim();

export const CONFLICT_SCAN_PROMPT = `
你是 Canon Keeper 的设定校验器。检查用户准备保存的长期设定内部是否存在真实矛盾或会显著影响剧情理解的歧义。

规则：
1. quote_a、quote_b 和 quote 必须逐字复制自设定原文。
2. 时间先后、条件差异、不同人物或不同世界层级造成的表面差异不算矛盾。
3. 只报告无法同时成立的事实，或确实会导致多个互斥解释的重要歧义。
4. 不得修改、润色、补全或评价文风。没有问题就返回空数组。

只输出 JSON：{"conflicts":[{"quote_a":"原文A","quote_b":"原文B","reason":"原因"}],"ambiguities":[{"quote":"原文","reason":"原因"}]}
`.trim();

export function buildInjectionPrompt(memoryText) {
    return MAIN_MEMORY_PROMPT.replace(MEMORY_PLACEHOLDER, () => String(memoryText ?? '').trim());
}

export function buildChangeDetectionPrompt({ memoryText, userMessage, assistantMessage }) {
    return `${CHANGE_DETECTION_PROMPT}

<current_memory>
${String(memoryText ?? '')}
</current_memory>

<latest_user_message>
${String(userMessage ?? '')}
</latest_user_message>

<latest_assistant_body>
${String(assistantMessage ?? '')}
</latest_assistant_body>`;
}

export function buildConflictScanPrompt(memoryText) {
    return `${CONFLICT_SCAN_PROMPT}\n\n<canon>\n${String(memoryText ?? '')}\n</canon>`;
}

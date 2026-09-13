export const STATE_VERSION = 3;
export const AUTO_SECTION_TITLE = '【剧情确认的长期补充】';
let idSequence = 0;

const DEFAULTS = Object.freeze({
    version: STATE_VERSION,
    enabled: true,
    autoUpdate: true,
    preflightEnabled: true,
    autoCorrect: true,
    conflictCheck: true,
    allowAdditions: true,
    additionRatio: 0.25,
    baselineText: '',
    transactions: [],
    analyzed: [],
    revisions: [],
    relevance: null,
    conflictReport: null,
    updatedAt: 0,
    serial: 0,
    corrections: [],
});

export function createEmptyState() {
    return structuredClone(DEFAULTS);
}

export function normalizeState(raw) {
    const state = { ...createEmptyState(), ...(raw && typeof raw === 'object' ? raw : {}) };
    state.version = STATE_VERSION;
    state.enabled = state.enabled !== false;
    state.autoUpdate = state.autoUpdate !== false;
    state.preflightEnabled = state.preflightEnabled !== false;
    state.autoCorrect = state.autoCorrect !== false;
    state.conflictCheck = state.conflictCheck !== false;
    state.allowAdditions = state.allowAdditions !== false;
    state.additionRatio = clampNumber(state.additionRatio, 0.05, 1, 0.25);
    state.baselineText = String(state.baselineText ?? '');
    state.transactions = Array.isArray(state.transactions) ? state.transactions.filter(Boolean) : [];
    state.analyzed = Array.isArray(state.analyzed) ? state.analyzed.filter(Boolean).slice(-1000) : [];
    state.revisions = Array.isArray(state.revisions) ? state.revisions.filter(Boolean).slice(-20) : [];
    state.relevance = state.relevance && typeof state.relevance === 'object' ? state.relevance : null;
    state.conflictReport = state.conflictReport && typeof state.conflictReport === 'object' ? state.conflictReport : null;
    state.updatedAt = Number(state.updatedAt) || 0;
    state.serial = Number(state.serial) || 0;
    state.corrections = Array.isArray(state.corrections) ? state.corrections.filter(Boolean).slice(-20) : [];
    return state;
}

function clampNumber(value, min, max, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

export function hashText(value) {
    const text = String(value ?? '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export function messageFingerprint(message) {
    if (!message || typeof message !== 'object') return '';
    return hashText(JSON.stringify([
        message.send_date ?? '',
        message.name ?? '',
        message.mes ?? '',
        message.swipe_id ?? '',
    ]));
}

export function getActiveAssistantFingerprints(chat) {
    return new Set((Array.isArray(chat) ? chat : [])
        .filter(message => message && !message.is_user && !message.is_system)
        .map(messageFingerprint)
        .filter(Boolean));
}

function countExact(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let offset = 0;
    while ((offset = haystack.indexOf(needle, offset)) !== -1) {
        count += 1;
        offset += Math.max(1, needle.length);
    }
    return count;
}

function normalizeFact(value) {
    return String(value ?? '')
        .toLocaleLowerCase()
        .replace(/[\s，。！？、；：“”‘’（）()《》〈〉【】\-—…,.!?;:'"`]/g, '');
}

function editSize(oldText, newText) {
    let prefix = 0;
    while (prefix < Math.min(oldText.length, newText.length) && oldText[prefix] === newText[prefix]) prefix++;
    let suffix = 0;
    while (suffix < Math.min(oldText.length, newText.length) - prefix
        && oldText.at(-1 - suffix) === newText.at(-1 - suffix)) suffix++;
    return oldText.length + newText.length - 2 * (prefix + suffix);
}

function isMinimalReplacement(oldText, newText) {
    return Boolean(newText)
        && Math.abs(newText.length - oldText.length) <= Math.max(4, Math.ceil(oldText.length * 0.25))
        && editSize(oldText, newText) <= Math.max(4, Math.min(80, Math.ceil(Math.max(oldText.length, newText.length) * 0.65)));
}

export function applyBodyEdits(body, rawEdits, { memoryText } = {}) {
    const original = String(body ?? '');
    const edits = Array.isArray(rawEdits) ? rawEdits : [];
    const errors = [];
    const replacements = [];
    let budget = 0;
    if (!edits.length || edits.length > 6) errors.push('正文修正数量不合格');
    for (const raw of edits.slice(0, 6)) {
        const oldText = String(raw?.old_text ?? '');
        const newText = String(raw?.new_text ?? '');
        const start = original.indexOf(oldText);
        if (!oldText || oldText.length > 600 || newText.length > 900 || oldText === newText
            || countExact(original, oldText) !== 1 || !isMinimalReplacement(oldText, newText)) {
            errors.push('正文修正必须是唯一原文的精确最小替换');
            continue;
        }
        if (memoryText !== undefined && (!raw.canon_quote || !String(memoryText).includes(raw.canon_quote))) {
            errors.push('正文纠错缺少逐字设定依据');
            continue;
        }
        if (replacements.some(item => start < item.end && start + oldText.length > item.start)) {
            errors.push('正文修正范围重叠');
            continue;
        }
        budget += editSize(oldText, newText);
        replacements.push({ start, end: start + oldText.length, newText });
    }
    if (budget > Math.max(12, Math.min(160, Math.ceil(original.length * 0.15)))) errors.push('整轮正文改动过大');
    if (errors.length) return { value: original, applied: false, errors };
    let value = original;
    for (const item of replacements.sort((a, b) => b.start - a.start)) {
        value = value.slice(0, item.start) + item.newText + value.slice(item.end);
    }
    return { value, applied: value !== original, errors: [] };
}

export function validateExactExcerpts(memoryText, rawExcerpts, { maxItems = 12, maxChars = 5000 } = {}) {
    const memory = String(memoryText ?? '');
    const excerpts = [];
    let total = 0;
    for (const raw of Array.isArray(rawExcerpts) ? rawExcerpts : []) {
        const excerpt = String(raw ?? '').trim();
        if (!excerpt || !memory.includes(excerpt)) continue;
        // Expand to whole paragraphs: conditions and exceptions may follow a sentence.
        // Ambiguous occurrences are not strengthened without a unique location.
        if (countExact(memory, excerpt) !== 1) continue;
        const start = memory.indexOf(excerpt);
        const left = memory.lastIndexOf('\n', start - 1) + 1;
        const nextLine = memory.indexOf('\n', start + excerpt.length);
        const expanded = memory.slice(left, nextLine < 0 ? memory.length : nextLine).trim();
        if (!expanded || expanded.length > maxChars || excerpts.includes(expanded)) continue;
        if (excerpts.length >= maxItems || total + expanded.length > maxChars) continue;
        excerpts.push(expanded);
        total += expanded.length;
    }
    return excerpts;
}

export function addRevision(state, text, { kind = 'snapshot', note = '', sourceFingerprint = '' } = {}) {
    if (!state || typeof state !== 'object') return null;
    state.revisions = Array.isArray(state.revisions) ? state.revisions : [];
    const value = String(text ?? '');
    const previous = state.revisions[state.revisions.length - 1];
    const snapshot = snapshotState(state);
    const signature = snapshot => snapshot ? JSON.stringify({ ...snapshot, analyzed: undefined }) : '';
    if (previous?.text === value && signature(previous.snapshot) === signature(snapshot)) return previous;
    const revision = {
        id: `rev-${Date.now()}-${++idSequence}`,
        at: Date.now(),
        kind,
        note: String(note).slice(0, 300),
        sourceFingerprint: String(sourceFingerprint ?? ''),
        text: value,
        snapshot,
    };
    state.revisions.push(revision);
    state.revisions = state.revisions.slice(-20);
    return revision;
}

export function normalizeApiBaseUrl(value) {
    const input = String(value ?? '').trim();
    if (!input) return '';
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API URL 必须使用 http 或 https');
    if (url.username || url.password) throw new Error('请在密钥框填写认证信息，不要把密钥写进 URL');
    url.hash = '';
    url.search = '';
    url.pathname = url.pathname
        .replace(/\/(?:chat\/completions|completions)\/?$/i, '')
        .replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
}

export function extractModelIds(payload) {
    const candidates = Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.models)
            ? payload.models
            : Array.isArray(payload?.data?.data)
                ? payload.data.data
                : [];
    return [...new Set(candidates
        .map(item => typeof item === 'string' ? item : item?.id ?? item?.name)
        .map(value => String(value ?? '').trim())
        .filter(Boolean))]
        .sort((a, b) => a.localeCompare(b));
}

function cloneMaterialized(materialized) {
    return {
        userText: String(materialized.userText ?? ''),
        additions: (materialized.additions ?? []).map(item => ({ ...item })),
    };
}

function locateExact(materialized, oldText) {
    const userCount = countExact(materialized.userText, oldText);
    const additionMatches = [];
    materialized.additions.forEach((item, index) => {
        const count = countExact(item.text, oldText);
        if (count) additionMatches.push({ index, count });
    });
    const total = userCount + additionMatches.reduce((sum, item) => sum + item.count, 0);
    if (total !== 1) return null;
    if (userCount === 1) return { kind: 'user' };
    return { kind: 'addition', index: additionMatches[0].index };
}

function applyOperation(materialized, operation, sourceFingerprint) {
    if (!operation || !['replace_exact', 'remove_exact', 'add_long_term_fact'].includes(operation.type)) return { ok: false, error: '无效事务操作', value: materialized };
    const next = cloneMaterialized(materialized);

    if (operation.type === 'add_long_term_fact') {
        const normalized = normalizeFact(operation.text);
        const duplicate = normalizeFact(formatEffectiveMemory(next)).includes(normalized);
        if (!normalized || duplicate) return { ok: false, error: '新增内容为空或重复', value: materialized };
        next.additions.push({
            id: operation.id,
            text: operation.text,
            reason: operation.reason,
            sourceFingerprint,
        });
        return { ok: true, value: next };
    }

    const oldText = String(operation.old_text ?? '');
    const target = locateExact(next, oldText);
    if (!target) return { ok: false, error: '待修改原文不存在或出现多次', value: materialized };
    const replacement = operation.type === 'remove_exact' ? '' : String(operation.new_text ?? '');

    if (target.kind === 'user') {
        next.userText = next.userText.replace(oldText, () => replacement);
    } else {
        next.additions[target.index].text = next.additions[target.index].text.replace(oldText, () => replacement);
        if (!next.additions[target.index].text.trim()) next.additions.splice(target.index, 1);
    }
    return { ok: true, value: next };
}

export function materializeState(stateInput, activeFingerprints = new Set()) {
    const state = normalizeState(stateInput);
    let value = { userText: state.baselineText, additions: [] };
    const appliedTransactionIds = [];
    const skipped = [];

    const ranks = new Map([...activeFingerprints].map((fingerprint, index) => [fingerprint, index]));
    const ordered = [...state.transactions].sort((a, b) => (ranks.get(a.sourceFingerprint) ?? Infinity) - (ranks.get(b.sourceFingerprint) ?? Infinity));
    for (const transaction of ordered) {
        if (!activeFingerprints.has(transaction.sourceFingerprint)) continue;
        if (!Array.isArray(transaction.operations) || (transaction.dependsOn !== undefined
            && (!Array.isArray(transaction.dependsOn) || transaction.dependsOn.some(id => !appliedTransactionIds.includes(id))))) {
            skipped.push({ transactionId: transaction.id, error: '依赖事务已撤回，需要重查' });
            continue;
        }
        let candidate = cloneMaterialized(value);
        let valid = true;
        for (const operation of transaction.operations ?? []) {
            const result = applyOperation(candidate, operation, transaction.sourceFingerprint);
            if (!result.ok) {
                valid = false;
                skipped.push({ transactionId: transaction.id, error: result.error });
                break;
            }
            candidate = result.value;
        }
        if (valid) {
            value = candidate;
            appliedTransactionIds.push(transaction.id);
        }
    }

    return { ...value, appliedTransactionIds, skipped };
}

export function formatEffectiveMemory(materialized) {
    const userText = String(materialized?.userText ?? '').trim();
    const additions = (materialized?.additions ?? [])
        .map(item => String(item.text ?? '').trim())
        .filter(Boolean);
    if (!additions.length) return userText;
    const autoText = `${AUTO_SECTION_TITLE}\n${additions.map(text => `- ${text}`).join('\n')}`;
    return userText ? `${userText}\n\n${autoText}` : autoText;
}

function sanitizeOperation(raw, index) {
    if (!raw || typeof raw !== 'object') return null;
    const type = String(raw.type ?? '');
    const evidence = { evidence: String(raw.evidence ?? ''), user_evidence: String(raw.user_evidence ?? ''), change_kind: String(raw.change_kind ?? '') };
    const reason = String(raw.reason ?? '').trim().slice(0, 300);
    if (type === 'replace_exact') {
        return {
            id: `op-${index}`,
            type,
            old_text: String(raw.old_text ?? ''),
            new_text: String(raw.new_text ?? ''),
            reason,
            ...evidence,
        };
    }
    if (type === 'remove_exact') {
        return { id: `op-${index}`, type, old_text: String(raw.old_text ?? ''), reason, ...evidence };
    }
    if (type === 'add_long_term_fact') {
        return {
            id: `fact-${index}`,
            type,
            text: String(raw.text ?? '').trim(),
            reason,
            explicitness: Number(raw.explicitness),
            durability: Number(raw.durability),
            future_importance: Number(raw.future_importance),
            ...evidence,
        };
    }
    return null;
}

export function validateTransaction({ state: stateInput, activeFingerprints, sourceFingerprint, sourceIndex, rawOperations, assistantMessage = '', userMessage = '' }) {
    const state = normalizeState(stateInput);
    const errors = [];
    const providedOperations = Array.isArray(rawOperations) ? rawOperations : [];
    if (providedOperations.length > 4) errors.push('单轮操作数量超过上限');
    const operations = providedOperations.slice(0, 4).map((operation, index) => {
        const sanitized = sanitizeOperation(operation, index);
        if (!sanitized) errors.push('包含未知或无效的操作类型');
        return sanitized;
    }).filter(Boolean);
    let materialized = materializeState(state, activeFingerprints);
    const accepted = [];
    let additionCount = 0;
    let changedChars = 0;
    const dependsOn = [...materialized.appliedTransactionIds];

    for (const operation of operations) {
        const kinds = operation.type === 'add_long_term_fact'
            ? ['completed_transition', 'explicit_user_instruction', 'established_fact']
            : ['completed_transition', 'explicit_user_instruction'];
        if (!operation.reason || operation.evidence.trim().length < 4 || operation.evidence.length > 1000
            || !String(assistantMessage).includes(operation.evidence) || !kinds.includes(operation.change_kind)
            || (operation.change_kind === 'explicit_user_instruction'
                && (operation.user_evidence.trim().length < 2 || !String(userMessage).includes(operation.user_evidence)))) {
            errors.push('变化缺少最新正文中的逐字证据或合法变化类型');
            continue;
        }
        if (operation.type === 'add_long_term_fact') {
            additionCount += 1;
            const scores = [operation.explicitness, operation.durability, operation.future_importance];
            const additionChars = materialized.additions.reduce((sum, item) => sum + item.text.length, 0);
            const additionBudget = Math.floor(materialized.userText.length * state.additionRatio);
            if (!state.allowAdditions) errors.push('已关闭自动新增');
            else if (additionCount > 1) errors.push('每轮最多新增一条');
            else if (operation.text.length < 4 || operation.text.length > 180 || /[\r\n]/.test(operation.text)) errors.push('新增事实长度或格式不合格');
            else if (scores.some(score => !Number.isFinite(score) || score < 0.9 || score > 1)) errors.push('新增事实评分不足');
            else if (materialized.additions.length >= 50 || additionChars + operation.text.length > additionBudget) errors.push('自动补充区已达到上限');
            else {
                const result = applyOperation(materialized, operation, sourceFingerprint);
                if (result.ok) {
                    accepted.push(operation);
                    materialized = result.value;
                } else errors.push(result.error);
            }
            continue;
        }

        const oldText = operation.old_text;
        if (!oldText || oldText.length > 400) {
            errors.push('待修改原文为空或过长');
            continue;
        }
        if (operation.type === 'replace_exact') {
            if (!operation.new_text || operation.new_text === oldText || operation.new_text.length > 400) {
                errors.push('替换文本为空、未变化或过长');
                continue;
            }
            if (!oldText.includes('\n') && operation.new_text.includes('\n')) {
                errors.push('不允许把单行原文扩写为多行');
                continue;
            }
            if (!isMinimalReplacement(oldText, operation.new_text)) {
                errors.push('替换范围不是最小修改');
                continue;
            }
        }
        changedChars += operation.type === 'remove_exact' ? oldText.length : editSize(oldText, operation.new_text);
        if ((operation.type === 'remove_exact' && oldText.length > 80)
            || changedChars > Math.max(12, Math.min(120, Math.ceil(state.baselineText.length * 0.15)))) {
            errors.push('整轮设定改动过大');
            continue;
        }
        const result = applyOperation(materialized, operation, sourceFingerprint);
        if (result.ok) {
            accepted.push(operation);
            materialized = result.value;
        } else errors.push(result.error);
    }

    // 同一轮候选修改必须整体通过，防止模型输出中只有部分内容被意外采纳。
    if (!accepted.length || errors.length) return { transaction: null, errors };
    const now = Date.now();
    accepted.forEach((operation, index) => {
        operation.id = `${sourceFingerprint}-${now}-${index}`;
    });
    return {
        transaction: {
            id: `tx-${sourceFingerprint}-${now}-${++idSequence}`,
            sourceFingerprint,
            sourceIndex,
            dependsOn,
            createdAt: now,
            operations: accepted,
        },
        errors,
    };
}

export function parseModelJson(value) {
    const text = String(value ?? '').trim();
    if (!text) return null;
    if (/^(?:no[_\s-]?change|无(?:长期设定)?变化|没有(?:长期设定)?变化|无需修改|不需要修改)[。.!！]?$/i.test(text)) {
        return { result: 'no_change', operations: [] };
    }
    const unfenced = text
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    try {
        return JSON.parse(unfenced);
    } catch {
        let depth = 0;
        let start = -1;
        let inString = false;
        let escaped = false;
        for (let index = 0; index < unfenced.length; index += 1) {
            const char = unfenced[index];
            if (inString) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') inString = false;
                continue;
            }
            if (char === '"') {
                inString = true;
                continue;
            }
            if (char === '{') {
                if (depth === 0) start = index;
                depth += 1;
            } else if (char === '}' && depth > 0) {
                depth -= 1;
                if (depth === 0 && start !== -1) {
                    try {
                        return JSON.parse(unfenced.slice(start, index + 1));
                    } catch {
                        start = -1;
                    }
                }
            }
        }
        return null;
    }
}

export function resolveContextLimit(ctx = {}) {
    const chatCompletionLimit = Number(ctx.chatCompletionSettings?.openai_max_context);
    const genericLimit = Number(ctx.maxContext);

    // OpenAI-compatible Chat Completion providers (including DeepSeek) keep
    // their context setting separately from the generic completion setting.
    if (ctx.mainApi === 'openai' && Number.isFinite(chatCompletionLimit) && chatCompletionLimit > 0) {
        return chatCompletionLimit;
    }
    return Number.isFinite(genericLimit) && genericLimit > 0 ? genericLimit : 0;
}


export function snapshotState(state) {
    return structuredClone({ baselineText: state.baselineText, transactions: state.transactions,
        analyzed: state.analyzed, corrections: state.corrections ?? [] });
}

export function restoreRevision(state, revision) {
    if (revision.snapshot) Object.assign(state, structuredClone(revision.snapshot));
    else Object.assign(state, { baselineText: revision.text, transactions: [], analyzed: [], corrections: [] });
    state.relevance = null;
    state.conflictReport = null;
}

export function rebaseState(state, text, activeFingerprints) {
    const current = materializeState(state, activeFingerprints);
    // Preserve confirmed additions and their source links while accepting manual user text.
    state.baselineText = String(text);
    state.transactions = current.additions.map((item, index) => ({
        id: `rebased-${Date.now()}-${index}`, sourceFingerprint: item.sourceFingerprint,
        sourceIndex: state.transactions.find(tx => tx.sourceFingerprint === item.sourceFingerprint)?.sourceIndex ?? 0,
        operations: [{ type: 'add_long_term_fact', id: item.id, text: item.text, reason: item.reason }],
    }));
    state.relevance = null;
    state.conflictReport = null;
}

export function parseBackup(payload) {
    if (!payload || payload.schema !== 'canon_keeper_state' || !payload.state
        || ![2, STATE_VERSION].includes(payload.state.version)) throw new Error('不是受支持的 Canon Keeper 备份');
    const raw = payload.state;
    const checkCore = value => {
        if (!value || typeof value.baselineText !== 'string' || value.baselineText.length > 1000000
            || !Array.isArray(value.transactions) || !Array.isArray(value.analyzed)) throw new Error('备份状态格式无效');
        for (const tx of value.transactions) {
            if (!tx || typeof tx.id !== 'string' || typeof tx.sourceFingerprint !== 'string'
                || !Array.isArray(tx.operations) || !tx.operations.length || tx.operations.length > 4
                || (tx.dependsOn !== undefined && (!Array.isArray(tx.dependsOn) || tx.dependsOn.some(id => typeof id !== 'string')))) throw new Error('备份事务格式无效');
            for (const op of tx.operations) {
                if (!op || !['replace_exact', 'remove_exact', 'add_long_term_fact'].includes(op.type)
                    || (op.type === 'add_long_term_fact' ? typeof op.text !== 'string' || !op.text.trim()
                        : typeof op.old_text !== 'string' || !op.old_text || (op.type === 'replace_exact' && typeof op.new_text !== 'string'))) throw new Error('备份操作格式无效');
            }
        }
        if (value.analyzed.some(item => !item || typeof item.fingerprint !== 'string')) throw new Error('备份检查记录无效');
        if (value.corrections !== undefined && (!Array.isArray(value.corrections) || value.corrections.some(item => !item
            || typeof item.id !== 'string' || typeof item.before !== 'string' || typeof item.after !== 'string'
            || typeof item.afterFingerprint !== 'string'))) throw new Error('备份纠错记录无效');
        for (const correction of value.corrections ?? []) {
            if (correction.priorTransactions !== undefined) checkCore({ baselineText: '', transactions: correction.priorTransactions, analyzed: [] });
        }
    };
    checkCore(raw);
    if (raw.revisions !== undefined && (!Array.isArray(raw.revisions) || raw.revisions.some(item => !item
        || typeof item.id !== 'string' || typeof item.text !== 'string'))) throw new Error('备份版本记录无效');
    for (const revision of raw.revisions ?? []) if (revision.snapshot) checkCore(revision.snapshot);
    const state = normalizeState(structuredClone(raw));
    // Relevance/conflict reports are ephemeral and must be revalidated locally.
    state.relevance = null;
    state.conflictReport = null;
    materializeState(state, new Set(state.transactions.map(tx => tx.sourceFingerprint)));
    return state;
}

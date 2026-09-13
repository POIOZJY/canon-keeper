import { AUTHORING_SCHEMA, buildAuthoringPrompt, buildAuthoringDraft } from './authoring.js';
import {
    addRevision,
    parseBackup,
    rebaseState,
    restoreRevision,
    applyBodyEdits,
    createEmptyState,
    formatEffectiveMemory,
    getActiveAssistantFingerprints,
    hashText,
    materializeState,
    messageFingerprint,
    normalizeState,
    parseModelJson,
    resolveContextLimit,
    validateTransaction,
} from './memory.js';
import {
    activeApiLabel,
    clearAuxApi,
    connectAuxApi,
    getGlobalSettings,
    hasAuxApi,
    requestPluginCompletion,
    selectAuxModel,
} from './api-client.js';
import {
    buildConflictScanPrompt,
    buildChangeDetectionPrompt,
    buildInjectionPrompt,
    CHANGE_DETECTION_SCHEMA,
    CONFLICT_SCHEMA,
    FINAL_COMPLIANCE_REMINDER,
} from './prompts.js';

const MODULE_ID = 'canon_keeper';
const MODULE_PATH = 'third-party/canon-keeper';
const STATE_KEY = 'canon_keeper_state';
const MEMORY_PROMPT_KEY = 'canon_keeper_main_memory';
const REMINDER_PROMPT_KEY = 'canon_keeper_final_compliance';
const POSITION_IN_PROMPT = 0;
const POSITION_IN_CHAT = 1;
const ROLE_SYSTEM = 0;
const INJECTION_DEPTH = 0;

const pendingAssistants = new Map();
const stateOwners = new WeakMap();
const drafts = new Map();
let chatEpoch = 0;
let pluginRequestDepth = 0;
const activeRequests = new Map();
let generationEpoch = 0;
let authoringSession = null;
let outgoingDiagnostic = null;
let generationActive = false;
let drainTimer = null;
let tokenDisplaySerial = 0;
let workQueue = Promise.resolve();
let uiReady = false;
const structuredOutputSupport = new Map();

function context() {
    return SillyTavern.getContext();
}

function hasOpenChat(ctx = context()) {
    return Boolean(ctx.groupId) || (ctx.characterId !== undefined && ctx.characterId !== null);
}

function chatKey(ctx = context()) {
    return `${ctx.groupId ?? ''}:${ctx.characterId ?? ''}:${ctx.getCurrentChatId?.() ?? ''}`;
}

function captureScope() {
    const ctx = context();
    return { epoch: chatEpoch, metadata: ctx.chatMetadata, key: chatKey(ctx) };
}

function scopeIsCurrent(scope) {
    const ctx = context();
    return scope && hasOpenChat(ctx) && scope.epoch === chatEpoch
        && scope.metadata === ctx.chatMetadata && scope.key === chatKey(ctx);
}

function getState({ create = true, readOnly = false } = {}) {
    const ctx = context();
    if (!hasOpenChat(ctx)) return null;
    const raw = ctx.chatMetadata?.[STATE_KEY];
    if (!raw && !create) return null;
    // Reads never replace live state. A detached draft is committed only if its version is current.
    const state = normalizeState(readOnly ? raw : structuredClone(raw ?? createEmptyState()));
    if (readOnly) return state;
    stateOwners.set(state, { scope: captureScope(), serial: Number(raw?.serial) || 0 });
    return state;
}

function stateIsCurrent(state) {
    const owner = stateOwners.get(state);
    return owner && scopeIsCurrent(owner.scope)
        && (Number(context().chatMetadata?.[STATE_KEY]?.serial) || 0) === owner.serial;
}

async function saveState(state) {
    if (!stateIsCurrent(state)) return false;
    const owner = stateOwners.get(state);
    const ctx = context();
    state.updatedAt = Date.now();
    state.serial = owner.serial + 1;
    ctx.chatMetadata[STATE_KEY] = structuredClone(state);
    owner.serial = state.serial;
    await ctx.saveMetadata();
    return stateIsCurrent(state);
}

function getMaterialized(state = getState({ readOnly: true })) {
    if (!state) return { userText: '', additions: [], appliedTransactionIds: [], skipped: [] };
    return materializeState(state, getActiveAssistantFingerprints(context().chat));
}

function refreshInjection() {
    const ctx = context();
    const state = getState({ create: false, readOnly: true });
    const effective = state ? formatEffectiveMemory(getMaterialized(state)) : '';
    const memoryPrompt = state?.enabled && effective ? buildInjectionPrompt(effective) : '';
    const reminderPrompt = memoryPrompt ? FINAL_COMPLIANCE_REMINDER : '';

    // 完整设定进入主提示区，覆盖对 system 消息位置处理不同的 API。
    ctx.setExtensionPrompt(MEMORY_PROMPT_KEY, memoryPrompt, POSITION_IN_PROMPT, INJECTION_DEPTH, false, ROLE_SYSTEM);
    // Clear any excerpt prompt left by an older version during hot reload.
    ctx.setExtensionPrompt('canon_keeper_relevant_excerpts', '', POSITION_IN_CHAT, INJECTION_DEPTH, false, ROLE_SYSTEM);
    // 简短核对规则放在聊天最末端，避免长设定导致开头指令失去注意力。
    ctx.setExtensionPrompt(REMINDER_PROMPT_KEY, reminderPrompt, POSITION_IN_CHAT, INJECTION_DEPTH, false, ROLE_SYSTEM);
    return memoryPrompt ? [memoryPrompt, reminderPrompt].filter(Boolean).join('\n\n') : '';
}

function setStatus(text, kind = 'idle') {
    const element = document.querySelector('#ck_status');
    if (!element) return;
    element.textContent = text;
    element.dataset.kind = kind;
}

function escapeHtml(value) {
    const element = document.createElement('div');
    element.textContent = String(value ?? '');
    return element.innerHTML;
}

async function updateTokenDisplay(effectiveText) {
    const renderSerial = ++tokenDisplaySerial;
    const target = document.querySelector('#ck_tokens');
    if (!target) return;
    if (!effectiveText) {
        target.textContent = '计划注入文本：0 tokens';
        target.classList.remove('ck-warning');
        return;
    }
    try {
        const ctx = context();
        const count = await ctx.getTokenCountAsync(effectiveText);
        if (renderSerial !== tokenDisplaySerial) return;
        const contextLimit = resolveContextLimit(ctx);
        const ratio = contextLimit ? count / contextLimit : 0;
        target.textContent = contextLimit
            ? `计划注入文本：${count.toLocaleString()} tokens / 酒馆设置上限 ${contextLimit.toLocaleString()} tokens（约 ${(ratio * 100).toFixed(1)}%）`
            : `计划注入文本：${count.toLocaleString()} tokens（未读取到上下文上限）`;
        target.classList.toggle('ck-warning', ratio > 0.3);
    } catch {
        if (renderSerial !== tokenDisplaySerial) return;
        target.textContent = `计划注入文本：约 ${effectiveText.length} 字符`;
    }
}

function renderAdditions(materialized) {
    const container = document.querySelector('#ck_additions');
    if (!container) return;
    if (!materialized.additions.length) {
        container.innerHTML = '<div class="ck-empty">暂无剧情确认的长期补充</div>';
        return;
    }
    container.innerHTML = materialized.additions
        .map(item => `<div class="ck-fact"><span>${escapeHtml(item.text)}</span></div>`)
        .join('');
}

function formatTime(value) {
    const date = new Date(Number(value));
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : '未知时间';
}

function renderConflictReport(state) {
    const container = document.querySelector('#ck_conflicts');
    if (!container) return;
    const report = state.conflictReport;
    if (!report) {
        container.innerHTML = '<div class="ck-empty">保存新基准后可自动检查设定内部冲突。</div>';
        return;
    }
    const conflicts = Array.isArray(report.conflicts) ? report.conflicts : [];
    const ambiguities = Array.isArray(report.ambiguities) ? report.ambiguities : [];
    if (!conflicts.length && !ambiguities.length) {
        const raw = report.rawOutput ? `<details class="ck-raw"><summary>查看检查原始输出</summary><pre>${escapeHtml(report.rawOutput)}</pre></details>` : '';
        container.innerHTML = `<div class="ck-empty">${escapeHtml(formatTime(report.at))}：未发现明确冲突或重要歧义。</div>${raw}`;
        return;
    }
    const entries = [
        ...conflicts.map(item => `<div class="ck-conflict"><strong>冲突</strong><div>${escapeHtml(item.quote_a)} ↔ ${escapeHtml(item.quote_b)}</div><small>${escapeHtml(item.reason)}</small></div>`),
        ...ambiguities.map(item => `<div class="ck-conflict"><strong>重要歧义</strong><div>${escapeHtml(item.quote)}</div><small>${escapeHtml(item.reason)}</small></div>`),
    ].join('');
    const raw = report.rawOutput ? `<details class="ck-raw"><summary>查看检查原始输出</summary><pre>${escapeHtml(report.rawOutput)}</pre></details>` : '';
    container.innerHTML = `${entries}${raw}`;
}

function renderRevisions(state) {
    const container = document.querySelector('#ck_revisions');
    if (!container) return;
    const revisions = [...state.revisions].reverse();
    if (!revisions.length) {
        container.innerHTML = '<div class="ck-empty">暂无设定版本。</div>';
        return;
    }
    container.innerHTML = revisions.map(revision => `
        <div class="ck-revision">
            <div><strong>${escapeHtml(revision.kind === 'auto_change' ? '自动变化后' : revision.kind === 'manual_save' ? '手动保存' : '历史快照')}</strong> · ${escapeHtml(formatTime(revision.at))}</div>
            ${revision.note ? `<small>${escapeHtml(revision.note)}</small>` : ''}
            <button class="ck-button ck-restore-revision" data-revision-id="${escapeHtml(revision.id)}">${revision.snapshot ? '恢复完整设定状态' : '旧版文字恢复（无来源账本）'}</button>
        </div>`).join('');
}

function renderApiSettings() {
    const ctx = context();
    const settings = getGlobalSettings(ctx);
    const urlInput = document.querySelector('#ck_aux_url');
    if (urlInput && document.activeElement !== urlInput) urlInput.value = settings.auxApi.url;
    const select = document.querySelector('#ck_aux_model');
    if (select) {
        const values = [...new Set([settings.auxApi.model, ...settings.auxApi.models].filter(Boolean))];
        select.replaceChildren(new Option(values.length ? '请选择模型' : '连接后加载模型列表', ''));
        values.forEach(model => select.add(new Option(model, model)));
        select.value = settings.auxApi.model;
        select.disabled = !settings.auxApi.connected || !values.length;
    }
    const status = document.querySelector('#ck_aux_status');
    if (status) {
        status.textContent = hasAuxApi(settings)
            ? `已启用：${settings.auxApi.model}（所有插件 AI 活动）`
            : settings.auxApi.connected
                ? '连接成功，请从列表选择模型'
                : '未配置：插件使用酒馆主 API';
        status.dataset.kind = hasAuxApi(settings) ? 'ok' : 'idle';
    }
}

function renderDiagnostics(state) {
    const container = document.querySelector('#ck_diagnostics');
    if (!container) return;
    const last = state.analyzed[state.analyzed.length - 1];
    container.innerHTML = `
        <div>插件 AI：${escapeHtml(activeApiLabel())}</div>
        <div>完整设定：主提示区 · system</div>
        <div>最终核对：聊天末端 · system</div>
        <div>最近后台结果：${escapeHtml(last ? analysisLabel(last.outcome) : '暂无')}</div>`;
}

function summarizeOperation(operation) {
    if (operation.type === 'add_long_term_fact') return `新增：${operation.text}`;
    if (operation.type === 'remove_exact') return `删除：${operation.old_text}`;
    return `替换：${operation.old_text} → ${operation.new_text}`;
}

function analysisLabel(outcome) {
    return {
        changed: '已更新长期设定',
        corrected: '已修正正文设定冲突',
        violation: '发现正文设定冲突，未自动改写',
        no_change: '没有长期变化',
        rejected: '候选修改未通过校验',
        error: '后台输出无法解析，设定未变',
        request_error: '后台请求失败，设定未变',
        baseline: '手动保存时已存在',
        cleared: '已清空自动记录',
        undone: '已撤销正文纠错',
    }[outcome] ?? '检查记录';
}

function renderHistory(state, materialized) {
    const container = document.querySelector('#ck_history');
    if (!container) return;
    const active = new Set(materialized.appliedTransactionIds);
    const analyses = [...state.analyzed].reverse().slice(0, 50);
    if (!analyses.length) {
        container.innerHTML = '<div class="ck-empty">暂无后台检查记录</div>';
        return;
    }
    container.innerHTML = analyses.map(analysis => {
        const transaction = [...state.transactions].reverse()
            .find(item => item.sourceFingerprint === analysis.fingerprint);
        const isActive = transaction ? active.has(transaction.id) : true;
        const operationText = transaction
            ? (transaction.operations ?? []).map(summarizeOperation).map(escapeHtml).join('<br>')
            : '';
        const position = Number.isInteger(Number(analysis.sourceIndex))
            ? ` · 消息位置 ${Number(analysis.sourceIndex) + 1}`
            : '';
        const note = analysis.note ? `<div class="ck-history-note">${escapeHtml(analysis.note)}</div>` : '';
        const raw = analysis.rawOutput
            ? `<details class="ck-raw"><summary>查看后台原始输出</summary><pre>${escapeHtml(analysis.rawOutput)}</pre></details>`
            : '';
        const skipped = transaction && materialized.skipped.find(item => item.transactionId === transaction.id);
        const lifecycle = transaction ? ` · ${isActive ? '生效中' : skipped ? '依赖变化或原文不再匹配，待重查' : '已随消息撤回'}` : '';
        const retry = getActiveAssistantFingerprints(context().chat).has(analysis.fingerprint)
            ? `<button class="ck-button ck-retry-message" data-fingerprint="${escapeHtml(analysis.fingerprint)}">重查此回复</button>` : '';
        return `<div class="ck-history-item ${isActive ? 'is-active' : 'is-inactive'}" data-outcome="${escapeHtml(analysis.outcome)}">
            <div><strong>${escapeHtml(analysisLabel(analysis.outcome))}</strong>${position}${lifecycle}</div>
            ${operationText ? `<div>${operationText}</div>` : ''}
            ${note}${raw}${retry}
        </div>`;
    }).join('');
}

async function renderState() {
    if (!uiReady) return;
    renderApiSettings();
    const state = hasOpenChat() ? getState({ readOnly: true }) : null;
    const textarea = document.querySelector('#ck_memory_text');
    const controls = document.querySelectorAll('.ck-requires-chat');
    controls.forEach(element => { element.disabled = !state; });
    document.querySelector('#ck_no_chat')?.classList.toggle('is-hidden', Boolean(state));
    if (!state) {
        if (textarea) textarea.value = '';
        renderAdditions({ additions: [] });
        document.querySelector('#ck_history').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_conflicts').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_revisions').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_corrections').innerHTML = '';
        document.querySelector('#ck_diagnostics').innerHTML = '<div>插件 AI：' + escapeHtml(activeApiLabel()) + '</div>';
        const preview = document.querySelector('#ck_prompt_preview');
        if (preview) preview.textContent = '';
        updateTokenDisplay('');
        setStatus('未打开聊天');
        return;
    }

    const materialized = getMaterialized(state);
    if (textarea) textarea.value = drafts.get(chatKey()) ?? materialized.userText;
    document.querySelector('#ck_enabled').checked = state.enabled;
    document.querySelector('#ck_auto_update').checked = state.autoUpdate;
    document.querySelector('#ck_auto_correct').checked = state.autoCorrect;
    document.querySelector('#ck_conflict_check').checked = state.conflictCheck;
    document.querySelector('#ck_allow_additions').checked = state.allowAdditions;
    document.querySelector('#ck_addition_ratio').value = Math.round(state.additionRatio * 100);
    renderAdditions(materialized);
    renderConflictReport(state);
    renderRevisions(state);
    renderHistory(state, materialized);
    renderDiagnostics(state);
    renderCorrections(state);
    const actualInjection = refreshInjection();
    const preview = document.querySelector('#ck_prompt_preview');
    if (preview) preview.textContent = actualInjection;
    await updateTokenDisplay(actualInjection);
}

function enqueue(task, scope = captureScope()) {
    workQueue = workQueue.then(async () => {
        if (scope && !scopeIsCurrent(scope)) return;
        return task();
    }).catch(error => {
        console.error(`[${MODULE_ID}]`, error);
        if (!scope || scopeIsCurrent(scope)) setStatus(`发生错误：${error.message}`, 'error');
    });
    return workQueue;
}

function storyHash(chat = context().chat) {
    return hashText(JSON.stringify((chat ?? []).map(message => [messageFingerprint(message), message?.is_user, message?.is_system])));
}

function renderCorrections(state) {
    const target = document.querySelector('#ck_corrections');
    if (!target) return;
    target.innerHTML = [...state.corrections].reverse().map(item => `<div class="ck-history-item">
        <div>${escapeHtml(formatTime(item.at))} · ${escapeHtml(item.reason)}</div>
        <details><summary>查看正文改动</summary><pre>${escapeHtml(item.before)}
→
${escapeHtml(item.after)}</pre></details>
        <button class="ck-button ck-undo-correction" data-id="${escapeHtml(item.id)}" ${item.undone ? 'disabled' : ''}>${item.undone ? '已撤销' : '撤销此纠错'}</button>
    </div>`).join('') || '<div class="ck-empty">暂无正文纠错</div>';
}

function latestUserMessageBefore(index) {
    const chat = context().chat;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        if (chat[cursor]?.is_user) return String(chat[cursor].mes ?? '');
    }
    return '';
}

function alreadyAnalyzed(state, fingerprint) {
    return state.analyzed.some(item => item.fingerprint === fingerprint);
}

function recordAnalysis(state, fingerprint, outcome, note = '', sourceIndex = null, rawOutput = '') {
    state.analyzed.push({
        fingerprint,
        outcome,
        note: String(note).slice(0, 500),
        sourceIndex,
        rawOutput: String(rawOutput ?? '').slice(0, 16000),
        at: Date.now(),
    });
    state.analyzed = state.analyzed.slice(-1000);
}

function isValidAuditDecision(parsed) {
    if (!parsed || !['consistent', 'violation'].includes(parsed.consistency)) return false;
    if (!['no_change', 'changes'].includes(parsed.canon_result)) return false;
    if (!Array.isArray(parsed.body_edits) || !Array.isArray(parsed.operations)) return false;
    if (parsed.consistency === 'consistent' && parsed.body_edits.length) return false;

    if (parsed.canon_result === 'no_change' && parsed.operations.length) return false;
    if (parsed.canon_result === 'changes' && !parsed.operations.length) return false;
    return true;
}

function isValidConflictDecision(parsed) {
    return Boolean(parsed && Array.isArray(parsed.conflicts) && Array.isArray(parsed.ambiguities));
}

function connectionKey(ctx, schema, settings = getGlobalSettings(ctx)) {
    return `${hasAuxApi(settings) ? `${settings.auxApi.url}:${settings.auxApi.model}:${settings.auxApi.secretId}` : `${ctx.mainApi}:${ctx.getChatCompletionModel?.() ?? ''}`}:${schema?.name ?? 'plain'}`;
}

async function requestJsonDecision({ ctx = context(), prompt, schema, maxTokens, validator, purpose = 'background', signal }) {
    const settingsSnapshot = structuredClone(getGlobalSettings(ctx));
    const key = connectionKey(ctx, schema, settingsSnapshot);
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    activeRequests.set(controller, purpose);
    pluginRequestDepth++;
    const request = jsonSchema => {
        controller.signal.throwIfAborted();
        return requestPluginCompletion({ ctx, prompt, maxTokens, jsonSchema, settingsSnapshot, signal: controller.signal });
    };
    try {
        const mayUseSchema = structuredOutputSupport.get(key) !== false;
        if (mayUseSchema) {
            try {
                const result = await request(schema);
                const parsed = parseModelJson(result.raw);
                if (validator(parsed)) return { ...result, parsed, usedFallback: false };
                // A malformed response can be retried once, without permanently disabling schemas.
            } catch (error) {
                if (controller.signal.aborted || /abort|timeout|401|403|429/i.test(String(error))) throw error;
                if (!/schema|response_format|structured|json|400|422/i.test(String(error))) throw error;
                structuredOutputSupport.set(key, false);
            }
        }
        controller.signal.throwIfAborted();
        const result = await request(null);
        const parsed = parseModelJson(result.raw);
        return { ...result, parsed: validator(parsed) ? parsed : null, usedFallback: mayUseSchema };
    } finally {
        pluginRequestDepth--;
        activeRequests.delete(controller);
        signal?.removeEventListener('abort', cancel);
    }
}

async function analyzeAssistantMessage(index, { force = false, expectedFingerprint = null } = {}) {
    if (generationActive) { if (force) setStatus('正文生成中，请结束后再手动重查', 'warning'); return; }
    const auditEpoch = generationEpoch;
    const ctx = context();
    const state = getState({ create: false });
    const message = ctx.chat?.[index];
    if (!state?.enabled || !state.autoUpdate || !state.baselineText.trim()) return;
    if (!message || message.is_user || message.is_system || !String(message.mes ?? '').trim()) return;

    const originalFingerprint = messageFingerprint(message);
    if (expectedFingerprint && expectedFingerprint !== originalFingerprint) return;
    if (!force && alreadyAnalyzed(state, originalFingerprint)) return;
    const inputHash = storyHash(ctx.chat.slice(0, index + 1));
    const currentInput = () => !generationActive && auditEpoch === generationEpoch && stateIsCurrent(state) && context().chat[index] === message
        && storyHash(context().chat.slice(0, index + 1)) === inputHash;
    const beforeActive = getActiveAssistantFingerprints(ctx.chat.slice(0, index));
    const auditState = structuredClone(state);
    auditState.transactions = auditState.transactions.filter(tx => tx.sourceFingerprint !== originalFingerprint);
    const priorTransactions = state.transactions.filter(tx => tx.sourceFingerprint === originalFingerprint);
    if (force) state.analyzed = state.analyzed.filter(item => item.fingerprint !== originalFingerprint);

    setStatus('正在后台检查长期设定变化…', 'busy');
    try {
        const memoryText = formatEffectiveMemory(materializeState(auditState, beforeActive));
        const quietPrompt = buildChangeDetectionPrompt({
            memoryText,
            userMessage: latestUserMessageBefore(index),
            assistantMessage: message.mes,
        });
        const { raw, parsed, usedFallback, route } = await requestJsonDecision({
            ctx,
            prompt: quietPrompt,
            schema: CHANGE_DETECTION_SCHEMA,
            maxTokens: 2200,
            validator: isValidAuditDecision,
        });
        if (!currentInput()) return;
        if (!parsed) {
            recordAnalysis(state, originalFingerprint, 'error', '后台 AI 没有按规定返回有效审查结果', index, raw);
            if (!await saveState(state)) return;
            setStatus('检查未完成：后台输出格式无效；设定没有变化', 'warning');
            return;
        }

        let finalFingerprint = originalFingerprint;
        let correctionApplied = false;
        const notes = [String(parsed.summary ?? '').trim()];
        let correctedBody = message.mes;
        if (parsed.consistency === 'violation') {
            if (state.autoCorrect && parsed.body_edits.length) {
                const correction = applyBodyEdits(message.mes, parsed.body_edits, { memoryText });
                if (correction.applied) correctedBody = correction.value;
                else notes.push(`正文纠错未通过校验：${correction.errors.join('；')}`);
            } else notes.push('正文保持不变；可查看冲突说明');
        }

        let transaction = null;
        let errors = [];
        if (parsed.canon_result === 'changes') {
            const validated = validateTransaction({
                state: auditState, activeFingerprints: beforeActive,
                sourceFingerprint: originalFingerprint, sourceIndex: index,
                rawOperations: parsed.operations, assistantMessage: correctedBody,
                userMessage: latestUserMessageBefore(index),
            });
            transaction = validated.transaction;
            errors = validated.errors;
        }
        // A rejected candidate must not erase the last valid transaction or partially edit the body.
        const decisionAccepted = parsed.canon_result === 'no_change' || Boolean(transaction);
        if (!currentInput()) return;
        if (decisionAccepted) {
            addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'snapshot', note: '审计提交前' });
            state.transactions = auditState.transactions;
            if (correctedBody !== message.mes) {
                const before = message.mes;
                message.mes = correctedBody;
                if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) message.swipes[message.swipe_id] = correctedBody;
                if (message.extra) delete message.extra.display_text;
                finalFingerprint = messageFingerprint(message);
                correctionApplied = true;
                state.corrections.push({ id: `correction-${Date.now()}-${finalFingerprint}`, at: Date.now(),
                    baselineHash: hashText(state.baselineText),
                    before, after: correctedBody, beforeFingerprint: originalFingerprint,
                    afterFingerprint: finalFingerprint, priorTransactions: structuredClone(priorTransactions),
                    reason: notes[0] || '正文与设定冲突' });
                state.corrections = state.corrections.slice(-20);
                ctx.updateMessageBlock(index, message);
                notes.push(`已执行 ${parsed.body_edits.length} 项纠错，可单独撤销`);
            }
            if (transaction) {
                transaction.sourceFingerprint = finalFingerprint;
                state.transactions.push(transaction);
                state.transactions.sort((a, b) => Number(a.sourceIndex ?? 0) - Number(b.sourceIndex ?? 0));
            }
            addRevision(state, formatEffectiveMemory(getMaterialized(state)), {
                kind: 'auto_change', note: transaction ? transaction.operations.map(summarizeOperation).join('；') : '审计确认无长期变化',
                sourceFingerprint: finalFingerprint,
            });
        } else notes.push(`候选未采纳，保留原状态：${errors.join('；')}`);

        if (usedFallback) notes.push('结构化输出不可用，已使用兼容解析');
        notes.push(route === 'aux' ? '使用独立 API' : '使用主 API');
        const outcome = transaction
            ? 'changed'
            : parsed.canon_result === 'changes'
                ? 'rejected'
                : parsed.consistency === 'violation'
                    ? (correctionApplied ? 'corrected' : 'violation')
                    : 'no_change';
        recordAnalysis(state, finalFingerprint, outcome, notes.filter(Boolean).join('；'), index, raw);
        if (!await saveState(state)) return;
        if (transaction) setStatus(`审查完成：已更新 ${transaction.operations.length} 项长期设定${correctionApplied ? '，并修正正文冲突' : ''}`, 'ok');
        else if (parsed.canon_result === 'changes') setStatus(`候选长期变化未通过校验：${errors.join('；') || '无有效操作'}`, 'warning');
        else if (parsed.consistency === 'violation') setStatus(correctionApplied ? '审查完成：已静默修正正文设定冲突' : '审查发现正文设定冲突，但正文未被修改', correctionApplied ? 'ok' : 'warning');
        else setStatus('审查完成：正文一致，没有长期设定变化', 'ok');
    } catch (error) {
        console.error(`[${MODULE_ID}] background analysis failed`, error);
        if (!currentInput()) return;
        recordAnalysis(state, originalFingerprint, 'request_error', error.message, index);
        if (!await saveState(state)) return;
        setStatus(`后台请求失败；设定没有变化：${error.message}`, 'warning');
    } finally {
        await renderState();
    }
}

function sanitizeConflictReport(memoryText, parsed, raw, route) {
    const memory = String(memoryText ?? '');
    const conflicts = (parsed.conflicts ?? []).filter(item => {
        const quoteA = String(item?.quote_a ?? '');
        const quoteB = String(item?.quote_b ?? '');
        return quoteA && quoteB && memory.includes(quoteA) && memory.includes(quoteB);
    }).slice(0, 12).map(item => ({
        quote_a: String(item.quote_a),
        quote_b: String(item.quote_b),
        reason: String(item.reason ?? '').slice(0, 400),
    }));
    const ambiguities = (parsed.ambiguities ?? []).filter(item => {
        const quote = String(item?.quote ?? '');
        return quote && memory.includes(quote);
    }).slice(0, 12).map(item => ({
        quote: String(item.quote),
        reason: String(item.reason ?? '').slice(0, 400),
    }));
    return {
        conflicts,
        ambiguities,
        rawOutput: String(raw ?? '').slice(0, 16000),
        route,
        at: Date.now(),
    };
}

async function scanSavedCanonForConflicts(state) {
    if (generationActive) return false;
    if (!state.conflictCheck || !state.baselineText.trim()) {
        state.conflictReport = null;
        return;
    }
    setStatus('设定已保存，正在检查内部冲突与重要歧义…', 'busy');
    const result = await requestJsonDecision({
        ctx: context(),
        prompt: buildConflictScanPrompt(state.baselineText),
        schema: CONFLICT_SCHEMA,
        maxTokens: 1800,
        validator: isValidConflictDecision,
    });
    if (!stateIsCurrent(state)) return;
    if (!result.parsed) throw new Error('冲突检查没有返回有效格式');
    state.conflictReport = sanitizeConflictReport(state.baselineText, result.parsed, result.raw, result.route);
    return true;
}

async function reconcileAfterChatMutation() {
    refreshInjection();
    await renderState();
}

function downloadJson(filename, payload) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
}

function currentEditorText() {
    return drafts.get(chatKey()) ?? getMaterialized().userText;
}

function authoringIsCurrent(session) {
    return authoringSession === session && scopeIsCurrent(session.scope)
        && currentEditorText() === session.source
        && hashText(formatEffectiveMemory(getMaterialized())) === session.memoryHash;
}

function authoringStatus(text, kind = 'idle') {
    const target = document.querySelector('#ck_author_status');
    target.textContent = text;
    target.dataset.kind = kind;
}

function setAuthoringBusy(busy) {
    for (const id of ['generate', 'skip', 'retry', 'keep']) document.querySelector(`#ck_author_${id}`).disabled = busy;
    document.querySelector('#ck_author_text').readOnly = busy;
}

function discardAuthoring() {
    const session = authoringSession;
    authoringSession = null;
    session?.controller?.abort();
    const dialog = document.querySelector('#ck_author_dialog');
    if (!dialog) return;
    if (dialog.open) dialog.close();
    for (const id of ['hint', 'text']) document.querySelector(`#ck_author_${id}`).value = '';
    document.querySelector('#ck_author_reason').textContent = '';
    document.querySelector('#ck_author_preview').hidden = true;
    document.querySelector('#ck_author_start').hidden = false;
    setAuthoringBusy(false);
}

function openAuthoring() {
    if (!hasOpenChat()) return;
    const source = currentEditorText();
    if (!source.trim()) { setStatus('请先输入一段原设定，再点击补充与润色', 'warning'); return; }
    discardAuthoring();
    authoringSession = { scope: captureScope(), source,
        memoryHash: hashText(formatEffectiveMemory(getMaterialized())),
        established: getMaterialized().additions.map(item => item.text).join('\n'), controller: null };
    authoringStatus('生成后先预览，原设定暂不改变。');
    document.querySelector('#ck_author_dialog').showModal();
    document.querySelector('#ck_author_hint').focus();
}

async function generateAuthoring(skipHint = false) {
    const session = authoringSession;
    if (!session || session.controller) return;
    if (!authoringIsCurrent(session)) { authoringStatus('原设定或当前聊天已变化，请关闭后重新打开。', 'warning'); return; }
    const hint = skipHint ? '' : document.querySelector('#ck_author_hint').value.trim();
    if (skipHint) document.querySelector('#ck_author_hint').value = '';
    session.controller = new AbortController();
    setAuthoringBusy(true);
    authoringStatus('正在生成候选稿，原设定保持原样；可随时取消。', 'busy');
    try {
        const result = await requestJsonDecision({
            prompt: buildAuthoringPrompt({ source: session.source, hint, established: session.established }),
            schema: AUTHORING_SCHEMA, maxTokens: 2000, purpose: 'authoring', signal: session.controller.signal,
            validator: parsed => Boolean(parsed && Array.isArray(parsed.edits) && Array.isArray(parsed.additions)),
        });
        if (!authoringIsCurrent(session)) return;
        const draft = buildAuthoringDraft(session.source, hint, result.parsed);
        document.querySelector('#ck_author_text').value = draft.text;
        document.querySelector('#ck_author_reason').textContent = draft.explanation;
        document.querySelector('#ck_author_preview').hidden = false;
        document.querySelector('#ck_author_start').hidden = true;
        authoringStatus(draft.text === session.source ? '没有找到足够依据补充。你仍可编辑文本，或修改提示重新生成。' : '请检查候选稿。保留才会保存，不满意可改提示后重新生成。', 'ok');
    } catch (error) {
        if (authoringSession === session) authoringStatus(`生成未完成：${error.message}。原设定未改变。`, 'warning');
    } finally {
        session.controller = null;
        if (authoringSession === session) {
            setAuthoringBusy(false);
            if (!authoringIsCurrent(session)) {
                document.querySelector('#ck_author_keep').disabled = true;
                authoringStatus('原设定已变化，候选不会覆盖它。请关闭后重新打开。', 'warning');
            }
        }
    }
}

async function keepAuthoring() {
    const session = authoringSession;
    if (!session || session.controller || document.querySelector('#ck_author_preview').hidden) return;
    if (!authoringIsCurrent(session)) { authoringStatus('原设定已变化，请关闭后重新生成。', 'warning'); return; }
    const text = document.querySelector('#ck_author_text').value;
    if (!text.trim()) { authoringStatus('候选文本不能为空。', 'warning'); return; }
    // Acceptance is the only persistence point. No audit log or version is created for discarded drafts.
    const state = getState();
    addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'snapshot', note: '保留补充润色前' });
    rebaseState(state, text, getActiveAssistantFingerprints(context().chat));
    state.analyzed = [...getActiveAssistantFingerprints(context().chat)]
        .map(fingerprint => ({ fingerprint, outcome: 'baseline', note: '用户保留补充润色时已存在', at: Date.now() }));
    addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'manual_save', note: '用户确认的补充润色' });
    setAuthoringBusy(true);
    let saved;
    try { saved = await saveState(state); } catch (error) {
        if (authoringSession === session) { setAuthoringBusy(false); authoringStatus(`保存失败：${error.message}`, 'warning'); }
        return;
    }
    if (!saved || authoringSession !== session) {
        if (authoringSession === session) { setAuthoringBusy(false); authoringStatus('保存期间设定已变化，请检查当前设定。', 'warning'); }
        return;
    }
    drafts.delete(chatKey());
    discardAuthoring();
    refreshInjection();
    setStatus('已保留并保存，下一轮将使用完整新设定。', 'ok');
    await renderState();
}

async function bindUi() {
    const ctx = context();
    const html = await ctx.renderExtensionTemplateAsync(MODULE_PATH, 'settings');
    document.querySelector('#extensions_settings2')?.insertAdjacentHTML('beforeend', html);
    uiReady = true;
    document.querySelector('#ck_author_open').addEventListener('click', openAuthoring);
    document.querySelector('#ck_author_generate').addEventListener('click', () => { void generateAuthoring(); });
    document.querySelector('#ck_author_skip').addEventListener('click', () => { void generateAuthoring(true); });
    document.querySelector('#ck_author_retry').addEventListener('click', () => { void generateAuthoring(); });
    document.querySelector('#ck_author_keep').addEventListener('click', () => { void keepAuthoring(); });
    for (const id of ['close', 'discard']) document.querySelector(`#ck_author_${id}`).addEventListener('click', discardAuthoring);
    document.querySelector('#ck_author_dialog').addEventListener('cancel', event => { event.preventDefault(); discardAuthoring(); });
    document.querySelector('#ck_author_dialog').addEventListener('close', () => { if (authoringSession) discardAuthoring(); });

    // 酒馆为 Chat Completion 单独保存上下文上限。设置变化时立即刷新，
    // 避免百分比停留在打开插件时的旧值。
    const contextLimitSelectors = '#openai_max_context, #max_context, #max_context_length, #max_context_textgenerationwebui';
    const refreshDisplayedTokenRatio = event => {
        if (!(event.target instanceof Element) || !event.target.matches(contextLimitSelectors)) return;
        const actualInjection = refreshInjection();
        void updateTokenDisplay(actualInjection);
    };
    document.addEventListener('input', refreshDisplayedTokenRatio);
    document.addEventListener('change', refreshDisplayedTokenRatio);

    document.querySelector('#ck_aux_connect')?.addEventListener('click', () => enqueue(async () => {
        const button = document.querySelector('#ck_aux_connect');
        const apiStatus = document.querySelector('#ck_aux_status');
        button.disabled = true;
        apiStatus.textContent = '正在安全保存密钥并获取模型列表…';
        apiStatus.dataset.kind = 'busy';
        try {
            await connectAuxApi({
                ctx: context(),
                url: document.querySelector('#ck_aux_url').value,
                apiKey: document.querySelector('#ck_aux_key').value,
            });
            document.querySelector('#ck_aux_key').value = '';
            renderApiSettings();
        } catch (error) {
            apiStatus.textContent = error.message;
            apiStatus.dataset.kind = 'error';
        } finally {
            button.disabled = false;
        }
    }, null));

    document.querySelector('#ck_aux_model')?.addEventListener('change', event => {
        try { selectAuxModel(event.target.value, context()); } catch (error) { setStatus(error.message, 'warning'); }
        renderApiSettings();
        const state = getState({ create: false });
        if (state) renderDiagnostics(state);
    });

    document.querySelector('#ck_aux_clear')?.addEventListener('click', () => enqueue(async () => {
        await clearAuxApi(context());
        document.querySelector('#ck_aux_key').value = '';
        renderApiSettings();
        const state = getState({ create: false });
        if (state) renderDiagnostics(state);
    }, null));

    document.querySelector('#ck_memory_text')?.addEventListener('input', event => {
        drafts.set(chatKey(), event.target.value);
    });

    document.querySelector('#ck_save')?.addEventListener('click', () => {
        const text = document.querySelector('#ck_memory_text').value;
        const key = chatKey();
        enqueue(async () => {
            const state = getState();
            if (!state) return;
            addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'snapshot', note: '保存新基准前' });
            rebaseState(state, text, getActiveAssistantFingerprints(context().chat));
            state.analyzed = [...getActiveAssistantFingerprints(context().chat)]
                .map(fingerprint => ({ fingerprint, outcome: 'baseline', note: '手动保存时已存在', at: Date.now() }));
            addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'manual_save', note: '保存基准并保留确认补充' });
            if (!await saveState(state)) return;
            if (drafts.get(key) === text) drafts.delete(key);
            refreshInjection();
            try {
                const checked = await scanSavedCanonForConflicts(state);
                if (!await saveState(state)) return;
                const count = (state.conflictReport?.conflicts?.length ?? 0) + (state.conflictReport?.ambiguities?.length ?? 0);
                setStatus(!state.conflictCheck ? '设定已保存；内部检查已关闭'
                    : checked ? `设定已保存；发现 ${count} 项问题` : '设定已保存；内部检查暂未执行', checked && count ? 'warning' : 'ok');
            } catch (error) {
                if (stateIsCurrent(state)) setStatus(`设定已保存，但冲突检查失败：${error.message}`, 'warning');
            }
            await renderState();
        });
    });

    for (const [selector, key] of [
        ['#ck_enabled', 'enabled'],
        ['#ck_auto_update', 'autoUpdate'],
        ['#ck_auto_correct', 'autoCorrect'],
        ['#ck_conflict_check', 'conflictCheck'],
        ['#ck_allow_additions', 'allowAdditions'],
    ]) {
        document.querySelector(selector)?.addEventListener('change', event => {
            const checked = event.target.checked;
            enqueue(async () => {
            const state = getState();
            if (!state) return;
            state[key] = checked;
            if (!await saveState(state)) return;
            await renderState();
            });
        });
    }

    document.querySelector('#ck_addition_ratio')?.addEventListener('change', event => {
        const ratio = Math.min(1, Math.max(0.05, Number(event.target.value) / 100 || 0.25));
        enqueue(async () => {
        const state = getState();
        if (!state) return;
        state.additionRatio = ratio;
        if (!await saveState(state)) return;
        await renderState();
        });
    });

    document.querySelector('#ck_retry')?.addEventListener('click', () => {
        const message = context().chat.findLast(item => item && !item.is_user && !item.is_system);
        if (!message) return;
        const fingerprint = messageFingerprint(message);
        enqueue(async () => {
            const index = context().chat.indexOf(message);
            if (index >= 0) await analyzeAssistantMessage(index, { force: true, expectedFingerprint: fingerprint });
        });
    });

    document.querySelector('#ck_clear_auto')?.addEventListener('click', () => enqueue(async () => {
        const state = getState();
        if (!state) return;
        addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'snapshot', note: '清空自动记录前' });
        state.transactions = [];
        state.analyzed = [...getActiveAssistantFingerprints(context().chat)]
            .map(fingerprint => ({ fingerprint, outcome: 'cleared', note: '用户清空自动记录', at: Date.now() }));
        if (!await saveState(state)) return;
        setStatus('已清空所有自动修改和补充', 'ok');
        await renderState();
    }));

    document.querySelector('#ck_revisions')?.addEventListener('click', event => {
        const button = event.target.closest('.ck-restore-revision');
        if (!button) return;
        enqueue(async () => {
            const state = getState();
            const revision = state?.revisions?.find(item => item.id === button.dataset.revisionId);
            if (!state || !revision) return;
            const currentText = formatEffectiveMemory(getMaterialized(state));
            addRevision(state, currentText, { kind: 'snapshot', note: '恢复历史版本前' });
            restoreRevision(state, revision);
            drafts.delete(chatKey());
            if (!await saveState(state)) return;
            setStatus(`已恢复 ${formatTime(revision.at)} 的设定版本`, 'ok');
            await renderState();
        });
    });

    document.querySelector('#ck_export')?.addEventListener('click', () => {
        const state = getState({ create: false });
        if (state) downloadJson(`canon-keeper-${Date.now()}.json`, { schema: STATE_KEY, state });
    });

    document.querySelector('#ck_import')?.addEventListener('change', event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        enqueue(async () => {
        try {
            const previous = getState();
            if (!previous) return;
            if (file.size > 20000000) throw new Error('备份超过 20 MB 上限');
            const parsed = JSON.parse(await file.text());
            if (!stateIsCurrent(previous)) return;
            const imported = parseBackup(parsed);
            stateOwners.set(imported, stateOwners.get(previous));
            const beforeImport = addRevision(previous, formatEffectiveMemory(getMaterialized(previous)), { kind: 'snapshot', note: '导入前，可恢复原状态' });
            imported.revisions = [...imported.revisions, structuredClone(beforeImport)].slice(-20);
            if (!await saveState(imported)) return;
            drafts.delete(chatKey());
            setStatus('导入完成', 'ok');
            await renderState();
        } catch (error) {
            setStatus(`导入失败：${error.message}`, 'error');
        }
        });
    });

    document.querySelector('#ck_history')?.addEventListener('click', event => {
        const fingerprint = event.target.closest('.ck-retry-message')?.dataset.fingerprint;
        if (!fingerprint) return;
        enqueue(async () => {
            const index = context().chat.findIndex(message => messageFingerprint(message) === fingerprint);
            if (index >= 0) await analyzeAssistantMessage(index, { force: true, expectedFingerprint: fingerprint });
        });
    });

    document.querySelector('#ck_corrections')?.addEventListener('click', event => {
        const id = event.target.closest('.ck-undo-correction')?.dataset.id;
        if (!id) return;
        enqueue(async () => {
            const state = getState();
            const entry = state?.corrections.find(item => item.id === id);
            if (!entry || entry.undone) return;
            const ctx = context();
            const index = ctx.chat.findIndex(message => messageFingerprint(message) === entry.afterFingerprint);
            if (index < 0) { setStatus('正文已编辑或切换，不能用旧记录覆盖；请先切回对应回复', 'warning'); return; }
            addRevision(state, formatEffectiveMemory(getMaterialized(state)), { kind: 'snapshot', note: '撤销纠错前' });
            const message = ctx.chat[index];
            message.mes = entry.before;
            if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) message.swipes[message.swipe_id] = entry.before;
            if (message.extra) delete message.extra.display_text;
            state.transactions = state.transactions.filter(tx => tx.sourceFingerprint !== entry.afterFingerprint);
            if (entry.baselineHash === hashText(state.baselineText)) state.transactions.push(...(entry.priorTransactions ?? []));
            state.transactions.sort((a, b) => Number(a.sourceIndex ?? 0) - Number(b.sourceIndex ?? 0));
            entry.undone = true;
            recordAnalysis(state, messageFingerprint(message), 'undone', '用户撤销纠错；不会立即自动重改', index);
            ctx.updateMessageBlock(index, message);
            if (!await saveState(state)) return;
            await renderState();
        });
    });

    await renderState();
}

// Synchronous only: no model request, queue, token count or storage wait on the send path.
globalThis.canonKeeperInject = () => { refreshInjection(); };

function cancelBackgroundRequests() {
    for (const [controller, purpose] of activeRequests) {
        if (purpose === 'background') controller.abort(new Error('正文生成优先，已暂停后台检查'));
    }
}

function registerEvents() {
    const ctx = context();
    const events = ctx.eventTypes;
    const on = (event, handler) => { if (event) ctx.eventSource.on(event, handler); };

    const drain = () => {
        clearTimeout(drainTimer);
        drainTimer = setTimeout(() => {
            if (generationActive) return;
            for (const [message, pending] of pendingAssistants) {
                pendingAssistants.delete(message);
                const fingerprint = messageFingerprint(message);
                enqueue(async () => {
                    const index = context().chat.indexOf(message);
                    if (index < 0) return;
                    if (generationActive) { pendingAssistants.set(message, pending); return; }
                    const epoch = generationEpoch;
                    await analyzeAssistantMessage(index, { expectedFingerprint: fingerprint });
                    if (scopeIsCurrent(pending.scope) && epoch !== generationEpoch
                        && messageFingerprint(message) === fingerprint
                        && !alreadyAnalyzed(getState({ readOnly: true }) ?? { analyzed: [] }, fingerprint)) {
                        pendingAssistants.set(message, pending);
                        if (!generationActive) drain();
                    }
                }, pending.scope);
            }
        }, 0);
    };
    on(events.GENERATION_STARTED, type => {
        if (!['quiet', 'impersonate'].includes(type)) {
            generationActive = true;
            generationEpoch++;
            cancelBackgroundRequests();
            refreshInjection();
        }
    });
    on(events.CHARACTER_MESSAGE_RENDERED, (index, type) => {
        if (type === 'first_message') return;
        const message = context().chat?.[Number(index)];
        if (!Number.isInteger(Number(index)) || !message || message.is_user || message.is_system) return;
        pendingAssistants.set(message, { scope: captureScope() });
        // Streaming hosts may emit ENDED before this event; non-streaming hosts may reverse them.
        if (!generationActive) drain();
    });
    on(events.GENERATION_ENDED, () => { generationActive = false; drain(); });
    for (const event of [events.MESSAGE_DELETED, events.MESSAGE_EDITED, events.MESSAGE_SWIPED]) {
        on(event, () => { refreshInjection(); void renderState(); });
    }
    on(events.CHAT_CHANGED, () => {
        chatEpoch++;
        for (const controller of activeRequests.keys()) controller.abort();
        discardAuthoring();
        pendingAssistants.clear();
        generationActive = false;
        clearTimeout(drainTimer);
        outgoingDiagnostic = null;
        refreshInjection();
        void renderState();
    });
    on(events.GENERATE_AFTER_DATA, data => {
        if (pluginRequestDepth || data?.dryRun) return;
        const state = getState({ create: false });
        const text = state?.enabled ? formatEffectiveMemory(getMaterialized(state)) : '';
        const payload = JSON.stringify(data);
        outgoingDiagnostic = text && payload.includes(JSON.stringify(text).slice(1, -1))
            ? '已在宿主生成请求事件中观察到完整设定原文（未记录整份聊天请求）'
            : '宿主生成请求事件未确认完整设定；请检查最终提示词和其他扩展';
        if (state) renderDiagnostics(state);
    });
}

async function initialize() {
    registerEvents();
    refreshInjection();
    await bindUi();
    console.info(`[${MODULE_ID}] initialized`);
}

const ctx = context();
if (ctx.eventTypes.APP_READY) {
    ctx.eventSource.on(ctx.eventTypes.APP_READY, initialize);
} else {
    initialize();
}

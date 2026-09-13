import {
    addRevision,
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
    validateExactExcerpts,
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
    buildRelevantInjection,
    buildRelevanceSelectionPrompt,
    CHANGE_DETECTION_SCHEMA,
    CONFLICT_SCHEMA,
    FINAL_COMPLIANCE_REMINDER,
    RELEVANCE_SCHEMA,
} from './prompts.js';

const MODULE_ID = 'canon_keeper';
const MODULE_PATH = 'third-party/canon-keeper';
const STATE_KEY = 'canon_keeper_state';
const MEMORY_PROMPT_KEY = 'canon_keeper_main_memory';
const REMINDER_PROMPT_KEY = 'canon_keeper_final_compliance';
const RELEVANCE_PROMPT_KEY = 'canon_keeper_relevant_excerpts';
const POSITION_IN_PROMPT = 0;
const POSITION_IN_CHAT = 1;
const ROLE_SYSTEM = 0;
const INJECTION_DEPTH = 0;

let pendingAssistantIndex = null;
let analysisRunning = false;
let preflightRunning = false;
let workQueue = Promise.resolve();
let uiReady = false;
let auxModels = [];
const structuredOutputSupport = new Map();

function context() {
    return SillyTavern.getContext();
}

function hasOpenChat(ctx = context()) {
    return Boolean(ctx.groupId) || ctx.characterId !== undefined;
}

function getState({ create = true } = {}) {
    const ctx = context();
    if (!hasOpenChat(ctx)) return null;
    const raw = ctx.chatMetadata?.[STATE_KEY];
    if (!raw && !create) return null;
    const state = normalizeState(raw ?? createEmptyState());
    ctx.chatMetadata[STATE_KEY] = state;
    return state;
}

async function saveState(state) {
    const ctx = context();
    if (!hasOpenChat(ctx)) return;
    state.updatedAt = Date.now();
    ctx.chatMetadata[STATE_KEY] = state;
    await ctx.saveMetadata();
}

function getMaterialized(state = getState()) {
    if (!state) return { userText: '', additions: [], appliedTransactionIds: [], skipped: [] };
    return materializeState(state, getActiveAssistantFingerprints(context().chat));
}

function refreshInjection() {
    const ctx = context();
    const state = getState({ create: false });
    const effective = state ? formatEffectiveMemory(getMaterialized(state)) : '';
    const memoryPrompt = state?.enabled && effective ? buildInjectionPrompt(effective) : '';
    const latestUser = [...(ctx.chat ?? [])].reverse().find(message => message?.is_user);
    const relevanceIsCurrent = Boolean(memoryPrompt
        && state?.relevance?.memoryHash === hashText(effective)
        && state.relevance.sourceFingerprint === messageFingerprint(latestUser));
    const relevancePrompt = relevanceIsCurrent
        ? buildRelevantInjection(validateExactExcerpts(effective, state.relevance.excerpts))
        : '';
    const reminderPrompt = memoryPrompt ? FINAL_COMPLIANCE_REMINDER : '';

    // 完整设定进入主提示区，覆盖对 system 消息位置处理不同的 API。
    ctx.setExtensionPrompt(MEMORY_PROMPT_KEY, memoryPrompt, POSITION_IN_PROMPT, INJECTION_DEPTH, false, ROLE_SYSTEM);
    // 只注入从设定逐字验证过的本轮相关原文，不接受模型改写后的摘要。
    ctx.setExtensionPrompt(RELEVANCE_PROMPT_KEY, relevancePrompt, POSITION_IN_CHAT, INJECTION_DEPTH, false, ROLE_SYSTEM);
    // 简短核对规则放在聊天最末端，避免长设定导致开头指令失去注意力。
    ctx.setExtensionPrompt(REMINDER_PROMPT_KEY, reminderPrompt, POSITION_IN_CHAT, INJECTION_DEPTH, false, ROLE_SYSTEM);
    return memoryPrompt ? [memoryPrompt, relevancePrompt, reminderPrompt].filter(Boolean).join('\n\n') : '';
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
    const target = document.querySelector('#ck_tokens');
    if (!target) return;
    if (!effectiveText) {
        target.textContent = '实际注入：0 tokens';
        return;
    }
    try {
        const ctx = context();
        const count = await ctx.getTokenCountAsync(effectiveText);
        const contextLimit = resolveContextLimit(ctx);
        const ratio = contextLimit ? count / contextLimit : 0;
        target.textContent = contextLimit
            ? `实际注入：${count.toLocaleString()} tokens / 酒馆设置上限 ${contextLimit.toLocaleString()} tokens（约 ${(ratio * 100).toFixed(1)}%）`
            : `实际注入：${count.toLocaleString()} tokens（未读取到上下文上限）`;
        target.classList.toggle('ck-warning', ratio > 0.3);
    } catch {
        target.textContent = `实际注入：约 ${effectiveText.length} 字符`;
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

function renderRelevance(state) {
    const container = document.querySelector('#ck_relevance');
    if (!container) return;
    const excerpts = validateExactExcerpts(
        formatEffectiveMemory(getMaterialized(state)),
        state.relevance?.excerpts,
    );
    if (!excerpts.length) {
        container.innerHTML = '<div class="ck-empty">尚未生成本轮相关原文，下一次正文生成前会自动检索。</div>';
        return;
    }
    const excerptHtml = excerpts
        .map(value => `<blockquote>${escapeHtml(value)}</blockquote>`)
        .join('');
    const meta = `<div class="ck-history-note">${escapeHtml(state.relevance?.summary || '已通过逐字校验')} · ${escapeHtml(state.relevance?.route === 'aux' ? '独立 API' : '主 API')} · ${escapeHtml(formatTime(state.relevance?.at))}</div>`;
    const raw = state.relevance?.rawOutput
        ? `<details class="ck-raw"><summary>查看检索原始输出</summary><pre>${escapeHtml(state.relevance.rawOutput)}</pre></details>`
        : '';
    container.innerHTML = `${meta}${excerptHtml}${raw}`;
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
            <button class="menu_button ck-restore-revision" data-revision-id="${escapeHtml(revision.id)}">恢复此版本</button>
        </div>`).join('');
}

function renderApiSettings() {
    const ctx = context();
    const settings = getGlobalSettings(ctx);
    const urlInput = document.querySelector('#ck_aux_url');
    if (urlInput && document.activeElement !== urlInput) urlInput.value = settings.auxApi.url;
    const select = document.querySelector('#ck_aux_model');
    if (select) {
        const values = [...new Set([settings.auxApi.model, ...auxModels].filter(Boolean))];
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
    const relevanceCount = Array.isArray(state.relevance?.excerpts) ? state.relevance.excerpts.length : 0;
    const last = state.analyzed[state.analyzed.length - 1];
    container.innerHTML = `
        <div>插件 AI：${escapeHtml(activeApiLabel())}</div>
        <div>完整设定：主提示区 · system</div>
        <div>相关原文：聊天末端 · system · ${relevanceCount} 段</div>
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
        const lifecycle = transaction ? ` · ${isActive ? '生效中' : '已随消息撤回'}` : '';
        return `<div class="ck-history-item ${isActive ? 'is-active' : 'is-inactive'}" data-outcome="${escapeHtml(analysis.outcome)}">
            <div><strong>${escapeHtml(analysisLabel(analysis.outcome))}</strong>${position}${lifecycle}</div>
            ${operationText ? `<div>${operationText}</div>` : ''}
            ${note}${raw}
        </div>`;
    }).join('');
}

async function renderState() {
    if (!uiReady) return;
    renderApiSettings();
    const state = hasOpenChat() ? getState() : null;
    const textarea = document.querySelector('#ck_memory_text');
    const controls = document.querySelectorAll('.ck-requires-chat');
    controls.forEach(element => { element.disabled = !state; });
    document.querySelector('#ck_no_chat')?.classList.toggle('is-hidden', Boolean(state));
    if (!state) {
        if (textarea) textarea.value = '';
        renderAdditions({ additions: [] });
        document.querySelector('#ck_history').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_relevance').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_conflicts').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_revisions').innerHTML = '<div class="ck-empty">请先打开一个聊天</div>';
        document.querySelector('#ck_diagnostics').innerHTML = '<div>插件 AI：' + escapeHtml(activeApiLabel()) + '</div>';
        const preview = document.querySelector('#ck_prompt_preview');
        if (preview) preview.textContent = '';
        updateTokenDisplay('');
        setStatus('未打开聊天');
        return;
    }

    const materialized = getMaterialized(state);
    if (textarea && document.activeElement !== textarea) textarea.value = materialized.userText;
    document.querySelector('#ck_enabled').checked = state.enabled;
    document.querySelector('#ck_auto_update').checked = state.autoUpdate;
    document.querySelector('#ck_preflight_enabled').checked = state.preflightEnabled;
    document.querySelector('#ck_auto_correct').checked = state.autoCorrect;
    document.querySelector('#ck_conflict_check').checked = state.conflictCheck;
    document.querySelector('#ck_allow_additions').checked = state.allowAdditions;
    document.querySelector('#ck_addition_ratio').value = Math.round(state.additionRatio * 100);
    renderAdditions(materialized);
    renderRelevance(state);
    renderConflictReport(state);
    renderRevisions(state);
    renderHistory(state, materialized);
    renderDiagnostics(state);
    const actualInjection = refreshInjection();
    const preview = document.querySelector('#ck_prompt_preview');
    if (preview) preview.textContent = actualInjection;
    await updateTokenDisplay(actualInjection);
}

function enqueue(task) {
    workQueue = workQueue.then(task, task).catch(error => {
        console.error(`[${MODULE_ID}]`, error);
        setStatus(`发生错误：${error.message}`, 'error');
    });
    return workQueue;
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
        rawOutput: String(rawOutput ?? '').slice(0, 1500),
        at: Date.now(),
    });
    state.analyzed = state.analyzed.slice(-1000);
}

function isValidAuditDecision(parsed) {
    if (!parsed || !['consistent', 'violation'].includes(parsed.consistency)) return false;
    if (!['no_change', 'changes'].includes(parsed.canon_result)) return false;
    if (!Array.isArray(parsed.body_edits) || !Array.isArray(parsed.operations)) return false;
    if (parsed.consistency === 'consistent' && parsed.body_edits.length) return false;
    if (parsed.consistency === 'violation' && !parsed.body_edits.length) return false;
    if (parsed.canon_result === 'no_change' && parsed.operations.length) return false;
    if (parsed.canon_result === 'changes' && !parsed.operations.length) return false;
    return true;
}

function isValidRelevanceDecision(parsed) {
    return Boolean(parsed && Array.isArray(parsed.excerpts));
}

function isValidConflictDecision(parsed) {
    return Boolean(parsed && Array.isArray(parsed.conflicts) && Array.isArray(parsed.ambiguities));
}

function connectionKey(ctx, schema) {
    return `${activeApiLabel(ctx)}:${schema?.name ?? 'plain'}`;
}

async function requestJsonDecision({ ctx = context(), prompt, schema, maxTokens, validator }) {
    const key = connectionKey(ctx, schema);
    const mayUseSchema = structuredOutputSupport.get(key) !== false;
    if (mayUseSchema) {
        try {
            const result = await requestPluginCompletion({ ctx, prompt, maxTokens, jsonSchema: schema });
            const parsed = parseModelJson(result.raw);
            if (validator(parsed)) {
                structuredOutputSupport.set(key, true);
                return { ...result, parsed, usedFallback: false };
            }
            structuredOutputSupport.set(key, false);
        } catch (error) {
            console.warn(`[${MODULE_ID}] structured output unavailable; falling back`, error);
            structuredOutputSupport.set(key, false);
        }
    }
    const result = await requestPluginCompletion({ ctx, prompt, maxTokens });
    const parsed = parseModelJson(result.raw);
    return { ...result, parsed: validator(parsed) ? parsed : null, usedFallback: mayUseSchema };
}

function recentStoryContext(limit = 6) {
    return (context().chat ?? [])
        .filter(message => message && !message.is_system)
        .slice(-limit)
        .map(message => `${message.is_user ? '用户' : '正文'}：${String(message.mes ?? '')}`)
        .join('\n\n')
        .slice(-8000);
}

async function prepareRelevantExcerpts(generationType, _options = {}, isDryRun = false) {
    if (isDryRun || generationType === 'quiet' || preflightRunning || analysisRunning) return;
    const state = getState({ create: false });
    if (!state?.enabled || !state.preflightEnabled || !state.baselineText.trim()) return;
    const ctx = context();
    const latestUser = [...(ctx.chat ?? [])].reverse().find(message => message?.is_user);
    if (!latestUser) return;
    const memoryText = formatEffectiveMemory(getMaterialized(state));
    const sourceFingerprint = messageFingerprint(latestUser);
    const memoryHash = hashText(memoryText);
    if (state.relevance?.sourceFingerprint === sourceFingerprint && state.relevance?.memoryHash === memoryHash) {
        refreshInjection();
        return;
    }

    preflightRunning = true;
    setStatus('正在生成前检索本轮相关设定原文…', 'busy');
    try {
        const result = await requestJsonDecision({
            ctx,
            prompt: buildRelevanceSelectionPrompt({
                memoryText,
                userMessage: latestUser.mes,
                recentContext: recentStoryContext(),
            }),
            schema: RELEVANCE_SCHEMA,
            maxTokens: 1200,
            validator: isValidRelevanceDecision,
        });
        const excerpts = validateExactExcerpts(memoryText, result.parsed?.excerpts);
        state.relevance = {
            sourceFingerprint,
            memoryHash,
            excerpts,
            summary: String(result.parsed?.summary ?? '').slice(0, 500),
            rawOutput: String(result.raw ?? '').slice(0, 1500),
            route: result.route,
            at: Date.now(),
        };
        await saveState(state);
        refreshInjection();
        setStatus(`生成前检索完成：已加强 ${excerpts.length} 段相关原文`, 'ok');
    } catch (error) {
        console.warn(`[${MODULE_ID}] relevance preflight failed`, error);
        state.relevance = null;
        refreshInjection();
        setStatus(`相关原文检索失败，仍会注入完整设定：${error.message}`, 'warning');
    } finally {
        preflightRunning = false;
        void renderState();
    }
}

async function analyzeAssistantMessage(index, { force = false } = {}) {
    const ctx = context();
    const state = getState({ create: false });
    const message = ctx.chat?.[index];
    if (!state?.enabled || !state.autoUpdate || !state.baselineText.trim()) return;
    if (!message || message.is_user || message.is_system || !String(message.mes ?? '').trim()) return;

    const originalFingerprint = messageFingerprint(message);
    if (!force && alreadyAnalyzed(state, originalFingerprint)) return;
    if (force) state.analyzed = state.analyzed.filter(item => item.fingerprint !== originalFingerprint);

    analysisRunning = true;
    setStatus('正在后台检查长期设定变化…', 'busy');
    try {
        const memoryText = formatEffectiveMemory(getMaterialized(state));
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
        if (!parsed) {
            recordAnalysis(state, originalFingerprint, 'error', '后台 AI 没有按规定返回有效审查结果', index, raw);
            await saveState(state);
            setStatus('检查未完成：后台输出格式无效；设定没有变化', 'warning');
            return;
        }

        let finalFingerprint = originalFingerprint;
        let correctionApplied = false;
        const notes = [String(parsed.summary ?? '').trim()];
        if (parsed.consistency === 'violation') {
            if (state.autoCorrect) {
                const correction = applyBodyEdits(message.mes, parsed.body_edits);
                if (correction.applied) {
                    message.mes = correction.value;
                    ctx.updateMessageBlock(index, message);
                    await ctx.saveChat();
                    finalFingerprint = messageFingerprint(message);
                    correctionApplied = true;
                    notes.push(`已对正文执行 ${parsed.body_edits.length} 项最小纠错`);
                } else {
                    notes.push(`正文纠错未通过校验：${correction.errors.join('；')}`);
                }
            } else {
                notes.push('已关闭自动纠错，正文保持不变');
            }
        }

        let transaction = null;
        let errors = [];
        if (parsed.canon_result === 'changes') {
            const validated = validateTransaction({
                state,
                activeFingerprints: getActiveAssistantFingerprints(ctx.chat),
                sourceFingerprint: finalFingerprint,
                sourceIndex: index,
                rawOperations: parsed.operations,
            });
            transaction = validated.transaction;
            errors = validated.errors;
            if (transaction) {
                state.transactions.push(transaction);
                const afterText = formatEffectiveMemory(materializeState(
                    state,
                    getActiveAssistantFingerprints(ctx.chat),
                ));
                addRevision(state, afterText, {
                    kind: 'auto_change',
                    note: transaction.operations.map(summarizeOperation).join('；'),
                    sourceFingerprint: finalFingerprint,
                });
            } else {
                notes.push(`长期变化未通过校验：${errors.join('；') || '无有效操作'}`);
            }
        }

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
        await saveState(state);
        if (transaction) setStatus(`审查完成：已更新 ${transaction.operations.length} 项长期设定${correctionApplied ? '，并修正正文冲突' : ''}`, 'ok');
        else if (parsed.canon_result === 'changes') setStatus(`候选长期变化未通过校验：${errors.join('；') || '无有效操作'}`, 'warning');
        else if (parsed.consistency === 'violation') setStatus(correctionApplied ? '审查完成：已静默修正正文设定冲突' : '审查发现正文设定冲突，但正文未被修改', correctionApplied ? 'ok' : 'warning');
        else setStatus('审查完成：正文一致，没有长期设定变化', 'ok');
    } catch (error) {
        console.error(`[${MODULE_ID}] background analysis failed`, error);
        recordAnalysis(state, originalFingerprint, 'request_error', error.message, index);
        await saveState(state);
        setStatus(`后台请求失败；设定没有变化：${error.message}`, 'warning');
    } finally {
        analysisRunning = false;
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
        rawOutput: String(raw ?? '').slice(0, 2000),
        route,
        at: Date.now(),
    };
}

async function scanSavedCanonForConflicts(state) {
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
    if (!result.parsed) throw new Error('冲突检查没有返回有效格式');
    state.conflictReport = sanitizeConflictReport(state.baselineText, result.parsed, result.raw, result.route);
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

async function bindUi() {
    const ctx = context();
    const html = await ctx.renderExtensionTemplateAsync(MODULE_PATH, 'settings');
    document.querySelector('#extensions_settings2')?.insertAdjacentHTML('beforeend', html);
    uiReady = true;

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
            auxModels = await connectAuxApi({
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
    }));

    document.querySelector('#ck_aux_model')?.addEventListener('change', event => {
        selectAuxModel(event.target.value, context());
        renderApiSettings();
        const state = getState({ create: false });
        if (state) renderDiagnostics(state);
    });

    document.querySelector('#ck_aux_clear')?.addEventListener('click', () => enqueue(async () => {
        await clearAuxApi(context());
        auxModels = [];
        document.querySelector('#ck_aux_key').value = '';
        renderApiSettings();
        const state = getState({ create: false });
        if (state) renderDiagnostics(state);
    }));

    document.querySelector('#ck_save')?.addEventListener('click', () => enqueue(async () => {
        const state = getState();
        if (!state) return;
        const previousText = formatEffectiveMemory(getMaterialized(state));
        addRevision(state, previousText, { kind: 'snapshot', note: '保存新基准前' });
        state.baselineText = document.querySelector('#ck_memory_text').value;
        state.transactions = [];
        state.relevance = null;
        state.analyzed = [...getActiveAssistantFingerprints(context().chat)]
            .map(fingerprint => ({ fingerprint, outcome: 'baseline', note: '手动保存时已存在', at: Date.now() }));
        addRevision(state, state.baselineText, { kind: 'manual_save', note: '用户保存的新基准' });
        await saveState(state);
        try {
            await scanSavedCanonForConflicts(state);
            await saveState(state);
            const issueCount = (state.conflictReport?.conflicts?.length ?? 0) + (state.conflictReport?.ambiguities?.length ?? 0);
            setStatus(issueCount ? `设定已保存；发现 ${issueCount} 项需要查看的问题` : '设定已保存；未发现明确内部冲突', issueCount ? 'warning' : 'ok');
        } catch (error) {
            setStatus(`设定已保存，但冲突检查失败：${error.message}`, 'warning');
        }
        await renderState();
    }));

    for (const [selector, key] of [
        ['#ck_enabled', 'enabled'],
        ['#ck_auto_update', 'autoUpdate'],
        ['#ck_preflight_enabled', 'preflightEnabled'],
        ['#ck_auto_correct', 'autoCorrect'],
        ['#ck_conflict_check', 'conflictCheck'],
        ['#ck_allow_additions', 'allowAdditions'],
    ]) {
        document.querySelector(selector)?.addEventListener('change', event => enqueue(async () => {
            const state = getState();
            if (!state) return;
            state[key] = event.target.checked;
            await saveState(state);
            await renderState();
        }));
    }

    document.querySelector('#ck_addition_ratio')?.addEventListener('change', event => enqueue(async () => {
        const state = getState();
        if (!state) return;
        state.additionRatio = Math.min(1, Math.max(0.05, Number(event.target.value) / 100 || 0.25));
        await saveState(state);
        await renderState();
    }));

    document.querySelector('#ck_retry')?.addEventListener('click', () => enqueue(async () => {
        const chat = context().chat;
        const index = chat.findLastIndex(message => message && !message.is_user && !message.is_system);
        if (index >= 0) await analyzeAssistantMessage(index, { force: true });
    }));

    document.querySelector('#ck_clear_auto')?.addEventListener('click', () => enqueue(async () => {
        const state = getState();
        if (!state) return;
        state.transactions = [];
        state.analyzed = [...getActiveAssistantFingerprints(context().chat)]
            .map(fingerprint => ({ fingerprint, outcome: 'cleared', note: '用户清空自动记录', at: Date.now() }));
        await saveState(state);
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
            state.baselineText = revision.text;
            state.transactions = [];
            state.relevance = null;
            state.analyzed = [...getActiveAssistantFingerprints(context().chat)]
                .map(fingerprint => ({ fingerprint, outcome: 'baseline', note: '恢复历史版本时已存在', at: Date.now() }));
            await saveState(state);
            setStatus(`已恢复 ${formatTime(revision.at)} 的设定版本`, 'ok');
            await renderState();
        });
    });

    document.querySelector('#ck_export')?.addEventListener('click', () => {
        const state = getState({ create: false });
        if (state) downloadJson(`canon-keeper-${Date.now()}.json`, { schema: STATE_KEY, state });
    });

    document.querySelector('#ck_import')?.addEventListener('change', event => enqueue(async () => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            const imported = normalizeState(parsed?.state ?? parsed);
            await saveState(imported);
            setStatus('导入完成', 'ok');
            await renderState();
        } catch (error) {
            setStatus(`导入失败：${error.message}`, 'error');
        }
    }));

    await renderState();
}

function registerEvents() {
    const ctx = context();
    const events = ctx.eventTypes;

    if (events.GENERATION_AFTER_COMMANDS) {
        ctx.eventSource.on(events.GENERATION_AFTER_COMMANDS, prepareRelevantExcerpts);
    }

    ctx.eventSource.on(events.CHARACTER_MESSAGE_RENDERED, index => {
        if (analysisRunning || !Number.isInteger(Number(index))) return;
        pendingAssistantIndex = Number(index);
    });

    ctx.eventSource.on(events.GENERATION_ENDED, () => {
        if (analysisRunning || pendingAssistantIndex === null) return;
        const index = pendingAssistantIndex;
        pendingAssistantIndex = null;
        enqueue(() => analyzeAssistantMessage(index));
    });

    for (const event of [events.MESSAGE_DELETED, events.MESSAGE_EDITED, events.MESSAGE_SWIPED]) {
        ctx.eventSource.on(event, () => enqueue(reconcileAfterChatMutation));
    }

    ctx.eventSource.on(events.CHAT_CHANGED, () => {
        pendingAssistantIndex = null;
        enqueue(reconcileAfterChatMutation);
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

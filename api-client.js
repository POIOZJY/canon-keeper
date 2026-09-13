import { SECRET_KEYS, deleteSecret, readSecretState, secret_state, writeSecret } from '/scripts/secrets.js';
import { extractModelIds, normalizeApiBaseUrl } from './memory.js';

const EMPTY_API = Object.freeze({ url: '', model: '', secretId: '', connected: false, models: [] });

// Reading settings is side-effect free, including while a connection request is in flight.
export function getGlobalSettings(ctx = SillyTavern.getContext()) {
    const raw = ctx.extensionSettings.canon_keeper_global ?? {};
    const aux = raw.auxApi ?? {};
    return { serial: Number(raw.serial) || 0, auxApi: {
        ...structuredClone(EMPTY_API),
        url: String(aux.url ?? ''), model: String(aux.model ?? ''), secretId: String(aux.secretId ?? ''),
        connected: Boolean(aux.connected), models: Array.isArray(aux.models) ? aux.models.filter(id => typeof id === 'string') : [],
    } };
}

export function hasAuxApi(settings) {
    return Boolean(settings?.auxApi?.connected && settings.auxApi.url && settings.auxApi.model && settings.auxApi.secretId);
}

function commitSettings(ctx, settings) {
    if (getGlobalSettings(ctx).serial !== settings.serial) throw new Error('API 配置已变化，请重新连接');
    settings.serial++;
    ctx.extensionSettings.canon_keeper_global = structuredClone(settings);
    ctx.saveSettingsDebounced();
}

function activeCustomSecret() {
    return Array.isArray(secret_state[SECRET_KEYS.CUSTOM])
        ? secret_state[SECRET_KEYS.CUSTOM].find(item => item.active)?.id : '';
}

async function restoreCustomSecret(ctx, previousId, newId) {
    if (!previousId || previousId === newId) return;
    await readSecretState();
    if (activeCustomSecret() !== newId) return;
    const response = await fetch('/api/secrets/rotate', {
        method: 'POST', headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ key: SECRET_KEYS.CUSTOM, id: previousId }),
    });
    if (!response.ok) throw new Error('恢复酒馆原有自定义密钥失败，请检查酒馆密钥管理');
    await readSecretState();
}

async function deleteUnusedSecret(id) {
    if (!id) return;
    await readSecretState();
    // A secret now selected by the host belongs to the active main connection as well.
    if (activeCustomSecret() !== id) await deleteSecret(SECRET_KEYS.CUSTOM, id);
}

export async function connectAuxApi({ ctx = SillyTavern.getContext(), url, apiKey }) {
    const settings = getGlobalSettings(ctx);
    const normalizedUrl = normalizeApiBaseUrl(url);
    if (!normalizedUrl) throw new Error('请填写 API URL');
    const key = String(apiKey ?? '').trim();
    if (!key && settings.auxApi.url && new URL(settings.auxApi.url).origin !== new URL(normalizedUrl).origin) {
        throw new Error('更换 API 站点时请重新填写密钥');
    }
    const oldId = settings.auxApi.secretId;
    let secretId = oldId;
    let createdId = '';
    let previousActive = '';
    try {
        if (key) {
            await readSecretState();
            previousActive = activeCustomSecret();
            secretId = await writeSecret(SECRET_KEYS.CUSTOM, key, `Canon Keeper · ${new URL(normalizedUrl).host}`);
            if (!secretId) throw new Error('API 密钥保存失败');
            createdId = secretId;
            await restoreCustomSecret(ctx, previousActive, secretId);
        }
        if (!secretId) throw new Error('首次连接必须填写 API 密钥');
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-cache',
            signal: AbortSignal.timeout(30000),
            body: JSON.stringify({ chat_completion_source: 'custom', custom_url: normalizedUrl,
                custom_include_headers: '', secret_id: secretId }),
        });
        if (!response.ok) throw new Error(`连接失败：HTTP ${response.status}`);
        const payload = await response.json();
        const models = extractModelIds(payload);
        if (payload?.error || !models.length) throw new Error('没有取得可选模型列表');
        settings.auxApi = { url: normalizedUrl, secretId, connected: true, models,
            model: models.includes(settings.auxApi.model) ? settings.auxApi.model : '' };
        commitSettings(ctx, settings);
        if (createdId && oldId !== createdId) {
            try { await deleteUnusedSecret(oldId); } catch (error) { console.warn('旧插件密钥清理失败，新配置已保存', error); }
        }
        return models;
    } catch (error) {
        if (createdId) {
            // If restoring the previous active key failed, retry before cleaning up.
            await restoreCustomSecret(ctx, previousActive, createdId);
            if (!previousActive) await deleteSecret(SECRET_KEYS.CUSTOM, createdId);
            else await deleteUnusedSecret(createdId);
        }
        throw error;
    }
}

export function selectAuxModel(model, ctx = SillyTavern.getContext()) {
    const settings = getGlobalSettings(ctx);
    const value = String(model ?? '');
    if (value && !settings.auxApi.models.includes(value)) throw new Error('请连接并从返回的模型列表选择');
    settings.auxApi.model = value;
    commitSettings(ctx, settings);
    return hasAuxApi(settings);
}

export async function clearAuxApi(ctx = SillyTavern.getContext()) {
    const settings = getGlobalSettings(ctx);
    const secretId = settings.auxApi.secretId;
    settings.auxApi = structuredClone(EMPTY_API);
    commitSettings(ctx, settings);
    await deleteUnusedSecret(secretId);
}

export function activeApiLabel(ctx = SillyTavern.getContext()) {
    const settings = getGlobalSettings(ctx);
    if (hasAuxApi(settings)) return `独立 API · ${settings.auxApi.model}`;
    let model = '';
    try { model = ctx.getChatCompletionModel?.() || ''; } catch { /* Non-chat APIs have no model accessor. */ }
    return `主 API · ${model || ctx.mainApi || '当前模型'}`;
}

export async function requestPluginCompletion({ ctx = SillyTavern.getContext(), prompt, maxTokens = 900,
    jsonSchema = null, settingsSnapshot = getGlobalSettings(ctx), signal }) {
    signal?.throwIfAborted();
    const messages = [
        { role: 'system', content: String(prompt) },
        { role: 'user', content: '严格按照系统消息要求完成任务，只返回规定的数据。' },
    ];
    if (!hasAuxApi(settingsSnapshot)) {
        if (typeof ctx.generateRaw !== 'function') throw new Error('此酒馆版本缺少 generateRaw，请更新 SillyTavern');
        // Same explicit task context as the auxiliary route, without roleplay history/injections.
        const raw = await waitForRequest(ctx.generateRaw({ prompt: messages, api: ctx.mainApi, responseLength: maxTokens,
            trimNames: false, ...(jsonSchema ? { jsonSchema } : {}) }), signal);
        signal?.throwIfAborted();
        return { raw: typeof raw === 'string' ? raw : JSON.stringify(raw), route: 'main' };
    }
    if (!ctx.ChatCompletionService?.processRequest) throw new Error('此酒馆版本缺少 ChatCompletionService，请更新 SillyTavern');
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error('API 请求超时')), 90000);
    try {
        const aux = settingsSnapshot.auxApi;
        const result = await ctx.ChatCompletionService.processRequest({
            stream: false, messages, max_tokens: maxTokens, temperature: 0.1,
            model: aux.model, chat_completion_source: 'custom', custom_url: aux.url, secret_id: aux.secretId,
            ...(jsonSchema ? { json_schema: jsonSchema } : {}),
        }, {}, true, controller.signal);
        controller.signal.throwIfAborted();
        const content = result?.content ?? result;
        return { raw: typeof content === 'string' ? content : JSON.stringify(content), route: 'aux' };
    } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
    }
}


// The host's raw-generation API has no signal parameter. Stop waiting and discard late data;
// the host remains responsible for cancelling its underlying request.
function waitForRequest(promise, signal) {
    return new Promise((resolve, reject) => {
        const finish = (fn, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); fn(value); };
        const abort = () => finish(reject, signal.reason ?? new Error('Request aborted'));
        const timer = setTimeout(() => finish(reject, new Error('API request timeout')), 90000);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        Promise.resolve(promise).then(value => finish(resolve, value), error => finish(reject, error));
    });
}

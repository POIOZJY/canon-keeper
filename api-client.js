import {
    SECRET_KEYS,
    deleteSecret,
    readSecretState,
    secret_state,
    writeSecret,
} from '/scripts/secrets.js';
import { extractModelIds, normalizeApiBaseUrl } from './memory.js';

const GLOBAL_DEFAULTS = Object.freeze({
    auxApi: {
        url: '',
        model: '',
        secretId: '',
        connected: false,
    },
});

export function getGlobalSettings(ctx = SillyTavern.getContext()) {
    const root = ctx.extensionSettings;
    const raw = root.canon_keeper_global;
    const settings = {
        ...structuredClone(GLOBAL_DEFAULTS),
        ...(raw && typeof raw === 'object' ? raw : {}),
        auxApi: {
            ...GLOBAL_DEFAULTS.auxApi,
            ...(raw?.auxApi && typeof raw.auxApi === 'object' ? raw.auxApi : {}),
        },
    };
    settings.auxApi.url = String(settings.auxApi.url ?? '');
    settings.auxApi.model = String(settings.auxApi.model ?? '');
    settings.auxApi.secretId = String(settings.auxApi.secretId ?? '');
    settings.auxApi.connected = Boolean(settings.auxApi.connected);
    root.canon_keeper_global = settings;
    return settings;
}

export function hasAuxApi(settings) {
    return Boolean(settings?.auxApi?.connected
        && settings.auxApi.url
        && settings.auxApi.model
        && settings.auxApi.secretId);
}

function saveGlobalSettings(ctx) {
    ctx.saveSettingsDebounced();
}

async function restorePreviouslyActiveCustomSecret(ctx, previousId, newId) {
    if (!previousId || previousId === newId) return;
    const response = await fetch('/api/secrets/rotate', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ key: SECRET_KEYS.CUSTOM, id: previousId }),
    });
    if (!response.ok) throw new Error('独立密钥已保存，但恢复酒馆原有自定义密钥失败');
    await readSecretState();
}

export async function connectAuxApi({ ctx = SillyTavern.getContext(), url, apiKey }) {
    const settings = getGlobalSettings(ctx);
    const normalizedUrl = normalizeApiBaseUrl(url);
    if (!normalizedUrl) throw new Error('请填写 API URL');

    const previousPluginSecretId = settings.auxApi.secretId;
    let previouslyActiveCustomSecretId = '';
    let secretId = previousPluginSecretId;
    let createdSecretId = '';
    const key = String(apiKey ?? '').trim();
    if (key) {
        await readSecretState();
        previouslyActiveCustomSecretId = Array.isArray(secret_state[SECRET_KEYS.CUSTOM])
            ? secret_state[SECRET_KEYS.CUSTOM].find(item => item.active)?.id
            : '';
        secretId = await writeSecret(SECRET_KEYS.CUSTOM, key, `Canon Keeper · ${new URL(normalizedUrl).host}`);
        if (!secretId) throw new Error('API 密钥保存失败');
        createdSecretId = secretId;
        await restorePreviouslyActiveCustomSecret(ctx, previouslyActiveCustomSecretId, secretId);
    }
    if (!secretId) throw new Error('首次连接必须填写 API 密钥');

    let models;
    try {
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            cache: 'no-cache',
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: normalizedUrl,
                custom_include_headers: '',
                secret_id: secretId,
            }),
        });
        if (!response.ok) throw new Error(`连接失败：HTTP ${response.status}`);
        const payload = await response.json();
        models = extractModelIds(payload);
        if (payload?.error || !models.length) throw new Error('连接成功但没有取得可选模型列表');
    } catch (error) {
        if (createdSecretId) await deleteSecret(SECRET_KEYS.CUSTOM, createdSecretId);
        throw error;
    }

    settings.auxApi.url = normalizedUrl;
    settings.auxApi.secretId = secretId;
    settings.auxApi.connected = true;
    if (!models.includes(settings.auxApi.model)) settings.auxApi.model = '';
    // 旧插件密钥如果恰好也是酒馆主连接当前使用的密钥，就保留它，
    // 避免更换插件专用密钥时意外改变酒馆主 API 的认证状态。
    if (createdSecretId
        && previousPluginSecretId
        && previousPluginSecretId !== createdSecretId
        && previousPluginSecretId !== previouslyActiveCustomSecretId) {
        await deleteSecret(SECRET_KEYS.CUSTOM, previousPluginSecretId);
    }
    saveGlobalSettings(ctx);
    return models;
}

export function selectAuxModel(model, ctx = SillyTavern.getContext()) {
    const settings = getGlobalSettings(ctx);
    settings.auxApi.model = String(model ?? '');
    saveGlobalSettings(ctx);
    return hasAuxApi(settings);
}

export async function clearAuxApi(ctx = SillyTavern.getContext()) {
    const settings = getGlobalSettings(ctx);
    const secretId = settings.auxApi.secretId;
    if (secretId) await deleteSecret(SECRET_KEYS.CUSTOM, secretId);
    settings.auxApi = structuredClone(GLOBAL_DEFAULTS.auxApi);
    saveGlobalSettings(ctx);
}

export function activeApiLabel(ctx = SillyTavern.getContext()) {
    const settings = getGlobalSettings(ctx);
    if (hasAuxApi(settings)) return `独立 API · ${settings.auxApi.model}`;
    let model = '';
    try {
        model = ctx.getChatCompletionModel?.() || '';
    } catch {
        model = '';
    }
    return `主 API · ${model || ctx.mainApi || '当前模型'}`;
}

export async function requestPluginCompletion({
    ctx = SillyTavern.getContext(),
    prompt,
    maxTokens = 900,
    jsonSchema = null,
}) {
    const settings = getGlobalSettings(ctx);
    if (!hasAuxApi(settings)) {
        const raw = await ctx.generateQuietPrompt({
            quietPrompt: prompt,
            skipWIAN: true,
            responseLength: maxTokens,
            removeReasoning: true,
            ...(jsonSchema ? { jsonSchema } : {}),
        });
        return { raw: typeof raw === 'string' ? raw : JSON.stringify(raw), route: 'main' };
    }

    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(90000)
        : null;
    const result = await ctx.ChatCompletionService.processRequest({
        stream: false,
        messages: [
            { role: 'system', content: String(prompt) },
            { role: 'user', content: '严格按照系统消息要求完成任务，只返回规定的数据。' },
        ],
        max_tokens: maxTokens,
        temperature: 0.1,
        model: settings.auxApi.model,
        chat_completion_source: 'custom',
        custom_url: settings.auxApi.url,
        secret_id: settings.auxApi.secretId,
        ...(jsonSchema ? { json_schema: jsonSchema } : {}),
    }, {}, true, signal);
    const content = result?.content ?? result;
    return { raw: typeof content === 'string' ? content : JSON.stringify(content), route: 'aux' };
}

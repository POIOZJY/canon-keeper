const TEXT_KEY = 'canon_keeper_text';
const LEGACY_KEY = 'canon_keeper_state';
const PROMPT_KEY = 'canon_keeper_main_memory';
const IN_PROMPT = 0;
const READING_RULE = '开始写回复前，必须从头到尾逐句读完整份长期设定，理解每项事实及其相互关系。仔细核实身份、关系、地点、状态、数字、否定、时间、范围、条件和例外，保留每条设定的原意。';
const REFERENCE_RULE = '请把长期设定作为背景参考，当它和当前对话中已确立的事实或剧情进展冲突时，以当前对话为准，冲突的旧设定可作为过去的背景，其余仍适用的设定继续参考。';
const REVIEW_RULE = '输出前必须重新对照原文，逐项核对本轮回复并修正遗漏、误读和矛盾。准确落实至少 95% 的本轮相关且仍适用的设定细节，所有会改变剧情含义或结果的细节都必须落实。未涉及的设定继续作为后续剧情的背景。核对在内部完成，让设定自然体现在回复中。';

function chatKey({ chatId, groupId, characterId, characters }) {
    if (!chatId) return null;
    if (groupId != null) return JSON.stringify(['group', groupId, chatId]);
    if (characterId == null) return null;
    return JSON.stringify(['character', characters[characterId]?.avatar ?? characterId, chatId]);
}

function readCanon(metadata) {
    const text = metadata[TEXT_KEY];
    if (typeof text === 'string') return { text, enabled: true };

    const legacy = metadata[LEGACY_KEY];
    return {
        text: typeof legacy?.baselineText === 'string' ? legacy.baselineText : '',
        enabled: legacy?.enabled !== false,
    };
}

function refreshPrompt() {
    const ctx = SillyTavern.getContext();
    const { text, enabled } = readCanon(ctx.chatMetadata);
    const prompt = chatKey(ctx) && enabled && text.trim()
        ? `【阅读要求】${READING_RULE}\n\n【本聊天的长期设定】\n${text}\n\n【参考规则】${REFERENCE_RULE}\n\n【输出前核对】${REVIEW_RULE}`
        : '';
    ctx.setExtensionPrompt(PROMPT_KEY, prompt, IN_PROMPT, 0);
}

globalThis.canonKeeperInject = refreshPrompt;

async function initialize() {
    const { eventSource, eventTypes, renderExtensionTemplateAsync } = SillyTavern.getContext();
    const html = await renderExtensionTemplateAsync('third-party/canon-keeper', 'settings');
    document.getElementById('extensions_settings2').insertAdjacentHTML('beforeend', html);

    const editor = document.getElementById('ck_memory_text');
    const save = document.getElementById('ck_save');
    const status = document.getElementById('ck_status');
    const drafts = new Map();
    const saving = new Set();
    let editorChat = null;

    function showChat() {
        const ctx = SillyTavern.getContext();
        refreshPrompt();
        editorChat = chatKey(ctx);
        editor.disabled = !editorChat;
        save.disabled = !editorChat || saving.has(editorChat);
        if (!editorChat) {
            editor.value = '';
            status.textContent = '请先打开一条聊天。';
            return;
        }

        const { text, enabled } = readCanon(ctx.chatMetadata);
        const draft = drafts.get(editorChat);
        editor.value = draft ?? text;
        if (saving.has(editorChat)) {
            status.textContent = '正在保存…';
        } else if (draft !== undefined && draft !== text) {
            status.textContent = '有未保存的修改。';
        } else {
            status.textContent = !enabled && text.trim() ? '这份旧设定曾停用，保存后启用。' : '';
        }
    }

    editor.addEventListener('input', () => {
        if (!editorChat) return;
        drafts.set(editorChat, editor.value);
        status.textContent = '有未保存的修改。';
    });

    save.addEventListener('click', async () => {
        const ctx = SillyTavern.getContext();
        const key = chatKey(ctx);
        if (!key || key !== editorChat || saving.has(key)) return;

        const metadata = ctx.chatMetadata;
        const previous = metadata[TEXT_KEY];
        const text = editor.value;
        saving.add(key);
        drafts.set(key, text);
        metadata[TEXT_KEY] = text;
        save.disabled = true;
        status.textContent = '正在保存…';
        refreshPrompt();

        let saved = false;
        try {
            await ctx.saveMetadata();
            const current = SillyTavern.getContext();
            // SillyTavern saves the currently open file after waiting for any prior save.
            // If the user left this chat in the meantime, retain the draft for another attempt.
            saved = key === chatKey(current) && current.chatMetadata === metadata;
            if (saved && drafts.get(key) === text) drafts.delete(key);
        } catch (saveError) {
            console.error('[Canon Keeper] 保存设定失败', saveError);
        } finally {
            saving.delete(key);
        }

        if (!saved) {
            if (previous === undefined) delete metadata[TEXT_KEY];
            else metadata[TEXT_KEY] = previous;
            refreshPrompt();
        }
        if (key !== editorChat || key !== chatKey(SillyTavern.getContext())) return;
        save.disabled = false;
        if (!saved) status.textContent = '保存未完成，请重试。';
        else if (drafts.get(key) !== undefined && editor.value !== text) status.textContent = '有未保存的修改。';
        else status.textContent = text.trim() ? '已更新当前聊天的设定。' : '已清空当前聊天的设定。';
    });

    eventSource.on(eventTypes.CHAT_CHANGED, showChat);
    showChat();
}

const { eventSource, eventTypes } = SillyTavern.getContext();
eventSource.on(eventTypes.APP_READY, initialize);

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const source = readFileSync(new URL(`../${manifest.js}`, import.meta.url), 'utf8');
const textKey = 'canon_keeper_text';
const legacyKey = 'canon_keeper_state';

async function setup() {
    const handlers = new Map();
    const promptCalls = [];
    const savedChats = new Map();
    const controls = new Map(
        ['ck_memory_text', 'ck_save', 'ck_status'].map(id => [id, {
            value: '',
            textContent: '',
            disabled: false,
            addEventListener(name, callback) { this[name] = callback; },
        }]),
    );
    controls.set('extensions_settings2', { insertAdjacentHTML() {} });
    const ctx = {
        chatId: null,
        characterId: null,
        groupId: null,
        chatMetadata: {},
        characters: [{ avatar: 'same-card.png' }, { avatar: 'other-card.png' }],
        eventTypes: { APP_READY: 'ready', CHAT_CHANGED: 'change' },
        eventSource: {
            on(event, listener) {
                const listeners = handlers.get(event) ?? [];
                listeners.push(listener);
                handlers.set(event, listeners);
            },
        },
        setExtensionPrompt(...args) { promptCalls.push(args); },
        async saveMetadata() { savedChats.set(this.chatId, structuredClone(this.chatMetadata)); },
        async renderExtensionTemplateAsync() { return ''; },
    };
    const env = {
        SillyTavern: { getContext: () => ctx },
        document: { getElementById: id => controls.get(id) },
        console: { error() {} },
    };
    runInNewContext(source, env);
    async function emit(event) {
        for (const listener of handlers.get(event) ?? []) await listener();
    }
    await emit('ready');

    const editor = controls.get('ck_memory_text');
    const save = controls.get('ck_save');
    const status = controls.get('ck_status');
    return {
        ctx, editor, save, status, savedChats,
        async open(chatId, chatMetadata = {}, scope = {}) {
            Object.assign(ctx, { chatId, chatMetadata, characterId: chatId ? 0 : null, groupId: null }, scope);
            await emit('change');
        },
        edit(text) { editor.value = text; editor.input(); },
        generate() { env[manifest.generate_interceptor](); return promptCalls.at(-1); },
    };
}

test('同一角色卡的两条聊天分别保存并注入各自的设定', async () => {
    const h = await setup();
    const first = {};
    const second = {};
    const canon = '第一条：角色最初住在北城。\n背景保留 $& 与换行。';
    await h.open('A', first);
    h.edit(canon);
    await h.save.click();
    const [key, prompt, position] = h.generate();
    assert.equal(key, 'canon_keeper_main_memory');
    assert.equal(position, 0);
    const [reading, original, reference, review] = prompt.split('\n\n');
    assert.match(reading, /必须从头到尾逐句读完整份长期设定/);
    assert.match(reading, /否定、时间、范围、条件和例外/);
    assert.equal(original, `【本聊天的长期设定】\n${canon}`);
    assert.match(reference, /以当前对话为准.*其余仍适用的设定继续参考/);
    assert.match(review, /重新对照原文.*逐项核对/);
    assert.match(review, /至少 95% 的本轮相关且仍适用的设定细节/);
    assert.match(review, /所有会改变剧情含义或结果的细节都必须落实/);

    await h.open('B', second);
    assert.equal(h.editor.value, '');
    assert.equal(h.generate()[1], '');
    h.edit('第二条：同一个角色住在南城。');
    await h.save.click();
    assert.match(h.generate()[1], /南城/);
    assert.doesNotMatch(h.generate()[1], /北城/);

    await h.open('A', h.savedChats.get('A'));
    assert.match(h.editor.value, /北城/);
    assert.doesNotMatch(h.generate()[1], /南城/);
    assert.match(h.savedChats.get('B')[textKey], /南城/);
});

test('切换保留未保存草稿，生成只读取已保存文字', async () => {
    const h = await setup();
    await h.open('A', { [textKey]: '已经保存' });
    h.edit('尚未保存');
    assert.match(h.generate()[1], /已经保存/);
    await h.open('A', {}, { characterId: 1 });
    assert.equal(h.editor.value, '');
    await h.open('A', {}, { characterId: null, groupId: 'group-1' });
    assert.equal(h.editor.value, '');
    await h.open('A', { [textKey]: '已经保存' });
    assert.equal(h.editor.value, '尚未保存');
    assert.doesNotMatch(h.generate()[1], /尚未保存/);
    await h.open(null);
    assert.equal(h.editor.disabled, true);
    assert.equal(h.save.disabled, true);
    assert.equal(h.generate()[1], '');
});

test('读取同一聊天的旧版手写设定，清空后不会回退到旧文', async () => {
    const h = await setup();
    const legacy = { baselineText: '手写背景', transactions: [{ text: '旧日志' }] };
    const metadata = { [legacyKey]: legacy };
    await h.open('A', metadata);
    assert.equal(h.editor.value, '手写背景');
    assert.match(h.generate()[1], /手写背景/);
    assert.doesNotMatch(h.generate()[1], /旧日志/);
    h.edit('');
    await h.save.click();
    assert.equal(metadata[legacyKey], legacy);
    assert.equal(h.generate()[1], '');
    await h.open('A', h.savedChats.get('A'));
    assert.equal(h.editor.value, '');
    assert.equal(h.generate()[1], '');
});

test('停用过的旧设定在用户保存后才注入', async () => {
    const h = await setup();
    await h.open('A', { [legacyKey]: { baselineText: '停用的旧背景', enabled: false } });
    assert.equal(h.editor.value, '停用的旧背景');
    assert.equal(h.generate()[1], '');
    await h.save.click();
    assert.match(h.generate()[1], /停用的旧背景/);
});

test('保存失败后保留编辑内容，并恢复上一份已保存设定', async () => {
    const h = await setup();
    await h.open('A', { [textKey]: '原设定' });
    h.ctx.saveMetadata = async () => { throw new Error('save failed'); };
    h.edit('改后的设定');
    await h.save.click();
    assert.equal(h.editor.value, '改后的设定');
    assert.equal(h.status.textContent, '保存未完成，请重试。');
    assert.match(h.generate()[1], /原设定/);
});

test('保存期间切换聊天时保留原聊天的草稿，且不影响当前聊天', async () => {
    const h = await setup();
    const first = { [textKey]: '第一条旧背景' };
    await h.open('A', first);
    let finish;
    h.ctx.saveMetadata = () => new Promise(resolve => { finish = resolve; });
    h.edit('第一条新背景');
    const pending = h.save.click();
    await h.open('B', { [textKey]: '第二条背景' });
    finish();
    await pending;
    assert.equal(first[textKey], '第一条旧背景');
    assert.equal(h.editor.value, '第二条背景');
    assert.match(h.generate()[1], /第二条背景/);
    assert.doesNotMatch(h.generate()[1], /第一条新背景/);
    await h.open('A', first);
    assert.equal(h.editor.value, '第一条新背景');
    assert.match(h.generate()[1], /第一条旧背景/);
});

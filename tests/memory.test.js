import test from 'node:test';
import assert from 'node:assert/strict';

import {
    addRevision,
    applyBodyEdits,
    createEmptyState,
    extractModelIds,
    formatEffectiveMemory,
    getActiveAssistantFingerprints,
    materializeState,
    messageFingerprint,
    parseModelJson,
    normalizeApiBaseUrl,
    resolveContextLimit,
    validateExactExcerpts,
    validateTransaction as validateRawTransaction,
} from '../memory.js';
import {
    buildChangeDetectionPrompt,
    buildInjectionPrompt,
    buildRelevantInjection,
    FINAL_COMPLIANCE_REMINDER,
} from '../prompts.js';

// Supply an explicit source-evidence fixture for the original transaction behavior tests.
function validateTransaction(args) {
    return validateRawTransaction({ ...args, assistantMessage: '剧情明确确认持久变化已经完成。',
        rawOperations: args.rawOperations.map(op => ({ reason: '已完成变化', evidence: '剧情明确确认持久变化已经完成。',
            change_kind: 'completed_transition', user_evidence: '', ...op })) });
}

function assistant(mes, sendDate = '1') {
    return { mes, send_date: sendDate, name: '角色', is_user: false, is_system: false };
}

test('精确替换会保留其余原文', () => {
    const state = createEmptyState();
    state.baselineText = '角色A是女的。\n角色B住在北境。';
    const message = assistant('手术完成。');
    const fingerprint = messageFingerprint(message);
    const active = getActiveAssistantFingerprints([message]);
    const result = validateTransaction({
        state,
        activeFingerprints: active,
        sourceFingerprint: fingerprint,
        sourceIndex: 0,
        rawOperations: [{
            type: 'replace_exact',
            old_text: '角色A是女的',
            new_text: '角色A是男的',
            reason: '长期改变',
        }],
    });
    assert.ok(result.transaction);
    state.transactions.push(result.transaction);
    assert.equal(materializeState(state, active).userText, '角色A是男的。\n角色B住在北境。');
});

test('来源消息删除后自动回滚', () => {
    const state = createEmptyState();
    state.baselineText = '角色A是女的。';
    const message = assistant('角色A已经完成改变。');
    const fingerprint = messageFingerprint(message);
    const active = new Set([fingerprint]);
    const { transaction } = validateTransaction({
        state,
        activeFingerprints: active,
        sourceFingerprint: fingerprint,
        sourceIndex: 2,
        rawOperations: [{ type: 'replace_exact', old_text: '女', new_text: '男', reason: '明确改变' }],
    });
    state.transactions.push(transaction);
    assert.equal(materializeState(state, active).userText, '角色A是男的。');
    assert.equal(materializeState(state, new Set()).userText, '角色A是女的。');
});

test('高评分长期事实可以进入独立补充区', () => {
    const state = createEmptyState();
    state.baselineText = '这是一个魔法世界。'.repeat(80);
    const message = assistant('北境城被永久摧毁。', '2');
    const fingerprint = messageFingerprint(message);
    const active = new Set([fingerprint]);
    const { transaction } = validateTransaction({
        state,
        activeFingerprints: active,
        sourceFingerprint: fingerprint,
        sourceIndex: 1,
        rawOperations: [{
            type: 'add_long_term_fact',
            text: '北境城已被永久摧毁。',
            reason: '不可逆事件',
            explicitness: 0.99,
            durability: 0.99,
            future_importance: 0.95,
        }],
    });
    assert.ok(transaction);
    state.transactions.push(transaction);
    assert.match(formatEffectiveMemory(materializeState(state, active)), /剧情确认的长期补充/);
});

test('低评分或重复新增会被拒绝', () => {
    const state = createEmptyState();
    state.baselineText = '北境城已被永久摧毁。'.repeat(30);
    const fingerprint = 'abc';
    const result = validateTransaction({
        state,
        activeFingerprints: new Set([fingerprint]),
        sourceFingerprint: fingerprint,
        sourceIndex: 1,
        rawOperations: [{
            type: 'add_long_term_fact',
            text: '北境城已被永久摧毁。',
            explicitness: 0.8,
            durability: 1,
            future_importance: 1,
        }],
    });
    assert.equal(result.transaction, null);
});

test('可解析代码围栏中的 JSON', () => {
    assert.deepEqual(parseModelJson('```json\n{"result":"no_change","operations":[]}\n```'), {
        result: 'no_change',
        operations: [],
    });
});

test('可安全识别简短的无变化结果和正文外 JSON', () => {
    assert.deepEqual(parseModelJson('无需修改。'), { result: 'no_change', operations: [] });
    assert.deepEqual(parseModelJson('检查完成：\n{"result":"no_change","operations":[]}\n谢谢'), {
        result: 'no_change',
        operations: [],
    });
});

test('同一轮存在无效操作时整轮拒绝', () => {
    const state = createEmptyState();
    state.baselineText = '角色A是女的。';
    const fingerprint = 'whole-transaction';
    const result = validateTransaction({
        state,
        activeFingerprints: new Set([fingerprint]),
        sourceFingerprint: fingerprint,
        sourceIndex: 1,
        rawOperations: [
            { type: 'replace_exact', old_text: '女', new_text: '男', reason: '有效操作' },
            { type: 'rewrite_everything', text: '不允许的操作' },
        ],
    });
    assert.equal(result.transaction, null);
});

test('正文注入使用通用约束一致性规则', () => {
    const prompt = buildInjectionPrompt('这里是一条任意类型的长期设定。');
    assert.match(prompt, /可同时成立的约束/);
    assert.match(prompt, /每一句、每个分句及其限定信息/);
    assert.match(prompt, /数字、否定词、程度词、范围词、时间词、条件词和例外/);
    assert.match(prompt, /对草稿逐句复核/);
    assert.match(prompt, /这里是一条任意类型的长期设定/);
    assert.match(FINAL_COMPLIANCE_REMINDER, /重新对照 Canon Keeper 长期设定原文/);
    assert.doesNotMatch(FINAL_COMPLIANCE_REMINDER, /丈夫|孩子|配偶|独居/);
});

test('Chat Completion 百分比使用独立的上下文上限', () => {
    assert.equal(resolveContextLimit({
        mainApi: 'openai',
        maxContext: 7808,
        chatCompletionSettings: { openai_max_context: 200000 },
    }), 200000);

    assert.equal(resolveContextLimit({
        mainApi: 'textgenerationwebui',
        maxContext: 32768,
        chatCompletionSettings: { openai_max_context: 200000 },
    }), 32768);
});

test('本轮相关设定只能采用长期设定中的逐字原文', () => {
    const memory = '角色A住在北境。\n角色B不能使用魔法。';
    const excerpts = validateExactExcerpts(memory, [
        '角色B不能使用魔法。',
        '角色A居住在北境。',
        '角色B不能使用魔法。',
    ]);
    assert.deepEqual(excerpts, ['角色B不能使用魔法。']);
    assert.match(buildRelevantInjection(excerpts), /角色B不能使用魔法/);
});

test('正文纠错只接受唯一存在的精确最小替换', () => {
    const success = applyBodyEdits('角色A推开门。', [{ old_text: '推开', new_text: '关上' }]);
    assert.equal(success.applied, true);
    assert.equal(success.value, '角色A关上门。');
    const duplicate = applyBodyEdits('门开了，门开了。', [{ old_text: '门开了', new_text: '门关了' }]);
    assert.equal(duplicate.applied, false);
});

test('独立 API URL 会转换为酒馆需要的基础地址', () => {
    assert.equal(normalizeApiBaseUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1');
    assert.throws(() => normalizeApiBaseUrl('file:///tmp/api'));
});

test('模型列表兼容 OpenAI data 格式并去重排序', () => {
    assert.deepEqual(extractModelIds({ data: [{ id: 'model-b' }, { id: 'model-a' }, { id: 'model-a' }] }), ['model-a', 'model-b']);
});

test('设定版本历史限制数量且不重复保存相同正文', () => {
    const state = createEmptyState();
    addRevision(state, '版本一', { kind: 'manual_save' });
    addRevision(state, '版本一', { kind: 'manual_save' });
    assert.equal(state.revisions.length, 1);
    for (let index = 0; index < 25; index += 1) addRevision(state, `版本${index}`, { kind: 'snapshot' });
    assert.equal(state.revisions.length, 20);
});

test('后台审查明确区分正文错误与真实设定变化', () => {
    const prompt = buildChangeDetectionPrompt({ memoryText: '设定', userMessage: '继续', assistantMessage: '正文' });
    assert.match(prompt, /不等于设定发生变化/);
    assert.match(prompt, /绝不能用它修改长期设定/);
    assert.match(prompt, /正文一致性与最小纠错/);
});

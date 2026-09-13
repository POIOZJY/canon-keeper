import test from 'node:test';
import assert from 'node:assert/strict';
import {buildAuthoringPrompt,buildAuthoringDraft} from '../authoring.js';
import {harness,deferred,noChange,tick} from './harness.js';

const source='角色A是病娇。';
const hint='角色A原生家庭不好，从小经历打骂';
const suggestion={edits:[],additions:[{text:'角色A成长于不良家庭环境，童年曾遭受打骂。',kind:'hint',source_quote:'',hint_quote:'原生家庭不好，从小经历打骂',confidence:1,reason:'整理用户提供的背景，保留含义。'}],summary:'保留原设定，补入辅助提示中的家庭背景。'};
const response = data => ({raw:JSON.stringify(data),route:'aux'});
async function setup(){const h=harness();await h.bind();h.current.chatMetadata.canon_keeper_state.baselineText=source;h.respond(async()=>response(suggestion));return h;}

test('补充保留原文并融入辅助背景，不凭空改写整个设定',()=>{
 const result=buildAuthoringDraft(source,hint,suggestion);assert.ok(result.text.startsWith(source));assert.match(result.text,/童年曾遭受打骂/);
});
test('推测需达到 0.9 且依据只能来自原设定或提示，不接受连锁自证',()=>{
 const item={text:'新增事实',kind:'inference',source_quote:'角色A',hint_quote:'',confidence:.89,reason:'因果说明'};
 assert.throws(()=>buildAuthoringDraft(source,'',{edits:[],additions:[item]}));
 item.confidence=.95;item.source_quote='刚生成的另一个补充';assert.throws(()=>buildAuthoringDraft(source,'',{edits:[],additions:[item]}));
 assert.throws(()=>buildAuthoringDraft(source,'',suggestion));
});
test('补充不能超过数量上限，空缺不足时允许原样返回',()=>{
 assert.throws(()=>buildAuthoringDraft(source,hint,{edits:[],additions:Array(4).fill(suggestion.additions[0])}));
 assert.equal(buildAuthoringDraft(source,'',{edits:[],additions:[]}).text,source);
});
test('提示明确禁止外貌推断性别，强调因果及辅助背景保留',()=>{
 const prompt=buildAuthoringPrompt({source,hint});assert.match(prompt,/不能推出“女性”/);assert.match(prompt,/90%.*不是真实统计概率/);assert.match(prompt,/不能仅补“行为极端”/);
});
test('打开按钮不调用 AI，生成预览也不写入设定或历史，丢弃完全清理候选',async()=>{
 const h=await setup(),before=JSON.stringify(h.current.chatMetadata);h.run('openAuthoring()');assert.equal(h.requests.length,0);assert.equal(h.node('#ck_author_dialog').open,true);
 h.node('#ck_author_hint').value=hint;await h.run('generateAuthoring()');assert.match(h.node('#ck_author_text').value,/童年/);assert.equal(h.saved.length,0);assert.equal(JSON.stringify(h.current.chatMetadata),before);
 h.run('discardAuthoring()');assert.equal(h.node('#ck_author_text').value,'');assert.equal(h.node('#ck_author_hint').value,'');assert.equal(h.node('#ck_author_dialog').open,false);assert.equal(JSON.stringify(h.current.chatMetadata),before);
});
test('跳过提示确实发送空提示，重新生成仍以原始设定为基础',async()=>{
 const h=await setup();h.respond(async()=>response({edits:[],additions:[],summary:'无可靠补充'}));h.run('openAuthoring()');h.node('#ck_author_hint').value=hint;await h.run('generateAuthoring(true)');assert.equal(h.node('#ck_author_hint').value,'');
 h.node('#ck_author_text').value='第一次候选的人工编辑';await h.run('generateAuthoring()');assert.ok(!h.requests[1].prompt.includes('第一次候选的人工编辑'));assert.equal(h.saved.length,0);
});
test('保留按钮保存用户编辑后的候选并留下原状态快照',async()=>{
 const h=await setup();h.run('openAuthoring()');h.node('#ck_author_hint').value=hint;await h.run('generateAuthoring()');h.node('#ck_author_text').value+='\n用户手动确认的补充。';await h.run('keepAuthoring()');
 assert.equal(h.saved.length,1);assert.match(h.current.chatMetadata.canon_keeper_state.baselineText,/用户手动确认/);assert.equal(h.current.chatMetadata.canon_keeper_state.revisions[0].snapshot.baselineText,source);assert.equal(h.node('#ck_author_dialog').open,false);
});
test('取消等待中的生成后，迟到结果不能展示或写入',async()=>{
 const h=await setup(),d=deferred();h.respond(()=>d.promise);h.run('openAuthoring()');h.node('#ck_author_hint').value=hint;const p=h.run('generateAuthoring()');h.run('discardAuthoring()');d.resolve(response(suggestion));await p;
 assert.equal(h.saved.length,0);assert.equal(h.node('#ck_author_preview').hidden,true);assert.equal(h.node('#ck_author_text').value,'');
});
test('切换聊天或原设定改变后不能保留旧候选',async()=>{
 const h=await setup();h.run('openAuthoring()');h.node('#ck_author_hint').value=hint;await h.run('generateAuthoring()');h.current.chatMetadata.canon_keeper_state.baselineText='后来修改的设定';await h.run('keepAuthoring()');assert.equal(h.saved.length,0);
 h.current=h.createChat('B');await h.run('keepAuthoring()');assert.equal(h.saved.length,0);
});
test('发送拦截器同步返回，即使后台一直未完成也不等待或发出额外 AI 请求',async()=>{
 const h=harness(),d=deferred();h.respond(()=>d.promise);h.run('enqueue(() => analyzeAssistantMessage(1))');await tick();const count=h.requests.length;
 const result=h.env.canonKeeperInject();assert.equal(result,undefined);assert.equal(h.requests.length,count);assert.ok(h.injections.canon_keeper_main_memory.includes('角色A是女的'));assert.equal(h.injections.canon_keeper_relevant_excerpts,'');d.resolve(response(noChange));await h.run('workQueue');
});
test('发送新正文时取消后台请求，过期审计不改写正文',async()=>{
 const h=harness(),d=deferred();h.run('registerEvents()');h.respond(()=>d.promise);const p=h.run('analyzeAssistantMessage(1)');h.emit('GENERATION_STARTED','normal');assert.equal(h.requests[0].signal.aborted,true);d.resolve(response(noChange));await p;assert.equal(h.saved.length,0);
});

test('正文已结束后才返回的中断审计会重新排队，不遗漏检查',async()=>{
 const h=harness(),d=deferred();h.run('registerEvents()');let calls=0;
 h.respond(()=>++calls===1?d.promise:Promise.resolve(response(noChange)));
 h.emit('CHARACTER_MESSAGE_RENDERED',1,'normal');await tick();assert.equal(calls,1);
 h.emit('GENERATION_STARTED','normal');h.emit('GENERATION_ENDED');await tick();
 d.resolve(response(noChange));await h.run('workQueue');await tick();await h.run('workQueue');
 assert.equal(calls,2);assert.equal(h.current.chatMetadata.canon_keeper_state.analyzed.length,1);
});

test('正文生成时保存设定不启动冲突检查，也不误报检查通过',async()=>{
 const h=harness();await h.bind();h.run('registerEvents()');h.current.chatMetadata.canon_keeper_state.conflictCheck=true;
 h.node('#ck_memory_text').value=source;h.emit('GENERATION_STARTED','normal');await h.click('#ck_save');
 assert.equal(h.requests.length,0);assert.equal(h.current.chatMetadata.canon_keeper_state.baselineText,source);
 assert.match(h.node('#ck_status').textContent,/暂未执行/);
});

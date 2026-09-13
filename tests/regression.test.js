import test from 'node:test';
import assert from 'node:assert/strict';
import {createEmptyState,validateTransaction,applyBodyEdits,validateExactExcerpts,materializeState,formatEffectiveMemory,addRevision,restoreRevision,rebaseState,parseBackup,messageFingerprint} from '../memory.js';
import {buildInjectionPrompt} from '../prompts.js';
import {harness,deferred,tick,assistant,user,noChange,operation} from './harness.js';

function transact(state,op=operation()) {return validateTransaction({state,sourceFingerprint:'m',sourceIndex:1,activeFingerprints:new Set(['m']),rawOperations:[op],assistantMessage:op.evidence});}
test('短字符串不能扩写成新剧情，删除不能清空长段落',()=>{
 const state=createEmptyState();state.baselineText='角色A是女的。';
 assert.equal(transact(state,operation({new_text:'新剧情'.repeat(100)})).transaction,null);
 state.baselineText='原始设定'.repeat(70);
 assert.equal(transact(state,operation({type:'remove_exact',old_text:state.baselineText})).transaction,null);
 assert.equal(applyBodyEdits('角色推开门。',[{old_text:'推开',new_text:'故事'.repeat(100)}]).applied,false);
});
test('所有替换保留美元特殊序列的字面文本',()=>{
 assert.ok(buildInjectionPrompt('价格 $& 美元').includes('价格 $& 美元'));
 assert.equal(applyBodyEdits('角色推开门。',[{old_text:'推开',new_text:'$&'}]).value,'角色$&门。');
 const state=createEmptyState();state.baselineText='角色A是女的。';const {transaction}=transact(state,operation({new_text:'$&'}));
 assert.ok(transaction);state.transactions.push(transaction);assert.equal(materializeState(state,new Set(['m'])).userText,'角色A是$&的。');
});
test('摘录扩展到完整段落，保留条件和后续例外',()=>{
 const text='只有持证时，角色A可以施法。例外是满月期间禁止施法。';
 assert.deepEqual(validateExactExcerpts(text,['角色A可以施法']),[text]);
 assert.deepEqual(validateExactExcerpts('角色A可以施法\n角色A可以施法',['角色A可以施法']),[]);
});
test('长期变化必须有最新正文证据，不能使用自评分代替',()=>{
 const state=createEmptyState();state.baselineText='角色A是女的。';
 assert.ok(transact(state).transaction);
 assert.equal(transact(state,operation({evidence:''})).transaction,null);
 assert.equal(transact(state,operation({change_kind:'established_fact'})).transaction,null);
 assert.equal(validateTransaction({state,activeFingerprints:new Set(),sourceFingerprint:'m',rawOperations:[operation()],assistantMessage:'无关正文'}).transaction,null);
 assert.equal(applyBodyEdits('角色推开门。',[{old_text:'推开',new_text:'关上'}],{memoryText:'不能开门'}).applied,false);
});
test('保存基准保留补充和来源撤回，完整版本恢复事务关联',()=>{
 const state=createEmptyState();state.baselineText='旧设定';state.transactions=[{id:'tx',sourceFingerprint:'m',operations:[{type:'add_long_term_fact',text:'城堡永久毁灭',id:'fact'}]}];
 addRevision(state,formatEffectiveMemory(materializeState(state,new Set(['m']))));const revision=structuredClone(state.revisions[0]);
 rebaseState(state,'用户新基准',new Set(['m']));assert.match(formatEffectiveMemory(materializeState(state,new Set(['m']))),/城堡永久毁灭/);
 assert.equal(formatEffectiveMemory(materializeState(state,new Set())),'用户新基准');
 restoreRevision(state,revision);assert.equal(state.baselineText,'旧设定');assert.equal(state.transactions[0].id,'tx');
 assert.equal(formatEffectiveMemory(materializeState(state,new Set())),'旧设定');
});
test('导入严格验证备份、事务、历史快照，正常导出可往返',()=>{
 const state=createEmptyState();state.baselineText='原文';addRevision(state,'原文');
 assert.equal(parseBackup({schema:'canon_keeper_state',state}).baselineText,'原文');
 assert.throws(()=>parseBackup({something:1}));
 assert.throws(()=>parseBackup({schema:'canon_keeper_state',state:{...state,transactions:[{id:'x',sourceFingerprint:'m',operations:[null]}]}}));
 const bad=structuredClone(state);bad.revisions[0].snapshot.transactions=[null];assert.throws(()=>parseBackup({schema:'canon_keeper_state',state:bad}));
});
test('撤回依赖事务后，下游事务不会继续污染设定',()=>{
 const state=createEmptyState();state.transactions=[{id:'a',sourceFingerprint:'a',operations:[{type:'add_long_term_fact',text:'前提'}]},
 {id:'b',sourceFingerprint:'b',dependsOn:['a'],operations:[{type:'add_long_term_fact',text:'依赖前提的新事实'}]}];
 const result=materializeState(state,new Set(['b']));assert.equal(result.additions.length,0);assert.equal(result.skipped.length,1);
});
test('审计期间切换聊天，旧结果不能写入新聊天',async()=>{
 const h=harness(),d=deferred();h.respond(()=>d.promise);const p=h.run('analyzeAssistantMessage(1)');
 h.current=h.createChat('B');h.current.chatMetadata.canon_keeper_state.baselineText='B专用';d.resolve({raw:JSON.stringify(noChange),route:'aux'});await p;
 assert.equal(h.current.chatMetadata.canon_keeper_state.baselineText,'B专用');assert.equal(h.saved.length,0);
});
test('审计期间编辑正文，过期修正必须丢弃',async()=>{
 const h=harness(),d=deferred();h.respond(()=>d.promise);const p=h.run('analyzeAssistantMessage(1)');
 h.current.chat[1].mes='用户编辑后角色推开门。';d.resolve({raw:JSON.stringify({...noChange,consistency:'violation',body_edits:[{old_text:'推开',new_text:'关上',canon_quote:'角色不能开门。'}]}),route:'aux'});await p;
 assert.equal(h.current.chat[1].mes,'用户编辑后角色推开门。');assert.equal(h.saved.length,0);
});
test('前置拦截器检索当前新用户消息，剧情变化会使缓存失效',async()=>{
 const h=harness();h.current.chat.push(user('本轮新问题','u2'));h.respond(async()=>({raw:JSON.stringify({excerpts:['角色不能开门。'],summary:''}),route:'aux'}));
 await h.env.canonKeeperInterceptor([],1000,()=>{},'normal');assert.ok(h.requests[0].prompt.includes('<latest_user_message>\n本轮新问题'));
 await h.env.canonKeeperInterceptor([],1000,()=>{},'normal');assert.equal(h.requests.length,1);
 h.current.chat.push(assistant('剧情已经改变','a2'));await h.env.canonKeeperInterceptor([],1000,()=>{},'continue');assert.equal(h.requests.length,2);
});
test('重查从回复之前的设定开始，成功无变化会撤销旧事务',async()=>{
 const h=harness(),msg=h.current.chat[1],fp=messageFingerprint(msg);const state=h.current.chatMetadata.canon_keeper_state;
 state.transactions=[{id:'wrong',sourceFingerprint:fp,sourceIndex:1,operations:[{type:'add_long_term_fact',text:'错误补充事实'}]}];state.analyzed=[{fingerprint:fp}];
 await h.run('analyzeAssistantMessage(1,{force:true})');assert.ok(!h.requests[0].prompt.includes('错误补充事实'));assert.equal(h.current.chatMetadata.canon_keeper_state.transactions.length,0);
});
test('正文纠错记录可撤销，并同步当前 swipe 文本',async()=>{
 const h=harness();await h.bind();const msg=h.current.chat[1];msg.swipe_id=0;msg.swipes=[msg.mes];
 h.respond(async()=>({raw:JSON.stringify({...noChange,consistency:'violation',body_edits:[{old_text:'推开',new_text:'关上',canon_quote:'角色不能开门。'}]}),route:'aux'}));
 await h.run('analyzeAssistantMessage(1)');assert.equal(msg.mes,'角色关上门。');assert.equal(msg.swipes[0],msg.mes);
 const entry=h.current.chatMetadata.canon_keeper_state.corrections[0];assert.ok(entry);
 await h.click('#ck_corrections',{target:{closest:()=>({dataset:{id:entry.id}})}});assert.equal(msg.mes,'角色推开门。');assert.equal(msg.swipes[0],msg.mes);
});
test('两种渲染/结束事件顺序都能审计，忙碌时的下一条不会丢失',async()=>{
 const h=harness(),d=deferred();h.run('registerEvents()');let n=0;h.respond(()=>++n===1?d.promise:Promise.resolve({raw:JSON.stringify(noChange),route:'aux'}));
 h.emit('GENERATION_STARTED','normal');h.emit('GENERATION_ENDED');h.emit('CHARACTER_MESSAGE_RENDERED',1,'normal');await tick();assert.equal(h.requests.length,1);
 h.current.chat.push(user('下一轮','u2'),assistant('下一轮正文','a2'));
 h.emit('GENERATION_STARTED','normal');h.emit('CHARACTER_MESSAGE_RENDERED',3,'normal');h.emit('GENERATION_ENDED');await tick();
 d.resolve({raw:JSON.stringify(noChange),route:'aux'});await h.run('workQueue');assert.equal(h.requests.length,2);
});
test('schema 重试不会重复鉴权失败请求',async()=>{
 const h=harness();h.respond(async()=>{throw new Error('HTTP 401');});await h.run('analyzeAssistantMessage(1)');assert.equal(h.requests.length,1);
});
test('跨聊天后切回也不能提交旧任务，过期状态草稿不能覆盖新版本',async()=>{
 const h=harness();h.run('registerEvents()');const a=h.current,d=deferred();h.respond(()=>d.promise);const p=h.run('analyzeAssistantMessage(1)');
 h.current=h.createChat('B');h.emit('CHAT_CHANGED');h.current=a;h.emit('CHAT_CHANGED');d.resolve({raw:JSON.stringify(noChange),route:'aux'});await p;assert.equal(h.saved.length,0);
 await h.run("(async()=>{const a=getState(),b=getState();a.baselineText='新基准';await saveState(a);b.baselineText='过期';await saveState(b);})()");
 assert.equal(h.current.chatMetadata.canon_keeper_state.baselineText,'新基准');
});
test('待导入的无关 JSON 不写入，正确导入可以恢复导入前状态',async()=>{
 const h=harness();await h.bind();const old=h.current.chatMetadata.canon_keeper_state.baselineText;
 const load=async payload=>{h.node('#ck_import').events.change({target:{files:[{size:100,text:async()=>JSON.stringify(payload)}],value:''}});await h.run('workQueue');};
 await load({unrelated:1});assert.equal(h.saved.length,0);assert.equal(h.current.chatMetadata.canon_keeper_state.baselineText,old);
 await load({schema:'canon_keeper_state',state:{...createEmptyState(),baselineText:'导入设定'}});
 const state=h.current.chatMetadata.canon_keeper_state;assert.equal(state.baselineText,'导入设定');
 const revision=state.revisions.at(-1);assert.equal(revision.snapshot.baselineText,old);
 await h.click('#ck_revisions',{target:{closest:()=>({dataset:{revisionId:revision.id}})}});assert.equal(h.current.chatMetadata.canon_keeper_state.baselineText,old);
});
test('重查拒绝的候选保留原事务，不能部分改正文',async()=>{
 const h=harness(),msg=h.current.chat[1],fp=messageFingerprint(msg);h.current.chatMetadata.canon_keeper_state.transactions=[{id:'old',sourceFingerprint:fp,operations:[{type:'add_long_term_fact',text:'已有事实'}]}];
 h.respond(async()=>({raw:JSON.stringify({...noChange,canon_result:'changes',consistency:'violation',body_edits:[{old_text:'推开',new_text:'关上',canon_quote:'角色不能开门。'}],operations:[operation({evidence:'不存在的证据'})]}),route:'aux'}));
 await h.run('analyzeAssistantMessage(1,{force:true})');assert.equal(msg.mes,'角色推开门。');assert.equal(h.current.chatMetadata.canon_keeper_state.transactions[0].id,'old');
});
test('未保存草稿不被刷新覆盖，并按聊天隔离',async()=>{
 const h=harness();await h.bind();h.run('renderState = originalRenderState; renderApiSettings = originalRenderApiSettings;');
 h.node('#ck_memory_text').events.input({target:{value:'未保存草稿'}});await h.run('renderState()');assert.equal(h.node('#ck_memory_text').value,'未保存草稿');
 const a=h.current;h.current=h.createChat('B');await h.run('renderState()');assert.notEqual(h.node('#ck_memory_text').value,'未保存草稿');h.current=a;await h.run('renderState()');assert.equal(h.node('#ck_memory_text').value,'未保存草稿');
});
test('普通无变化审计不会挤掉设定版本历史',async()=>{
 const h=harness();for(let i=0;i<25;i++)await h.run('analyzeAssistantMessage(1,{force:true})');assert.equal(h.current.chatMetadata.canon_keeper_state.revisions.length,1);
});
test('单次 schema 回退固定 API 快照，不受中途模型选择变化影响',async()=>{
 const h=harness();let n=0;h.respond(async()=>{if(++n===1){h.env.getGlobalSettings=()=>({auxApi:{url:'https://other.example',model:'other',secretId:'other',connected:true}});throw new Error('response_format unsupported');}return {raw:JSON.stringify(noChange),route:'aux'};});
 await h.run('analyzeAssistantMessage(1)');assert.equal(h.requests.length,2);assert.equal(h.requests[0].settingsSnapshot.auxApi.url,h.requests[1].settingsSnapshot.auxApi.url);
});

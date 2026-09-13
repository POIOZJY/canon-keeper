import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as memory from '../memory.js';
import {deferred} from './harness.js';
function apiHarness() {
 const secrets={custom:[{id:'main-id',active:true}]}, deleted=[], requests=[], saves=[];
 const ctx={extensionSettings:{},getRequestHeaders:()=>({}),saveSettingsDebounced:()=>saves.push(structuredClone(ctx.extensionSettings)),mainApi:'openai',
  generateRaw:async args=>{requests.push({route:'main',args});return '{}';},
  ChatCompletionService:{processRequest:async args=>{requests.push({route:'aux',args});return {content:{ok:true}};}}};
 let fetcher=async(url,args)=>{if(url==='/api/secrets/rotate'){const id=JSON.parse(args.body).id;secrets.custom.forEach(s=>s.active=s.id===id);return {ok:true};}return {ok:true,json:async()=>({data:[{id:'model-a'},{id:'model-b'}]})};};
 const env={...memory,structuredClone,URL,AbortController,AbortSignal,setTimeout,clearTimeout,console,
  SECRET_KEYS:{CUSTOM:'custom'},secret_state:secrets,readSecretState:async()=>{},
  deleteSecret:async(key,id)=>{deleted.push(id);secrets[key]=secrets[key].filter(s=>s.id!==id);},
  writeSecret:async()=>{secrets.custom.forEach(s=>s.active=false);secrets.custom.push({id:'new-id',active:true});return 'new-id';},
  fetch:(...args)=>fetcher(...args),SillyTavern:{getContext:()=>ctx},};
 const source=fs.readFileSync(new URL('../api-client.js',import.meta.url),'utf8').replace(/import\s*\{[\s\S]*?\}\s*from\s*'[^']+';/g,'').replace(/export /g,'');
 vm.createContext(env);vm.runInContext(source,env);
 return {ctx,env,secrets,deleted,requests,saves,run:code=>vm.runInContext(code,env),fetchWith(fn){fetcher=fn;}};
}
test('连接期间读取配置不会丢失成功结果，模型只能从返回列表选择',async()=>{
 const h=apiHarness();await h.run("connectAuxApi({url:'https://api.example/v1',apiKey:'test'})");
 const d=deferred();h.fetchWith(()=>d.promise);const p=h.run("connectAuxApi({url:'https://api.example/v1',apiKey:''})");
 h.run('getGlobalSettings()');d.resolve({ok:true,json:async()=>({data:[{id:'model-c'}]})});await p;
 assert.equal(h.ctx.extensionSettings.canon_keeper_global.auxApi.connected,true);
 assert.equal(h.secrets.custom.find(s=>s.active).id,'main-id');
 assert.throws(()=>h.run("selectAuxModel('invented')"));h.run("selectAuxModel('model-c')");
 assert.equal(h.ctx.extensionSettings.canon_keeper_global.auxApi.model,'model-c');
});
test('配置完整时请求全部走副 API；未选模型时使用同样输入的主 API',async()=>{
 const h=apiHarness();await h.run("requestPluginCompletion({prompt:'设定与审计',maxTokens:100})");
 await h.run("connectAuxApi({url:'https://api.example/v1',apiKey:'test'})");
 await h.run("requestPluginCompletion({prompt:'设定与审计',maxTokens:100})");h.run("selectAuxModel('model-a')");
 await h.run("requestPluginCompletion({prompt:'设定与审计',maxTokens:100})");
 assert.deepEqual(h.requests.map(r=>r.route),['main','main','aux']);
 assert.equal(JSON.stringify(h.requests[0].args.prompt),JSON.stringify(h.requests[2].args.messages));
 assert.ok(!JSON.stringify(h.ctx.extensionSettings).includes('"test"'));
});
test('主 API 使用的密钥不会因清除副 API 而删除',async()=>{
 const h=apiHarness();await h.run("connectAuxApi({url:'https://api.example/v1',apiKey:'test'})");
 h.secrets.custom.forEach(s=>s.active=s.id==='new-id');await h.run('clearAuxApi()');
 assert.ok(!h.deleted.includes('new-id'));assert.equal(h.ctx.extensionSettings.canon_keeper_global.auxApi.connected,false);
});
test('连接失败清理新增密钥，保留主连接和原配置',async()=>{
 const h=apiHarness();h.fetchWith(async url=>{if(url==='/api/secrets/rotate'){h.secrets.custom.forEach(s=>s.active=s.id==='main-id');return {ok:true};}return {ok:false,status:401};});
 await assert.rejects(h.run("connectAuxApi({url:'https://api.example/v1',apiKey:'test'})"));
 assert.ok(h.deleted.includes('new-id'));assert.equal(h.secrets.custom.find(s=>s.active).id,'main-id');assert.equal(h.ctx.extensionSettings.canon_keeper_global,undefined);
});
test('主 API 请求取消后丢弃迟到响应，不阻塞任务队列',async()=>{
 const h=apiHarness(),d=deferred();h.ctx.generateRaw=()=>d.promise;h.env.controller=new AbortController();
 const p=h.run("requestPluginCompletion({prompt:'审计',signal:controller.signal})");h.env.controller.abort();await assert.rejects(p);d.resolve('{}');
});

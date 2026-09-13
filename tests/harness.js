import fs from 'node:fs';
import vm from 'node:vm';
import * as memory from '../memory.js';
import * as prompts from '../prompts.js';
import * as authoring from '../authoring.js';

export const noChange = { consistency: 'consistent', canon_result: 'no_change', body_edits: [], operations: [], summary: '' };
export function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; }
export const tick = () => new Promise(resolve => setTimeout(resolve, 5));
export function assistant(mes = '角色推开门。', date = 'a1') { return { name: '角色', mes, send_date: date, is_user: false }; }
export function user(mes = '旧问题', date = 'u1') { return { name: '用户', mes, send_date: date, is_user: true }; }
export function operation(overrides = {}) { return {type:'replace_exact',old_text:'女',new_text:'男',reason:'正文完成永久变化',evidence:'手术完成，角色A永久变成男的。',user_evidence:'',change_kind:'completed_transition',...overrides}; }

export function harness() {
    const handlers = new Map(); const nodes = new Map(); const requests=[]; const injections={}; const saved=[];
    const node = selector => {
        if (!nodes.has(selector)) nodes.set(selector,{value:'',checked:false,disabled:false,hidden:false,open:false,innerHTML:'',textContent:'',dataset:{},showModal(){this.open=true;},close(){this.open=false;},focus(){},classList:{toggle(){},remove(){}},events:{},addEventListener(event,fn){this.events[event]=fn;},insertAdjacentHTML(){},replaceChildren(){},add(){}});
        return nodes.get(selector);
    };
    const createChat = (id, chat = [user(),assistant()]) => ({ characterId:0, chatId:id,
        getCurrentChatId:()=>id, chat, chatMetadata:{canon_keeper_state:{...memory.createEmptyState(),baselineText:'角色A是女的。角色不能开门。'.repeat(25),conflictCheck:false}},
        eventTypes:Object.fromEntries(['APP_READY','GENERATION_STARTED','GENERATION_ENDED','CHARACTER_MESSAGE_RENDERED','MESSAGE_DELETED','MESSAGE_EDITED','MESSAGE_SWIPED','CHAT_CHANGED','GENERATE_AFTER_DATA'].map(x=>[x,x])),
        eventSource:{on:(event,fn)=>handlers.set(event,fn)},extensionSettings:{},
        saveMetadata:async()=>{saved.push({id:current.chatId,state:structuredClone(current.chatMetadata.canon_keeper_state)});},
        setExtensionPrompt:(key,text)=>{injections[key]=text;},updateMessageBlock(){},getTokenCountAsync:async text=>text.length,
        renderExtensionTemplateAsync:async()=>'',getRequestHeaders:()=>({}),saveSettingsDebounced(){},
    });
    let current=createChat('A'); let responder=async()=>({raw:JSON.stringify(noChange),route:'aux'});
    const env={...memory,...prompts,...authoring,structuredClone,console:{...console,error(){},warn(){}},AbortController,setTimeout,clearTimeout,Option:class{},
        SillyTavern:{getContext:()=>current},document:{querySelector:node,querySelectorAll:()=>[],addEventListener(){},createElement:()=>({set textContent(v){this.innerHTML=String(v);}})},
        getGlobalSettings:()=>({auxApi:{url:'https://test.example',model:'test',secretId:'fake',connected:true,models:['test']}}),hasAuxApi:()=>true,activeApiLabel:()=> 'mock',
        connectAuxApi:async()=>[],clearAuxApi:async()=>{},selectAuxModel:()=>true,
        requestPluginCompletion:args=>{requests.push(args);return responder(args);},
    };
    const source=fs.readFileSync(new URL('../index.js',import.meta.url),'utf8').replace(/import\s*\{[\s\S]*?\}\s*from\s*'[^']+';/g,'');
    vm.createContext(env);vm.runInContext(source,env);
    const run=code=>vm.runInContext(code,env);
    run('const originalRenderState = renderState; const originalRenderApiSettings = renderApiSettings; renderState = async () => {}; renderApiSettings = () => {};');
    return {env,run,node,requests,injections,saved,createChat,
        get current(){return current;},set current(value){current=value;},
        respond(fn){responder=fn;},emit(event,...args){return handlers.get(event)?.(...args);},
        async bind(){await run('bindUi()');},
        async click(selector,event={}){node(selector).events.click?.(event);await run('workQueue');},
    };
}

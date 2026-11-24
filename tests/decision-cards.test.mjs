import test from 'node:test';
import assert from 'node:assert/strict';
import {renderDecision,parseDecision,renderClosed,canRenderDecision} from '../decision-cards.mjs';

const approval = {id:'private-id',kind:'approval',toolName:'bash',argumentsText:'{"command":"pwd"}',reason:'escalate sandbox to workspace-write',displayReason:{en:'reason','zh-CN':'申请工作区写入'},callId:'call123'};
const q = (id, props={}) => ({id,question:`问题 ${id}`, ...props});
const ask = (...questions) => ({id:'pending',kind:'question',questions});
const opts = [{label:'甲',description:'完整说明'}, {label:'乙'}];
const form = item => renderDecision(item,'token-1','当前会话').body.elements[0];
const submit = (fields,overrides={}) => ({name:'submit',tag:'button',value:{dshDecision:'token-1'},form_value:fields,...overrides});
const parse = (item,fields) => parseDecision(item,submit(fields));

test('Feishu 2.0 permission form has no preselection and submits only the opaque token',()=>{
  const card = renderDecision(approval,'token-1','会话');
  assert.equal(card.schema,'2.0'); assert.equal(card.config.update_multi,true);
  const [heading,select,button] = card.body.elements[0].elements;
  assert.equal(heading.text.tag,'plain_text');
  for (const s of [approval.toolName,approval.reason,approval.callId,'申请工作区写入',approval.argumentsText]) assert.ok(heading.text.content.includes(s));
  assert.equal(select.tag,'select_static'); assert.equal(select.required,true); assert.equal(select.initial_option,undefined);
  assert.equal(button.name,'submit'); assert.equal(button.form_action_type,'submit');
  assert.deepEqual(button.behaviors,[{type:'callback',value:{dshDecision:'token-1'}}]);
  assert.ok(!JSON.stringify(card).includes(approval.id));
  assert.equal(canRenderDecision({...approval,argumentsText:undefined}),false);
  assert.equal(canRenderDecision({...approval,toolName:'other',argumentsText:undefined}),false);
  assert.match(form({...approval,toolName:'other',callId:undefined,argumentsText:undefined}).elements[0].text.content,/未附调用参数/);
  assert.equal(parse(approval,{choice_0:'v0'}),'allowed-once'); assert.equal(parse(approval,{choice_0:'v1'}),'rejected');
  for (const f of [{},{choice_0:'v3'},{choice_0:'仅允许本次'},{choice_0:'v0',text_0:''}]) assert.throws(()=>parse(approval,f));
});

test('DSH batch preserves order, option labels, custom+multi and a skipped item',()=>{
  const item = ask(q('__proto__',{header:'标题',detail:'范围细节',options:opts}),q('m',{options:opts,multiSelect:true}),q('text'),q('skip'));
  const elements = form(item).elements;
  assert.deepEqual(elements.filter(e=>e.name).map(e=>e.name),['choice_0','text_0','choice_1','text_1','text_2','text_3','submit']);
  assert.match(elements[0].text.content,/标题[\s\S]*范围细节[\s\S]*完整说明/);
  assert.equal(elements[1].tag,'select_static'); assert.equal(elements.find(e=>e.name==='choice_1').tag,'multi_select_static');
  assert.deepEqual(parse(item,{choice_0:'v1',choice_1:['v1','v0'],text_1:'  另选  ',text_2:'一\n二'}),{answers:[
    {id:'__proto__',selected:['乙']},{id:'m',selected:['乙','甲'],custom:'另选'},{id:'text',selected:[],custom:'一\n二'},{id:'skip',selected:[]}
  ]});
  assert.deepEqual(parse(ask(q('s',{options:opts})),{choice_0:'',text_0:' 自定义 '}),{answers:[{id:'s',selected:[],custom:'自定义'}]});
});

test('only a valid submit callback with an object form is an answer',()=>{
  const item = ask(q('s',{options:opts}),q('m',{options:opts,multiSelect:true}));
  for (const f of [{choice_0:['v0']},{choice_0:'v00'},{choice_1:'v0'},{choice_1:['v0','v0']},{choice_1:['v8']},{choice_0:'v0',text_0:'兼填'},
    {text_0:'x'.repeat(1001)},{text_0:null},{injected:'yes'},JSON.parse('{"__proto__":123}')]) assert.throws(()=>parse(item,f));
  for (const bad of [{tag:'input'},{name:'fake'},{value:{}},{form_value:null},{form_value:[]},{form_value:undefined}]) assert.throws(()=>parseDecision(item,submit({},bad)));
  assert.deepEqual(parse(item,{}),{answers:[{id:'s',selected:[]},{id:'m',selected:[]}]});
});

test('fixed approval intent permits only the actual offered scopes, never skip or custom',()=>{
  const request = q('cua',{question:'Allow control?',detail:'launch, read and control',options:[{label:'拒绝'},{label:'本会话允许'},{label:'始终允许'}],
    intent:{kind:'approval',approve:'本会话允许',reject:'拒绝',always:'始终允许',subject:{name:'Calc',icon:'https://invalid.example/icon'}}});
  const item = ask(request), f = form(item);
  assert.match(f.elements[0].text.content,/Calc/); assert.ok(!JSON.stringify(f).includes('https://'));
  assert.ok(!f.elements.some(e=>e.tag==='input')); assert.deepEqual(parse(item,{choice_0:'v2'}),{answers:[{id:'cua',selected:['始终允许']}]});
  assert.throws(()=>parse(item,{})); assert.throws(()=>parse(item,{text_0:'始终允许'}));
  assert.equal(canRenderDecision(ask({...request,intent:{...request.intent,always:undefined}})),false);
});

test('plans show the full text and require a named decision; discuss is not a submitted answer',()=>{
  const request = q('plan',{detail:'## 发布\n1. 检查\n2. 验证',options:opts,intent:{kind:'plan-review',approve:'乙'}});
  const item=ask(request), card=renderDecision(item,'t','会话');
  assert.match(card.header.title.content,/计划审阅/);
  const elements=card.body.elements[0].elements;
  assert.ok(elements[0].text.content.includes(request.detail)); assert.match(elements[0].text.content,/批准计划的选项：乙/);
  assert.match(elements[0].text.content,/网页继续讨论/); assert.ok(!elements.some(e=>e.tag==='input'));
  for (const [k,label] of opts.map(o=>o.label).entries()) assert.deepEqual(parse(item,{choice_0:`v${k}`}),{answers:[{id:'plan',selected:[label]}]});
  for (const f of [{},{text_0:'yes'},{choice_0:'v1',text_0:'edit'}]) assert.throws(()=>parse(item,f));
  assert.equal(canRenderDecision(ask({...request,detail:'长'.repeat(5200)})),false);
});

test('command approvals require exact valid arguments and show multiline commands plus all parameters',()=>{
  for (const [toolName,key] of [['bash','command'],['terminal_send','text']]) {
    const cmd='pwd\nprintf test',args={[key]:cmd,workdir:'example'};
    const item={...approval,toolName,argumentsText:JSON.stringify(args)};
    assert.ok(form(item).elements[0].text.content.includes(cmd)); assert.ok(form(item).elements[0].text.content.includes(item.argumentsText));
    for (const argumentsText of [undefined,'{}','{broken','[]','null',JSON.stringify({[key]:5}),JSON.stringify({[key]:'  '})]) {
      assert.equal(canRenderDecision({...item,argumentsText}),false); assert.throws(()=>parse({...item,argumentsText},{choice_0:'v0'}));
    }
  }
});

test('nonrepresentable requests and closed states have no actionable controls',()=>{
  for (const item of [ask(),ask(q('a'),q('a')),ask(q('d',{options:[...opts,opts[0]]})),ask(q('x',{intent:{kind:'plan-review',approve:'同意'}})),
    ask(q('too long',{detail:'x'.repeat(5200)})),ask(...Array.from({length:8},(_,i)=>q(String(i),{detail:'中'.repeat(4500)}))),{...approval,argumentsText:'x'.repeat(9000)}, {kind:'unknown'}]) {
    assert.equal(canRenderDecision(item),false); assert.equal(form(item).tag,'div'); assert.match(form(item).text.content,/网页/); assert.throws(()=>parse(item,{}));
  }
  for (const [status,pattern] of [['submitted',/已在飞书提交/],['stale',/失效/],['closed',/关闭/]]) {
    const card = renderClosed('会话',status); assert.equal(card.config.update_multi,true); assert.equal(card.schema,'2.0');
    assert.match(card.header.title.content,pattern); assert.ok(!JSON.stringify(card).includes('dshDecision'));
  }
});

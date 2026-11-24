// Feishu card JSON 2.0. Only a named submit button carries a callback;
// editing a field never authorizes a tool or answers a DSH question.
const plain = content => ({tag:'plain_text',content});
const line = content => ({tag:'div',text:plain(content)});
const record = x => !!x && typeof x === 'object' && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const text = (x,max) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
const optionalText = (x,max) => x === undefined || (typeof x === 'string' && x.length <= max);
const localized = x => x?.['zh-CN'] ?? x?.zh ?? x?.en;
const invalid = (message = '提交内容无效，请重新填写。') => { throw new Error(message); };
const webHint = '此请求无法在飞书中完整显示。请在 DSH 网页打开本会话并处理。';
const limits = {questions:8,options:40,detail:5000,custom:1000,bytes:24000};

// Normalize only requests that can be shown in full. Do not silently drop
// a plan, an option, an authorization scope, or part of a multi-question ask.
function fieldsFor(item) {
  if (item?.kind === 'approval') {
    const {toolName,reason,displayReason,callId,argumentsText} = item;
    const translation = localized(displayReason);
    const commandKey = toolName === 'bash' ? 'command' : toolName === 'terminal_send' ? 'text' : undefined;
    if (!text(toolName,128) || !optionalText(reason,limits.detail) || !optionalText(translation,limits.detail) || !optionalText(callId,256) || !optionalText(argumentsText,limits.detail)) return;
    if ((commandKey || callId !== undefined) && !text(argumentsText,limits.detail)) return;
    let command;
    if (argumentsText !== undefined) {
      let args;
      try { args = JSON.parse(argumentsText); } catch { return; }
      if (!record(args)) return;
      if (commandKey) {
        command = args[commandKey];
        if (!text(command,limits.detail)) return;
      }
    }
    return [{id:'permission', heading:[`工具：${toolName}`,callId && `调用：${callId}`,reason,translation !== reason && translation,
      command && `${commandKey === 'text' ? '终端输入' : '命令'}：\n${command}`,
      argumentsText ? `调用参数：\n${argumentsText}` : '本请求未附调用参数。','授权仅对此次调用生效。'].filter(Boolean).join('\n'),
      labels:['仅允许本次','拒绝'], fixed:true}];
  }
  if (item?.kind !== 'question' || !Array.isArray(item.questions) || !item.questions.length || item.questions.length > limits.questions) return;
  const fields = [], ids = new Set();
  for (const q of item.questions) {
    if (!record(q) || !text(q.id,256) || ids.has(q.id) || !text(q.question,2000) || !optionalText(q.header,200) || !optionalText(q.detail,limits.detail)
      || (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean')) return;
    ids.add(q.id);
    const options = q.options === undefined ? [] : q.options;
    if (!Array.isArray(options) || options.length > limits.options || options.some(o => !record(o) || !text(o.label,100) || !optionalText(o.description,1000))) return;
    const labels = options.map(o => o.label);
    if (new Set(labels).size !== labels.length) return;
    const parts = [q.header,q.question,q.detail];
    const fixed = q.intent !== undefined;
    const plan = q.intent?.kind === 'plan-review';
    if (plan) {
      if (item.questions.length !== 1 || q.multiSelect || labels.length > 2 || !labels.includes(q.intent.approve) || !text(q.detail,limits.detail)) return;
      parts.push(`批准计划的选项：${q.intent.approve}`, '如需讨论修改，请前往 DSH 网页继续讨论。');
    } else if (fixed) {
      const i = q.intent;
      if (i?.kind !== 'approval' || item.questions.length !== 1 || q.multiSelect || !text(q.detail,limits.detail)) return;
      const actions = [i.approve,i.reject,...(i.always === undefined ? [] : [i.always])];
      if (new Set(actions).size !== actions.length || labels.length !== actions.length || actions.some(a => !labels.includes(a))) return;
      if (i.subject !== undefined) {
        if (!text(i.subject?.name,200)) return;
        parts.unshift(`对象：${i.subject.name}`);
      }
    }
    for (const o of options) if (o.description) parts.push(`${o.label}：${o.description}`);
    const heading = parts.filter(Boolean).join('\n');
    if (heading.length > 10000) return;
    fields.push({id:q.id,heading,labels,fixed,plan,multi:q.multiSelect === true});
  }
  return fields;
}

function card(title,sessionLabel,elements) {
  const label = typeof sessionLabel === 'string' ? sessionLabel.slice(0,100) : '';
  return {schema:'2.0',config:{update_multi:true},header:{title:plain(title),...(label && {subtitle:plain(`会话：${label}`)})},body:{elements}};
}
function build(item,token) {
  const fields = fieldsFor(item);
  if (!fields) return;
  const elements = [];
  for (const [n,f] of fields.entries()) {
    elements.push(line(f.heading));
    if (f.labels.length) elements.push({tag:f.multi ? 'multi_select_static':'select_static',name:`choice_${n}`,required:f.fixed,width:'fill',
      placeholder:plain(f.multi ? '可选择多项':'请选择一项'),options:f.labels.map((label,k) => ({text:plain(label),value:`v${k}`}))});
    if (!f.fixed) elements.push({tag:'input',name:`text_${n}`,width:'fill',placeholder:plain(f.labels.length ? (f.multi ? '其他回答（可与选项同时提交）':'其他回答（与选项二选一）'):'请输入回答')});
  }
  const fixed = fields.every(f => f.fixed);
  if (!fixed) elements.push(line('提交时，未选择也未填写的题目将被跳过。'));
  elements.push({tag:'button',name:'submit',type:'primary',text:plain(fixed ? '确认决定':'提交回答'),form_action_type:'submit',
    behaviors:[{type:'callback',value:{dshDecision:token}}]});
  // Exclude routing metadata from the size check so the renderer and the
  // parser use the same budget. The 24 KB ceiling leaves headroom for it.
  if (Buffer.byteLength(JSON.stringify(elements.slice(0,-1))) > limits.bytes) return;
  return {title:fields[0].plan ? 'DSH 计划审阅' : fixed ? 'DSH 权限确认':'DSH 需要你的回答',elements:[{tag:'form',name:'decision',elements}],fields};
}
export function canRenderDecision(item) { return Boolean(build(item,'')); }
export function renderDecision(item,token,sessionLabel) {
  if (!text(token,128)) invalid('缺少有效的卡片标识。');
  const form = build(item,token);
  return form ? card(form.title,sessionLabel,form.elements) : card('请在 DSH 网页处理',sessionLabel,[line(webHint)]);
}
export function renderClosed(sessionLabel,status='closed') {
  if (status === 'submitted') return card('已在飞书提交',sessionLabel,[line('无需重复提交。')]);
  if (status === 'stale') return card('请求已处理或已失效',sessionLabel,[line('此卡片不再接受提交。请在 DSH 网页查看当前状态。')]);
  return card('DSH 请求已关闭',sessionLabel,[line('此卡片不再接受提交。')]);
}

// The bridge verifies the opaque dshDecision token against the active pending
// item, owner, chat and message before calling this pure protocol decoder.
export function parseDecision(item,action) {
  const spec = build(item,'');
  if (!spec) invalid(webHint);
  if (action?.tag !== 'button' || action.name !== 'submit' || !record(action.value) || !text(action.value.dshDecision,128) || !record(action.form_value)) invalid();
  const fields = spec.fields, form = action.form_value, keys = new Set(Object.keys(form));
  const answers = fields.map((f,n) => {
    const choice = `choice_${n}`, input = `text_${n}`;
    const raw = Object.hasOwn(form,choice) ? form[choice] : undefined;
    if (f.labels.length) keys.delete(choice);
    if (!f.fixed) keys.delete(input);
    let values = [];
    if (raw !== undefined) {
      if (f.multi) { if (!Array.isArray(raw) || raw.length > f.labels.length) invalid(); values = raw; }
      else { if (typeof raw !== 'string') invalid(); if (raw !== '') values = [raw]; }
    }
    if (new Set(values).size !== values.length) invalid();
    const selected = values.map(v => {
      if (typeof v !== 'string' || !/^v(?:0|[1-9]\d?)$/.test(v) || Number(v.slice(1)) >= f.labels.length) invalid();
      return f.labels[Number(v.slice(1))];
    });
    const value = Object.hasOwn(form,input) ? form[input] : '';
    if (typeof value !== 'string' || value.length > limits.custom) invalid('文本无效或过长，请缩短后再提交。');
    const custom = value.trim();
    if (f.fixed && (selected.length !== 1 || custom)) invalid('请明确选择一个选项。');
    if (!f.multi && selected.length && custom) invalid('单选题请选择一项或填写其他回答，不可同时提交。');
    return {id:f.id,selected,...(custom && {custom})};
  });
  if (keys.size) invalid();
  if (item.kind === 'approval') return answers[0].selected[0] === fields[0].labels[0] ? 'allowed-once' : 'rejected';
  return {answers};
}

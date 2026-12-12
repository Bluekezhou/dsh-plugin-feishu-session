(() => {
  'use strict';
  const id = 'feishu-session';
  // Binding lives in Settings → Feishu bot (dsh-plugin-feishu-bot); this page only explains how to use the chat.
  const words = {
    zh: { menuLabel: '飞书会话', title: 'DSH 飞书会话', intro: '直接私聊机器人。未选择会话时会自动显示列表；点选会话，再发送要处理的消息。绑定账号可以处理所选会话的提问和权限请求：在飞书卡片或网页提交，先提交的有效答复生效。绑定账号也可通过「会话权限」菜单更改所选会话的访问模式，启用完全权限需再次确认。普通聊天文字不会当作授权。', binding: '机器人的绑定、换绑和解绑在「设置 → 飞书机器人」中管理；本页不保存任何凭据。要停用飞书会话，请在插件列表中停用本插件。' },
    en: { menuLabel: 'Feishu sessions', title: 'DSH Feishu sessions', intro: 'Message the bot privately to see the session picker. Tap a session, then send the message you want processed. The linked account can answer questions and grant or deny requests for that session in Feishu cards or on the web. The first valid submission wins; a chat message is not approval. The linked account can also change the selected session’s access mode; full access requires a second confirmation.', binding: 'Bind, replace or unbind the bot in Settings → Feishu bot; this page keeps no credentials. To stop Feishu sessions, disable this plugin in the plugin list.' },
  };
  if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') { module.exports = { words }; return; }
  window.__ModuleLoader__.load({ id: '@local/dsh-plugin-feishu-session', factory(require) {
    const { createElement: h } = require('react');
    return { inject: ['slots', 'locale'], apply(ctx) {
      ctx.effect(() => ctx.locale.register(id, words)); const t = ctx.locale.bind(id);
      function Panel() {
        return h('section', { className: 'fsess-admin' },
          h('style', null, '.fsess-admin{max-width:44rem;overflow-wrap:anywhere;font:var(--dsw-font-s-14)}.fsess-admin h2{font:var(--dsw-font-base-strong-16)}'),
          h('h2', null, t('title')), h('p', null, t('intro')), h('p', null, t('binding')));
      }
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id, order: 29, label: () => t('menuLabel') }, Panel)));
    } };
  } });
})();

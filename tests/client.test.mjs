import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync(new URL('../client.js',import.meta.url),'utf8');
test('settings page explains usage, points binding to the Feishu bot page, and holds no binding controls',()=>{
  const mod={exports:{}};runInNewContext(source,{module:mod});
  for(const lang of ['zh','en']) assert.match(mod.exports.words[lang].binding,/飞书机器人|Feishu bot/);
  assert.doesNotMatch(source,/_vpn-admin|fetch\(|appSecret/);
  assert.match(source,/\.fsess-admin\{[^}]*font:var\(--dsw-font-s-14\)/);
});

import test from 'node:test'
import assert from 'node:assert/strict'
import { supervise } from '../supervisor.mjs'

test('a failed SDK startup is retried at most once a minute', t => {
  t.mock.timers.enable({apis:['Date'],now:100000})
  let starts = 0
  const s = supervise({load:()=>({revision:'r',openId:'u',appId:'a',appSecret:'s'}),start(){starts++;throw Error('startup')}})
  try {
    s.refresh(); assert.equal(starts,1)
    t.mock.timers.tick(60001);s.refresh();assert.equal(starts,2)
  } finally {s.stop()}
})

test('no implicit grant; rotation, corruption and disable immediately deny old callbacks', () => {
  let stored, fail = false, stopped = 0; const bridges = []
  const supervisor = supervise({load() { if (fail) throw Error(); return stored }, start(args) { bridges.push(args); return {stop(){ stopped++ }} }})
  try {
    assert.equal(bridges.length,0)
    stored = {revision:'1',openId:'ou_A',appId:'cli_A',appSecret:'mock'}
    supervisor.refresh(); supervisor.refresh(); assert.equal(bridges.length,1); assert.ok(bridges[0].isCurrent())
    stored = {...stored,revision:'2'}; assert.equal(bridges[0].isCurrent(),false)
    supervisor.refresh(); assert.equal(stopped,1); assert.ok(bridges[1].isCurrent())
    fail = true; assert.equal(bridges[1].isCurrent(),false); supervisor.refresh(); assert.equal(stopped,2)
    stored = null; fail = false; supervisor.refresh(); assert.equal(bridges.length,2)
  } finally {supervisor.stop()}
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { supervise } from '../supervisor.mjs'

test('a failed SDK startup is retried with a 2 s doubling backoff capped at one minute, reset once connected', t => {
  t.mock.timers.enable({apis:['Date'],now:100000})
  let starts = 0, status = 'failed'; const reports = []
  const s = supervise({load:()=>({revision:'r',openId:'u',appId:'a',appSecret:'s'}),start(){starts++;return {status:()=>status,stop(){}}},report:m=>reports.push(m)})
  try {
    s.refresh(); assert.equal(starts,1)
    t.mock.timers.tick(1999); s.refresh(); assert.equal(starts,1)
    t.mock.timers.tick(1); s.refresh(); assert.equal(starts,2)
    for (const [wait, count] of [[4000, 3], [8000, 4], [16000, 5], [32000, 6], [60000, 7], [60000, 8]]) {
      t.mock.timers.tick(wait - 1); s.refresh(); assert.equal(starts, count - 1)
      t.mock.timers.tick(1); s.refresh(); assert.equal(starts, count)
    }
    status = 'connected'; s.refresh(); status = 'failed'
    t.mock.timers.tick(60000); s.refresh(); assert.equal(starts,9)
    t.mock.timers.tick(3999); s.refresh(); assert.equal(starts,9)
    t.mock.timers.tick(1); s.refresh(); assert.equal(starts,10)
    assert.deepEqual(reports, [])
  } finally {s.stop()}
})

test('an absent binding starts nothing and is reported once, a binding that appears starts the bridge', () => {
  let stored = null, starts = 0; const reports = []
  const s = supervise({load:()=>stored,start(){starts++;return {status:()=>'connected',stop(){}}},report:m=>reports.push(m)})
  try {
    s.refresh(); s.refresh(); assert.equal(starts,0); assert.equal(reports.length,1); assert.match(reports[0],/未找到飞书会话绑定/)
    stored = {revision:'1',openId:'ou_A',appId:'cli_A',appSecret:'mock'}; s.refresh(); s.refresh(); assert.equal(starts,1)
    stored = null; s.refresh(); s.refresh(); assert.equal(starts,1); assert.equal(reports.length,2)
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

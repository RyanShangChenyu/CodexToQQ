import { ask } from './codex.mjs'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
const word='青竹'+randomInt(1000,10000)
const first=await ask('记住本次联调代号「'+word+'」，只回复 OK。',null,null,true)
console.log('第一轮',first.text)
const second=await ask('刚才约定的联调代号是什么？只回复代号。',first.threadId,null,true)
assert.equal(second.threadId,first.threadId)
assert.ok(second.text.includes(word))
console.log('跨进程续聊通过',second.text)

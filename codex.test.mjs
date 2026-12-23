import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

test('桥接长时间运行时，每次启动都重新读取 Windows 当前安装路径',async t=>{
  const override=process.env.QQ_CODEX_EXE
  delete process.env.QQ_CODEX_EXE
  let version='old'
  const pathFor=v=>join(tmpdir(),'OpenAI.Codex_'+v,'codex.exe')
  const launches=[]
  t.after(()=>{
    if(override!==undefined)process.env.QQ_CODEX_EXE=override
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  t.mock.method(childProcess,'execFileSync',(_,args)=>
    args.at(-1).includes('Get-AppxPackage') ? pathFor(version) : '')
  t.mock.method(childProcess,'spawn',bin=>{
    launches.push(bin)
    throw Object.assign(new Error('mock launch'),{code:'ENOENT'})
  })
  syncBuiltinESMExports()
  const {query,ask}=await import('./codex.mjs')
  await assert.rejects(query(()=>{}),{code:'ENOENT'})
  version='new'
  await assert.rejects(ask('test'),{code:'ENOENT'})
  assert.deepEqual(launches,[pathFor('old'),pathFor('new')])
})

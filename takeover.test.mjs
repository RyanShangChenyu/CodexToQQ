import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {ask,flags} from './codex.mjs'
import {resumeTarget,resumePlan,savedParams,lastContext} from './takeover.mjs'

const cwd=process.cwd()
const thread={id:'test',cwd,originator:'Codex Desktop'},latest={id:'turn',status:'completed'}
function fixture(mode='danger-full-access'){
  const id=mode==='workspace-write'?':workspace':':'+mode
  const approval=mode==='danger-full-access'?'never':'on-request'
  const profile=mode==='danger-full-access'?{type:'disabled'}:{type:'managed',network:'restricted'}
  const ctx={turn_id:latest.id,cwd,sandbox_policy:{type:mode},permission_profile:profile,
    active_permission_profile:{id},approval_policy:approval,approvals_reviewer:'user'}
  return {ctx,state:{profile,approval}}
}
test('接管保留内置权限、审批和工具，不写入 QQ 开发者提示词',()=>{
  for(const mode of ['danger-full-access','workspace-write','read-only']){
    const {ctx,state}=fixture(mode)
    const params=savedParams(thread,latest,ctx,state)
    assert.deepEqual(params,{threadId:thread.id,excludeTurns:true,permissions:ctx.active_permission_profile.id,
      approvalPolicy:ctx.approval_policy,approvalsReviewer:'user'})
  }
  assert.deepEqual(flags(true),['app-server','--listen','stdio://'])
  assert.ok(flags().includes('shell_tool') && flags().includes('web_search="disabled"'))
})
test('缺少授权时不启动任何接管进程',async()=>{
  await assert.rejects(ask('test',thread.id,null,false,cwd,()=>assert.fail()),/takeoverDisabled/)
})
test('会话、权限、路径或审批不匹配就停止，不能回退到旧的完全访问',()=>{
  const {ctx,state}=fixture()
  for(const diff of [{turn_id:'older'},{cwd:'wrong'},{approval_policy:'untrusted'},
    {active_permission_profile:{id:'custom'}},{sandbox_policy:{type:'read-only'}},{approvals_reviewer:undefined}]){
    assert.throws(()=>savedParams(thread,latest,{...ctx,...diff},state),/policyUnknown/)
  }
  assert.throws(()=>savedParams(thread,latest,ctx,fixture('read-only').state),/policyUnknown/)
})
test('只读读取最后一轮，校验恢复结果，拒绝变更后的策略',async t=>{
  const home=mkdtempSync(join(tmpdir(),'takeover-test-'))
  let db
  t.after(()=>{db?.close();rmSync(home,{force:true,recursive:true})})
  mkdirSync(join(home,'sessions'))
  const path=join(home,'sessions','rollout-test.jsonl')
  const {ctx,state}=fixture()
  const line=p=>JSON.stringify({type:'turn_context',payload:p})+'\n'
  writeFileSync(path,line({...ctx,turn_id:'old'})+line(ctx)+JSON.stringify({type:'event_msg',payload:'图'.repeat(300000)})+'\n')
  assert.deepEqual(lastContext(path),ctx)
  db=new DatabaseSync(join(home,'state_5.sqlite'))
  db.exec('create table threads(id,cwd,rollout_path,sandbox_policy,approval_mode,archived)')
  db.prepare('insert into threads values(?,?,?,?,?,0)').run(thread.id,cwd,path,JSON.stringify(state.profile),state.approval)
  const plan=await resumePlan({...thread,path},latest,home)
  const ok={thread,cwd,approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'dangerFullAccess'},activePermissionProfile:ctx.active_permission_profile}
  await plan.verify(ok)
  await assert.rejects(plan.verify({...ok,sandbox:{type:'readOnly'}}),/policyUnknown/)
  await assert.rejects(plan.verify({...ok,thread:{id:'wrong'}}),/policyUnknown/)
  db.exec("update threads set approval_mode='on-request'")
  await assert.rejects(plan.verify(ok),/policyUnknown/)
  await assert.rejects(resumePlan({...thread,path},latest,home),/policyUnknown/)
})
test('桌面持锁直接排队，临时抢锁只排一次；权限不明、普通 QQ、异常恢复均不排队',async()=>{
  const calls=[]
  const params={threadId:thread.id}
  const base={threadId:thread.id,cwd,preflight:async()=>({thread,latest}),
    enqueue:async()=>{calls.push('queue');return {viaQueue:true}},
    locked:()=>false,plan:async()=>({params,verify:async()=>{calls.push('check')}}),
    rpc:async(method,p)=>{assert.equal(p,params);calls.push(method);return {thread}}}
  await resumeTarget({...base,locked:()=>true})
  await resumeTarget({...base,preflight:async()=>({thread,latest:{status:'inProgress'}})})
  assert.deepEqual(calls.splice(0),['queue','queue'])
  await resumeTarget({...base,rpc:async()=>{throw Error('already has an active writer')}})
  assert.deepEqual(calls.splice(0),['queue'])
  await resumeTarget(base)
  assert.deepEqual(calls.splice(0),['thread/resume','check'])
  await assert.rejects(resumeTarget({...base,plan:async()=>{throw Error('policyUnknown')}}),/policyUnknown/)
  await assert.rejects(resumeTarget({...base,rpc:async()=>{throw Error('disconnected')}}),/disconnected/)
  await assert.rejects(resumeTarget({...base,preflight:async()=>({thread:{...thread,originator:'qq_bridge'}})}),/ordinaryThread/)
  assert.deepEqual(calls,[])
})

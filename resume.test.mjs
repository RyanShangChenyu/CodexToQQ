import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {router} from './messages.mjs'

function setup(){
  let clock=1800000000000,seq=0,lists=0
  const state={owner:'paired',threadId:'normal',references:[['quoted','other']]}
  const a=process.cwd(),b=join(a,'work')
  const rows=Array.from({length:13},(_,i)=>({
    id:'t'+i,cwd:i%2?b:a,title:'会话 '+i,updated:clock/1000-i*60,
    searchText:i===4?'Houdini 粒子 2026':''
  }))
  const services={
    now:()=>clock,
    listProjects:async()=>{
      lists++
      return [a,b].map(cwd=>({cwd,threads:rows.filter(t=>t.cwd===cwd)}))
    },
    byId:async()=>{throw Error('must not select referenced push while browsing')},
    readRecent:async(id,cwd)=>{
      const thread=rows.find(t=>t.id===id)
      if(!thread||thread.cwd!==cwd)throw Error('unavailable')
      return {thread,turns:[{items:[{type:'agentMessage',text:'上次回复'}]}]}
    }
  }
  const seen=[]
  const receive=router(state,{},()=>{},async(text,threadId)=>{
    seen.push(threadId)
    return {threadId,text:'ok'}
  },services)
  async function send(content,extra={}){
    let response
    await receive({content,id:String(++seq),author:{user_openid:'paired'},...extra},(_,text)=>{response=text})
    return response
  }
  return {state,send,rows,seen,lists:()=>lists,expire:()=>{clock+=30*60*1000}}
}

test('/resume 跨项目全局排序，固定编号，接管后普通消息进入所选会话',async()=>{
  const {state,send,rows,seen,lists}=setup()
  const page=await send('/resume')
  assert.match(page,/第 1\/2 页 · 共 13 条/)
  assert.ok(page.indexOf('会话 1')<page.indexOf('会话 2'))
  assert.match(page,/1 分钟前/)
  assert.doesNotMatch(page,/会话 10/)
  rows[12].updated+=10000
  assert.match(await send('/resume 2'),/上次回复/)
  assert.equal(state.target.id,'t1')
  assert.equal(lists(),1)
  assert.match(await send('/resume current'),/会话 1/)
  await send('继续')
  await send('/exit')
  await send('hi')
  assert.deepEqual(seen,['t1','normal'])
})

test('翻页使用全局编号，仅可选择看过的条目；失效和归档不改变当前选择',async()=>{
  const {send,state,rows,expire}=setup()
  assert.match(await send('/resume 1'),/请先/)
  await send('/resume')
  assert.match(await send('/resume 11'),/已展示/)
  assert.match(await send('/resume prev'),/第一页/)
  assert.match(await send('/resume next'),/\*\*11\*\* · 会话 10/)
  assert.match(await send('/resume next'),/最后一页/)
  await send('/resume 11')
  assert.match(await send('/resume prev'),/第 1\/2 页/)
  rows.shift()
  assert.match(await send('/resume 1'),/不可用/)
  assert.equal(state.target.id,'t10')
  expire()
  assert.match(await send('/resume 2'),/请先/)
  assert.equal(state.target.id,'t10')
})

test('标题、工作区和首条摘要筛选，数字引号、空结果与指令隔离',async()=>{
  const {send,state}=setup()
  assert.match(await send('/resume Houdini 粒子'),/共 1 条/)
  assert.match(await send('/resume "2026"'),/会话 4/)
  assert.match(await send('/resume WORK'),/共 6 条/)
  assert.match(await send('/resume 会话 12'),/共 1 条/)
  await send('/resume 1')
  assert.equal(state.target.id,'t12')
  assert.match(await send('/resume 不存在的标题'),/没有匹配/)
  await send('/resume 1')
  assert.equal(state.target.id,'t12')
  await send('/workspace')
  await send('/workspace 1')
  await send('/resume work')
  await send('/switch 1')
  assert.equal(state.target.id,'t0')
  await send('/resume 1')
  assert.equal(state.target.id,'t1')
})

test('拒绝群聊与其他账号，引用推送发送 /resume 时不自动切换',async()=>{
  const {send,state,lists,seen}=setup()
  await send('/resume',{author:{user_openid:'unpaired'}})
  await send('/resume',{group_openid:'group'})
  assert.equal(lists(),0)
  assert.match(await send('/resume',{message_scene:{ext:['ref_msg_idx=quoted']}}),/最近会话/)
  assert.equal(state.target,undefined)
  assert.deepEqual(seen,[])
})

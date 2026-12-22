import test from 'node:test'
import assert from 'node:assert/strict'
import {followup,writerConflict} from './followup.mjs'
import {router} from './messages.mjs'

test('只识别原会话写入冲突，不因超时、路径或账号错误重复提交',()=>{
  assert.ok(writerConflict(Error('thread 123 already has an active writer')))
  for(const reason of ['timeout','unavailable','login failed','network'])assert.equal(writerConflict(Error(reason)),false)
})
test('原会话排队一次，按消息 ID 匹配，忽略其他轮次和未结束的 interrupted 快照',async()=>{
  let submitted=0,client,reads=0
  const stages=[]
  const rpc=async(method,p)=>{
    assert.equal(p.threadId,'thread')
    if(method==='thread/queue/add'){
      submitted++
      client=p.clientUserMessageId
      return {queuedSubmission:{id:'q',clientUserMessageId:client}}
    }
    assert.equal(method,'thread/turns/list')
    reads++
    return {data:[
      {id:'unrelated',status:'completed',items:[{type:'userMessage',clientId:'other'},{type:'agentMessage',text:'unrelated'}]},
      {id:'turn',status:reads===1?'interrupted':'completed',completedAt:reads===1?null:42,items:[
        {type:'userMessage',clientId:client},{type:'agentMessage',phase:'commentary',text:'progress'},
        {type:'agentMessage',text:'correct'}
      ]}
    ]}
  }
  const result=await followup(rpc,'thread','question',null,s=>stages.push(s),async()=>{})
  assert.deepEqual(stages,['提交中','已排队','原会话处理中'])
  assert.equal(result.turnId,'turn')
  assert.equal(result.text,'correct')
  assert.equal(submitted,1)
  assert.equal(reads,3)
})
test('队列响应不明确不重试，确认入队后读取失败提示等待',async()=>{
  let n=0
  await assert.rejects(followup(async()=>{n++;throw Error('network')},'x','hi',null,()=>{}),/queueUnknown/)
  assert.equal(n,1)
  await assert.rejects(followup(async(m,p)=>{
    if(m==='thread/queue/add')return {queuedSubmission:p}
    throw Error('read failed')
  },'x','hi',null,()=>{},async()=>{}),/queueWaiting/)
})
test('仅授权的配对账号在接管会话时能使用桌面队列，普通会话和换绑后均不允许',async()=>{
  const target={id:'id',cwd:process.cwd(),title:'test'}
  const state={owner:'me',threadId:'normal',target,desktopQueueOwner:'me'}
  const calls=[]
  const receive=router(state,{},()=>{},async (text,threadId,signal,debug,cwd,check,onQueue)=>{
    calls.push([threadId,typeof onQueue])
    return {text:'ok',threadId}
  })
  let i=0
  const send=(user,fields={})=>receive({id:String(++i),author:{user_openid:user},content:'question',...fields},()=>{})
  await send('stranger')
  await send('me',{group_openid:'group'})
  await send('me')
  state.owner='new'
  await send('new')
  state.owner='me'
  state.target=null
  await send('me')
  assert.deepEqual(calls,[['id','function'],['id','undefined'],['normal','undefined']])
})

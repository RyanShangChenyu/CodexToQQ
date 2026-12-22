import test from 'node:test'
import assert from 'node:assert/strict'
import {router} from './messages.mjs'
import {chunks} from './qq.mjs'
import {seal,unseal} from './storage.mjs'
const msg=(id,content,user='owner')=>({id,content,author:{user_openid:user}})

test('仅配对人可发私聊，重复消息和群聊不触发调用',async()=>{
  const state={}, view={}, replies=[], saved=[]
  const receive=router(state,view,s=>saved.push(s),async()=>({text:'你好',threadId:'one'}))
  const send=m=>receive(m,(m,s)=>replies.push(s))
  const code=view.code
  await send(msg('0','wrong'))
  await send({...msg('1',code),group_openid:'group'})
  assert.equal(saved.length,0)
  await send(msg('2',code))
  await send(msg('3',code,'other'))
  await send(msg('4','hello'))
  await send(msg('4','hello'))
  await send(msg('5','/new','other'))
  assert.equal(view.code,'')
  assert.equal(saved.length,2)
  assert.equal(replies.length,2)
  assert.equal(replies[1],'你好')
  assert.equal(state.threadId,'one')
})
test('串行续聊、新建、异常恢复',async()=>{
  const state={owner:'owner'},view={},args=[],out=[]
  const receive=router(state,view,()=>{},async(prompt,id)=>{
    args.push(id)
    if(prompt==='error')throw Error()
    return {text:prompt,threadId:id || prompt}
  })
  await Promise.all(['first','second','error','/new','third'].map((t,i)=>receive(msg(String(i),t),(m,s)=>out.push(s))))
  assert.deepEqual(args,[undefined,'first','first',null])
  assert.equal(state.threadId,'third')
  assert.equal(out.length,5)
  assert.equal(view.pending,0)
})
test('停止当前任务不中断下一轮',async()=>{
  const v={},out=[]
  const receive=router({owner:'owner'},v,()=>{},(p,id,signal)=>p==='wait'?
    new Promise((_,fail)=>signal.addEventListener('abort',()=>fail(Error()))):
    {text:p,threadId:'2'})
  const send=(i,t)=>receive(msg(i,t),(m,s)=>out.push(s))
  const waiting=send('a','wait')
  await new Promise(ok=>setImmediate(ok))
  await send('b','/stop')
  await waiting
  await send('c','ok')
  assert.equal(out.at(-1),'ok')
  assert.equal(v.pending,0)
})
test('UTF-8 拆分保持字符完整并限制为五段',()=>{
  const text='🎈测试'.repeat(650)
  assert.equal(chunks(text).join(''),text)
  const long=chunks(text.repeat(10))
  assert.equal(long.length,5)
  assert.ok(long.every(x=>x.length<=4500 && x.isWellFormed()))
})
test('Windows 当前用户加密往返',()=>{
  const state={owner:'test',credentials:{clientSecret:'fakeSecret'}}
  const encoded=seal(state)
  assert.ok(!encoded.includes('fakeSecret'))
  assert.deepEqual(unseal(encoded),state)
})

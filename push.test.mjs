import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {router} from './messages.mjs'
import {deliver} from './qq.mjs'
import {collect} from './media.mjs'
import {quoteKey} from './push.mjs'
import {pushPacket} from './threads.mjs'
const cwd=process.cwd()
function makeTurn(id,time,extra=[]){
  return {id,status:'completed',completedAt:time,items:[
    {type:'userMessage',content:[{type:'text',text:'提问'}]},
    {type:'reasoning',text:'hidden-test'},
    {type:'agentMessage',text:'回答'},...extra]}
}
function fixture(){
  const state={owner:'me',threadId:'original'},view={online:true}
  const events=[],out=[],asked=[]
  const thread={id:'first',cwd,title:'example',updated:1797956900}
  const other={...thread,cwd:join(cwd,'work'),id:'second'}
  const projects=[thread,other].map(t=>({cwd:t.cwd,threads:[t]}))
  const byId=async id=>({thread:id===thread.id?thread:other,turns:[makeTurn('old',1)]})
  const services={listProjects:async()=>projects,changes:async()=>events,byId,readRecent:byId}
  const ask=async (text,threadId,signal,debug,cwd)=>{
    asked.push({text,threadId,cwd})
    return {text:'answer',threadId,turnId:'from-qq'}
  }
  const receive=router(state,view,()=>{},ask,services)
  let i=0
  async function send(content,extra={}){
    await receive({content,id:String(++i),author:{user_openid:'me'},...extra},(m,text)=>out.push(text))
    return out.at(-1)
  }
  return {state,view,send,events,receive,asked,thread,other,out,services,ask}
}
test('工作区选择、接管、返回；原会话不变',async()=>{
  const {send,asked,state,other}=fixture()
  await send('/workspace')
  await send('/workspace 2')
  assert.match(await send('/switch 1'),/接管成功/)
  await send('hello')
  assert.deepEqual(asked[0],{text:'hello',cwd:other.cwd,threadId:other.id})
  await send('/exit')
  assert.equal(state.target,null)
  await send('again')
  assert.equal(asked[1].threadId,'original')
})
test('全局开关、授权、跨项目推送、去重、重启后引用图片接管',async()=>{
  const {send,asked,state,events,receive,thread,other,ask,services}=fixture()
  await send('/push all confirm',{author:{user_openid:'other'}})
  await send('/push all confirm',{group_openid:'room'})
  await send('/push all')
  assert.ok(!state.pushSince)
  await send('/push all confirm')
  assert.match(await send('/push status'),/已开启/)
  const since=state.pushSince
  events.push({thread,turn:makeTurn('old',since-1)},{thread,turn:makeTurn('a',since)},{thread:other,turn:makeTurn('b',since+1)})
  const pushed=[]
  const reply=async(m,text,files,ack)=>{
    assert.equal(m.author.user_openid,'me')
    assert.ok(!text.includes('hidden-test'))
    pushed.push(text)
    for(const type of ['text','img','mp4'])ack({ext_info:{ref_idx:type+pushed.length}})
  }
  await receive.poll(reply)
  await receive.poll(reply)
  assert.equal(pushed.length,2)
  assert.equal(pushed[1],'【work｜example】\n\n回答')
  assert.equal(state.target,undefined)
  await send('stop',{message_scene:{ext:['ref_msg_idx=stale']}})
  assert.equal(asked.length,0)
  assert.equal(await send('继续',{message_scene:{ext:['msg_idx=foo','ref_msg_idx=mp41']}}),'answer')
  assert.equal(asked[0].threadId,'first')
  await send('/push off')
  assert.match(await send('/push status'),/已关闭/)
  events.push({thread,turn:makeTurn('c',since+2)})
  await receive.poll(reply)
  assert.equal(pushed.length,2)
  const restored=router(structuredClone(state),{},()=>{},ask,services)
  await restored({id:'quoted',author:{user_openid:'me'},content:'图片',message_type:103,msg_elements:[{msg_idx:'img2'}]},()=>{})
  assert.equal(asked[1].threadId,'second')
  assert.equal(quoteKey({message_reference:{message_id:'X'}}),'X')
})
test('只有过程信息的回合不会触发空推送，后续结果仍正常发送',async()=>{
  const {send,state,receive,events,thread}=fixture()
  await send('/push all confirm')
  const empty=makeTurn('empty',state.pushSince)
  empty.items.at(-1).phase='commentary'
  events.push({thread,turn:empty},{thread,turn:makeTurn('next',state.pushSince+1)})
  const sent=[]
  await receive.poll(async(_,text,files,ack)=>{sent.push(text);ack({id:'next'})})
  assert.equal(sent.length,1)
  assert.ok(sent[0].endsWith('回答'))
  assert.deepEqual(state.references,[['next',thread.id]])
})
test('正在扫描时关闭推送，不发送待发结果',async()=>{
  const {services,thread,send,state,receive}=fixture()
  await send('/push all confirm')
  let release
  services.changes=()=>new Promise(ok=>{release=ok})
  const row={thread,turn:makeTurn('turn',state.pushSince)}
  let n=0
  const p=receive.poll(()=>{n++})
  await send('/push off')
  release([row])
  await p
  assert.equal(n,0)
})
test('图片、视频路径范围和内容去重，QQ 每个出站消息都有独立引用索引',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'qqbridge-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'root')
  mkdirSync(root)
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=','base64')
  writeFileSync(join(root,'screen one.png'),png)
  writeFileSync(join(dir,'private.png'),png)
  writeFileSync(join(root,'test.mp4'),Buffer.from('000000186674797069736f6d00000200','hex'))
  const mediaOnly=pushPacket({cwd:root,id:'x',title:basename(root)},{items:[
    {type:'userMessage',content:[{type:'text',text:'生成图片'}]},
    {type:'imageView',path:join(root,'screen one.png')}]})
  assert.equal(mediaOnly.text,'【root】')
  assert.equal(mediaOnly.files.length,1)
  const {files,skipped}=collect([{type:'agentMessage',text:'![截图](screen%20one.png) [视频](test.mp4) [越界](../private.png) [外链](https://example.org/a.png)'},
    {type:'imageView',path:join(root,'screen one.png')}],root,'x')
  assert.equal(files.length,2)
  assert.ok(skipped>=2)
  const bodies=[],keys=[]
  const result=await deliver({author:{user_openid:'me'}},'text',files,async()=>'test',async(url,body)=>{
    bodies.push(body)
    return url.endsWith('/files')?{file_info:'x'}:{ext_info:{ref_idx:'q'+bodies.length}}
  },r=>keys.push(r.ext_info.ref_idx))
  assert.equal(result.sent,2)
  assert.deepEqual(keys,['q1','q3','q5'])
  assert.deepEqual(bodies.map(b=>b.msg_type??b.file_type),[2,1,7,2,7])
})

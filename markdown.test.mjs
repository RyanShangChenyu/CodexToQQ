import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,linkSync} from 'node:fs'
import {markdownPacket} from './markdown.mjs'
import {router} from './messages.mjs'
import {pushPacket} from './threads.mjs'
import {deliver} from './qq.mjs'

const question='给我个上一轮要的方案md'
const raw='# 技术方案\n\n演示  \n第二行\n\n\x60\x60\x60mermaid\ngraph LR\nA-->B\n\x60\x60\x60\n\n'+'完整的内容。'.repeat(4000)+'\n\n文档结束\n'
const fence='\x60'.repeat(4)
const answer='另存为 \x60雾宁技术方案.md\x60。\n\n'+fence+'markdown\n'+raw+fence
const thread={id:'target',cwd:process.cwd(),title:'test'}
const turn={id:'one',status:'completed',items:[
  {type:'userMessage',content:[{type:'text',text:question}]},
  {type:'agentMessage',phase:'commentary',text:'work in progress'},
  {type:'agentMessage',phase:'final_answer',text:answer}
]}
function verify(doc){
  assert.equal(doc.files.length,1)
  const file=doc.files[0]
  assert.equal(file.type,4)
  assert.equal(file.fileName,'雾宁技术方案.md')
  assert.equal(file.bytes.toString(),raw)
  assert.ok(!doc.text.includes('技术方案'))
}
test('完整 MD 原稿跳过聊天截断，保留内层 Mermaid、空行和换行空格',()=>{
  const doc=markdownPacket({question,answer})
  assert.equal(doc.text,'')
  verify(doc)
  verify(pushPacket(thread,turn))
  assert.equal(markdownPacket({question:'给我 MD 文件',answer:'~~~md\n# 短文\n~~~'}).files[0].fileName,'短文.md')
  assert.equal(markdownPacket({question,answer:'~~~md\n# 未完成'}).files.length,0)
})
test('普通排版、解释和否定指令不会自动转成文件',()=>{
  for(const q of ['正常聊天','解释 Markdown 文件是什么','不要发 MD 文件，只发文字']){
    assert.equal(markdownPacket({question:q,answer:'# 回复\n\n- 项目'}),undefined)
  }
  assert.equal(markdownPacket({question:'不要发文件',answer}),undefined)
  assert.equal(markdownPacket({question:'讲讲这个',answer:'~~~md\n示例\n~~~'}),undefined)
})
test('只允许工作区内显式引用的 UTF-8 MD，不读取越界、隐藏、硬链接或二进制文件',t=>{
  const dir=mkdtempSync(join(tmpdir(),'qq-md-')),cwd=join(dir,'root')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  mkdirSync(cwd)
  writeFileSync(join(dir,'private.md'),'private')
  writeFileSync(join(cwd,'文 档.md'),raw)
  writeFileSync(join(cwd,'fake.md'),Buffer.from([0,1,2]))
  writeFileSync(join(cwd,'.hidden.md'),'private')
  linkSync(join(dir,'private.md'),join(cwd,'link.md'))
  const local=path=>markdownPacket({question,answer:'[下载]('+path+')',cwd})
  const doc=local('文%20档.md')
  assert.equal(doc.files[0].fileName,'文 档.md')
  assert.equal(doc.files[0].bytes.toString(),raw)
  for(const path of ['../private.md','%2e%2e/private.md','fake.md','.hidden.md','link.md','absent.md']){
    assert.equal(local(path).files.length,0)
  }
  assert.equal(markdownPacket({question:'总结 README.md',answer:'见 [文档](文%20档.md)',cwd}),undefined)
})
test('私聊、接管、按序号和引用导出都发文件，导出不调用模型或切换当前会话',async()=>{
  const state={owner:'me',threadId:'normal'}
  const prior={...turn,id:'two',items:[{type:'agentMessage',text:'之前的回答'}]}
  let calls=0,n=0
  const services={byId:async id=>({thread:{...thread,id},turns:[prior,turn]})}
  const receive=router(state,{},()=>{},async(_,id)=>{calls++;return {threadId:id,turnId:turn.id,text:answer}},services)
  async function send(content,extra={}){
    let packet
    await receive({content,author:{user_openid:'me'},id:String(++n),...extra},(_,text,files,ack)=>{
      packet={text,files};ack?.({ext_info:{ref_idx:'ref'+n}})
    })
    return packet
  }
  verify(await send(question))
  state.target=thread
  verify(await send(question))
  assert.equal((await send('/md')).files[0].bytes.toString(),'之前的回答')
  verify(await send('/MD 2'))
  verify(await send('/md',{message_reference:{message_id:'ref1'}}))
  assert.equal(state.target.id,thread.id)
  assert.equal(await send('/md',{group_openid:'g'}),undefined)
  assert.equal(await send('/md',{author:{user_openid:'other'}}),undefined)
  assert.match((await send('/md ../private.md')).text,/最近六轮/)
  assert.match((await send('/help md')).text,/导出/)
  assert.equal(calls,2)
})
test('QQ 使用 FILE 和原文件名，直传与分片都只发一次文件消息',async()=>{
  const msg={id:'in',author:{user_openid:'me'}}
  for(const size of [123,5*1024*1024]){
    const uploads=[],messages=[]
    const file={type:4,fileName:'原稿.md',bytes:Buffer.alloc(size,65)}
    const res=await deliver(msg,'',[file],async()=>'mock',async(url,p)=>{
      if(url.endsWith('/files')){
        uploads.push([p.file_type,p.file_name,Buffer.byteLength(p.file_data,'base64')])
        return {file_info:'f'}
      }
      messages.push(p)
      return {id:'ok'}
    },undefined,undefined,async(_,type,bytes,name)=>{
      uploads.push([type,name,bytes.length])
      return {file_info:'f'}
    })
    assert.equal(res.sent,1)
    assert.deepEqual(uploads,[[4,'原稿.md',size]])
    assert.deepEqual(messages.map(x=>x.msg_type),[7])
  }
})

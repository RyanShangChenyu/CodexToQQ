import test from 'node:test'
import assert from 'node:assert/strict'
import {deliver} from './qq.mjs'
import {digest} from './threads.mjs'
import {chunks,plainText} from './format.mjs'

const body=[
  '## 本轮结果','','- **图片** 30 MB','- **视频** 100 MB','',
  '| 名称 | 容量 |','| --- | --- |','| 视频 | 100 MB |','',
  '~~~js','if (ok) {','    show("一  二")','}','~~~'
].join('\n')
const msg={id:'q',author:{user_openid:'me'}}
const auth=async()=>'test'
test('普通回复和主动推送都使用 QQ Markdown，保留消息锚点与引用回调',async()=>{
  for(const request of [msg,{author:msg.author}]){
    const sent=[],ids=[]
    await deliver(request,body,[],auth,async(url,payload)=>{
      sent.push(payload)
      return {id:'response'}
    },ack=>ids.push(ack.id))
    assert.equal(sent.length,1)
    assert.equal(sent[0].msg_type,2)
    assert.equal(sent[0].msg_id,request.id)
    assert.equal(sent[0].markdown.content,body)
    assert.deepEqual(ids,['response'])
  }
})
test('摘要不会压缩段落、代码缩进或生硬截断 1800 字后的内容',()=>{
  const reply='测试内容'.repeat(500)+'\n\n'+body
  const packet=digest({cwd:process.cwd(),id:'x',title:'样例'},[{items:[
    {type:'userMessage',content:[{type:'text',text:'token=test-only'}]},
    {type:'agentMessage',text:reply}]}],'新回复')
  assert.ok(packet.text.endsWith('\n\n'+reply))
  assert.ok(!packet.text.includes('test-only'))
})
test('代码分段逐条闭合，表格每段重复表头',()=>{
  const code=chunks('~~~js\n'+'    console.log("🎈")\n'.repeat(40)+'~~~',10,165)
  assert.ok(code.length>1)
  assert.ok(code.every(x=>x.startsWith('\x60\x60\x60js\n    ')&&x.endsWith('\n\x60\x60\x60')&&x.length<=165))
  assert.equal(code.join('').match(/console\.log/g).length,40)
  const header='| 列名 | 项目 |\n| --- | --- |\n'
  const table=chunks(header+'| 1 | 示例 |\n'.repeat(40),10,165)
  assert.ok(table.length>1)
  assert.ok(table.every(x=>x.startsWith(header)&&x.length<=165))
  assert.equal(table.join('').match(/示例/g).length,40)
})
test('权限拒绝时自动改发可读文本，超时不重复投递',async()=>{
  const sent=[]
  await deliver(msg,body,[],auth,async(_,obj)=>{
    sent.push(obj)
    if(obj.msg_type===2)throw Object.assign(Error('QQ'),{markdownRejected:true})
    return {id:'plain'}
  })
  assert.deepEqual(sent.map(o=>[o.msg_type,o.msg_seq]),[[2,1],[0,1]])
  const text=sent[1].content
  assert.ok(text.includes('【本轮结果】') && text.includes('• 图片 30 MB'))
  assert.ok(text.includes('名称：视频 · 容量：100 MB') && text.includes('    show("一  二")'))
  assert.doesNotMatch(text,/\*\*|~~~|---/)
  let attempts=0
  await assert.rejects(deliver(msg,body,[],auth,async()=>{attempts++;throw Error('timeout')}),/timeout/)
  assert.equal(attempts,1)
})
test('屏蔽交互标签，不把本地文件地址当成 QQ 可点击链接',()=>{
  const [s]=chunks('[预览](C:/project/test.mp4) <qqbot-cmd-input text="test"/>')
  assert.doesNotMatch(s,/<qqbot-|C:\//)
  assert.match(plainText('[文档](https://example.org)'),/https:\/\/example.org/)
})

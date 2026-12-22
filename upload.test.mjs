import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import https from 'node:https'
import {syncBuiltinESMExports} from 'node:module'
import {mkdtempSync,writeFileSync,truncateSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {collect} from './media.mjs'
import {deliver,makeUploader} from './qq.mjs'

const MB=1024*1024
const msg={id:'request',author:{user_openid:'target'}}
const auth=async()=>'test-token'
test('QQ SDK 分片流程覆盖 30 MB 图片和 100 MB 视频，超过上限一字节即拦截',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'qqbridge-size-test-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const files=[['a.mp4',100*MB],['b.png',30*MB],['c.png',30*MB+1],['d.mp4',100*MB+1]]
  for(const [name,size] of files){
    const path=join(dir,name)
    writeFileSync(path,Buffer.from(name.endsWith('.mp4')?'000000186674797069736f6d00000200':'89504e470d0a1a0a00000000','hex'))
    truncateSync(path,size)
  }
  const result=collect([{type:'agentMessage',text:files.map(([name])=>'[附件]('+name+')').join(' ')}],dir,'test')
  assert.equal(result.skipped,2)
  assert.equal(result.files.length,2)
  assert.ok(result.files.every(f=>f.load && !f.bytes))
  // Exercise the SDK's actual slicing, hashing and part completion, without network access.
  let sent=0,finished=0,completed=0
  const prepared=[],block=8*MB
  t.mock.method(https,'request',(url,options,cb)=>{
    assert.equal(url.hostname,'cos.invalid')
    assert.equal(options.method,'PUT')
    const req=new EventEmitter()
    req.end=buf=>{
      sent+=buf.length
      const res=Object.assign(new EventEmitter(),{statusCode:200,headers:{}})
      cb(res)
      res.emit('end')
    }
    return req
  })
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()})
  const client={async request(token,method,path,body){
    assert.equal(token,'test-token')
    assert.equal(method,'POST')
    assert.ok(path.startsWith('/v2/users/target/'))
    if(path.endsWith('/upload_prepare')){
      prepared.push([body.file_type,body.file_size,body.file_name])
      return {upload_id:'session',block_size:block,parts:Array.from({length:Math.ceil(body.file_size/block)},(_,i)=>({
        index:i+1,presigned_url:'https://cos.invalid/'+i
      }))}
    }
    if(path.endsWith('/upload_part_finish')){finished+=body.block_size;return {}}
    assert.ok(path.endsWith('/files'))
    assert.equal(body.upload_id,'session')
    completed++
    return {file_info:'media-'+completed,ttl:3600,file_uuid:'test'}
  }}
  const uploadLarge=makeUploader({appId:'test',clientSecret:'test'},auth,client)
  const ids=[]
  const report=await deliver(msg,'test',result.files,auth,async(url,body)=>{
    assert.ok(url.endsWith('/messages'))
    if(body.msg_type===7)ids.push(body.media.file_info)
    return {id:'ack'}
  },undefined,undefined,uploadLarge)
  assert.deepEqual(report,{sent:2,error:''})
  assert.deepEqual(prepared,[[2,100*MB,'video.mp4'],[1,30*MB,'image.png']])
  assert.equal(sent,130*MB)
  assert.equal(finished,sent)
  assert.deepEqual(ids,['media-1','media-2'])
  truncateSync(join(dir,'a.mp4'),100*MB+1)
  await assert.rejects(result.files[0].load(),/changed/)
})
test('5 MB 临界点切换，附件发送后保持原消息可引用',async()=>{
  let direct=0,chunked=0,ack=0
  const small=Buffer.alloc(5*MB-1),large=Buffer.alloc(5*MB)
  const report=await deliver(msg,'test',[{type:1,bytes:small},{type:2,bytes:large}],auth,async(url,body)=>{
    if(url.endsWith('/files')){
      assert.equal(Buffer.byteLength(body.file_data,'base64'),small.length)
      direct++
      return {file_info:'small'}
    }
    return {id:body.msg_seq}
  },r=>{assert.equal(r.id,++ack)},undefined,async(target,type,bytes)=>{
    assert.equal(target,'target')
    assert.equal(type,2)
    assert.equal(bytes,large)
    chunked++
    return {file_info:'large'}
  })
  assert.deepEqual([direct,chunked,ack,report.sent],[1,1,3,2])
})

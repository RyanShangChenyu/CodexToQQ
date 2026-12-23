import {randomBytes, createDecipheriv} from 'node:crypto'
import qrcode from 'qrcode-generator'
import {setTimeout as sleep} from 'node:timers/promises'
import {chunks,plainText} from './format.mjs'
export {chunks} from './format.mjs'
import {ApiClient,ChunkedMediaApi,LARGE_FILE_THRESHOLD,getMaxUploadSize,MediaFileType,UploadDailyLimitExceededError} from '@tencent-connect/qqbot-nodejs/protocol'

const api='https://api.sgroup.qq.com'
async function request(url,body,token) {
  const headers={Accept:'application/json'}
  if (token) headers.Authorization='QQBot '+token
  if (body) headers['Content-Type']='application/json'
  const res=await fetch(url,{headers,redirect:'error',method:body?'POST':'GET',
    body:body && JSON.stringify(body),signal:AbortSignal.timeout(body?.file_data?60000:15000)})
  const data=await res.json().catch(()=>null)
  if (!res.ok || !data || data.retcode || data.code) {
    const code=Number(data?.retcode || data?.code)
    const err=new Error('HTTP '+res.status+(code?' / QQ '+code:''))
    err.markdownRejected=code===40034090 || (!!code && /markdown/i.test(data?.message||data?.msg||''))
    throw err
  }
  return data
}

export async function bind(view,done) {
  while (!view.bound) {
    try {
      const key=randomBytes(32)
      const {data}=await request('https://q.qq.com/lite/create_bind_task',{key:key.toString('base64')})
      if (!data?.task_id) throw new Error('绑定任务缺失')
      const qr=qrcode(0,'Q')
      qr.addData('https://q.qq.com/qqbot/openclaw/connect.html?task_id='+encodeURIComponent(data.task_id)+'&source=&_wv=2')
      qr.make()
      view.qr=qr.createSvgTag(5,20)
      view.status='请用手机 QQ 扫码授权'
      const start=Date.now()
      while (Date.now()-start<240000) {
        await sleep(2000)
        const {data:result}=await request('https://q.qq.com/lite/poll_bind_result',{task_id:data.task_id})
        if(result?.status===3) break
        if(result?.status!==2) continue
        const raw=Buffer.from(result.bot_encrypt_secret,'base64')
        const dec=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12))
        dec.setAuthTag(raw.subarray(-16))
        const secret=Buffer.concat([dec.update(raw.subarray(12,-16)),dec.final()]).toString()
        if(!secret || !result.bot_appid) throw new Error('绑定信息缺失')
        done({appId:String(result.bot_appid),clientSecret:secret})
        view.qr=''
        return
      }
    } catch(err) {
      view.qr=''
      view.status='扫码连接失败，10 秒后重试 · '+safe(err)
      await sleep(10000)
    }
  }
}
function safe(err) {
  if(err instanceof UploadDailyLimitExceededError)return 'QQ 今日上传额度已用完'
  if(err.message==='changed')return '文件已变化，请重新获取'
  if(err.message==='oversize')return '超过 QQ 的单文件上限'
  if(Number.isInteger(err.httpStatus))return 'HTTP '+err.httpStatus+(Number.isInteger(err.bizCode)?' / QQ '+err.bizCode:'')
  return /^HTTP \d+( \/ QQ \d+)?$/.test(err.message) ? err.message : '请检查网络和本地配置'
}
function mediaName(type,bytes){
  if(type===2)return 'video.mp4'
  if(bytes[0]===0xff)return 'image.jpg'
  if(bytes[0]===0x89)return 'image.png'
  if(bytes[0]===0x47)return 'image.gif'
  return 'image.webp'
}

// Reuse the gateway token, including refresh during long uploads. The SDK handles
// upload_prepare, signed PUTs, part acknowledgements, retries and completion.
export function makeUploader(credentials,auth,client=new ApiClient()){
  const chunksApi=new ChunkedMediaApi(client,{getAccessToken:auth})
  return (targetId,fileType,buffer,fileName)=>chunksApi.uploadChunked({
    scope:'c2c',targetId,fileType,creds:credentials,
    source:{kind:'buffer',buffer,fileName:fileName||mediaName(fileType,buffer)}
  })
}

async function upload(f,targetId,base,auth,post,enabled,uploadLarge){
  const bytes=f.load?await f.load():f.bytes
  if(!enabled())throw Error('cancelled')
  if(bytes.length>getMaxUploadSize(f.type))throw Error('oversize')
  const fileName=f.type===MediaFileType.FILE?f.fileName:undefined
  if(f.type===MediaFileType.FILE && !fileName)throw Error('missing filename')
  if(bytes.length>=LARGE_FILE_THRESHOLD)return uploadLarge(targetId,f.type,bytes,fileName)
  return post(base+'/files',{
    ...(fileName?{file_name:fileName}:{}),
    file_type:f.type,file_data:bytes.toString('base64'),srv_send_msg:false
  },await auth())
}
export async function deliver(msg,text,files,auth,post=request,ack=()=>{},enabled=()=>true,uploadLarge,view={}) {
  const base=api+'/v2/users/'+encodeURIComponent(msg.author.user_openid)
  let seq=0
  async function send(payload){
    const token=await auth()
    if(!enabled())throw Error('cancelled')
    const response=await post(base+'/messages',{
      ...payload,...(msg.id?{msg_id:msg.id,msg_seq:seq+1}:{msg_seq:1})
    },token)
    seq++
    ack(response)
  }
  const failures=[]
  const parts=chunks(text,5-Math.min(files.length,3))
  let fallback=false
  for(const content of parts){
    if(!fallback){
      try{
        await send({msg_type:2,markdown:{content}})
        view.lastTextFormat='Markdown'
        continue
      }catch(err){
        // An ambiguous timeout may already have reached QQ. Only retry a
        // definite rejection of the Markdown format, using the same reply slot.
        if(!err.markdownRejected)throw err
        fallback=true
      }
    }
    await send({msg_type:0,content:plainText(content)})
    view.lastTextFormat='纯文本（QQ 拒绝 Markdown）'
  }
  let sent=0
  for(const f of files.slice(0,3)){
    if(!enabled())break
    try{
      const {file_info}=await upload(f,msg.author.user_openid,base,auth,post,enabled,uploadLarge)
      if(!file_info)throw Error('upload')
      await send({content:' ',msg_type:7,media:{file_info}})
      sent++
    }catch(err){failures.push((f.type===MediaFileType.FILE?'Markdown 文件':f.type===2?'视频':'图片')+'发送失败 · '+safe(err))}
  }
  if(failures.length && seq<5)await send({msg_type:0,content:failures.join('\n')+'\n可用 '+(files.some(f=>f.type===MediaFileType.FILE)?'/md':'/media')+' 重试。'})
  return {sent,error:failures.join(' ')}
}
export async function gateway(credentials,view,onMessage,ready) {
  let token, expires=0
  async function auth() {
    if(!token || Date.now()>expires) {
      const data=await request('https://bots.qq.com/app/getAppAccessToken',credentials)
      if(!data.access_token) throw new Error('token')
      token=data.access_token
      expires=Date.now()+Math.max(30,Number(data.expires_in)-90)*1000
    }
    return token
  }
  const uploadLarge=makeUploader(credentials,auth)
  async function reply(msg,text,files=[],ack,enabled) {
    const result=await deliver(msg,text,files,auth,request,ack,enabled,uploadLarge,view)
    view.lastReply=new Date().toLocaleTimeString('zh-CN',{hour12:false})
    view.error=result.error
    view.sentFiles=result.sent
    return result
  }
  let delay=2000
  while(true) {
    view.online=false
    view.status='正在连接 QQ 机器人'
    try {
      const access=await auth()
      const {url}=await request(api+'/gateway',null,access)
      if(new URL(url).protocol!=='wss:') throw new Error('gateway')
      await new Promise((resolve,reject)=>{
        const ws=new WebSocket(url)
        let beat,seq=null,ack=true,finished=false
        const timeout=setTimeout(()=>end('网关超时'),25000)
        function end(reason) {
          if(finished) return
          finished=true
          clearInterval(beat)
          clearTimeout(timeout)
          ws.close()
          reject(new Error(reason))
        }
        function send(op,d) {
          if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify({op,d}))
        }
        ws.onclose=e=>end('网关关闭 '+e.code)
        ws.onerror=()=>end('网关网络错误')
        ws.onmessage=e=>{
          if(finished) return
          let event
          try {event=JSON.parse(e.data)} catch {return end('网关消息异常')}
          const {op,d,s,t}=event
          if(s!=null) seq=s
          if(op===10 && !beat) {
            send(2,{token:'QQBot '+access,intents:1<<25,shard:[0,1]})
            beat=setInterval(()=>{
              if(!ack) return end('心跳超时')
              ack=false
              send(1,seq)
            },Math.max(1000,d.heartbeat_interval-1000))
          } else if(op===11) ack=true
          else if(op===1) send(1,seq)
          else if(op===7 || op===9) end('网关请求重连 '+op)
          else if(op===0 && t==='READY') {
            clearTimeout(timeout)
            delay=2000
            view.online=true
            view.status='QQ 机器人已连接'
            ready?.(reply)
          } else if(op===0 && t==='C2C_MESSAGE_CREATE') {
            onMessage(d,reply).catch(err=>{view.error='消息处理或回复失败 · '+safe(err)})
          }
        }
      })
    } catch(err) {
      view.online=false
      token=null
      const reason=/^(网关|心跳)/.test(err.message)?err.message:safe(err)
      view.status=reason+'，稍后自动重连'
      await sleep(delay)
      delay=Math.min(60000,delay*2)
    }
  }
}

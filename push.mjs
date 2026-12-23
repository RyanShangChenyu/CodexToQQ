import {changes,byId,digest,pushPacket} from './threads.mjs'
import {basename} from 'node:path'
import {limits} from './media.mjs'

export function quoteKey(msg){
  const ext=msg.message_scene?.ext
  const ref=Array.isArray(ext) && ext.find(x=>typeof x==='string' && /^ref_msg_idx\s*=/.test(x))
  const elem=Number(msg.message_type)===103 && Array.isArray(msg.msg_elements) && msg.msg_elements.find(e=>e?.msg_idx)
  return (ref && ref.slice(ref.indexOf('=')+1).trim())||elem?.msg_idx||msg.message_reference?.message_id||msg.message_reference?.msg_id
}
const now=()=>Math.floor(Date.now()/1000)
const time=()=>new Date().toLocaleTimeString('zh-CN',{hour12:false})
export function pusher(state,view,commit,idle,services={}){
  let epoch=0, running=false, retryAt=0
  const done=new Set(state.delivered||[])
  const refs=new Map(state.references||[])
  const documents=new Map(state.documentRefs||[])
  function indexDocument(response,id,turnId){
    if(!id||!turnId)return
    for(const key of [response?.ext_info?.ref_idx,response?.id,response?.msg_id]){
      if(key)documents.set(String(key),{id,turnId})
    }
    while(documents.size>4000)documents.delete(documents.keys().next().value)
  }
  async function direct(reply,msg,text,files,result){
    if(!result.turnId)return reply(msg,text,files)
    let changed=false
    try{
      return await reply(msg,text,files,r=>{
        indexDocument(r,result.threadId,result.turnId)
        changed=true
      })
    }finally{
      if(changed)commit({documentRefs:[...documents],delivered:[...done]})
    }
  }
  view.pushAll=!!state.pushSince
  view.mediaLimits=limits
  view.pushError=''
  function remember(id){
    if(!id)return
    done.add(id)
    if(done.size>1000)done.delete(done.values().next().value)
  }
  function status(){
    return ['所有工作区自动推送 · '+(view.pushAll?'已开启':'已关闭'),
      '当前会话 · '+(state.target?basename(state.target.cwd)+' / '+state.target.title:'普通 QQ 会话'),
      '原会话队列 · '+(view.queueStatus||(view.desktopQueue?'已开启，沿用桌面权限':'关闭')),
      '单个附件上限 · '+limits,
      view.lastTextFormat?'上次文字发送格式 · '+view.lastTextFormat:'',
      view.pushAll?'文字、图片、视频、MD 文档 · 引用推送可接管':'开启请发 /push all confirm',
      view.lastScan?'最近检查 '+view.lastScan:'',
      state.lastPush?'最近推送 '+state.lastPush:'',
      view.pushError].filter(Boolean).join('\n')
  }
  function control(text){
    if(text==='/push' || text==='/push status')return status()
    if(text==='/push off'){
      commit({pushSince:null})
      epoch++
      view.pushAll=false
      view.pushError=''
      return '已关闭所有工作区的自动推送。仍可引用已有推送接管，或使用 /sync。'
    }
    if(text==='/push all confirm'){
      if(!view.pushAll){
        commit({pushSince:now()+1,delivered:[]})
        done.clear()
        view.pushAll=true
        epoch++
      }
      retryAt=0
      view.pushError=''
      return '所有工作区自动推送已开启。将新完成的对话、图片、视频发到本私聊。引用任一推送即可接管并续聊。\n/push status 查看状态，/push off 关闭。'
    }
    return '发送 /push all confirm 开启所有工作区的文字、图片和视频推送。仅发送开启后的新结果。\n/push status 查看状态\n/push off 关闭'
  }
  async function select(key){
    const id=refs.get(String(key))
    if(!id)throw Error('unknown reference')
    const {thread,turns}=await (services.byId||byId)(id)
    if(thread.id!==id)throw Error('unavailable')
    const result=digest(thread,turns,'已接管')
    commit({target:{id,cwd:thread.cwd,title:thread.title}})
    view.takingOver=true
    return result
  }
  async function poll(reply){
    if(!state.owner||!view.online||!view.pushAll||running||!idle()||Date.now()<retryAt)return
    const generation=epoch,until=now()
    const enabled=()=>epoch===generation && view.pushAll
    running=true
    try{
      const rows=await (services.changes||changes)(state.pushSince,done)
      if(!enabled()||!idle())return
      view.lastScan=time()
      for(const {thread,turn} of rows.sort((a,b)=>a.turn.completedAt-b.turn.completedAt)){
        if(!enabled()||!idle())return
        if(done.has(turn.id)||turn.completedAt<state.pushSince||turn.status!=='completed')continue
        const packet=pushPacket(thread,turn)
        if(!packet){remember(turn.id);continue}
        let indexed=0
        const ack=r=>{
          indexDocument(r,thread.id,turn.id)
          for(const key of [r?.ext_info?.ref_idx,r?.id,r?.msg_id]){
            if(!key)continue
            refs.set(String(key),thread.id)
            indexed++
          }
          while(refs.size>4000)refs.delete(refs.keys().next().value)
        }
        const result=await reply({author:{user_openid:state.owner}},packet.text,packet.files,ack,enabled)
        if(!enabled())return
        remember(turn.id)
        view.pushError=result?.error||(!indexed?'QQ 未返回引用索引，可用 /workspace 接管。':'')
        commit({references:[...refs],documentRefs:[...documents],delivered:[...done],lastPush:new Date().toLocaleString('zh-CN',{hour12:false})})
      }
      // Keep a small overlap for late persistence; occasionally checkpoint idle periods.
      if(enabled() && until-state.pushSince>120)commit({pushSince:until-45,delivered:[...done]})
    }catch(err){
      if(!enabled())return
      const code=/^HTTP \d+( \/ QQ \d+)?$/.test(err.message)?' · '+err.message:''
      view.pushError=err.code==='ENOENT'||err.message==='codexUnavailable'
        ? '未找到 Codex 程序或工作目录，稍后将重新检测。'
        : '自动推送失败'+code+'，稍后重试。可用 /sync 查看当前会话。'
      retryAt=Date.now()+60000
    }finally{running=false}
  }
  return {control,select,poll,remember,direct,lookup:key=>documents.get(String(key))}
}

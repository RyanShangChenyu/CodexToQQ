import { randomBytes } from 'node:crypto'
import {basename} from 'node:path'
import {navigator,checkThread} from './threads.mjs'
import {pusher,quoteKey} from './push.mjs'
import {bundle} from './media.mjs'

export function router(state,view,save,ask,services) {
  const seen=new Set()
  let queue=Promise.resolve(),active,count=0
  view.paired=!!state.owner
  view.code=state.owner?'':randomBytes(6).toString('hex')
  view.pending=0
  function commit(changes){
    save({...state,...changes})
    Object.assign(state,changes)
  }
  const command=navigator(state,view,commit,services)
  const push=pusher(state,view,commit,()=>!count,services)
  async function receive(msg,reply) {
    const user=msg?.author?.user_openid, id=msg?.id
    if(!user || !id || msg.group_openid || seen.has(id)) return
    const text=String(msg.content || '').trim()
    if(!state.owner) {
      if(!view.code || text!==view.code) return
      save({...state,owner:user})
      state.owner=user
      view.paired=true
      view.code=''
      seen.add(id)
      return reply(msg,'配对成功。直接发文字即可连续对话，发送 /新建 开始新会话。')
    }
    if(state.owner!==user) return
    seen.add(id)
    if(seen.size>1500) seen.delete(seen.values().next().value)
    if(/^\/push(?:\s|$)/i.test(text))return reply(msg,push.control(text.replace(/\s+/g,' ').toLowerCase()))
    const key=quoteKey(msg)
    if(!key && text==='/状态') return reply(msg,'QQ 桥接在线 · '+(state.target?'正在接管 '+basename(state.target.cwd)+' / '+state.target.title:state.threadId?'普通会话':'等待首条消息')+' · 待完成 '+count+'\n/工作区 选择项目 · /帮助 查看指令'+(view.pushError?'\n'+view.pushError:''))
    if(text==='/停止') {
      const running=!!active
      active?.abort()
      return reply(msg,running?'已请求停止本轮。':'没有正在运行的任务。')
    }
    if(!text&&!key) return reply(msg,'目前只支持文字私聊。')
    if(count>=6) return reply(msg,'队列已满，请稍后再试。')
    view.pending=++count
    const run=async ()=>{
      if(key){
        let selected
        try{selected=await push.select(key)}
        catch{return reply(msg,'未找到这条推送对应的可用会话，未转发消息。请用 /工作区 手动选择。')}
        if(!text || ['接管','/接管','/状态','/同步','/最近','/对话'].includes(text))
          return reply(msg,selected.text,selected.files)
      }
      if(text.startsWith('/')){
        let result
        try{result=await command(text)}
        catch{return reply(msg,'无法读取该会话，原选择未变。请用 /工作区 刷新，检查目录是否存在及会话是否已归档。')}
        if(result)return reply(msg,result.text,result.files)
        if(text!=='/新建')return reply(msg,'未识别的指令，发送 /帮助 查看用法。')
      }
      if(text==='/新建') {
        commit({threadId:null,target:null})
        view.takingOver=false
        return reply(msg,'已退出接管，下一条消息将开启新会话。')
      }
      const controller=new AbortController()
      active=controller
      let result
      try {
        const target=state.target
        result=await ask(text,target?.id||state.threadId,controller.signal,false,target?.cwd,target?checkThread:undefined)
      } catch(err) {
        if(controller.signal.aborted) return
        if(err.message==='busy')return reply(msg,'桌面端正在处理，请稍后再发。可用 /同步 查看进度。')
        if(state.target)return reply(msg,'接管的会话暂时无法续聊，请检查目录、登录或网络。可用 /同步 重试读取，/退出 返回原会话。')
        view.error='Codex 未完成，检查本机登录和网络。'
        return reply(msg,err.message==='timeout'?'本轮超时，请缩短任务后重试。':'Codex 调用失败，请检查本机登录或网络。若会话已删除，请发送 /新建。')
      } finally { active=null }
      push.remember(result.turnId)
      if(state.target){
        const media=bundle(result.items||[{type:'agentMessage',text:result.text}],state.target.cwd,state.target.id)
        return reply(msg,(key?'已接管 · '+basename(state.target.cwd)+' / '+state.target.title+'\n':'')+result.text+(media.note?'\n'+media.note:''),media.files)
      }
      if(state.threadId!==result.threadId)commit({threadId:result.threadId})
      return reply(msg,result.text)
    }
    const job=queue.then(run).finally(()=>{view.pending=--count})
    queue=job.catch(()=>{})
    return job
  }
  receive.poll=push.poll
  return receive
}

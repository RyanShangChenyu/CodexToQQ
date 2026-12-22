import { randomBytes } from 'node:crypto'
import {basename} from 'node:path'
import {navigator,checkThread} from './threads.mjs'
import {pusher,quoteKey} from './push.mjs'
import {bundle} from './media.mjs'

const failures={
  writerLocked:'桌面端仍持有该会话。此电脑未启用原会话队列，消息没有发出。请先让桌面端释放此会话。',
  busy:'桌面端正在处理，消息没有发出。可用 /同步 查看进度。',
  unavailable:'目标会话已归档、目录不可用或账号不匹配。请用 /工作区 重新选择。',
  queueUnsupported:'当前 Codex 版本不支持会话队列，请更新桌面版。',
  queueUnknown:'未能确认原会话是否已收到追问。请先查看桌面端或发送 /同步，避免重复发送。',
  queueWaiting:'已提交到原会话，尚未收到最终回复。请勿重复发送，可稍后用 /同步 查看结果。',
  queueFailed:'原会话收到了追问，但这一轮失败或被中断。请在桌面端查看。',
  timeout:'等待 Codex 超时，请先用 /同步 查看原会话进度。'
}
export function router(state,view,save,ask,services) {
  const seen=new Set()
  let queue=Promise.resolve(),active,count=0
  view.paired=!!state.owner
  view.code=state.owner?'':randomBytes(6).toString('hex')
  view.pending=0
  view.desktopQueue=!!state.owner && state.desktopQueueOwner===state.owner
  view.queueStatus=''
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
    if(!key && text==='/状态') return reply(msg,'QQ 桥接在线 · '+(state.target?'正在接管 '+basename(state.target.cwd)+' / '+state.target.title:state.threadId?'普通会话':'等待首条消息')+' · 待完成 '+count+'\n原会话队列 · '+(view.queueStatus||(view.desktopQueue?'可用，沿用桌面端权限':'关闭'))+'\n/工作区 选择项目 · /帮助 查看指令'+(view.pushError?'\n'+view.pushError:''))
    if(text==='/停止') {
      const running=!!active
      const queued=!!view.queueStatus
      active?.abort()
      if(queued)return reply(msg,'已停止等待。已交给桌面端的消息不会撤回，若需取消请在原会话操作。')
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
        const onQueue=target && state.desktopQueueOwner===user ? status=>{view.queueStatus=status} : undefined
        result=await ask(text,target?.id||state.threadId,controller.signal,false,target?.cwd,target?checkThread:undefined,onQueue)
        if(target && target.id!==result.threadId)throw Error('unavailable')
      } catch(err) {
        if(controller.signal.aborted) return
        if(state.target){
          const known=Object.hasOwn(failures,err.message)
          view.lastContinuation=known?err.message:'codexError'
          return reply(msg,known?failures[err.message]:'Codex 未能完成此轮。可用 /同步 检查原会话，或用 /退出 返回普通 QQ 会话。')
        }
        view.error='Codex 未完成，检查本机登录和网络。'
        return reply(msg,err.message==='timeout'?'本轮超时，请缩短任务后重试。':'Codex 调用失败，请检查本机登录或网络。若会话已删除，请发送 /新建。')
      } finally { active=null;view.queueStatus='' }
      push.remember(result.turnId)
      if(state.target){
        view.lastContinuation=result.viaQueue?'desktopQueue':'directResume'
        const media=bundle(result.items||[{type:'agentMessage',text:result.text}],state.target.cwd,state.target.id)
        return reply(msg,(key?'已接管 · '+basename(state.target.cwd)+' / '+state.target.title+'\n\n':'')+result.text+(media.note?'\n\n'+media.note:''),media.files)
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

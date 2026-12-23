import { randomBytes } from 'node:crypto'
import {basename} from 'node:path'
import {navigator,checkThread,byId} from './threads.mjs'
import {markdownPacket,turnDocument} from './markdown.mjs'
import {pusher,quoteKey} from './push.mjs'
import {bundle} from './media.mjs'
import {resumeCommand} from './resume.mjs'
import {commandHelp} from './command-help.mjs'
import pkg from './package.json' with {type:'json'}

const aliases=new Map([['bot-help','help'],['bot-status','status'],['bot-ping','ping'],['bot-version','version'],['bot-me','me'],['reset','new'],['clear','new'],['workspaces','sessions']])

const failures={
  takeoverDisabled:'未开启原会话续聊。请在电脑上为当前配对账号启用原会话权限，或发 /exit 返回普通 QQ 会话。',
  policyUnknown:'无法安全确认原会话权限，本轮未发送。请在桌面端打开目标会话，确认权限后重试。',
  ordinaryThread:'这是普通 QQ 会话，请用 /exit 返回普通会话；接管只用于桌面会话。',
  approvalNeeded:'这项操作需要审批，桥接没有代为批准。请在桌面端查看原会话。',
  writerLocked:'桌面端仍持有该会话。此电脑未启用原会话队列，消息没有发出。请先让桌面端释放此会话。',
  busy:'桌面端正在处理，消息没有发出。可用 /sync 查看进度。',
  unavailable:'目标会话已归档、目录不可用或账号不匹配。请用 /resume 重新选择。',
  queueUnsupported:'当前 Codex 版本不支持会话队列，请更新桌面版。',
  queueUnknown:'未能确认原会话是否已收到追问。请先查看桌面端或发送 /sync，避免重复发送。',
  queueWaiting:'已提交到原会话，尚未收到最终回复。请勿重复发送，可稍后用 /sync 查看结果。',
  queueFailed:'原会话收到了追问，但这一轮失败或被中断。请在桌面端查看。',
  timeout:'等待 Codex 超时，请先用 /sync 查看原会话进度。'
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
    const raw=String(msg.content || '').trim()
    if(!state.owner) {
      if(!view.code || raw!==view.code) return
      save({...state,owner:user})
      state.owner=user
      view.paired=true
      view.code=''
      seen.add(id)
      return reply(msg,'配对成功。直接发文字即可连续对话，发送 /resume 选择已有会话，/new 开始新会话。发送 /help 查看指令。')
    }
    if(state.owner!==user) return
    seen.add(id)
    if(seen.size>1500) seen.delete(seen.values().next().value)
    // Only fold the command word, preserving prompts and search terms.
    const text=raw.replace(/^\/([\w-]+)(?=\s|$)/,(_,word)=>{
      const name=word.toLowerCase()
      return '/'+(aliases.get(name)||name)
    })
    if(/^\/help(?:\s|$)/.test(text))return reply(msg,commandHelp(text.slice(5)))
    if(text==='/ping')return reply(msg,'pong · CodexToQQ')
    if(text==='/version')return reply(msg,'CodexToQQ v'+pkg.version)
    if(text==='/me')return reply(msg,'QQ OpenID · '+user)
    if(/^\/push(?:\s|$)/i.test(text))return reply(msg,push.control(text.replace(/\s+/g,' ').toLowerCase()))
    // Explicit navigation takes precedence over a quoted push.
    const key=text.startsWith('/')?null:quoteKey(msg)
    if(!key && text==='/status') return reply(msg,'QQ 桥接在线 · '+(state.target?'正在接管 '+basename(state.target.cwd)+' / '+state.target.title:state.threadId?'普通会话':'等待首条消息')+' · 待完成 '+count+'\n接管续聊 · '+(view.queueStatus||(view.desktopQueue?'沿用原会话权限':'关闭，仅浏览'))+'\n普通 QQ 会话只读 · /resume 选择会话 · /help 查看指令'+(view.pushError?'\n'+view.pushError:''))
    if(text==='/stop') {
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
      if(state.owner!==user)return
      if(/^\/md(?:\s|$)/.test(text)){
        const match=/^\/md(?:\s+([1-6]))?$/.exec(text)
        if(!match)return reply(msg,'/md 导出最近完成的回复，/md 2 导出倒数第二条。只支持最近六轮。')
        const reference=quoteKey(msg)
        const quoted=reference && push.lookup(reference)
        if(reference && !quoted?.turnId)return reply(msg,'这条引用没有对应的回合记录。请在目标会话直接发 /md。')
        const id=quoted?.id || state.target?.id || state.threadId
        if(!id)return reply(msg,'还没有可导出的回复，请先发消息或用 /resume 选择会话。')
        let packet
        try{
          const {thread,turns}=await (services?.byId||byId)(id)
          if(thread.id!==id)throw Error('unavailable')
          const completed=turns.filter(t=>t.status==='completed')
          const turn=quoted?completed.find(t=>t.id===quoted.turnId):completed[Number(match[1]||1)-1]
          if(turn)packet=turnDocument(turn,id===state.threadId||thread.originator==='qq_bridge'?undefined:thread.cwd,true)
        }catch{return reply(msg,'无法读取这条回复，请确认原会话仍可用。')}
        if(!packet)return reply(msg,'最近六轮里没有找到这条已完成的回复。')
        return reply(msg,packet.text,packet.files)
      }
      if(key){
        let selected
        try{selected=await push.select(key)}
        catch{return reply(msg,'未找到这条推送对应的可用会话，未转发消息。请用 /resume 手动选择。')}
        if(!text || text==='takeover')
          return reply(msg,selected.text,selected.files)
      }
      if(text.startsWith('/')){
        let result
        try{result=await command(text)}
        catch{return reply(msg,resumeCommand.test(text)?'读取最近会话失败，原选择未变。请稍后发送 /resume 重试。':'无法读取该会话，原选择未变。请用 /workspace 刷新，检查目录是否存在及会话是否已归档。')}
        if(result)return reply(msg,result.text,result.files)
        if(text!=='/new')return reply(msg,'未识别的指令，发送 /help 查看用法。')
      }
      if(text==='/new') {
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
        if(err.code==='ENOENT'||err.message==='codexUnavailable')
          return reply(msg,'QQ 已连接，但未找到 Codex 程序或工作目录。请稍后再试。')
        if(state.target){
          const known=Object.hasOwn(failures,err.message)
          view.lastContinuation=known?err.message:'codexError'
          return reply(msg,known?failures[err.message]:'Codex 未能完成此轮。可用 /sync 检查原会话，或用 /exit 返回普通 QQ 会话。')
        }
        view.error='Codex 未完成，检查本机登录和网络。'
        return reply(msg,err.message==='timeout'?'本轮超时，请缩短任务后重试。':'Codex 调用失败，请检查本机登录或网络。若会话已删除，请发送 /new。')
      } finally { active=null;view.queueStatus='' }
      push.remember(result.turnId)
      if(!state.target && state.threadId!==result.threadId)commit({threadId:result.threadId})
      if(state.target)view.lastContinuation=result.viaQueue?'desktopQueue':'directResume'
      const doc=markdownPacket({question:text,answer:result.text,cwd:state.target?.cwd})
      if(doc)return push.direct(reply,msg,doc.text,doc.files,result)
      if(state.target){
        const media=bundle(result.items||[{type:'agentMessage',text:result.text}],state.target.cwd,state.target.id)
        return push.direct(reply,msg,result.text+(media.note?'\n\n'+media.note:''),media.files,result)
      }
      return push.direct(reply,msg,result.text,[],result)
    }
    const job=queue.then(run).finally(()=>{view.pending=--count})
    queue=job.catch(()=>{})
    return job
  }
  receive.poll=push.poll
  return receive
}

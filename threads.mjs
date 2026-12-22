import {query} from './codex.mjs'
import {basename,normalize} from 'node:path'
import {statSync} from 'node:fs'
import {bundle} from './media.mjs'
import {plainText,prepare} from './format.mjs'

const filters={currentAccountOnly:true,archived:false,modelProviders:[],sourceKinds:['cli','vscode','appServer','exec'],useStateDbOnly:true}
function clean(s,n,inline=false) {
  const raw=String(s||'').replace(/<environment_context>[\s\S]*?<\/environment_context>/g,'')
    .replace(/(?:sk-[A-Za-z0-9_-]{18,}|Bearer\s+\S+|(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S+)/gi,'[已隐藏]')
    .trimEnd()
  const text=inline?raw.replace(/\s+/g,' ').trim():raw
  if(!n || text.length<=n)return text
  const summary=plainText(prepare(text))
  return summary.length<=n?summary:summary.slice(0,n).replace(/[\uD800-\uDBFF]$/,'')+'…'
}
function metadata(t) {
  if(!t?.cwd || t.ephemeral || t.parentThreadId)return
  const cwd=normalize(t.cwd.replace(/^\\\\\?\\/,''))
  if(!/^[A-Za-z]:[\\/]/.test(cwd))return
  try {if(!statSync(cwd).isDirectory())return}catch{return}
  return {id:t.id,cwd,title:clean(t.name||t.preview,35,true)||'未命名会话',updated:t.updatedAt}
}
export function listProjects(){
  return query(async rpc=>{
    const projects=new Map()
    let cursor
    do{
      const page=await rpc('thread/list',{...filters,cursor,sortKey:'updated_at',limit:100})
      for(const t of page.data){
        const entry=metadata(t)
        if(!entry)continue
        const key=entry.cwd.toLowerCase()
        if(!projects.has(key))projects.set(key,{cwd:entry.cwd,threads:[]})
        projects.get(key).threads.push(entry)
      }
      cursor=page.nextCursor
    }while(cursor)
    return [...projects.values()]
  })
}
async function checked(rpc,id,cwd) {
  const r=await rpc('thread/list',{...filters,includedThreadIds:[id]})
  const entry=metadata(r.data.find(t=>t.id===id))
  if(!entry || entry.cwd.toLowerCase()!==cwd.toLowerCase()) throw Error('unavailable')
  return entry
}
export async function checkThread(rpc,id,cwd) {
  await checked(rpc,id,cwd)
  const t=await rpc('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
  if(t.data[0]?.status==='inProgress') throw Error('busy')
}
export function readRecent(threadId,cwd,limit=4) {
  return query(async rpc=>{
    const thread=await checked(rpc,threadId,cwd)
    const params={threadId,limit,sortDirection:'desc'}
    const {data}=await rpc('thread/turns/list',{...params,itemsView:'full'})
    return {thread,turns:data}
  })
}
// Only fetch visible content for completed turns after the opt-in boundary.
export function changes(since,done) {
  return query(async rpc=>{
    const out=[]
    let cursor
    do{
      const page=await rpc('thread/list',{...filters,cursor,sortKey:'updated_at',limit:100})
      for(const raw of page.data){
        if(raw.updatedAt<since-2)return out
        const thread=metadata(raw)
        if(!thread)continue
        const params={threadId:thread.id,sortDirection:'desc'}
        let next
        do{
          const headers=await rpc('thread/turns/list',{...params,limit:10,cursor:next,itemsView:'notLoaded'})
          const ids=headers.data.filter(t=>t.status==='completed' && t.completedAt>=since && !done.has(t.id)).map(t=>t.id)
          if(ids.length){
            const {data}=await rpc('thread/turns/list',{...params,limit:10,cursor:next,itemsView:'full'})
            for(const turn of data)if(ids.includes(turn.id))out.push({thread,turn})
          }
          if(headers.data.some(t=>t.completedAt && t.completedAt<since))break
          next=headers.nextCursor
        }while(next)
      }
      cursor=page.nextCursor
    }while(cursor)
    return out
  })
}
export function byId(id){
  return query(async rpc=>{
    const {data}=await rpc('thread/list',{...filters,includedThreadIds:[id]})
    const thread=metadata(data.find(t=>t.id===id))
    if(!thread)throw Error('unavailable')
    const turns=await rpc('thread/turns/list',{threadId:id,limit:6,sortDirection:'desc',itemsView:'full'})
    return {thread,turns:turns.data}
  })
}
export function digest(thread,turns,heading,filter=0,page=1,onlyMedia=false) {
  const lines=[heading+' · '+basename(thread.cwd)+'\n'+thread.title]
  if(!onlyMedia){
    for(const turn of turns.slice(0,3).reverse()){
      const user=turn.items.find(i=>i.type==='userMessage')
      const answer=turn.items.findLast(i=>i.type==='agentMessage' && i.phase!=='commentary')
      const q=clean(user?.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'),turns.length===1?250:90)
      const a=clean(answer?.text,turns.length===1?null:145)
      if(q)lines.push('**你**\n\n'+q)
      if(a)lines.push('**Codex**\n\n'+a)
      else if(turn.status==='inProgress')lines.push('正在处理，请稍后同步。')
    }
    if(!turns.length)lines.push('暂无对话。')
  }
  const media=bundle(turns.slice().reverse().flatMap(t=>t.items),thread.cwd,thread.id,filter,page)
  if(onlyMedia)lines.push(media.files.length?'本页 '+media.files.length+' 个附件。':'本页没有可发送的附件。')
  if(media.note)lines.push(media.note)
  return {text:lines.join('\n\n'),files:media.files}
}
const usage='用 /工作区 查看项目，/工作区 2 列出会话，/接管 1 开始续聊。\n/同步 最近对话和附件\n/媒体、/截图、/视频 可追加页码\n/退出 返回原来的 QQ 会话\n/push all confirm 推送所有工作区的新结果\n引用推送接管对应会话\n/push status 查看推送 · /push off 关闭'
function numbered(rows,page,label,cmd,format){
  const start=(page-1)*8
  if(start>=rows.length)return '这一页没有内容。'
  const lines=rows.slice(start,start+8).map((x,i)=>(start+i+1)+'. '+format(x))
  if(start+8<rows.length)lines.push('下一页 '+cmd+' '+(page+1))
  return [label,...lines].join('\n')
}
export function navigator(state,view,commit,services={listProjects,readRecent}) {
  let projects=[],chosen
  const list=(page=1)=>numbered(projects,page,'工作区 · 发送 /工作区 编号','/工作区列表',
    p=>basename(p.cwd)+'  ·  '+p.threads.length+' 个会话  ('+basename(normalize(p.cwd+'/..'))+')')
  const threads=page=>numbered(chosen.threads,page,basename(chosen.cwd)+' · 发送 /接管 编号','/会话',
    t=>new Date(t.updated*1000).toISOString().slice(5,10)+' '+t.title)
  function update(){
    view.takingOver=!!state.target
  }
  update()
  return async text=>{
    const match=/^\/(帮助|工作区列表|工作区|会话|接管|切换|同步|最近|对话|媒体|视频|截图|退出|解除接管|返回)(?:\s+([1-9]\d{0,5}))?$/.exec(text)
    if(!match)return
    const [,cmd,n]=match,num=Number(n||1)
    if(cmd==='帮助')return {text:usage}
    if(['退出','解除接管','返回'].includes(cmd)){
      if(!state.target)return {text:'当前使用普通 QQ 会话。'}
      commit({target:null})
      update()
      return {text:'已退出接管，恢复原 QQ 会话。'}
    }
    if(cmd==='工作区列表'||cmd==='工作区'&&!n || cmd==='接管'&&!n){
      if(!n || !projects.length){projects=await services.listProjects();chosen=null}
      return {text:list(num)}
    }
    if(cmd==='工作区'){
      if(!projects[num-1])return {text:'先发送 /工作区，再选择列表里的编号。'}
      chosen=projects[num-1]
      return {text:threads(1)}
    }
    if(cmd==='会话')return {text:chosen?threads(num):'请先发送 /工作区，再选择工作区编号。'}
    if(cmd==='接管'||cmd==='切换'){
      const selected=n && chosen?.threads[num-1]
      if(!selected)return {text:'请先发送 /工作区 选择项目，再发送 /接管 会话编号。'}
      const {thread,turns}=await services.readRecent(selected.id,selected.cwd,6)
      const result=digest(thread,turns,'接管成功')
      commit({target:{id:thread.id,cwd:thread.cwd,title:thread.title}})
      update()
      return result
    }
    if(!state.target)return {text:'还没有接管会话。\n'+usage}
    const filter={媒体:0,截图:1,视频:2}[cmd]
    const {thread,turns}=await services.readRecent(state.target.id,state.target.cwd,6)
    return digest(thread,turns,'最近记录',filter,num,filter!=null)
  }
}

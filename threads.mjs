import {query} from './codex.mjs'
import {basename,normalize} from 'node:path'
import {statSync} from 'node:fs'
import {bundle} from './media.mjs'
import {turnDocument} from './markdown.mjs'
import {plainText,prepare} from './format.mjs'
import {resumeCommand,resumePicker} from './resume.mjs'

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
  const name=clean(t.name,35,true)
  return {id:t.id,cwd,originator:t.originator,title:name||clean(t.preview,35,true)||'未命名会话',titleFromPreview:!name,updated:t.updatedAt}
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
        projects.get(key).threads.push({...entry,searchText:[t.name,t.preview].filter(Boolean).join(' ')})
      }
      cursor=page.nextCursor
    }while(cursor)
    return [...projects.values()]
  })
}
async function checked(rpc,id,cwd,forResume=false) {
  const r=await rpc('thread/list',{...filters,includedThreadIds:[id]})
  const raw=r.data.find(t=>t.id===id)
  const entry=metadata(raw)
  if(!entry || entry.cwd.toLowerCase()!==cwd.toLowerCase()) throw Error('unavailable')
  return forResume ? raw : entry
}
export async function checkThread(rpc,id,cwd) {
  const thread=await checked(rpc,id,cwd,true)
  const t=await rpc('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
  return {thread,latest:t.data[0]}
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
const graphemes=new Intl.Segmenter('zh',{granularity:'grapheme'})
function shortLabel(text,max){
  const label=clean(text,null,true).replace(/[【】｜]/g,' ').replace(/\s+/g,' ').trim()
  const parts=Array.from(graphemes.segment(label),x=>x.segment)
  return parts.length>max?parts.slice(0,max-1).join('')+'…':label
}
function source(thread){
  const workspace=basename(thread.cwd)
  // The desktop preview often contains the entire first prompt, not a title.
  const title=thread.titleFromPreview || thread.title==='未命名会话' || thread.title===workspace?'':thread.title
  const project=shortLabel(workspace,title?12:22)
  const name=shortLabel(title,Math.max(10,22-project.length))
  return '【'+[project,name].filter(Boolean).join('｜')+'】'
}
function finalReply(turn){
  return turn.items.findLast(i=>i.type==='agentMessage' && i.phase!=='commentary')?.text
}
// Notifications contain only the final answer. Keep every item for media lookup.
export function pushPacket(thread,turn){
  const answer=clean(finalReply(turn)).replace(/^(?:[ \t]*\n)+/,'')
  const doc=turnDocument(turn,thread.originator==='qq_bridge'?undefined:thread.cwd,false,answer)
  if(doc)return {text:[source(thread),doc.text].filter(Boolean).join('\n\n'),files:doc.files}
  const media=bundle(turn.items,thread.cwd,thread.id)
  if(!answer && !media.files.length && !media.note)return
  return {text:[source(thread),answer,media.note].filter(Boolean).join('\n\n'),files:media.files}
}
export function digest(thread,turns,heading,filter=0,page=1,onlyMedia=false) {
  const lines=[heading+' '+source(thread)]
  if(!onlyMedia){
    for(const turn of turns.slice(0,3).reverse()){
      const user=turn.items.find(i=>i.type==='userMessage')
      const q=clean(user?.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'),turns.length===1?250:90)
      const a=clean(finalReply(turn),turns.length===1?null:145)
      if(q)lines.push('**你**\n'+q)
      if(a)lines.push('**Codex**\n'+a)
      else if(turn.status==='inProgress')lines.push('正在处理，请稍后同步。')
    }
    if(!turns.length)lines.push('暂无对话。')
  }
  const media=bundle(turns.slice().reverse().flatMap(t=>t.items),thread.cwd,thread.id,filter,page)
  if(onlyMedia)lines.push(media.files.length?'本页 '+media.files.length+' 个附件。':'本页没有可发送的附件。')
  if(media.note)lines.push(media.note)
  return {text:lines.join('\n\n'),files:media.files}
}
function numbered(rows,page,label,cmd,format){
  const start=(page-1)*8
  if(start>=rows.length)return '这一页没有内容。'
  const lines=rows.slice(start,start+8).map((x,i)=>(start+i+1)+'. '+format(x))
  if(start+8<rows.length)lines.push('下一页 '+cmd+' '+(page+1))
  return [label,...lines].join('\n')
}
export function navigator(state,view,commit,services={listProjects,readRecent}) {
  let projects=[],chosen,listing
  const now=services.now||Date.now
  const list=(page=1)=>numbered(projects,page,'工作区 · 发送 /workspace '+((page-1)*8+1),'/workspace page',
    p=>basename(p.cwd)+'  ·  '+p.threads.length+' 个会话  ('+basename(normalize(p.cwd+'/..'))+')')
  const threads=page=>numbered(chosen.threads,page,basename(chosen.cwd)+' · 发送 /switch '+((page-1)*8+1)+' · 编号有效 5 分钟','/threads',
    t=>new Date(t.updated*1000).toISOString().slice(5,10)+' '+t.title)
  function update(){
    view.takingOver=!!state.target
  }
  async function takeover(selected){
    const {thread,turns}=await services.readRecent(selected.id,selected.cwd,6)
    if(thread.id!==selected.id || thread.cwd.toLowerCase()!==selected.cwd.toLowerCase())throw Error('unavailable')
    const result=digest(thread,turns,'接管成功')
    commit({target:{id:thread.id,cwd:thread.cwd,title:thread.title}})
    update()
    return result
  }
  const resume=resumePicker(state,services,takeover)
  update()
  return async text=>{
    if(resumeCommand.test(text))return resume(text)
    if(text==='/exit'||/^\/switch\s+(main|0)$/i.test(text)){
      if(!state.target)return {text:'当前使用普通 QQ 会话。'}
      commit({target:null})
      update()
      return {text:'已退出接管，恢复原 QQ 会话。'}
    }
    if(/^\/sessions(?:\s|$)/.test(text)){
      listing=null
      const term=text.slice(9).trim().toLowerCase().replace(/^all$/,'')
      const rows=(await services.listProjects()).filter(p=>basename(p.cwd).toLowerCase().includes(term))
        .flatMap(p=>p.threads).slice(0,20)
      if(!rows.length)return {text:'没有匹配会话，请用 /resume 查看最近会话。'}
      listing={rows,expires:now()+300000}
      return {text:['会话 · /switch 1 接管 · 编号有效 5 分钟',
        ...rows.map((t,i)=>(i+1)+'. ['+basename(t.cwd)+'] '+t.title)].join('\n')}
    }
    const match=/^\/(workspace(?: page)?|threads|switch|sync|media|videos|images)(?:\s+([1-9]\d{0,5}))?$/.exec(text)
    if(!match)return
    const [,cmd,n]=match,num=Number(n||1)
    if(cmd==='workspace page'||(cmd==='workspace'&&!n)){
      if(!n || !projects.length){projects=await services.listProjects();chosen=null;listing=null}
      return {text:list(num)}
    }
    if(cmd==='workspace'||cmd==='threads'){
      if(cmd==='workspace'){
        if(!projects[num-1])return {text:'先发送 /workspace，再选择列表里的编号。'}
        chosen=projects[num-1]
      }
      if(!chosen)return {text:'请先发送 /workspace，再选择工作区编号。'}
      const page=cmd==='workspace'?1:num
      if(cmd==='workspace' || listing?.rows!==chosen.threads || now()>=listing.expires)
        listing={rows:chosen.threads,expires:now()+300000,shown:new Set()}
      const start=(page-1)*8
      chosen.threads.slice(start,start+8).forEach((_,i)=>listing.shown.add(start+i+1))
      return {text:threads(page)}
    }
    if(cmd==='switch'){
      const target=n && listing?.rows[num-1]
      if(!target || now()>=listing.expires || (listing.shown && !listing.shown.has(num)))
        return {text:'请重新发送 /sessions 或 /workspace，然后用 /switch 1 选择已展示的编号。'}
      return takeover(target)
    }
    if(!state.target)return {text:'还没有接管会话。请发送 /resume 选择，或用 /help 查看指令。'}
    const filter={media:0,images:1,videos:2}[cmd]
    const {thread,turns}=await services.readRecent(state.target.id,state.target.cwd,6)
    return digest(thread,turns,'最近记录',filter,num,filter!=null)
  }
}

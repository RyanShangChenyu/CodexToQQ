import {basename} from 'node:path'
import {commandHelp} from './command-help.mjs'

const pageSize=10
const ttl=30*60*1000
const normalize=s=>s.normalize('NFKC').toLowerCase()
const label=s=>s.replace(/[\r\n\t]/g,' ').replace(/([\\\x60*_[\]<>|])/g,'\\$1')
export const resumeCommand=/^\/resume(?:\s|$)/i
const resumeHelp=commandHelp("resume")

function age(seconds,now){
  const mins=Math.floor((now-seconds*1000)/60000)
  if(mins<1)return '刚刚'
  if(mins<60)return mins+' 分钟前'
  if(mins<1440)return Math.floor(mins/60)+' 小时前'
  return Math.floor(mins/1440)+' 天前'
}

// Per paired account, independent of /workspace and of the changing desktop order.
export function resumePicker(state,services,takeover){
  const clock=services.now||Date.now
  let snapshot
  function show(page){
    const {rows,shown}=snapshot
    const pages=Math.ceil(rows.length/pageSize)
    if(page<0 || page>=pages)return {text:page<0?'已经是第一页。':'已经是最后一页。'}
    snapshot.page=page
    const start=page*pageSize
    const lines=['**最近会话** · 第 '+(page+1)+'/'+pages+' 页 · 共 '+rows.length+' 条']
    rows.slice(start,start+pageSize).forEach((row,i)=>{
      const n=start+i+1
      shown.add(n)
      const selected=state.target?.id===row.id?' 📌 当前':''
      lines.push('**'+n+'** · '+label(row.title)+selected+'  \n'+label(basename(row.cwd))+' · '+age(row.updated,clock()))
    })
    const nav=['接管 /resume '+(start+1)]
    if(page>0)nav.push('/resume prev')
    if(page+1<pages)nav.push('/resume next')
    lines.push(nav.join(' · ')+'\n筛选 /resume keyword · 编号有效 30 分钟')
    return {text:lines.join('\n\n')}
  }
  return async text=>{
    const arg=text.slice('/resume'.length).trim()
    const action=arg.toLowerCase()
    if(action==='current'){
      const t=state.target
      return {text:t?'当前接管 · '+label(basename(t.cwd))+'\n'+label(t.title)+'\n/sync 查看对话 · /exit 退出接管':'当前为普通 QQ 会话。发送 /resume 选择已有会话。'}
    }
    if(action==='help')return {text:resumeHelp}
    if(/^\d+$/.test(arg)||action==='next'||action==='prev'){
      if(!snapshot || snapshot.owner!==state.owner || clock()>=snapshot.expires){
        snapshot=null
        return {text:'请先发送 /resume 获取最新会话列表，编号有效 30 分钟。'}
      }
      if(action==='next'||action==='prev')return show(snapshot.page+(action==='next'?1:-1))
      const n=Number(arg)
      if(!snapshot.shown.has(n))return {text:'请选择列表中已展示的编号。发送 /resume 刷新，或 /resume next 翻页。'}
      try{return await takeover(snapshot.rows[n-1])}
      catch{return {text:'该会话暂时不可用，原选择未变。请发送 /resume 刷新列表。'}}
    }

    snapshot=null
    const term=arg.replace(/^"(.+)"$/,'$1').replace(/^“(.+)”$/,'$1')
    const terms=normalize(term).split(/\s+/).filter(Boolean)
    const projects=await services.listProjects()
    const rows=[]
    const ids=new Set()
    for(const {threads} of projects)for(const t of threads){
      if(ids.has(t.id))continue
      const haystack=normalize([t.title,basename(t.cwd),t.searchText||''].join(' '))
      if(!terms.every(word=>haystack.includes(word)))continue
      ids.add(t.id)
      rows.push({id:t.id,cwd:t.cwd,title:t.title,updated:t.updated})
    }
    if(!rows.length)return {text:arg?'没有匹配会话，请换个关键词或发送 /resume 查看全部。':'当前账号没有可恢复的本地会话。'}
    rows.sort((a,b)=>b.updated-a.updated || a.id.localeCompare(b.id))
    snapshot={rows,page:0,expires:clock()+ttl,owner:state.owner,shown:new Set()}
    return show(0)
  }
}

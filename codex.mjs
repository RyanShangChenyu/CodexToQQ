import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { followup } from './followup.mjs'
import { resumeTarget } from './takeover.mjs'

export const defaultCwd = join(import.meta.dirname, 'work')
function executable() {
  if (process.env.QQ_CODEX_EXE) return process.env.QQ_CODEX_EXE
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$p=(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation; if ($p) { Join-Path $p "app\\resources\\codex.exe" } else { (Get-Command codex.exe).Source }'],
    { windowsHide: true, encoding:'utf8' }).trim()
}
function codexEnv() {
  const env={...process.env}
  for (const key of ['CODEX_SESSION_ID','CODEX_THREAD_ID','CODEX_TOOL_CALL_ID','CODEX_PERMISSION_PROFILE','CODEX_CI']) delete env[key]
  if (!env.HTTPS_PROXY && !env.https_proxy) {
    const proxy=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$p=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; if($p.ProxyEnable){$p.ProxyServer}"],
      {windowsHide:true,encoding:'utf8'}).trim()
    if (/^127\.0\.0\.1:\d+$/.test(proxy)) env.HTTPS_PROXY=env.HTTP_PROXY='http://'+proxy
  }
  return env
}
export function flags(takeover=false) {
  const args = ['app-server','--listen','stdio://']
  if(takeover)return args
  args.push('-c','web_search="disabled"')
  for (const f of ['apps','plugins','hooks','image_generation','multi_agent','js_repl','shell_tool','unified_exec'])
    args.push('--disable',f)
  const file = join(process.env.CODEX_HOME || join(homedir(),'.codex'), 'config.toml')
  const config = existsSync(file) ? readFileSync(file,'utf8') : ''
  const servers = new Set([...config.matchAll(/^\s*\[mcp_servers\.["']?([\w-]+)/gm)].map(m => m[1]))
  for (const id of servers) args.push('-c','mcp_servers.' + id + '.enabled=false')
  return args
}

// Use a fresh stdio server to pick up desktop turns between QQ requests.
export function query(operation,signal) {
  return session({operation,signal})
}
export function ask(prompt, threadId, signal, debug = false, cwd=defaultCwd,preflight,onQueue) {
  return session({prompt,threadId,signal,debug,cwd,preflight,onQueue})
}
function session({prompt,threadId,signal,debug,cwd=defaultCwd,operation,preflight,onQueue}) {
  return new Promise((resolve,reject) => {
    // Windows Store updates replace the versioned installation directory
    // while this QQ bridge keeps running. Resolve it for each new process.
    const takeover=!!preflight
    if(takeover && (!threadId || !onQueue))throw Error('takeoverDisabled')
    const bin = executable()
    if (!bin) throw new Error('codexUnavailable')
    const child = spawn(bin,flags(takeover),{cwd:takeover?cwd:defaultCwd,windowsHide:true,env:codexEnv()})
    const lines = createInterface({input:child.stdout})
    let stage='',approvalDenied=false
    const timeout = setTimeout(()=>finish(new Error('timeout')),operation?45000:takeover?1800000:220000)
    const mediaItems=[]
    let done = false, id = 0, thread, answer = '', partial = '',turnId
    const pending = new Map()
    const stop = () => finish(new Error('stopped'))
    function finish(err,value) {
      if (done) return
      done = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort',stop)
      lines.close()
      child.stdin.end()
      if (err) child.kill()
      else {
        const timer = setTimeout(()=>child.kill(),3000)
        child.once('exit',()=>clearTimeout(timer))
        timer.unref()
      }
      if (err) {
        if(stage && !['queueFailed','queueUnsupported','queueUnknown','stopped'].includes(err.message))
          err=Error(stage==='提交中'?'queueUnknown':'queueWaiting')
        reject(err)
      }
      else resolve(operation||value?.viaQueue?value:{threadId:thread,text:answer || partial,items:mediaItems,turnId})
    }
    child.once('error',finish)
    child.stdin.on('error',finish)
    child.stderr.on('data',b=>{ if(debug) console.error(b.toString().slice(0,300)) })
    child.once('exit',code=>finish(new Error('Codex exited '+code)))
    signal?.addEventListener('abort',stop,{once:true})
    if (signal?.aborted) return stop()
    function send(obj) { if(!done) child.stdin.write(JSON.stringify(obj)+'\n') }
    function rpc(method,params={}) {
      return new Promise((ok,fail)=>{
        pending.set(++id,{ok,fail})
        send({id,method,params})
      })
    }
    lines.on('line',line=>{
      let msg
      try { msg=JSON.parse(line) } catch { return }
      const {method,params:p,id:i}=msg
      if (method && i!=null) {
        if(method==='item/commandExecution/requestApproval' || method==='item/fileChange/requestApproval'){
          approvalDenied=true
          return send({id:i,result:{decision:'decline'}})
        }
        if(method==='item/permissions/requestApproval'){
          approvalDenied=true
          return send({id:i,result:{permissions:{},scope:'turn'}})
        }
        return send({id:i,error:{code:-32601,message:'Client action disabled'}})
      }
      if (i!=null && pending.has(i)) {
        const cb=pending.get(i)
        pending.delete(i)
        if(msg.error) cb.fail(new Error(msg.error.message))
        else cb.ok(msg.result)
        return
      }
      if(!thread || p?.threadId!==thread) return
      if(method==='item/completed' && ['imageGeneration','agentMessage'].includes(p.item.type)) mediaItems.push(p.item)
      if(method==='item/completed' && p.item.type==='agentMessage') {
        if(p.item.phase==='commentary') partial=p.item.text
        else answer=p.item.text
      }
      if(method==='turn/completed') {
        turnId=p.turn.id
        if(approvalDenied && (p.turn.status!=='completed'||!answer))finish(Error('approvalNeeded'))
        else if (p.turn.status!=='completed') finish(new Error(p.turn.error?.message || p.turn.status))
        else if(!answer && !partial) finish(new Error('No Codex reply'))
        else finish()
      }
    })
    async function run() {
      await rpc('initialize',{clientInfo:{name:'qq_bridge',version:'1.0.0'},capabilities:{experimentalApi:!!onQueue}})
      send({method:'initialized'})
      if(operation) return finish(null,await operation(rpc))
      let result
      if(takeover){
        result=await resumeTarget({rpc,threadId,cwd,preflight,enqueue:()=>
          followup(rpc,threadId,prompt,signal,s=>{stage=s;onQueue(s)})})
        if(result.viaQueue)return finish(null,result)
      }else{
        if(threadId){
          const {data}=await rpc('thread/list',{currentAccountOnly:true,archived:false,modelProviders:[],
            sourceKinds:['cli','vscode','appServer','exec'],useStateDbOnly:true,includedThreadIds:[threadId]})
          if(!data.some(t=>t.id===threadId && t.originator==='qq_bridge'))throw Error('ordinaryThread')
        }
        const params={cwd,approvalPolicy:'never',sandbox:'read-only',
          developerInstructions:'请通过 QQ 私聊简洁回答，使用适合手机阅读的 Markdown。段落之间留空行，代码使用围栏代码块。禁止操作电脑或调用外部工具。不要输出本机凭据和私人文件内容。'}
        result=threadId ? await rpc('thread/resume',{...params,threadId,excludeTurns:true}) : await rpc('thread/start',params)
        if(result.sandbox?.type!=='readOnly') throw new Error('read-only required')
      }
      thread=result.thread.id
      if (debug) console.log('sandbox', result.sandbox?.type, 'model',result.model)
      if(threadId && threadId!==thread) throw new Error('unexpected session')
      await rpc('turn/start',{threadId:thread,input:[{type:'text',text:prompt}]})
    }
    run().catch(finish)
  })
}

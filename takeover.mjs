import {closeSync,fstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename,join,normalize,relative,isAbsolute} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'
import {writerConflict} from './followup.mjs'

const codexHome=()=>process.env.CODEX_HOME || join(homedir(),'.codex')
const samePath=(a,b)=>typeof a==='string' && typeof b==='string' &&
  normalize(a.replace(/^\\\\\?\\/,'')).toLowerCase()===normalize(b.replace(/^\\\\\?\\/,'')).toLowerCase()
function requirePolicy(ok){if(!ok)throw Error('policyUnknown')}

// Windows byte-range locks tell us when to leave the live writer completely alone.
// An unlocked .lock file normally remains on disk after the process exits.
export function hasWriter(id,home=codexHome()){
  requirePolicy(/^[a-f0-9-]{36}$/i.test(id))
  let fd
  try{
    fd=openSync(join(home,'thread-writer-locks',id+'.lock'),'r')
    readSync(fd,Buffer.alloc(1),0,1,0)
    return false
  }catch(e){
    if(e.code==='ENOENT')return false
    if(e.code==='EBUSY')return true
    throw Error('policyUnknown')
  }finally{if(fd!==undefined)closeSync(fd)}
}

// Read only the last turn context, never an older, potentially more permissive turn.
// Rollouts can contain hundreds of MB of base64 media. Bound line memory.
export function lastContext(path){
  const fd=openSync(path,'r')
  try{
    let pos=fstatSync(fd).size,tail=''
    while(pos>0){
      const size=Math.min(pos,128*1024),buf=Buffer.allocUnsafe(size)
      pos-=size
      requirePolicy(readSync(fd,buf,0,size,pos)===size)
      const lines=(buf.toString('latin1')+tail).split('\n')
      tail=pos ? lines.shift().slice(0,262144) : ''
      for(let i=lines.length-1;i>=0;i--){
        if(!lines[i].slice(0,200).includes('"type":"turn_context"'))continue
        const entry=JSON.parse(Buffer.from(lines[i],'latin1').toString('utf8'))
        if(entry.type==='turn_context')return entry.payload
      }
    }
    throw Error('policyUnknown')
  }finally{closeSync(fd)}
}

async function stored(thread,home){
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true})
  try{
    const row=db.prepare('SELECT sandbox_policy, approval_mode, cwd, rollout_path FROM threads WHERE id=? AND archived=0').get(thread.id)
    requirePolicy(row && samePath(row.cwd,thread.cwd) && samePath(row.rollout_path,thread.path))
    return {profile:JSON.parse(row.sandbox_policy),approval:row.approval_mode}
  }finally{db.close()}
}

const types={'danger-full-access':'dangerFullAccess','read-only':'readOnly','workspace-write':'workspaceWrite'}
const ids={'danger-full-access':':danger-full-access','read-only':':read-only','workspace-write':':workspace'}
export function savedParams(thread,latest,ctx,state){
  const mode=ctx.sandbox_policy?.type,profile=ctx.active_permission_profile
  requirePolicy(latest?.id && ctx.turn_id===latest.id && samePath(ctx.cwd,thread.cwd))
  requirePolicy(Object.hasOwn(types,mode) && ctx.permission_profile && equal(state.profile,ctx.permission_profile))
  requirePolicy(state.approval===ctx.approval_policy && ['never','untrusted','on-request'].includes(state.approval))
  requirePolicy(['user','auto_review','guardian_subagent'].includes(ctx.approvals_reviewer))
  // Do not approximate custom profiles, extra roots or network exceptions.
  if(profile)requirePolicy(profile.id===ids[mode] && !profile.extends)
  if(mode==='danger-full-access')requirePolicy(state.profile.type==='disabled')
  else{
    requirePolicy(state.profile.type==='managed' && state.profile.network==='restricted' && !ctx.sandbox_policy.network_access)
    if(mode==='workspace-write')requirePolicy(profile && !ctx.sandbox_policy.writable_roots?.length &&
      !ctx.sandbox_policy.exclude_tmpdir_env_var && !ctx.sandbox_policy.exclude_slash_tmp)
  }
  return {threadId:thread.id,excludeTurns:true,approvalPolicy:state.approval,approvalsReviewer:ctx.approvals_reviewer,
    ...(profile?{permissions:profile.id}:{sandbox:mode})}
}

export async function resumePlan(thread,latest,home=codexHome()){
  try{
    requirePolicy(thread.path && basename(thread.path).endsWith('-'+thread.id+'.jsonl'))
    const file=realpathSync(thread.path.replace(/^\\\\\?\\/,''))
    const rel=relative(realpathSync(join(home,'sessions')),file)
    requirePolicy(!rel.startsWith('..') && !isAbsolute(rel))
    const state=await stored(thread,home)
    const ctx=lastContext(file)
    const params=savedParams(thread,latest,ctx,state)
    return {params,verify:async result=>{
      const actual=result.sandbox
      requirePolicy(result.thread?.id===thread.id && samePath(result.cwd,thread.cwd) &&
        result.approvalPolicy===params.approvalPolicy && result.approvalsReviewer===params.approvalsReviewer &&
        actual?.type===types[ctx.sandbox_policy.type] && !actual.networkAccess &&
        !actual.writableRoots?.length && !actual.excludeTmpdirEnvVar && !actual.excludeSlashTmp)
      if(params.permissions)requirePolicy(result.activePermissionProfile?.id===params.permissions)
      requirePolicy(equal(state,await stored(thread,home)))
    }}
  }catch{throw Error('policyUnknown')}
}

export async function resumeTarget({rpc,threadId,cwd,preflight,enqueue,locked=hasWriter,plan=resumePlan}){
  if(!enqueue)throw Error('takeoverDisabled')
  const {thread,latest}=await preflight(rpc,threadId,cwd)
  if(thread.id!==threadId || !samePath(thread.cwd,cwd))throw Error('unavailable')
  if(thread.originator==='qq_bridge')throw Error('ordinaryThread')
  if(latest?.status==='inProgress' || locked(threadId))return enqueue()
  const {params,verify}=await plan(thread,latest)
  let result
  try{
    result=await rpc('thread/resume',params)
  }catch(err){
    if(writerConflict(err))return enqueue()
    throw err
  }
  await verify(result)
  return result
}

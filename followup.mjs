import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'

// Only route when resume failed before a turn was submitted. Never retry an
// ambiguous enqueue or fall back to a different thread.
export function writerConflict(err){
  return err.message==='busy' || /\balready has an active writer\b/i.test(err.message)
}

export async function followup(rpc,threadId,prompt,signal,progress,wait=sleep){
  const clientUserMessageId=randomUUID()
  const input=[{type:'text',text:prompt}]
  signal?.throwIfAborted()
  progress('提交中')
  let receipt
  try{
    receipt=await rpc('thread/queue/add',{threadId,input,clientUserMessageId})
  }catch(err){
    if(/experimentalApi|method not found|unknown variant|unsupported/i.test(err.message))throw Error('queueUnsupported')
    throw Error('queueUnknown')
  }
  if(receipt?.queuedSubmission?.clientUserMessageId!==clientUserMessageId)throw Error('queueUnknown')
  progress('已排队')
  // A second server may report the live owner's unfinished turn as
  // "interrupted" without a completion timestamp. Wait for its persisted result.
  const matches=t=>t.items?.some(i=>i.type==='userMessage' && i.clientId===clientUserMessageId)
  let turnId
  const until=Date.now()+200000
  while(Date.now()<until){
    await wait(1800,undefined,{signal:signal??undefined})
    signal?.throwIfAborted()
    const params={threadId,sortDirection:'desc',limit:6}
    let turn
    try{
      const {data}=await rpc('thread/turns/list',{...params,itemsView:'summary',deferImages:true})
      turn=data.find(matches)
      if(!turn)continue
      if(!turnId){turnId=turn.id;progress('原会话处理中')}
      if(turn.id!==turnId)throw Error('unexpected turn')
      if(turn.status==='completed'){
        const saved=await rpc('thread/turns/list',{...params,itemsView:'full'})
        turn=saved.data.find(t=>t.id===turnId && matches(t))
        if(!turn)continue
      }
    }catch{
      if(signal?.aborted)throw Error('stopped')
      throw Error('queueWaiting')
    }
    if(turn.status==='failed' || (turn.status==='interrupted' && turn.completedAt))throw Error('queueFailed')
    if(turn.status!=='completed')continue
    const answer=turn.items.findLast(i=>i.type==='agentMessage' && i.phase!=='commentary')
    return {threadId,turnId,items:turn.items,text:answer?.text||'原会话已完成，没有文字回复。',viaQueue:true}
  }
  throw Error('queueWaiting')
}

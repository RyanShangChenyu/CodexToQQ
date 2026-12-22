import test from 'node:test'
import assert from 'node:assert/strict'
import {router} from './messages.mjs'

function fixture(){
  const thread={id:'target',title:'My title',updated:1797956900,cwd:process.cwd()}
  const state={owner:'me',threadId:'normal',references:[['r','other']]}
  const services={
    listProjects:async()=>[{cwd:thread.cwd,threads:[thread]}],
    readRecent:async()=>({thread,turns:[]}),
    byId:async()=>assert.fail('unexpected reference lookup')
  }
  let seq=0
  const receive=router(state,{},()=>{},async()=>assert.fail('sent to model'),services)
  return {state,send:async(content,extra={})=>{
    let answer
    await receive({id:String(++seq),author:{user_openid:'me'},content,...extra},(_,text)=>{answer=text})
    return answer
  }}
}

test('English help is searchable and never acts on keywords, aliases or quoted pushes',async()=>{
  const {state,send}=fixture()
  const menu=await send('/help')
  assert.doesNotMatch(menu,/\/\p{Script=Han}/u)
  for(const name of ['resume','status','switch','workspace','sync','push','stop','new','media','help'])
    assert.ok(menu.includes('/'+name+' · '),name)
  assert.equal(await send('/bot-help'),menu)
  assert.match(await send('/HELP /RESUME'),/\/resume next/)
  assert.match(await send('/help 视频'),/\/videos/)
  assert.match(await send('/help no-such-command'),/没有匹配/)
  assert.match(await send('/help push',{message_reference:{message_id:'r'}}),/\/push all confirm/)
  assert.equal(state.pushSince,undefined)
  assert.equal(state.target,undefined)
  assert.equal(await send('/help',{group_openid:'g'}),undefined)
  assert.equal(await send('/help',{author:{user_openid:'other'}}),undefined)
  assert.match(await send('/新建'),/\/help/)
  assert.equal(state.threadId,'normal')
})

test('session list, status, recent attachments and exit use English commands',async()=>{
  const {state,send}=fixture()
  assert.match(await send('/sessions'),/My title/)
  assert.match(await send('/switch 1'),/接管成功/)
  assert.match(await send('/status'),/My title/)
  assert.match(await send('/sync'),/最近记录/)
  for(const name of ['media','images','videos'])assert.match(await send('/'+name+' 2'),/本页/)
  assert.match(await send('/switch main'),/已退出/)
  assert.equal(state.target,null)
  assert.match(await send('/sessions impossible-search'),/没有匹配/)
  await send('/switch 1')
  assert.equal(state.target,null)
})

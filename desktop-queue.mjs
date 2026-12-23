import {load,save} from './storage.mjs'

const mode=process.argv[2]
if(!['enable','disable'].includes(mode))throw Error('用法：node desktop-queue.mjs enable 或 disable')
let running=false
try {
  const res=await fetch('http://127.0.0.1:17890/state',{headers:{'X-Local':'1'},signal:AbortSignal.timeout(2500)})
  running=res.ok
}catch(err){
  if(err.cause?.code!=='ECONNREFUSED')throw err
}
if(running)throw Error('请先从本机管理页停止桥接，再修改原会话队列设置。')
const state=load()
if(!state.owner || !state.credentials)throw Error('请先完成 QQ 私聊配对。')
const enable=mode==='enable'
save({...state,desktopQueueOwner:enable?state.owner:null})
console.log(enable?'已为当前配对账号启用原会话续聊，接管沿用原权限，可能修改文件和执行命令。':'已关闭接管续聊，仍可浏览。')

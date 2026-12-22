import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {ask} from './codex.mjs'
import {bind,gateway} from './qq.mjs'
import {load,save} from './storage.mjs'
import {router} from './messages.mjs'

const host='127.0.0.1', port=17890, address=host+':'+port
const html=readFileSync(new URL('./index.html',import.meta.url))
const state=load()
const view={name:'CodexToQQ',status:'正在生成二维码',qr:'',online:false,bound:!!state.credentials}
const receive=router(state,view,save,ask)
const server=createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('X-Frame-Options','DENY')
  res.setHeader('Content-Security-Policy',"default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  if(req.headers.host!==address || (req.headers.origin && req.headers.origin!=='http://'+address)) return res.writeHead(403).end()
  if(req.method==='POST' && req.url==='/stop' && req.headers.origin==='http://'+address && req.headers['x-local']==='1') {
    res.end('ok',()=>process.exit(0))
    return
  }
  if(req.method!=='GET') return res.writeHead(405).end()
  if(req.url==='/') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html)
  if(req.url==='/state' && req.headers['x-local']==='1')
    return res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(view))
  res.writeHead(404).end()
})
server.listen(port,host,async ()=>{
  if(!state.credentials) await bind(view,credentials=>{
    save({...state,credentials})
    state.credentials=credentials
    view.bound=true
  })
  let send
  setInterval(()=>{if(send)receive.poll(send)},30000).unref()
  await gateway(state.credentials,view,receive,reply=>{send=reply})
})

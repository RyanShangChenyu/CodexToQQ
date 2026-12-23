import {isAbsolute,join,relative,resolve,sep,extname,basename} from 'node:path'
import {isUtf8} from 'node:buffer'
import {realpathSync,statSync,readFileSync,openSync,readSync,closeSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'

import {getMaxUploadSize,LARGE_FILE_THRESHOLD,MediaFileType} from '@tencent-connect/qqbot-nodejs'

const imageMax=getMaxUploadSize(MediaFileType.IMAGE)
const videoMax=getMaxUploadSize(MediaFileType.VIDEO)
export const limits='图片 '+imageMax/1048576+' MB，视频 '+videoMax/1048576+' MB，MD '+getMaxUploadSize(MediaFileType.FILE)/1048576+' MB'
function inside(root,path){
  const sub=relative(root,path)
  return !!sub && !isAbsolute(sub) && sub!=='..' && !sub.startsWith('..'+sep)
}
function format(bytes){
  if(bytes.length<12) return
  if(bytes.toString('ascii',4,8)==='ftyp' && /^(isom|iso\d|mp4.|avc1|MSNV|M4V |dash)/.test(bytes.toString('ascii',8,12))) return 2
  if(bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a' ||
     bytes.subarray(0,3).toString('hex')==='ffd8ff' ||
     bytes.toString('ascii',0,4)==='GIF8' ||
     bytes.toString('ascii',8,12)==='WEBP') return 1
}
function localFile(raw,roots,markdown=false){
  let p=raw
  if(/^file:\/\/\//i.test(p)) p=fileURLToPath(p)
  else if(p.startsWith('/')) p=p.replace(/^\/([a-z]:[\\/])/i,'$1')
  if(/^[/\\]{2}|^[a-z]+:\/\//i.test(p) || p.slice(2).includes(':')) return
  const path=resolve(roots[0],p)
  if(!roots.some(root=>inside(root,path)))return
  const actual=realpathSync.native(path)
  if(!roots.some(root=>inside(root,actual)))return
  if(markdown){
    if(extname(actual).toLowerCase()!=='.md' || extname(path).toLowerCase()!=='.md')return
    if(relative(roots[0],actual).split(sep).some(s=>s.startsWith('.')))return
  }else if(!/^\.(mp4|png|jpe?g|webp|gif)$/i.test(extname(actual)))return
  const stat=statSync(actual)
  const type=markdown?MediaFileType.FILE:extname(actual).toLowerCase()==='.mp4'?MediaFileType.VIDEO:MediaFileType.IMAGE
  if(!stat.isFile() || stat.size>getMaxUploadSize(type))return
  if(markdown){
    if(!stat.size || stat.nlink!==1)return
    const bytes=readFileSync(actual)
    if(bytes.length!==stat.size || bytes.includes(0) || !isUtf8(bytes))return
    return {type,bytes,fileName:basename(actual)}
  }
  // Inspect just the signature until the attachment is selected for sending.
  if(stat.size>=LARGE_FILE_THRESHOLD){
    const header=Buffer.alloc(12)
    const fd=openSync(actual,'r')
    try{readSync(fd,header,0,12,0)}finally{closeSync(fd)}
    if(format(header)!==type)return
    return {type,key:'path:'+actual.toLowerCase(),load:async()=>{
      if(realpathSync.native(actual)!==actual)throw Error('changed')
      const current=statSync(actual)
      if(current.size!==stat.size || current.mtimeMs!==stat.mtimeMs || current.ino!==stat.ino)throw Error('changed')
      const data=await readFile(actual)
      if(data.length!==stat.size || format(data)!==type)throw Error('changed')
      return data
    }}
  }
  const bytes=readFileSync(actual)
  if(format(bytes)===type)return {bytes,type}
}
// Only the explicit document delivery route may read a Markdown file.
export function markdownFile(raw,cwd){
  if(!cwd)return
  try{return localFile(decodeURIComponent(raw),[realpathSync.native(cwd)],true)}catch{return}
}
function* references(item){
  if(item.type==='imageGeneration'){
    if(item.savedPath)yield item.savedPath
    if(item.result)yield item.result.startsWith('data:')?item.result:'data:image/png;base64,'+item.result
  }
  if(item.type==='imageView')yield item.path
  if(item.type==='mcpToolCall' && Array.isArray(item.result?.content)){
    for(const c of item.result.content)if(c?.type==='image' && c.data)yield 'data:image/png;base64,'+c.data
  }
  if(item.type==='functionCallOutput' && Array.isArray(item.output)){
    for(const c of item.output)if(c.type==='input_image')yield c.image_url
  }
  const inputs=item.type==='userMessage'?item.content:item.type==='agentMessage'?[item]:[]
  for(const c of inputs){
    if(c.type==='localImage')yield c.path
    if(c.type==='image')yield c.url
    if(!c.text)continue
    const re=/\]\(\s*<?([^<>\r\n]+?\.(?:mp4|png|jpe?g|webp|gif))>?\s*\)|\x60([^\x60\r\n]+\.(?:mp4|png|jpe?g|webp|gif))\x60|(?:^|[\s"'（])((?:[a-z]:[\\/]|\.{0,2}[\\/])?[^\s\x60"'()<>]+\.(?:mp4|png|jpe?g|webp|gif))(?=[\s,。，"'）)]|$)/gim
    for(const m of c.text.matchAll(re)) yield m[1]||m[2]||m[3]
  }
}
// Only explicit references in visible turns. Never enumerate project files.
export function collect(items,cwd,threadId) {
  const roots=[realpathSync.native(cwd)]
  if(/^[\da-f-]{32,36}$/i.test(threadId||'')){
    const gen=join(process.env.CODEX_HOME || join(homedir(),'.codex'),'generated_images',threadId)
    try { if(realpathSync.native(gen).toLowerCase()===gen.toLowerCase())roots.push(gen) } catch {}
  }
  const files=[], seen=new Set()
  let skipped=0
  for(const item of [...items].reverse())for(const raw of references(item)){
    if(typeof raw!=='string' || !raw || seen.has(raw))continue
    if(files.length>=16)return {files,skipped:skipped+1}
    seen.add(raw)
    try {
      let file
      if(/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(raw)){
        const payload=raw.slice(raw.indexOf(',')+1)
        if(payload.length<=4*Math.ceil(imageMax/3)){
          const bytes=Buffer.from(payload,'base64')
          if(bytes.length<=imageMax && format(bytes)===1){
            const key=createHash('sha256').update(bytes).digest('hex')
            file={type:1,key,load:()=>Buffer.from(payload,'base64')}
          }
        }
      } else if(!/^https?:/i.test(raw)){
        let decoded=raw
        try{decoded=decodeURIComponent(raw)}catch{}
        file=localFile(decoded,roots)
      }
      if(!file){skipped++;continue}
      const hash=file.key||createHash('sha256').update(file.bytes).digest('hex')
      if(seen.has(hash))continue
      seen.add(hash)
      files.push(file)
    } catch { skipped++ }
  }
  return {files,skipped}
}

export function bundle(items,cwd,threadId,filter=0,page=1) {
  const {files,skipped}=collect(items,cwd,threadId)
  const matches=filter?files.filter(f=>f.type===filter):files
  if(!filter) {
    // Prefer one of each kind for the first reply.
    const other=matches.findIndex(f=>f.type!==matches[0].type)
    if(other>1) matches.splice(1,0,matches.splice(other,1)[0])
  }
  const selected=matches.slice((page-1)*3,page*3)
  const notes=[]
  if(matches.length>page*3)notes.push('还有附件，发送 /'+(['media','images','videos'][filter])+' '+(page+1))
  if(skipped)notes.push('部分引用不可发送（外链、越界、缺失、格式或大小超限）。单个附件上限为'+limits+'。')
  return {files:selected,note:notes.join('\n')}
}

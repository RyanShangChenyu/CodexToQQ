import {marked} from 'marked'
import {win32} from 'node:path'
import {MediaFileType,getMaxUploadSize} from '@tencent-connect/qqbot-nodejs/protocol'
import {markdownFile} from './media.mjs'

function nameFor(text){
  const stem=win32.basename(text||'').replace(/\.md$/i,'')
    .replace(/[<>:"/\\|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'_')
    .replace(/^[. ]+|[. ]+$/g,'')
  const safe=!stem || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)?'Codex':stem
  return Array.from(safe).slice(0,72).join('')+'.md'
}
function requested(question){
  if(/(?:讲解|解释|总结|分析|检查|审阅|翻译|怎么|如何).{0,30}\b(?:md|markdown)\b/i.test(question) && !/发给我|发到|导出|附件/.test(question))return false
  return /(?:给我|发我|发个|发送|发到|做个|做成|生成|导出|保存|整理成|写成|交付|需要|我要|下载|send|export|save|generate|create).{0,70}\b(?:md|markdown)\b|\b(?:md|markdown)\b\s*(?:文档|文件|附件|发我|发到|发给我|给我|file\b)/i.test(question)
}
function notice(text){return {text,files:[]}}
function packet(file){
  return {text:'',files:[{...file,fileName:nameFor(file.fileName)}]}
}

// Only parse the visible final assistant reply. Never attach files mentioned
// in tool output, user input, code examples or unrelated workspace history.
export function markdownPacket({question='',answer='',cwd,force=false}){
  if(!force && /(?:不要|不用|无需|别发|不需要).{0,12}(?:markdown|\bmd\b|文件|附件)|只发文字/i.test(question))return
  const intent=requested(question)
  if(!answer.trim())return force?notice('没有可导出的正文。'):undefined
  const offered=/\[[^\]\n]*(?:下载|领取|download)[^\]\n]*\]\([^\n]*\.md[>)]/i.test(answer)
  if(!force && !intent && !offered && !/(?:\x60{3,}|~{3,})[ \t]*(?:md|markdown)\b/i.test(answer))return
  const tokens=marked.lexer(answer)
  const blocks=tokens.filter(t=>t.type==='code' && /^(?:md|markdown)$/i.test(t.lang?.trim()))
  const outside=tokens.filter(t=>t.type!=='code').map(t=>t.raw).join('\n')
  const named=outside.match(/\x60([^\x60\r\n]+\.md)\x60/i)?.[1]
  if(!force && !intent && !offered && !(named && blocks.length===1 && /保存为|另存为|下载|附件|save as/i.test(outside)))return
  let body=answer
  if(blocks.length===1){
    const raw=blocks[0].raw
    const open=/^ {0,3}(\x60{3,}|~{3,})[^\n]*\n/.exec(raw)
    const close=/\n {0,3}(\x60{3,}|~{3,})[ \t]*\n*$/.exec(raw)
    if(!open || !close || !close[1].startsWith(open[1]))return notice('Markdown 代码块没有完整结束，请让原会话补全后重试。')
    body=raw.slice(open[0].length,close.index+1)
  }else if(!blocks.length && cwd && (intent||offered) && !/^#\s+\S/m.test(answer)){
    const links=[]
    marked.walkTokens(tokens,t=>{
      if(t.type==='link' && /\.md(?:#.*)?$/i.test(t.href) && !/^https?:/i.test(t.href)){
        if(/下载|领取|download/i.test(t.text))links.unshift(t.href.split('#')[0])
        else if(intent)links.push(t.href.split('#')[0])
      }
    })
    const path=links[0] || (intent && named)
    if(path){
      const file=markdownFile(path,cwd)
      return file?packet(file):notice('无法读取该 MD 文件。请确认它在当前工作区内、格式为 UTF-8，或让原会话输出完整 Markdown 源稿。')
    }
  }
  if(!body.trim())return notice('没有可导出的正文。')
  if(!force && body===answer && !/^#\s+\S/m.test(body) && (!intent || body.length<160))return
  const fileName=named || body.match(/^#\s+(.+)$/m)?.[1] || 'Codex'
  if(Buffer.byteLength(body)>getMaxUploadSize(MediaFileType.FILE))return notice('文档超过 QQ 文件大小上限，请分卷后重试。')
  return packet({type:MediaFileType.FILE,bytes:Buffer.from(body),fileName})
}

export function turnDocument(turn,cwd,force=false,answer=turn.items.findLast(i=>i.type==='agentMessage' && i.phase!=='commentary')?.text){
  const question=turn.items.findLast(i=>i.type==='userMessage')?.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n')
  return markdownPacket({answer,question,cwd,force})
}

import {lexer} from 'marked'

const LIMIT=4500
const notice='\n\n（内容较长，剩余部分请分段询问。）'

// Media is extracted from the original message. Desktop links cannot open on QQ.
export function prepare(text){
  return String(text).replace(/\r\n?/g,'\n')
    .replace(/<\/?qqbot-[^>\r\n]*>/gi,s=>s.replace('<','&lt;').replace('>','&gt;'))
    .replace(/!?\[([^\]\n]*)\]\(<?(?:file:\/\/\/|\/?[a-z]:[\\/]|\/mnt\/data\/|sandbox:\/)[^)\n]*\)/gi,(_,name)=>name||'附件')
}

function render(tokens){
  return tokens.map(t=>{
    switch(t.type){
      case 'space': return t.raw
      case 'br': return '\n'
      case 'hr': return '────────\n'
      case 'code': return t.text+'\n'
      case 'codespan': return t.text
      case 'heading': return '【'+render(t.tokens)+'】\n'
      case 'paragraph': return render(t.tokens)+'\n'
      case 'blockquote': return render(t.tokens).trimEnd().split('\n').map(s=>'│ '+s).join('\n')+'\n'
      case 'link':
      case 'image': {
        const label=t.tokens?render(t.tokens):t.text
        return /^https?:\/\//i.test(t.href) && label!==t.href?label+' ('+t.href+')':label
      }
      case 'list': return t.items.map((item,i)=>
        (t.ordered?(Number(t.start)+i)+'. ':'• ')+render(item.tokens).trimEnd()
      ).join('\n')+'\n'
      case 'table': {
        const labels=t.header.map(c=>render(c.tokens))
        return t.rows.map(row=>row.map((cell,i)=>labels[i]+'：'+render(cell.tokens)).join(' · ')).join('\n')+'\n'
      }
      default: return t.tokens?render(t.tokens):(t.text??t.raw)
    }
  }).join('')
}

export function plainText(text){
  return render(lexer(text)).replace(/\n{3,}/g,'\n\n').trimEnd() || text
}

function splitLines(text,size){
  const result=[]
  while(text.length>size){
    let end=text.lastIndexOf('\n',size-1)+1
    if(!end){
      end=size
      if(/[\uD800-\uDBFF]/.test(text[end-1]))end--
    }
    result.push(text.slice(0,end))
    text=text.slice(end)
  }
  if(text)result.push(text)
  return result
}

function splitBlock(block,size){
  if(block.type==='code'){
    let length=3
    for(const run of block.text.matchAll(/\x60{3,}/g))length=Math.max(length,run[0].length+1)
    const fence='\x60'.repeat(length)
    const open=fence+(block.lang||'')+'\n',close='\n'+fence
    const available=size-open.length-close.length
    if(available>32)return splitLines(block.text,available).map(s=>open+s.replace(/\n$/,'')+close)
  }
  if(block.type==='table'){
    const [head,rule,...rows]=block.raw.trimEnd().split('\n')
    const header=head+'\n'+rule+'\n'
    if(rows.length && rows.every(row=>header.length+row.length+1<=size)){
      return splitLines(rows.join('\n'),size-header.length).map(s=>header+s)
    }
    return splitLines(render([block]),size)
  }
  return splitLines(block.raw,size)
}

export function chunks(text,limit=5,size=LIMIT){
  const body=prepare(text)
  if(!body.trim())return []
  if(body.length<=size)return [body]
  const budget=size-notice.length
  const out=[]
  let current=''
  function flush(){
    if(current.trim())out.push(current.replace(/^\n+|\n+$/g,''))
    current=''
  }
  for(const block of lexer(body)){
    if(current.length+block.raw.length>budget)flush()
    if(block.raw.length>budget){
      for(const piece of splitBlock(block,budget)){
        if(piece.trim())out.push(piece.replace(/^\n+|\n+$/g,''))
        if(out.length>limit)break
      }
    }else current+=block.raw
    if(out.length>limit)break
  }
  flush()
  if(out.length>limit){
    out.length=limit
    out[limit-1]+=notice
  }
  return out
}

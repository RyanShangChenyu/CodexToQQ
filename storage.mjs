import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = join(process.env.LOCALAPPDATA,'CodexToQQ')
const path = join(dir,'state.dpapi')
function transform(input, action) {
  return execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;"+
    '$a=[Convert]::FromBase64String([Console]::In.ReadToEnd());'+
    '$b=[Security.Cryptography.ProtectedData]::'+action+'($a,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);'+
    '[Console]::Out.Write([Convert]::ToBase64String($b))'],
    {windowsHide:true,input:input.toString('base64'),encoding:'utf8',timeout:10000})
}
export function seal(data) {
  return transform(Buffer.from(JSON.stringify(data)),'Protect')
}
export function unseal(str) {
  return JSON.parse(Buffer.from(transform(Buffer.from(str,'base64'),'Unprotect'),'base64').toString())
}
export function load() {
  return existsSync(path) ? unseal(readFileSync(path,'ascii')) : {}
}
export function save(state) {
  mkdirSync(dir,{recursive:true})
  writeFileSync(path+'.tmp',seal(state),'ascii')
  renameSync(path+'.tmp',path)
}

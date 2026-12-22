$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$base = 'http://127.0.0.1:17890/'
function Test-QQBridge {
    try {
        $info = Invoke-RestMethod -Uri ($base+'state') -Headers @{'X-Local'='1'} -TimeoutSec 2
        return $info.name -eq 'CodexToQQ'
    } catch { return $false }
}
if (!(Test-QQBridge)) {
    $node = (Get-Command node.exe).Source
    $proc = Start-Process -FilePath $node -ArgumentList 'bridge.mjs' -WindowStyle Hidden -WorkingDirectory $PSScriptRoot -PassThru -RedirectStandardError "$PSScriptRoot\startup.log"
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 400
        if (Test-QQBridge) { break }
        if ($proc.HasExited) { break }
    }
}
if (!(Test-QQBridge)) { throw 'Bridge unavailable. Check startup.log and TCP port 17890.' }
Start-Process -FilePath $base

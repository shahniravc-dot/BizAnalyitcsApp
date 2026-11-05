$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$dockerRoot = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop'
if (-not (Test-Path -LiteralPath $dockerRoot)) { $dockerRoot = 'C:\Program Files\Docker\Docker' }
$env:PATH = (Join-Path $dockerRoot 'resources\bin') + ';' + $env:PATH
$dockerDesktop = Join-Path $dockerRoot 'Docker Desktop.exe'
if (-not (Test-Path -LiteralPath $dockerDesktop)) { throw 'Install Docker Desktop first.' }
Start-Process -FilePath $dockerDesktop -WindowStyle Hidden
$ready = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Seconds 2
}
if (-not $ready) { throw 'Docker is not ready. Open Docker Desktop and resolve its startup message, then try again.' }
foreach ($task in @('setup', 'infra:up', 'db:migrate', 'db:seed')) {
    npm.cmd run $task
    if ($LASTEXITCODE -ne 0) { throw "Local setup failed: $task" }
}
if (-not (Test-Path 'dist/apps/api/src/index.js') -or -not (Test-Path 'apps/web/.next/BUILD_ID')) {
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'Application build failed.' }
}
$logDirectory = Join-Path $projectRoot '.local\logs'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
$node = (Get-Command node.exe).Source
$components = @(
    @{ Name = 'api'; Port = 4000; Arguments = @('--env-file=.env', 'dist/apps/api/src/index.js') },
    @{ Name = 'web'; Port = 3000; Arguments = @('node_modules/next/dist/bin/next', 'start', 'apps/web', '--hostname', '127.0.0.1', '--port', '3000') }
)
foreach ($component in $components) {
    if (Get-NetTCPConnection -State Listen -LocalPort $component.Port -ErrorAction SilentlyContinue) {
        Write-Output "$($component.Name) port already in use; keeping its existing process."
        continue
    }
    Start-Process -FilePath $node -ArgumentList $component.Arguments -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDirectory "$($component.Name).log") -RedirectStandardError (Join-Path $logDirectory "$($component.Name).error.log")
}
Write-Output 'Portal starting at http://localhost:3000. Logs are in .local/logs.'
Write-Output 'For connector development and the health worker, use npm run dev instead.'

# Disposable hosted Windows runners only. Do not install over a developer's desktop.
param([switch]$Candidate, [switch]$Upgrade)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows) { throw 'Requires a disposable GitHub-hosted Windows runner' }
if ($Upgrade -and !$Candidate) { throw 'Upgrade requires the candidate build' }
$publicVersion = '1.0.0-rc.4'
$publicHash = '84ba99442309146778c5c2e98eb9642bcd93af8a0bf73ae0dcdee679d6a69cda'
$previousVersion = '1.0.0-rc.3'
$previousHash = '6fb79345411bd3bbc054d35c27e82291e7bb6f26d54d46adb0b8697a68065c64'
$root = Join-Path $env:RUNNER_TEMP ("Windows Beta Check " + [Guid]::NewGuid().ToString("N"))
New-Item -Type Directory $root | Out-Null
$setup = Join-Path $root 'Setup.exe'
$install = Join-Path $root 'Installed App'
$profilePath = Join-Path $root 'New profile'
$project = Join-Path $root 'Demo project'
New-Item -Type Directory $project | Out-Null
if ($Candidate) {
  $version = (Get-Content ./desktop/package.json -Raw | ConvertFrom-Json).version
  $source = "./temp/windows-$version/AI-Orchestrator-Setup-$version.exe"
  $manifest = Get-Content "./temp/windows-$version/latest.yml" -Raw
  $digest = [Convert]::ToBase64String([Convert]::FromHexString((Get-FileHash -Algorithm SHA512 -LiteralPath $source).Hash))
  if (!$manifest.Contains("sha512: $digest")) { throw 'Candidate digest mismatch' }
  Copy-Item -LiteralPath $source -Destination $setup
  Write-Host 'PASS local candidate matches the update manifest'
} else {
  $version = $publicVersion
  $expected = $publicHash
  $index = Invoke-WebRequest 'https://tanzamul-azad.github.io/OrchestratorCLI/' -TimeoutSec 30
  $link = @($index.Links.href | Where-Object { $_ -like '*.exe' })
  if ($link.Count -ne 1 -or $link[0] -cne "https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/download/v$version/AI-Orchestrator-Setup-$version.exe") { throw 'Unexpected public installer link' }
  curl.exe -fsSL --retry 2 --max-time 150 -o $setup $link[0]
  if ($LASTEXITCODE -or (Get-FileHash $setup).Hash -ne $expected -or $index.Content -notmatch $expected) { throw 'Unverified download' }
  Write-Host 'PASS public download and pinned checksum'
}
function Read-Registration {
  Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'AI Orchestrator Beta'
}
if ((Read-Registration) -or (Test-Path $profilePath)) { throw 'Expected no previous installation' }
$env:ORCHESTRATOR_QA_USER_DATA_DIR = $profilePath
$env:ORCHESTRATOR_QA_SESSION_KEY = [Guid]::NewGuid().ToString('N')
$auth = @{'X-Orchestrator-Session'=$env:ORCHESTRATOR_QA_SESSION_KEY}
$exe = Join-Path $install 'AI Orchestrator Beta.exe'
function Install-Beta([string]$File, [string]$ExpectedVersion) {
  $installer = Start-Process $File -WindowStyle Hidden -ArgumentList @('/S','/currentuser',"/D=$install") -Wait -PassThru
  if ($installer.ExitCode -or !(Test-Path $exe) -or (Read-Registration).DisplayVersion -ne $ExpectedVersion) {
    throw "Installation failed for $ExpectedVersion"
  }
}
if ($Upgrade) {
  $previous = Join-Path $root 'Previous.exe'
  $url = "https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/download/v$previousVersion/AI-Orchestrator-Setup-$previousVersion.exe"
  curl.exe -fsSL --retry 2 --max-time 150 -o $previous $url
  if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $previous).Hash -ne $previousHash) { throw 'Unverified previous installer' }
  Install-Beta $previous $previousVersion
} else {
  Install-Beta $setup $version
}
Write-Host 'PASS per-user setup in a path with spaces'
$resources = Join-Path $install 'resources'
$updates = Get-Content -LiteralPath (Join-Path $resources 'app-update.yml') -Raw
if ($updates -cnotmatch '(?m)^owner: Tanzamul-Azad\r?$' -or $updates -cnotmatch '(?m)^repo: OrchestratorCLI\r?$') {
  throw 'Unexpected updater destination'
}
$client = (Get-ChildItem -LiteralPath (Join-Path $resources 'frontend\dist\assets') -Filter '*.js' -File |
  ForEach-Object { [IO.File]::ReadAllText($_.FullName) }) -join [Environment]::NewLine
$projectUrl = 'https://github.com/Tanzamul-Azad/OrchestratorCLI'
foreach ($target in @($projectUrl, "$projectUrl/releases", "$projectUrl/issues/new", "$projectUrl#credits", "$projectUrl/blob/main/CHANGELOG.md", 'https://getorchestrator.tech/')) {
  if (!$client.Contains('"' + $target + '"')) { throw "Missing installed link $target" }
}
if ($client -match 'github\.com/(?:MdAhbab/OrchestratorCLI|Tanzamul-Azad/Orchestrator(?!CLI))|tanzamul-azad\.github\.io/Orchestrator') {
  throw 'Old repository link in installed app'
}
Write-Host 'PASS installed app links and updater target the standalone repository'
$log = Join-Path $profilePath 'logs\main.log'
function Start-Beta {
  $before = if (Test-Path $log) { @(Get-Content $log).Count } else { 0 }
  # Hide the hosted runner's development toolchain from this process only.
  $original = $env:Path
  try {
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
    $script:app = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru
  } finally {
    $env:Path = $original
  }
  for ($i=0; $i -lt 90; $i++) {
    Start-Sleep 1
    if (Test-Path $log) {
      $lines = (Get-Content $log | Select-Object -Skip $before) -join ' '
      if ($lines -match '\[ui\] (http://127.0.0.1:\d+)') {
        $script:url = $Matches[1]
        if ((Invoke-RestMethod -Headers $auth -Uri "$url/api/health").status -ne 'healthy') { throw 'Unhealthy backend' }
        if ((Invoke-WebRequest $url).Content -notmatch 'id="root"') { throw 'Missing UI' }
        return
      }
    }
    if ($app.HasExited) { throw "App exited $($app.ExitCode)" }
  }
  throw 'App startup timed out'
}
function Stop-Beta {
  if ($app -and !$app.HasExited) { taskkill.exe /PID $app.Id /T /F | Out-Null; $app.WaitForExit(10000) | Out-Null }
}
function Post-Json($route, $payload) {
  Invoke-RestMethod -Headers $auth -Uri "$url/api/$route" -Method Post -ContentType 'application/json' -Body (ConvertTo-Json -Depth 5 -InputObject $payload) -TimeoutSec 45
}
try {
  Start-Beta
  $denied = Invoke-WebRequest "$url/api/installer/status" -SkipHttpErrorCheck
  if ($denied.StatusCode -ne 403) { throw 'Unverified API request accepted' }
  Write-Host 'PASS desktop API requires session key'
  $node = (Invoke-RestMethod -Headers $auth -Uri "$url/api/installer/status").node
  if ($node.installed) { throw "Expected no Node on initial PATH" }
  Write-Host "Node installed=$($node.installed) version=$($node.version)"
  $status = Invoke-RestMethod -Headers $auth -Uri "$url/api/onboarding/cli-auth-status"
  foreach ($cli in $status.clis) { Write-Host "$($cli.id) installed=$($cli.installed) signedIn=$($cli.logged_in)" }
  if ($status.ready_count -ne 0) { throw 'Unexpected signed-in CLI' }
  Write-Host 'PASS first launch, backend and no inherited sign-ins'
  try { Post-Json 'onboarding/complete' @{workspace=@{path="$root\missing"}}; throw 'Accepted missing project' }
  catch { if ($_.Exception.Response.StatusCode.value__ -ne 400) { throw } }
  $workspace = Post-Json 'onboarding/complete' @{workspace=@{path=$project};selected=@()}
  if (!$workspace.workspace_id -or $workspace.enabled_providers -contains 'codex') { throw 'Invalid onboarding result' }
  $chat = Post-Json 'sessions' @{workspace_id=$workspace.workspace_id; user_id=1; title='First run'}
  if (!$chat.id) { throw 'No session' }
  $teamRoute = "workspace/projects/$($workspace.workspace_id)/team"
  $teamConfig = @{budget=42000; inline_small_files=$true; isolated=$true; share_new_sources=$true; instructions='Use the local checks'; decisions='Keep the form accessible'; routes=@{debugging=@{agent='codex'; effort='low'}}}
  $saved = Invoke-RestMethod -Headers $auth -Uri "$url/api/$teamRoute" -Method Put -ContentType 'application/json' -Body (ConvertTo-Json -Depth 5 -InputObject $teamConfig)
  if ($saved.budget -ne 42000) { throw 'Project budget missing' }
  Write-Host 'PASS invalid folder rejected, setup without accounts and new chat'
  Stop-Beta
  if ($Upgrade) {
    Install-Beta $setup $version
    $installedArchive = Join-Path $resources 'app.asar'
    $candidateArchive = "./temp/windows-$version/win-unpacked/resources/app.asar"
    if ((Get-FileHash -LiteralPath $installedArchive).Hash -ne (Get-FileHash -LiteralPath $candidateArchive).Hash) {
      throw 'The upgrade did not install the candidate archive'
    }
    Write-Host "PASS installation upgraded from $previousVersion to $version"
  }
  Start-Beta
  $restored = Invoke-RestMethod -Headers $auth -Uri "$url/api/sessions/$($chat.id)"
  if ($restored.title -ne 'First run') { throw 'Session missing after restart' }
  Write-Host 'PASS session survived restart'
  $againTeam = Invoke-RestMethod -Headers $auth -Uri "$url/api/$teamRoute"
  $againInstructions = Invoke-RestMethod -Headers $auth -Uri "$url/api/workspace/projects/$($workspace.workspace_id)/instructions"
  if ($againTeam.inline_small_files -ne $true -or $againTeam.isolated -ne $true -or $againTeam.share_new_sources -ne $true -or $againTeam.budget -ne 42000 -or $againTeam.routes.debugging.agent -ne 'codex' -or $againTeam.routes.debugging.effort -ne 'low' -or $againTeam.decisions -ne $teamConfig.decisions -or $againInstructions.text -ne $teamConfig.instructions) { throw 'Project team missing after restart' }
  Write-Host 'PASS roles, effort, instructions, decisions, small file preference and budget survived restart'
  # The clean-install job covers CLI installation. Avoid downloading it twice.
  if ($Upgrade) { return }
  $result = Invoke-WebRequest -Headers $auth -Uri "$url/api/installer/install/codex-cli" -Method Post -TimeoutSec 180
  foreach ($line in ($result.Content -split "\n")) {
    if ($line.StartsWith("data: ")) {
      $event = ConvertFrom-Json $line.Substring(6)
      Write-Host "$($event.slug) $($event.status) $($event.progress_pct)"
    }
  }
  if ($result.Content -match '"status": "error"' -or $result.Content -notmatch 'stream_end') { throw 'In-app CLI installer failed' }
  $provider = (Invoke-RestMethod -Headers $auth -Uri "$url/api/onboarding/cli-auth-status?provider=codex").clis[0]
  Write-Host "Codex installed=$($provider.installed) signedIn=$($provider.logged_in) version=$($provider.version)"
  $bin = Join-Path $env:USERPROFILE '.ai-clis\node_modules\.bin\codex.cmd'
  if (!(Test-Path $bin)) { throw 'Codex launcher missing' }
  $runtime = (Invoke-RestMethod -Headers $auth -Uri "$url/api/installer/status").node
  if (!$runtime.meets_requirement) { throw 'Node unavailable after setup' }
  Write-Host "PASS private Node.js $($runtime.version) with no global install"
  Stop-Beta
  Start-Beta
  $again = (Invoke-RestMethod -Headers $auth -Uri "$url/api/onboarding/cli-auth-status?provider=codex").clis[0]
  if (!$again.installed -or $again.logged_in -or !$again.version) { throw 'CLI detection failed after app restart' }
  Write-Host 'PASS CLI and runtime survived restart'
  if (!$provider.installed -or $provider.logged_in -or !$provider.version) { throw 'CLI installed or login status incorrect' }
  Write-Host 'PASS Codex installed via app, sign-in still required'
} finally {
  Stop-Beta
  $uninstall = Join-Path $install 'Uninstall AI Orchestrator Beta.exe'
  $result = Start-Process $uninstall -WindowStyle Hidden -ArgumentList @('/S','/currentuser') -Wait -PassThru
  for ($i=0; $i -lt 45 -and (Test-Path $exe); $i++) { Start-Sleep 1 }
  if ($result.ExitCode -or (Test-Path $exe) -or (Read-Registration)) { throw 'Uninstall incomplete' }
  Write-Host 'PASS uninstall and registration cleanup'
}

<#
.SYNOPSIS
Prepares a Windows machine to run virtual-web-user with the real mouse and keyboard.

.DESCRIPTION
Without -Apply or -Undo it changes nothing: it shows the state of each part, what it would change, and how to undo it.
It does not need administrator rights, except for the optional firewall rule and the power settings if the machine requires them.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File windows-setup.ps1 -Config C:\agents\serve.json

.EXAMPLE
powershell -ExecutionPolicy Bypass -File windows-setup.ps1 -Config C:\agents\serve.json -Apply "Koffi,Task"

.EXAMPLE
powershell -ExecutionPolicy Bypass -File windows-setup.ps1 -Config C:\agents\serve.json -Admit 100.101.102.103 -Apply Firewall
#>
# Without positions, a name that is separated by a space is an error, and not the value of another parameter.
[CmdletBinding(DefaultParameterSetName = 'Show', PositionalBinding = $false)]
param(
  # The configuration file of the service.
  [Parameter(Mandatory)] [string] $Config,
  # The program. By default, the one next to this script or in the dist folder of the repository.
  [string] $Program,
  # The addresses that the firewall rule admits, separated by commas, each one alone or with a prefix length. By default, all those of Tailscale.
  [string[]] $Admit = ('100.64.0.0/10', 'fd7a:115c:a1e0::/48'),
  # The parts to change, separated by commas: Koffi, Task, Power, Firewall. There is no "all": each one is a decision.
  [Parameter(ParameterSetName = 'Apply', Mandatory)] [string[]] $Apply,
  # The parts to restore to how they were before -Apply. What -Apply did not change stays as it is.
  [Parameter(ParameterSetName = 'Undo', Mandatory)] [string[]] $Undo
)

$ErrorActionPreference = 'Stop'
$KoffiVersion = '3.5.1'
$TaskName = 'virtual-web-user'
$RuleName = 'virtual-web-user'

# With -File, Windows PowerShell delivers a list as a single text.
function Split-List([string[]] $Lists) { @($Lists | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique) }

$Admit = Split-List $Admit
if (-not $Admit) { throw '-Admit has no address. Nothing was changed.' }
foreach ($range in $Admit) {
  $address, $prefix, $rest = $range -split '/'
  $ip = $null
  # Windows would also accept a word such as Any, and take a lone number as an address.
  $isAddress = $address -match '^(\d+\.\d+\.\d+\.\d+|[0-9a-f:.]*:[0-9a-f:.]*)$' -and [Net.IPAddress]::TryParse($address, [ref]$ip)
  $longest = if ($address -match ':') { 128 } else { 32 }
  $isPrefix = $null -eq $prefix -or ($prefix -match '^\d{1,3}$' -and [int]$prefix -ge 1 -and [int]$prefix -le $longest)
  if (-not $isAddress -or -not $isPrefix -or $null -ne $rest) { throw "-Admit does not accept `"$range`": use an address, such as 100.101.102.103, or one with a prefix length, such as 100.64.0.0/10. Nothing was changed." }
}

if (-not $Program) {
  $Program = @("$PSScriptRoot\virtual-web-user.cjs", "$PSScriptRoot\..\dist\virtual-web-user.cjs") | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $Program) { throw 'virtual-web-user.cjs was not found. Indicate its path with -Program.' }
}
$Program = (Resolve-Path $Program).Path
$Config = (Resolve-Path $Config).Path
$Folder = Split-Path $Program
# What -Apply found, so that -Undo can restore it.
$SavedPath = Join-Path $Folder 'windows-setup.saved.json'
$Saved = if (Test-Path $SavedPath) { Get-Content $SavedPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
function Test-Saved([string] $Name) { [bool]$Saved.PSObject.Properties[$Name] }
function Save-Before([string] $Name, $Value) {
  if (Test-Saved $Name) { return }
  $Saved | Add-Member $Name $Value
  $Saved | ConvertTo-Json | Set-Content $SavedPath -Encoding UTF8
}
function Remove-Saved([string] $Name) {
  $Saved.PSObject.Properties.Remove($Name)
  if (@($Saved.PSObject.Properties).Count) { $Saved | ConvertTo-Json | Set-Content $SavedPath -Encoding UTF8 } elseif (Test-Path $SavedPath) { Remove-Item $SavedPath }
}

$node = Get-Command node -ErrorAction SilentlyContinue
$nodeVersion = if ($node) { [version]((& $node.Source --version) -replace '^v') }
$listen = (Get-Content $Config -Raw | ConvertFrom-Json).listen
$port = if ($listen.port) { $listen.port } else { 4720 }
$isLocal = -not $listen.host -or $listen.host -in '127.0.0.1', '::1', 'localhost'

function Get-KoffiVersion {
  $manifest = Join-Path $Folder 'node_modules\koffi\package.json'
  if (Test-Path $manifest) { (Get-Content $manifest -Raw | ConvertFrom-Json).version }
}
function Get-Task { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
# Windows shows the addresses of a rule in another form, so its description keeps them as they were given.
$RuleDescription = "TCP port $port, only from $($Admit -join ', ')"
function Get-Rule { Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue }
# Minutes with mains power, where 0 is never.
function Get-PowerMinutes([string] $Group, [string] $Setting) {
  $lines = powercfg /query SCHEME_CURRENT $Group $Setting | Select-String '0x[0-9a-f]{8}\s*$'
  # The last two lines are the values with mains power and with battery, in any language of Windows.
  [int]([Convert]::ToInt64($lines[-2].Matches[0].Value.Trim(), 16) / 60)
}

$parts = [ordered]@{
  Koffi = @{
    Why   = 'The library with which the service calls Windows. It is native, so it cannot be part of the single file.'
    Now   = { $v = Get-KoffiVersion; if ($v) { "koffi $v" } else { 'not installed' } }
    Is    = { (Get-KoffiVersion) -eq $KoffiVersion }
    Apply = "npm install --prefix `"$Folder`" --ignore-scripts koffi@$KoffiVersion"
    Undo  = "npm uninstall --prefix `"$Folder`" koffi, or the installation of the version that was there (npm leaves its package.json, package-lock.json, and node_modules, without koffi)"
    Old   = { [string](Get-KoffiVersion) }
    Do    = { & npm.cmd install --prefix $Folder --ignore-scripts --no-audit --no-fund "koffi@$KoffiVersion"; if ($LASTEXITCODE) { throw 'npm failed' } }
    Back  = {
      param($old)
      if ($old) { & npm.cmd install --prefix $Folder --ignore-scripts --no-audit --no-fund "koffi@$old" } else { & npm.cmd uninstall --prefix $Folder --no-audit --no-fund koffi }
      if ($LASTEXITCODE) { throw 'npm failed' }
    }
  }
  Task = @{
    Why   = "Starts the service when $env:USERNAME signs in, in their desktop, where the mouse and the keyboard are. A Windows service cannot reach them. It has no administrator rights, and it does not start before someone signs in."
    Now   = { $t = Get-Task; if ($t) { "the task `"$TaskName`" exists ($($t.State))" } else { 'no task' } }
    Is    = { [bool](Get-Task) }
    Apply = "a scheduled task `"$TaskName`", at sign-in of $env:USERNAME, that runs: node `"$Program`" serve --config `"$Config`""
    Undo  = "Unregister-ScheduledTask -TaskName $TaskName (the service that is running ends with the session, or when its process is ended)"
    Old   = { 'none' }
    Do    = {
      # conhost without a window, so that no console stays on the desktop.
      $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$($node.Source)`" `"$Program`" serve --config `"$Config`"" -WorkingDirectory $Folder
      # Over SSH, USERDOMAIN can be the name of the workgroup, which has no accounts.
      $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
      # The usual priority of tasks is below the normal one. On a busy machine the watch of the user might then not start.
      $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Priority 4 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
      Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
    }
    Back  = { if (Get-Task) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false } }
  }
  Power = @{
    Why   = 'While the machine sleeps nothing runs. The screen may turn off, but the session must not be locked, because a locked session accepts no input.'
    Now   = { "sleep after $(Get-PowerMinutes SUB_SLEEP STANDBYIDLE) minutes with mains power (0 is never)" }
    Is    = { (Get-PowerMinutes SUB_SLEEP STANDBYIDLE) -eq 0 }
    Apply = 'powercfg /change standby-timeout-ac 0'
    Undo  = 'powercfg /change standby-timeout-ac <the previous minutes, which are saved>'
    Old   = { Get-PowerMinutes SUB_SLEEP STANDBYIDLE }
    Do    = { powercfg /change standby-timeout-ac 0; if ($LASTEXITCODE) { throw 'powercfg failed' } }
    Back  = { param($old) powercfg /change standby-timeout-ac $old; if ($LASTEXITCODE) { throw 'powercfg failed' } }
  }
  Firewall = @{
    Why   = "Only if other machines use the service: it lets $($Admit -join ', ') reach port $port. This rule admits no other address; -Admit changes them. It needs administrator rights."
    Now   = { $r = Get-Rule; if ($r) { "the rule exists: $($r.Description)" } else { 'no rule' } }
    # Listening only on this machine needs no rule.
    Is    = { $isLocal -or (Get-Rule).Description -eq $RuleDescription }
    Apply = "in the place of any rule with this name, New-NetFirewallRule -DisplayName `"$RuleName`" -Description `"$RuleDescription`" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -RemoteAddress $($Admit -join ', ') -Program `"$($node.Source)`""
    Undo  = "Remove-NetFirewallRule -DisplayName `"$RuleName`""
    Old   = { 'none' }
    Do    = {
      if (Get-Rule) { Remove-NetFirewallRule -DisplayName $RuleName }
      New-NetFirewallRule -DisplayName $RuleName -Description $RuleDescription -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -RemoteAddress $Admit -Program $node.Source | Out-Null
    }
    Back  = { if (Get-Rule) { Remove-NetFirewallRule -DisplayName $RuleName } }
  }
}

function Show-Checks {
  Write-Output "Program:  $Program"
  Write-Output "Config:   $Config"
  Write-Output "Node.js:  $(if ($nodeVersion) { $nodeVersion } else { 'not found' })$(if (-not $nodeVersion -or $nodeVersion -lt [version]'24.19') { ' (24.19 or later is required; this script does not install it)' })"
  $chrome = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | ForEach-Object { "$_\Google\Chrome\Application\chrome.exe" } | Where-Object { Test-Path $_ } | Select-Object -First 1
  Write-Output "Chrome:   $(if ($chrome) { (Get-Item $chrome).VersionInfo.ProductVersion } else { 'not found in the usual folders (this script does not install it)' })"
  $session = (Get-Process -Id $PID).SessionId
  if ($session -eq 0) { Write-Output 'Session:  this is session 0, without a desktop. The task applies to the user who runs this script.' }
}

function Show-Parts {
  foreach ($name in $parts.Keys) {
    $part = $parts[$name]
    Write-Output ''
    Write-Output "$name  $(if (& $part.Is) { '[nothing to change]' } else { '[would change]' })"
    Write-Output "  Why:   $($part.Why)"
    Write-Output "  Now:   $(& $part.Now)"
    Write-Output "  Apply: $($part.Apply)"
    Write-Output "  Undo:  $($part.Undo)"
  }
}

function Get-Names([string[]] $Lists) {
  $names = @(Split-List $Lists)
  $unknown = @($names | Where-Object { $_ -notin $parts.Keys })
  if ($unknown -or -not $names) { throw "unknown part: $($unknown -join ', '). The parts are $($parts.Keys -join ', '), separated by commas. Nothing was changed." }
  $names
}

# One part that fails does not prevent the others.
$failed = @()
function Invoke-Part([string] $Name, [scriptblock] $Work) {
  try { & $Work } catch {
    Write-Output "${Name}: FAILED: $_"
    $script:failed += $Name
  }
}

switch ($PSCmdlet.ParameterSetName) {
  'Show' {
    Show-Checks
    Show-Parts
    Write-Output ''
    Write-Output 'Nothing was changed. To change something, run it again with -Apply and the names of the parts.'
  }
  'Apply' {
    $names = Get-Names $Apply
    if (-not $nodeVersion -or $nodeVersion -lt [version]'24.19') { throw 'Node.js 24.19 or later is required' }
    foreach ($name in $names) {
      $part = $parts[$name]
      Invoke-Part $name {
        if (& $part.Is) { Write-Output "${name}: nothing to change"; return }
        # Before the change, so that one that stops halfway can be undone too.
        Save-Before $name (& $part.Old)
        & $part.Do
        Write-Output "${name}: done. To undo it: -Undo $name"
      }
    }
  }
  'Undo' {
    foreach ($name in (Get-Names $Undo)) {
      Invoke-Part $name {
        if (-not (Test-Saved $name)) { Write-Output "${name}: this script did not change it"; return }
        & $parts[$name].Back $Saved.$name
        Remove-Saved $name
        Write-Output "${name}: undone"
      }
    }
  }
}
if ($failed) { exit 1 }

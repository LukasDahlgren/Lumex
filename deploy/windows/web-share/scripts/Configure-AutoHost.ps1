#Requires -Version 5.1
<#
.SYNOPSIS
    Configures (or disables) unattended Windows boot hosting for Lumex Web Share:
      1. Sets LumexWebShareCaddy and LumexWebShareGateway services to Automatic startup.
      2. Registers an AtLogOn Scheduled Task for the desktop owner that immediately locks the
         workstation (optional, enabled by default) and starts Lumex.exe --browser-share --show-window
         (or headless in the tray with -ShowWindow $false) with Browser access enabled.
      3. Reports current service startup types, Scheduled Task state, Windows sleep timeouts,
         and AutoAdminLogon status.

.DESCRIPTION
    This is an explicit opt-in for using a Windows PC as a power-button-only Lumex host.
    To boot straight to the locked desktop without typing your password, also configure
    Microsoft Sysinternals Autologon (which stores the credential encrypted as an LSA secret).

    Safety invariants:
      - Never reads, writes, or prompts for your Windows password or Lumex secrets.
      - Keeps Caddy and Gateway isolated under their restricted NT SERVICE\* accounts.
      - Locks the desktop on logon by default before starting Lumex.exe --browser-share.
      - Uses ExecutionTimeLimit = 0 so Windows Task Scheduler never kills Lumex after 72 hours.
      - Reversible at any time with `-Action Disable`.

.EXAMPLE
    .\Configure-AutoHost.ps1 -Action Status
    .\Configure-AutoHost.ps1 -Action Enable -WhatIf
    .\Configure-AutoHost.ps1 -Action Enable
    .\Configure-AutoHost.ps1 -Action Disable
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Enable', 'Disable', 'Status')]
    [string]$Action,

    [Parameter()]
    [string]$LumexExePath,

    [Parameter()]
    [string]$DesktopOwnerAccount = "$env:COMPUTERNAME\$env:USERNAME",

    [Parameter()]
    [bool]$LockOnLogon = $true,

    [Parameter()]
    [bool]$ShowWindow = $true,

    [Parameter()]
    [ValidateRange(0, 60)]
    [int]$LockDelaySeconds = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

Assert-LumexWindows
$layout = Get-LumexServiceLayout
$caddyServiceName = [string]$layout.services.caddy.name
$gatewayServiceName = [string]$layout.services.gateway.name
$taskName = 'Lumex Web Share Auto-Host'

function Resolve-LumexExePath {
    param([string]$Candidate)
    if (-not [string]::IsNullOrWhiteSpace($Candidate)) {
        if (-not (Test-Path -LiteralPath $Candidate)) {
            throw "Lumex.exe not found at '$Candidate'."
        }
        return (Resolve-Path -LiteralPath $Candidate).Path
    }
    $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
    $programFiles = if ($env:ProgramFiles) { $env:ProgramFiles } else { 'C:\Program Files' }
    $candidates = @(
        (Join-Path $localAppData 'Programs\Lumex\Lumex.exe'),
        (Join-Path $localAppData 'Programs\lumex\Lumex.exe'),
        (Join-Path $programFiles 'Lumex\Lumex.exe')
    )
    foreach ($path in $candidates) {
        if (Test-Path -LiteralPath $path) {
            return (Resolve-Path -LiteralPath $path).Path
        }
    }
    return $null
}

function Invoke-ScConfigStart {
    param(
        [Parameter(Mandatory)][string]$ServiceName,
        [Parameter(Mandatory)][ValidateSet('auto', 'demand')][string]$StartMode
    )
    $proc = Start-Process -FilePath 'sc.exe' -ArgumentList "config `"$ServiceName`" start= $StartMode" -NoNewWindow -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
        throw "sc.exe config $ServiceName start= $StartMode failed (exit $($proc.ExitCode))."
    }
}

function Get-PowerSettingSeconds {
    param(
        [Parameter(Mandatory)][string]$SubGroup,
        [Parameter(Mandatory)][string]$Setting
    )
    try {
        $raw = & powercfg.exe /q SCHEME_CURRENT $SubGroup $Setting 2>$null
        $acLine = $raw | Where-Object { $_ -match 'Current AC Power Setting Index:\s*0x([0-9a-fA-F]+)' } | Select-Object -First 1
        if ($acLine -and $acLine -match '0x([0-9a-fA-F]+)') {
            return [Convert]::ToInt32($Matches[1], 16)
        }
    } catch {
        # Best-effort status check
    }
    return $null
}

function Get-AutoLogonEnabled {
    try {
        $winlogon = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction Stop
        return ($winlogon.AutoAdminLogon -eq '1')
    } catch {
        return $false
    }
}

if ($Action -eq 'Status') {
    $services = @($caddyServiceName, $gatewayServiceName) | ForEach-Object {
        $svc = Get-Service -Name $_ -ErrorAction SilentlyContinue
        [PSCustomObject]@{
            Name      = $_
            Installed = [bool]$svc
            Status    = if ($svc) { [string]$svc.Status } else { 'NotInstalled' }
            StartType = if ($svc) { [string]$svc.StartType } else { 'N/A' }
        }
    }

    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $sleepSec = Get-PowerSettingSeconds -SubGroup 'SUB_SLEEP' -Setting 'STANDBYIDLE'
    $hibernateSec = Get-PowerSettingSeconds -SubGroup 'SUB_SLEEP' -Setting 'HIBERNATEIDLE'
    $resolvedExe = $null
    try { $resolvedExe = Resolve-LumexExePath -Candidate $LumexExePath } catch { $resolvedExe = $null }

    Write-Output '--- Services ---'
    $services | Format-Table -AutoSize | Out-String | Write-Output

    Write-Output '--- Scheduled Task ---'
    if ($task) {
        $actionSummary = ($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)".Trim() }) -join ' ; '
        $delaySummary = ($task.Triggers | ForEach-Object { if ($_.Delay) { [string]$_.Delay } else { 'None' } }) -join ', '
        [PSCustomObject]@{
            TaskName = $task.TaskName
            State    = [string]$task.State
            User     = [string]$task.Principal.UserId
            Delay    = $delaySummary
            Actions  = $actionSummary
        } | Format-List | Out-String | Write-Output
    } else {
        Write-Output "Task '$taskName' is not installed."
    }

    Write-Output '--- Host Environment ---'
    [PSCustomObject]@{
        LumexExe         = if ($resolvedExe) { $resolvedExe } else { 'Not found' }
        AutoAdminLogon   = Get-AutoLogonEnabled
        AcSleepAfterSec  = if ($null -ne $sleepSec) { if ($sleepSec -eq 0) { 'Never (0)' } else { $sleepSec } } else { 'Unknown' }
        AcHibernateSec   = if ($null -ne $hibernateSec) { if ($hibernateSec -eq 0) { 'Never (0)' } else { $hibernateSec } } else { 'Unknown' }
    } | Format-List | Out-String | Write-Output
    return
}

Assert-LumexAdministrator

switch ($Action) {
    'Enable' {
        $resolvedExe = Resolve-LumexExePath -Candidate $LumexExePath
        if (-not $resolvedExe) {
            throw 'Could not locate installed Lumex.exe. Install Lumex first or pass -LumexExePath.'
        }

        foreach ($svcName in @($caddyServiceName, $gatewayServiceName)) {
            $svc = Get-Service -Name $svcName -ErrorAction SilentlyContinue
            if (-not $svc) {
                throw "Service '$svcName' is not installed. Run Install-Services.ps1 first."
            }
            if ($PSCmdlet.ShouldProcess($svcName, 'Set Windows service StartupType to Automatic')) {
                Invoke-ScConfigStart -ServiceName $svcName -StartMode 'auto'
                if ($svc.Status -ne 'Running') {
                    Start-Service -Name $svcName
                }
            }
        }

        $lumexArgs = if ($ShowWindow) { '--browser-share --show-window' } else { '--browser-share' }
        $actions = New-Object System.Collections.Generic.List[object]
        if ($LockOnLogon) {
            $rundll = Join-Path $env:SystemRoot 'System32\rundll32.exe'
            $actions.Add((New-ScheduledTaskAction -Execute $rundll -Argument 'user32.dll,LockWorkStation'))
        }
        $actions.Add((New-ScheduledTaskAction -Execute $resolvedExe -Argument $lumexArgs))

        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $DesktopOwnerAccount
        if ($LockOnLogon -and $LockDelaySeconds -gt 0) {
            # Wait briefly for Explorer/desktop switch to finish; LockWorkStation() is a silent no-op if called too early.
            $trigger.Delay = "PT${LockDelaySeconds}S"
        }
        $principal = New-ScheduledTaskPrincipal -UserId $DesktopOwnerAccount -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -ExecutionTimeLimit ([TimeSpan]::Zero) `
            -MultipleInstances IgnoreNew `
            -StartWhenAvailable

        $windowDesc = if ($ShowWindow) { 'opens Lumex with Browser access enabled' } else { 'starts Lumex silently in the tray with Browser access enabled' }
        $desc = if ($LockOnLogon) {
            "Locks the desktop on logon and $windowDesc."
        } else {
            "On logon, $windowDesc."
        }

        if ($PSCmdlet.ShouldProcess($taskName, "Register AtLogOn task for $DesktopOwnerAccount ($resolvedExe $lumexArgs)")) {
            Register-ScheduledTask `
                -TaskName $taskName `
                -Action $actions.ToArray() `
                -Trigger $trigger `
                -Principal $principal `
                -Settings $settings `
                -Description $desc `
                -Force | Out-Null
        }

        Write-Output "Enabled Lumex Web Share auto-host."
        Write-Output "  Services: $caddyServiceName, $gatewayServiceName -> Automatic"
        Write-Output "  Task:     $taskName (User: $DesktopOwnerAccount, LockOnLogon: $LockOnLogon, ShowWindow: $ShowWindow, Delay: $(if ($LockOnLogon -and $LockDelaySeconds -gt 0) { "${LockDelaySeconds}s" } else { 'none' }))"
        Write-Output "  Binary:   $resolvedExe $lumexArgs"
        if (-not (Get-AutoLogonEnabled)) {
            Write-Output ''
            Write-Output 'Next step for power-button-only boot (no manual login):'
            Write-Output '  Run Microsoft Sysinternals Autologon (Autologon64.exe) once to store your'
            Write-Output '  Windows sign-in encrypted in LSA secrets. The logon task above will lock'
            Write-Output '  the screen immediately after sign-in.'
        }
    }

    'Disable' {
        foreach ($svcName in @($caddyServiceName, $gatewayServiceName)) {
            $svc = Get-Service -Name $svcName -ErrorAction SilentlyContinue
            if ($svc -and $PSCmdlet.ShouldProcess($svcName, 'Restore Windows service StartupType to Manual')) {
                Invoke-ScConfigStart -ServiceName $svcName -StartMode 'demand'
            }
        }

        $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($existingTask -and $PSCmdlet.ShouldProcess($taskName, 'Remove Scheduled Task')) {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        }

        Write-Output "Disabled Lumex Web Share auto-host (services restored to Manual; logon task removed)."
        if (Get-AutoLogonEnabled) {
            Write-Output "Note: Windows AutoAdminLogon is still enabled. Disable it in Sysinternals Autologon if no longer needed."
        }
    }
}

<#
  Registers the "Claude Lab night mode" task for the current user (no admin needed): runs night-mode.ps1
  daily at the start and end of the night (22:00 and 07:00), at sign-in, and when the machine wakes. Remove with:
    Unregister-ScheduledTask -TaskName 'Claude Lab night mode' -Confirm:$false
#>
$script = Join-Path $PSScriptRoot 'night-mode.ps1'
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
  -Argument "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`""
$triggers = @(
  New-ScheduledTaskTrigger -Daily -At '22:00'
  New-ScheduledTaskTrigger -Daily -At '07:00'
  New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
)
# On wake (Power-Troubleshooter event 1), in case the machine was off at 22:00 or 07:00.
$cls = Get-CimClass -Namespace Root/Microsoft/Windows/TaskScheduler -ClassName MSFT_TaskEventTrigger
$wake = New-CimInstance -CimClass $cls -ClientOnly
$wake.Enabled = $true
$wake.Subscription = '<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name=''Microsoft-Windows-Power-Troubleshooter''] and EventID=1]]</Select></Query></QueryList>'
$triggers += $wake
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'Claude Lab night mode' -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Force | Out-Null
& $script
Write-Host "Installed. Screen timeout now: $((powercfg /q SCHEME_CURRENT SUB_VIDEO VIDEOIDLE | Select-String 'Current AC') -replace '.*: ','')"

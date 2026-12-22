<#
  Night mode for the Windows host, by time of day (default 22:00-07:00):
    night: screen off after 15 minutes, CPU turbo boost off, passive cooling (slow the CPU before spinning fans up)
    day:   screen never turns off, turbo "Aggressive", active cooling on AC (the Balanced plan's values on this MSI)
  Work keeps running at night, just slower (about half speed under full load) and quieter.
  Sleep and hibernate stay off all day. Run by the "Claude Lab night mode" scheduled task (install-night-mode.ps1)
  at the start and end of the night, at sign-in and on wake, so it always matches the current time.
#>
param([int]$NightStart = 22, [int]$NightEnd = 7, [int]$NightMinutes = 15)
$h = (Get-Date).Hour
$night = if ($NightStart -gt $NightEnd) { $h -ge $NightStart -or $h -lt $NightEnd } else { $h -ge $NightStart -and $h -lt $NightEnd }

function Set-Power($sub, $setting, [int]$ac, [int]$dc) {
  powercfg /setacvalueindex SCHEME_CURRENT $sub $setting $ac
  powercfg /setdcvalueindex SCHEME_CURRENT $sub $setting $dc
}
if ($night) {
  Set-Power SUB_VIDEO VIDEOIDLE ($NightMinutes * 60) ($NightMinutes * 60)
  Set-Power SUB_PROCESSOR PERFBOOSTMODE 0 0     # turbo disabled
  Set-Power SUB_PROCESSOR SYSCOOLPOL 0 0        # passive
} else {
  Set-Power SUB_VIDEO VIDEOIDLE 0 0             # never
  Set-Power SUB_PROCESSOR PERFBOOSTMODE 2 2     # aggressive (default)
  Set-Power SUB_PROCESSOR SYSCOOLPOL 1 0        # active on AC, passive on battery (default)
}
powercfg /setactive SCHEME_CURRENT

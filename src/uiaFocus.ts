// Fast Windows UI Automation focus path for native chat tabs.
// `orca computer get-app-state` builds a full accessibility snapshot that takes 4-20s on this machine,
// far too slow for a click on 「去查看」. This module talks to UI Automation directly through a short
// PowerShell script: scanning Orca's tree takes ~0.3s and invoking a tab/sidebar row switches the
// session in ~2-4s (two invokes when the window is unfocused/locked). Only used on Windows; other
// platforms fall through to the existing `orca computer` snapshot/click path.
import { execFile } from 'node:child_process'

export interface UiaFocusResult {
  ok: boolean
  via?: 'tab' | 'sidebar'
  alreadyActive?: boolean
  error?: string
  elapsedMs?: number
}

export type UiaFocusRunner = (title: string, timeoutMs: number) => Promise<UiaFocusResult>

/**
 * The script reads its inputs from env vars (ORCA_RB_FOCUS_TITLE / ORCA_RB_FOCUS_TIMEOUT_MS) so the
 * only argument is the ASCII base64 of the script itself. It prints one compact JSON line:
 * { ok, via, alreadyActive, error, elapsedMs }.
 */
export const WINDOWS_UIA_FOCUS_SCRIPT = String.raw`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class OrcaReviewFocus {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
"@
$sw = [Diagnostics.Stopwatch]::StartNew()
$title = ($env:ORCA_RB_FOCUS_TITLE -replace '\s+', ' ').Trim()
$timeoutMs = 8500
if ($env:ORCA_RB_FOCUS_TIMEOUT_MS) { $timeoutMs = [Math]::Max(1200, [int]$env:ORCA_RB_FOCUS_TIMEOUT_MS) }
$result = [ordered]@{ ok = $false; via = $null; alreadyActive = $false; error = $null; elapsedMs = 0 }
function Emit($r) {
  $r.elapsedMs = $sw.ElapsedMilliseconds
  $r | ConvertTo-Json -Compress
  exit 0
}
if ([string]::IsNullOrWhiteSpace($title)) { $result.error = 'missing_title'; Emit $result }
$titleComma = $title + ','
$titleMid = $title + ' ' + [char]0x00B7 + ' '
function Norm([string]$s) { return ($s -replace '\s+', ' ').Trim() }
function Test-TabTitle([string]$name) {
  if (-not $name) { return $false }
  $n = Norm $name
  return $n.StartsWith($titleComma) -or $n -eq $title
}
function Test-SideTitle([string]$name) {
  if (-not $name) { return $false }
  return $name.StartsWith($titleMid) -or (Norm $name) -eq $title
}
$proc = $null
foreach ($p in @(Get-Process -Name Orca -ErrorAction SilentlyContinue)) {
  if ($p.MainWindowHandle -eq 0) { continue }
  if ($null -eq $proc -or $p.MainWindowTitle -eq 'Orca') { $proc = $p }
  if ($p.MainWindowTitle -eq 'Orca') { break }
}
if ($null -eq $proc) { $result.error = 'orca_window_not_found'; Emit $result }
$h = [IntPtr]$proc.MainWindowHandle
if ([OrcaReviewFocus]::IsIconic($h)) {
  [void][OrcaReviewFocus]::ShowWindow($h, 9)
  Start-Sleep -Milliseconds 180
}
$win = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$activeRe = [regex]'(^|\s)bg-pill-active-bg(\s|$)'
function Find-State {
  $state = @{ tab = $null; sides = @(); activeMatch = $false; activeTitle = $null }
  try {
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  } catch { return $state }
  for ($i = 0; $i -lt $all.Count; $i++) {
    try {
      $e = $all.Item($i)
      $c = $e.Current.ClassName
      if (-not $c) { continue }
      $n = $e.Current.Name
      if ($c.Contains('w-full group relative flex items-center h-pill')) {
        if ($activeRe.IsMatch($c)) {
          $state.activeTitle = $n
          if (Test-TabTitle $n) { $state.activeMatch = $true }
        }
        if ($null -eq $state.tab -and (Test-TabTitle $n)) { $state.tab = $e }
      } elseif ($c.Contains('bot-chat')) {
        if (Test-SideTitle $n) { $state.sides += $e }
      }
    } catch {}
  }
  return $state
}
function Invoke-El($el) {
  if ($null -eq $el) { return $false }
  try {
    $pat = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
      $pat.Invoke()
      return $true
    }
  } catch {}
  return $false
}
function Wait-Match([int]$ms) {
  $until = $sw.ElapsedMilliseconds + [Math]::Max(100, $ms)
  while ($sw.ElapsedMilliseconds -lt $until) {
    Start-Sleep -Milliseconds 100
    $s = Find-State
    if ($s.activeMatch) { return $true }
  }
  return $false
}
# The workspace.open before this call can take a moment to render its tabs; poll briefly for them.
$state = Find-State
while (-not ($state.tab -or $state.sides.Count -gt 0 -or $state.activeMatch) -and $sw.ElapsedMilliseconds -lt 1100) {
  Start-Sleep -Milliseconds 120
  $state = Find-State
}
if ($state.activeMatch) {
  $result.ok = $true; $result.via = 'tab'; $result.alreadyActive = $true
  Emit $result
}
# Tab buttons switch the real session tab. Invoke blocks ~2s while the renderer handles the
# click; when the window is unfocused/locked the first invoke may only activate the renderer and
# a later invoke switches the tab (right as the Invoke call returns). Retry up to 3 times while
# enough budget remains for a full ~2.2s invoke + emit; check active state right after each invoke.
$minInvokeMs = 2500
$tried = @()
$tabRounds = 0
while ($tabRounds -lt 3 -and $sw.ElapsedMilliseconds -lt ($timeoutMs - $minInvokeMs)) {
  $fresh = Find-State
  if ($null -eq $fresh.tab) { break }
  $tabRounds++
  if (-not (Invoke-El $fresh.tab)) { break }
  $tried += 'tab'
  if ((Find-State).activeMatch) {
    $result.ok = $true; $result.via = 'tab'
    Emit $result
  }
  if (Wait-Match 140) {
    $result.ok = $true; $result.via = 'tab'
    Emit $result
  }
}
# A sidebar row is used only when its visible label names exactly one chat (「主聊天」 rows repeat per bot).
if ($state.sides.Count -eq 1 -and $sw.ElapsedMilliseconds -lt ($timeoutMs - $minInvokeMs)) {
  $freshSide = Find-State
  if ($freshSide.sides.Count -eq 1 -and (Invoke-El $freshSide.sides[0])) {
    $tried += 'sidebar'
    if ((Find-State).activeMatch -or (Wait-Match 140)) {
      $result.ok = $true; $result.via = 'sidebar'
      Emit $result
    }
  }
}
$final = Find-State
if ($tried.Count -eq 0 -and $state.sides.Count -ne 1) { $result.error = 'chat_element_not_found' }
else { $result.error = 'invoked_but_not_active:' + ($tried -join '+') }
if ($final.activeTitle) {
  $result.error = $result.error + ':active=' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($final.activeTitle))
}
Emit $result
`

/** UTF-16LE base64 without depending on Node's Buffer type (keeps the plugin's minimal `node.d.ts` enough). */
export function utf16leBase64(text: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    bytes.push(code & 0xff, (code >> 8) & 0xff)
  }
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += alphabet[b0 >> 2]
    out += alphabet[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? alphabet[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? alphabet[b2 & 63] : '='
  }
  return out
}

/** Runs the direct UIA tab activation script on Windows. Never rejects; fails within `timeoutMs`. */
export function runWindowsUiaFocus(title: string, timeoutMs: number): Promise<UiaFocusResult> {
  const clean = title.trim()
  if (!clean) return Promise.resolve({ ok: false, error: 'missing_title' })
  const totalMs = Math.max(600, Math.floor(timeoutMs))
  const innerMs = Math.max(450, totalMs - 700)
  const encoded = utf16leBase64(WINDOWS_UIA_FOCUS_SCRIPT)
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: UiaFocusResult): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        {
          timeout: totalMs,
          maxBuffer: 2 * 1024 * 1024,
          env: {
            ...process.env,
            ORCA_RB_FOCUS_TITLE: clean,
            ORCA_RB_FOCUS_TIMEOUT_MS: String(innerMs)
          }
        },
        (err, stdout) => {
          const lines = (stdout || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i]
            if (!line.startsWith('{') || !line.endsWith('}')) continue
            try {
              const parsed = JSON.parse(line) as UiaFocusResult
              if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
                finish(parsed)
                return
              }
            } catch {
              // keep scanning older lines
            }
          }
          if (err) {
            const e = err as Error & { killed?: boolean; signal?: string | null; code?: string | number | null }
            const timedOut =
              e.killed === true ||
              e.signal === 'SIGTERM' ||
              e.code === 'ETIMEDOUT' ||
              /timed?\s*out/i.test(e.message || '')
            finish({
              ok: false,
              ...(timedOut ? { elapsedMs: totalMs } : {}),
              error: timedOut ? `uia_timeout:${totalMs}ms` : 'uia_failed'
            })
            return
          }
          finish({ ok: false, error: 'uia_no_result' })
        }
      )
    } catch {
      finish({ ok: false, error: 'uia_spawn_failed' })
    }
  })
}

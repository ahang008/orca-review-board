// Fast Windows UI Automation focus path for native chat tabs.
// `orca computer get-app-state` builds a full accessibility snapshot that can take 4-20s,
// far too slow for a click on 「去查看」. This module talks to Windows UI Automation directly
// through a short PowerShell script stored in a temporary `.ps1` file: it only loads the
// built-in `UIAutomationClient` / `UIAutomationTypes` assemblies (no runtime C# compilation,
// no base64 command payload and no Orca-internal CSS class selectors):
//  - elements are matched by accessible ControlType (`Button`) and Name strings;
//  - the window is restored through UIA's own `WindowPattern` when minimized.
// If anything fails or times out, the caller (`orcaCli.ts`) falls back to the public
// `orca computer get-app-state` / `orca computer click` path, and finally returns a
// graceful `{ ok: false }` result that never breaks the rest of the board.
import { execFile } from 'node:child_process'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export interface UiaFocusResult {
  ok: boolean
  via?: 'tab' | 'sidebar'
  alreadyActive?: boolean
  error?: string
  elapsedMs?: number
}

export type UiaFocusRunner = (title: string, timeoutMs: number) => Promise<UiaFocusResult>

/**
 * PowerShell script run with `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <tmp.ps1>`.
 * Inputs come from env vars (`ORCA_RB_FOCUS_TITLE` / `ORCA_RB_FOCUS_TIMEOUT_MS`) so the title is
 * never interpolated into the script text. It prints one compact JSON line:
 * { ok, via, alreadyActive, error, elapsedMs }.
 */
export const WINDOWS_UIA_FOCUS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$sw = [Diagnostics.Stopwatch]::StartNew()
$title = ($env:ORCA_RB_FOCUS_TITLE -replace '\s+', ' ').Trim()
$timeoutMs = 8500
if ($env:ORCA_RB_FOCUS_TIMEOUT_MS) { $timeoutMs = [Math]::Max(600, [int]$env:ORCA_RB_FOCUS_TIMEOUT_MS) }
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
function Test-TabName([string]$name) {
  if (-not $name) { return $false }
  $n = Norm $name
  if ($n -eq $title) { return $true }
  if ($n.StartsWith($titleComma)) { return $true }
  $stripped = $n -replace '\s+(关闭选项卡|Close tab)$', ''
  if ($stripped -ne $n) {
    return ($stripped -eq $title -or $stripped.StartsWith($titleComma))
  }
  return $false
}
function Test-SideName([string]$name) {
  if (-not $name) { return $false }
  $n = Norm $name
  if ($n -eq $title) { return $true }
  return $n.StartsWith($titleMid)
}
$proc = $null
foreach ($p in @(Get-Process -Name Orca -ErrorAction SilentlyContinue)) {
  if ($p.MainWindowHandle -eq 0) { continue }
  if ($null -eq $proc -or $p.MainWindowTitle -eq 'Orca') { $proc = $p }
  if ($p.MainWindowTitle -eq 'Orca') { break }
}
if ($null -eq $proc) { $result.error = 'orca_window_not_found'; Emit $result }
$win = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$proc.MainWindowHandle)
# Restore a minimized window through UI Automation's WindowPattern (no native calls, no compiled code).
try {
  $wp = $null
  if ($win.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) {
    if ($wp.Current.WindowVisualState -eq [System.Windows.Automation.WindowVisualState]::Minimized) {
      $wp.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Normal)
      Start-Sleep -Milliseconds 180
    }
  }
} catch {}
function Find-State {
  $state = @{ tab = $null; tabs = @(); sides = @() }
  try {
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  } catch { return $state }
  for ($i = 0; $i -lt $all.Count; $i++) {
    try {
      $e = $all.Item($i)
      $c = $e.Current
      if ($c.ControlType.ProgrammaticName -ne 'ControlType.Button') { continue }
      $n = $c.Name
      if (-not $n) { continue }
      if (Test-TabName $n) {
        $state.tabs += $e
        if ($null -eq $state.tab) { $state.tab = $e }
      } elseif (Test-SideName $n) {
        $state.sides += $e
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
# The workspace.open before this call can take a moment to render its tabs; poll briefly for them.
$state = Find-State
while (-not ($state.tab -or $state.sides.Count -gt 0) -and $sw.ElapsedMilliseconds -lt 1100) {
  Start-Sleep -Milliseconds 120
  $state = Find-State
}
# Tab buttons switch the real session tab. Invoke blocks ~2s while the renderer handles the
# click; when the window is unfocused/locked the first invoke may only activate the renderer and
# a later invoke switches the tab (right as the Invoke call returns). Retry up to 3 times while
# enough budget remains for a full ~2.2s invoke + emit.
$minInvokeMs = 2500
$tried = @()
$tabRounds = 0
while ($tabRounds -lt 3 -and $sw.ElapsedMilliseconds -lt ($timeoutMs - $minInvokeMs)) {
  $fresh = Find-State
  if ($null -eq $fresh.tab) { break }
  $tabRounds++
  if (-not (Invoke-El $fresh.tab)) { break }
  $tried += 'tab'
  $result.ok = $true; $result.via = 'tab'
  Emit $result
}
# A sidebar row is used only when its visible label names exactly one chat (「主聊天」 rows repeat per bot).
if ($state.sides.Count -eq 1 -and $sw.ElapsedMilliseconds -lt ($timeoutMs - $minInvokeMs)) {
  $freshSide = Find-State
  if ($freshSide.sides.Count -eq 1 -and (Invoke-El $freshSide.sides[0])) {
    $tried += 'sidebar'
    $result.ok = $true; $result.via = 'sidebar'
    Emit $result
  }
}
if ($tried.Count -eq 0 -and $state.sides.Count -ne 1) { $result.error = 'chat_element_not_found' }
else { $result.error = 'invoked_but_not_active:' + ($tried -join '+') }
Emit $result
`

let scriptFilePath: string | null = null

/** Writes the script once per process to a temp file and returns its path. */
export function uiaFocusScriptPath(): string {
  if (scriptFilePath) return scriptFilePath
  const file = path.join(tmpdir(), `orca-review-board-uia-${process.pid}.ps1`)
  // UTF-8 BOM so Windows PowerShell 5.1 reads the Chinese UI labels in the script correctly.
  writeFileSync(file, `\uFEFF${WINDOWS_UIA_FOCUS_SCRIPT}`, 'utf8')
  scriptFilePath = file
  return file
}

/** Removes the temp script file (best-effort; called on worker deactivation). */
export function cleanupUiaFocusScript(): void {
  if (!scriptFilePath) return
  try {
    unlinkSync(scriptFilePath)
  } catch {
    // ignore
  }
  scriptFilePath = null
}

/** Runs the direct UIA tab activation script on Windows. Never rejects; fails within `timeoutMs`. */
export function runWindowsUiaFocus(title: string, timeoutMs: number): Promise<UiaFocusResult> {
  const clean = title.trim()
  if (!clean) return Promise.resolve({ ok: false, error: 'missing_title' })
  const totalMs = Math.max(600, Math.floor(timeoutMs))
  const innerMs = Math.max(450, totalMs - 700)
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: UiaFocusResult): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const scriptPath = uiaFocusScriptPath()
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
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

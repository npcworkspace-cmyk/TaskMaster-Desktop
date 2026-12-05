'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MIN_WIDTH = 720;
const MIN_HEIGHT = 520;
const WIN_HELPER_TIMEOUT_MS = 1800;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeWorkArea(workArea) {
  if (!workArea || ![workArea.width, workArea.height].every(Number.isFinite) || workArea.width <= 0 || workArea.height <= 0) {
    return { x: 0, y: 0, width: 1440, height: 900 };
  }
  const rawX = Number.isFinite(workArea.x) ? workArea.x : workArea.left;
  const rawY = Number.isFinite(workArea.y) ? workArea.y : workArea.top;
  return {
    x: Number.isFinite(rawX) ? Math.round(rawX) : 0,
    y: Number.isFinite(rawY) ? Math.round(rawY) : 0,
    width: Math.round(workArea.width),
    height: Math.round(workArea.height),
  };
}

// Compute compact Chrome window bounds proportional to the manager window and current display workArea.
function computeProportionalBounds(managerBounds, rawWorkArea, { ratio = 0.92, offsetIndex = 0 } = {}) {
  const area = normalizeWorkArea(rawWorkArea);
  const safeRatio = Number.isFinite(ratio) ? clamp(ratio, 0.45, 1) : 0.92;
  const maxWidth = Math.max(MIN_WIDTH, area.width - 40);
  const maxHeight = Math.max(MIN_HEIGHT, area.height - 40);

  let width;
  let height;
  if (managerBounds && Number.isFinite(managerBounds.width) && Number.isFinite(managerBounds.height) &&
      managerBounds.width >= 400 && managerBounds.height >= 360) {
    width = clamp(Math.round(managerBounds.width * safeRatio), Math.min(MIN_WIDTH, maxWidth), maxWidth);
    height = clamp(Math.round(managerBounds.height * safeRatio), Math.min(MIN_HEIGHT, maxHeight), maxHeight);
  } else {
    width = clamp(Math.round(area.width * 0.68), Math.min(MIN_WIDTH, maxWidth), maxWidth);
    height = clamp(Math.round(area.height * 0.76), Math.min(MIN_HEIGHT, maxHeight), maxHeight);
  }

  const cascade = (offsetIndex % 6) * 26;
  const baseX = managerBounds && Number.isFinite(managerBounds.x)
    ? Math.round(managerBounds.x + (managerBounds.width - width) / 2)
    : area.x + Math.round((area.width - width) / 2);
  const baseY = managerBounds && Number.isFinite(managerBounds.y)
    ? Math.round(managerBounds.y + (managerBounds.height - height) / 2)
    : area.y + Math.round((area.height - height) / 2);

  const x = clamp(baseX + cascade, area.x, area.x + Math.max(0, area.width - width));
  const y = clamp(baseY + cascade, area.y, area.y + Math.max(0, area.height - height));
  return { left: x, top: y, width, height };
}

// Supports negative secondary-monitor coordinates and mixed DPI (DIP coordinates for Browser.setWindowBounds).
function computeTileLayout(count, rawWorkArea, { gap = 8 } = {}) {
  const total = Number.isSafeInteger(count) && count > 0 ? count : 0;
  if (!total) return [];
  const area = normalizeWorkArea(rawWorkArea);
  const cols = total === 1 ? 1 : total <= 2 ? 2 : total <= 4 ? 2 : total <= 6 ? 3 : Math.ceil(Math.sqrt(total));
  const rows = Math.ceil(total / cols);
  const safeGap = clamp(Number.isFinite(gap) ? Math.round(gap) : 8, 0, 32);
  const tileWidth = Math.max(320, Math.floor((area.width - safeGap * (cols + 1)) / cols));
  const tileHeight = Math.max(260, Math.floor((area.height - safeGap * (rows + 1)) / rows));

  const rects = [];
  for (let index = 0; index < total; index++) {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const itemsInRow = row === rows - 1 ? total - row * cols : cols;
    const rowTileWidth = itemsInRow < cols && itemsInRow > 0
      ? Math.max(320, Math.floor((area.width - safeGap * (itemsInRow + 1)) / itemsInRow))
      : tileWidth;
    rects.push({
      left: area.x + safeGap + col * (rowTileWidth + safeGap),
      top: area.y + safeGap + row * (tileHeight + safeGap),
      width: rowTileWidth,
      height: tileHeight,
    });
  }
  return rects;
}

function dipToPhysicalRect(rect, scaleFactor = 1) {
  const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    left: Math.round((rect.left ?? rect.x ?? 0) * scale),
    top: Math.round((rect.top ?? rect.y ?? 0) * scale),
    width: Math.max(1, Math.round(rect.width * scale)),
    height: Math.max(1, Math.round(rect.height * scale)),
  };
}

// Best-effort non-blocking Windows Z-Order helper so new Chrome windows open cleanly behind the active window without stealing focus.
const WIN32_TYPE_DEF = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TmWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
"@
`;

async function captureForegroundWindow({ platform = process.platform } = {}) {
  if (platform !== 'win32') return null;
  try {
    const script = `${WIN32_TYPE_DEF}\n[TmWin32]::GetForegroundWindow().ToInt64()`;
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: WIN_HELPER_TIMEOUT_MS,
      windowsHide: true,
    });
    const parsed = Number.parseInt(String(stdout || '').trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function placeProcessBehindWindow(pid, prevForegroundHwnd, { platform = process.platform } = {}) {
  if (platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(prevForegroundHwnd) || prevForegroundHwnd <= 0) {
    return false;
  }
  try {
    // SWP_NOMOVE (0x0002) | SWP_NOSIZE (0x0001) | SWP_NOACTIVATE (0x0010) | SWP_SHOWWINDOW (0x0040) = 0x0053
    const script = `${WIN32_TYPE_DEF}
$targetPid = [uint32]${pid}
$prev = [IntPtr]::new(${prevForegroundHwnd})
$moved = $false
[TmWin32]::EnumWindows({
  param($h, $l)
  $p = [uint32]0
  [void][TmWin32]::GetWindowThreadProcessId($h, [ref]$p)
  if ($p -eq $targetPid -and [TmWin32]::IsWindowVisible($h) -and $h -ne $prev) {
    [void][TmWin32]::SetWindowPos($h, $prev, 0, 0, 0, 0, 0x0053)
    $script:moved = $true
  }
  return $true
}, [IntPtr]::Zero) | Out-Null
if ($moved) { [void][TmWin32]::SetForegroundWindow($prev) }
if ($moved) { '1' } else { '0' }`;
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: WIN_HELPER_TIMEOUT_MS,
      windowsHide: true,
    });
    return String(stdout || '').trim() === '1';
  } catch {
    return false;
  }
}

module.exports = {
  captureForegroundWindow,
  computeProportionalBounds,
  computeTileLayout,
  dipToPhysicalRect,
  normalizeWorkArea,
  placeProcessBehindWindow,
};

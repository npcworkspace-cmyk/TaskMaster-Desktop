'use strict';

let electronMod = null;
try { electronMod = require('electron'); } catch {}
const path = require('node:path');

function clampToWorkArea(x, y, width, height, workArea) {
  if (!workArea || typeof workArea.x !== 'number' || typeof workArea.y !== 'number') {
    return { x: Math.round(x), y: Math.round(y), width, height };
  }
  const minX = workArea.x;
  const minY = workArea.y;
  const maxX = workArea.x + Math.max(0, (workArea.width || width) - width);
  const maxY = workArea.y + Math.max(0, (workArea.height || height) - height);
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, x))),
    y: Math.round(Math.min(maxY, Math.max(minY, y))),
    width,
    height,
  };
}

function computeHudBounds(targetBounds, workArea, { width, height }) {
  const rawX = (targetBounds.left || 0) + (targetBounds.width || 800) - width - 18;
  const rawY = (targetBounds.top || 0) + (targetBounds.height || 600) - height - 22;
  return clampToWorkArea(rawX, rawY, width, height, workArea);
}

// Zero-DOM OS-level Floating Macro & Human-Lock HUD (#v1.1).
// Never injects any element into Chrome/BitBrowser page DOM (100% clean for anti-bot/Cloudflare/Ads).
class FloatingMacroHud {
  constructor({ getWindowEntry, getProfileName, getMacros, startRecording, stopRecording, replayMacro, toggleLock }) {
    this.getWindowEntry = getWindowEntry;
    this.getProfileName = getProfileName;
    this.getMacros = getMacros;
    this.startRecording = startRecording;
    this.stopRecording = stopRecording;
    this.replayMacro = replayMacro;
    this.toggleLock = toggleLock;

    this.win = null;
    this.targetWindowId = null;
    this.expanded = false;
    this.pollTimer = null;
    this.manualPosition = false;
    this.programmaticMoveUntil = 0;
    this.wired = false;
  }

  workAreaForRect(rect) {
    try {
      const screen = electronMod?.screen;
      if (!screen) return null;
      const display = rect
        ? screen.getDisplayMatching({
            x: Math.round(rect.x ?? rect.left ?? 0),
            y: Math.round(rect.y ?? rect.top ?? 0),
            width: Math.max(1, Math.round(rect.width || 100)),
            height: Math.max(1, Math.round(rect.height || 100)),
          })
        : screen.getPrimaryDisplay();
      return display?.workArea || null;
    } catch {
      return null;
    }
  }

  applyBoundsProgrammatically(bounds) {
    if (!this.win || this.win.isDestroyed()) return;
    this.programmaticMoveUntil = Date.now() + 250;
    this.win.setBounds(bounds, false);
  }

  wireIpc() {
    if (this.wired) return;
    const ipcMain = electronMod?.ipcMain;
    if (!ipcMain) return;
    this.wired = true;
    ipcMain.handle('taskmaster:hud-action', async (event, action, payload = {}) => {
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents ||
          event.senderFrame !== this.win.webContents.mainFrame) {
        return { error: 'unauthorized' };
      }
      try {
        if (action === 'getState') return this.buildState();
        if (action === 'closeHud') { this.close(); return { closed: true }; }
        if (action === 'startRecording') {
          const r = await this.startRecording(this.targetWindowId);
          this.pushState();
          return r;
        }
        if (action === 'stopRecording') {
          const r = await this.stopRecording(payload.name);
          this.pushState();
          return r;
        }
        if (action === 'replayMacro') {
          const r = await this.replayMacro(payload.id, this.targetWindowId);
          this.pushState();
          return r;
        }
        if (action === 'toggleLock') {
          const r = await this.toggleLock(this.targetWindowId);
          this.pushState();
          return r;
        }
        return { error: 'unknown_action' };
      } catch (error) {
        return { error: error?.message || String(error) };
      }
    });
    ipcMain.on('taskmaster:hud-expand', (event, expanded) => {
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents ||
          event.senderFrame !== this.win.webContents.mainFrame) return;
      this.setExpanded(Boolean(expanded));
    });
  }

  buildState() {
    const entry = this.targetWindowId ? this.getWindowEntry(this.targetWindowId) : null;
    const macroList = this.getMacros() || { macros: [], recordingWindowId: null, recordingStepsCount: 0 };
    const currentUrl = entry?.page?.getURL?.() || entry?.url || '';
    let currentHost = '';
    try { currentHost = new URL(currentUrl).host; } catch {}

    const matching = (macroList.macros || [])
      .filter(m => {
        if (!currentHost || !m.startUrl) return true;
        try { return new URL(m.startUrl).host === currentHost; } catch { return true; }
      })
      .slice(0, 6)
      .map(m => ({ id: m.id, name: m.name, stepsCount: m.steps?.length || 0 }));

    return {
      windowId: this.targetWindowId,
      profileName: entry ? this.getProfileName(entry.profileId) : '',
      recording: macroList.recordingWindowId === this.targetWindowId,
      steps: macroList.recordingWindowId === this.targetWindowId ? (macroList.recordingStepsCount || 0) : 0,
      humanLock: Boolean(entry?.humanLock),
      macros: matching,
    };
  }

  pushState() {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send('taskmaster:hud-state', this.buildState());
  }

  setExpanded(expanded) {
    this.expanded = expanded;
    if (!this.win || this.win.isDestroyed()) return;
    const b = this.win.getBounds();
    const w = expanded ? 276 : 168;
    const h = expanded ? 268 : 44;
    const nextX = b.x + b.width - w;
    const nextY = b.y + b.height - h;
    const workArea = this.workAreaForRect(b);
    this.applyBoundsProgrammatically(clampToWorkArea(nextX, nextY, w, h, workArea));
  }

  async syncPosition() {
    if (!this.win || this.win.isDestroyed()) return;
    // Always verify target browser window is still alive BEFORE manualPosition early return (prevents zombie HUD).
    const entry = this.targetWindowId ? this.getWindowEntry(this.targetWindowId) : null;
    if (!entry || entry.page?.isDestroyed?.()) {
      this.close();
      return;
    }
    if (this.manualPosition) return;
    try {
      const conn = entry.page?.conn;
      if (!conn || !conn.isOpen()) return;
      const winInfo = await conn.send('Browser.getWindowForTarget', { targetId: entry.page.targetId });
      if (!winInfo?.windowId) return;
      const { bounds } = await conn.send('Browser.getWindowBounds', { windowId: winInfo.windowId });
      if (!bounds || bounds.windowState === 'minimized') {
        if (this.win.isVisible()) this.win.hide();
        return;
      }
      if (!this.win.isVisible()) this.win.showInactive();
      const w = this.expanded ? 276 : 168;
      const h = this.expanded ? 268 : 44;
      const workArea = this.workAreaForRect(bounds);
      const next = computeHudBounds(bounds, workArea, { width: w, height: h });
      const cur = this.win.getBounds();
      if (Math.abs(cur.x - next.x) > 4 || Math.abs(cur.y - next.y) > 4) {
        this.applyBoundsProgrammatically(next);
      }
    } catch {}
  }

  async attach(windowId) {
    this.wireIpc();
    this.targetWindowId = windowId;
    this.manualPosition = false;
    this.expanded = false;

    if (!this.win || this.win.isDestroyed()) {
      const BrowserWindow = electronMod?.BrowserWindow;
      this.win = new BrowserWindow({
        width: 168,
        height: 44,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        hasShadow: false,
        show: false,
        webPreferences: {
          preload: path.join(__dirname, 'hud-preload.cjs'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      this.win.webContents.on('will-navigate', event => event.preventDefault());
      this.win.on('moved', () => {
        if (Date.now() < this.programmaticMoveUntil) return;
        if (this.win?.isFocused()) this.manualPosition = true;
      });
      this.win.on('closed', () => {
        this.stopPolling();
        this.win = null;
        this.targetWindowId = null;
      });
      await this.win.loadFile(path.join(__dirname, 'hud.html'));
    }

    await this.syncPosition();
    if (!this.win.isDestroyed() && !this.win.isVisible()) this.win.showInactive();
    this.pushState();
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      this.pushState();
      void this.syncPosition();
    }, 700);
    this.pollTimer.unref?.();
    return { attached: true, windowId };
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  close() {
    this.stopPolling();
    this.targetWindowId = null;
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = null;
  }
}

module.exports = { FloatingMacroHud, clampToWorkArea, computeHudBounds };

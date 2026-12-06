'use strict';

const { BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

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
    this.wired = false;
  }

  wireIpc() {
    if (this.wired) return;
    this.wired = true;
    ipcMain.handle('taskmaster:hud-action', async (event, action, payload = {}) => {
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) return { error: 'unauthorized' };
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
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) return;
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
    this.win.setBounds({ x: Math.max(0, nextX), y: Math.max(0, nextY), width: w, height: h }, false);
  }

  async syncPosition() {
    if (!this.win || this.win.isDestroyed() || this.manualPosition) return;
    const entry = this.targetWindowId ? this.getWindowEntry(this.targetWindowId) : null;
    if (!entry || entry.page?.isDestroyed?.()) {
      this.close();
      return;
    }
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
      const x = Math.max(0, Math.round((bounds.left || 0) + (bounds.width || 800) - w - 18));
      const y = Math.max(0, Math.round((bounds.top || 0) + (bounds.height || 600) - h - 22));
      const cur = this.win.getBounds();
      if (Math.abs(cur.x - x) > 4 || Math.abs(cur.y - y) > 4) {
        this.win.setBounds({ x, y, width: w, height: h }, false);
      }
    } catch {}
  }

  async attach(windowId) {
    this.wireIpc();
    this.targetWindowId = windowId;
    this.manualPosition = false;
    this.expanded = false;

    if (!this.win || this.win.isDestroyed()) {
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
      this.win.on('moved', () => {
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

module.exports = { FloatingMacroHud };

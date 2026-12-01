'use strict';

function flattenFrames(tree, sessionId, rootFrameId = tree.frame.id) {
  const frame = { ...tree.frame, sessionId, rootFrameId };
  return [frame, ...(tree.childFrames || []).flatMap(child => flattenFrames(child, sessionId, rootFrameId))];
}

class FrameSessions {
  constructor(debuggerApi, command, signals) {
    this.command = command;
    this.signals = signals;
    this.sessions = new Map();
    this.available = typeof debuggerApi.on === 'function';
    if (!this.available) return;
    debuggerApi.on('message', (_event, method, params, parentSessionId) => {
      if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe') {
        const { sessionId } = params;
        this.sessions.set(sessionId, { sessionId, parentSessionId: parentSessionId || undefined });
        void this.enable(sessionId);
        void this.signals.start(sessionId);
        this.signals.changed();
      } else if (method === 'Target.detachedFromTarget' && params?.sessionId) {
        this.remove(params.sessionId);
      }
    });
    debuggerApi.on('detach', () => {
      this.sessions.clear();
      this.started = undefined;
    });
  }

  async enable(sessionId) {
    try {
      await this.command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false,
        flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] }, sessionId);
    } catch {
      // Older CDP mocks and unsupported targets can still expose their main frame.
    }
  }

  remove(sessionId) {
    if (!this.sessions.delete(sessionId)) return;
    this.signals.stop(sessionId);
    for (const route of this.sessions.values()) {
      if (route.parentSessionId === sessionId) this.remove(route.sessionId);
    }
    this.signals.changed();
  }

  start() {
    return this.available ? this.started ||= this.enable() : Promise.resolve();
  }

  async read() {
    await this.start();
    const routes = [...this.sessions.values()];
    const [main, ...children] = await Promise.all([
      this.command('Page.getFrameTree'),
      ...routes.map(async (route) => {
        try {
          const { frameTree } = await this.command('Page.getFrameTree', {}, route.sessionId);
          if (!this.sessions.has(route.sessionId)) return [];
          route.rootFrameId = frameTree.frame.id;
          return flattenFrames(frameTree, route.sessionId);
        } catch {
          return [];
        }
      }),
    ]);
    return { frames: [...flattenFrames(main.frameTree), ...children.flat()],
      incomplete: children.some(frames => !frames.length) };
  }
}

module.exports = { FrameSessions, flattenFrames };

'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const DEFAULT_PRIMARY_EXIT_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
const DEFAULT_FALLBACK_EXIT_URL = 'https://api.ipify.org?format=json';
const UPSTREAM_TIMEOUT_MS = 12_000;
const EXIT_TIMEOUT_MS = 5_000;
const EXIT_MAX_BYTES = 4096;

function isLoopbackHost(host) {
  const bare = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return bare === 'localhost' || bare === '::1' || bare === '0.0.0.0' || /^127\./.test(bare);
}

function parseAuthority(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^(\[[0-9a-f:.]+\]|[^:\s/]+):(\d{1,5})$/i.exec(raw.trim());
  if (!match) return null;
  const host = match[1].replace(/^\[|\]$/g, '');
  const port = Number.parseInt(match[2], 10);
  if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function normalizeUpstream(config) {
  if (!config) return null;
  const scheme = String(config.scheme || config.protocol || '').toLowerCase();
  if (!['http', 'https', 'socks5'].includes(scheme)) return null;
  const host = String(config.host || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(config.port);
  if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  const username = typeof config.username === 'string' ? config.username : '';
  const password = typeof config.password === 'string' ? config.password : '';
  return { scheme, host, port, username, password };
}

function basicAuthHeader(upstream) {
  if (!upstream?.username) return undefined;
  return 'Basic ' + Buffer.from(`${upstream.username}:${upstream.password}`, 'utf8').toString('base64');
}

function connectSocket(host, port, useTls, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(sock);
    };
    const socket = useTls
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host, port });
    // Keep a permanent fallback error handler so peer RST/ECONNRESET during handoff
    // or tunnel teardown can never crash the main Electron/Node process.
    socket.on('error', () => {});
    const timer = setTimeout(() => {
      socket.destroy();
      finish(new Error('Upstream proxy connection timed out.'));
    }, timeoutMs);
    timer.unref();
    socket.once('error', err => finish(err));
    socket.once(useTls ? 'secureConnect' : 'connect', () => finish(null, socket));
  });
}

function createSocketReader(socket) {
  let buf = Buffer.alloc(0);
  let waiting = null;
  let closedErr = null;

  const tryResolve = () => {
    if (!waiting) return;
    if (buf.length >= waiting.count) {
      const { count, resolve, timer } = waiting;
      waiting = null;
      clearTimeout(timer);
      const out = buf.subarray(0, count);
      buf = buf.subarray(count);
      resolve(out);
    }
  };
  const onData = chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    tryResolve();
  };
  const onFail = err => {
    closedErr = err || new Error('Upstream proxy closed during handshake.');
    if (waiting) {
      const { reject, timer } = waiting;
      waiting = null;
      clearTimeout(timer);
      reject(closedErr);
    }
  };
  const onClose = () => onFail(new Error('Upstream proxy closed during handshake.'));
  socket.on('data', onData);
  socket.once('error', onFail);
  socket.once('close', onClose);

  return {
    readExact(count, timeoutMs = UPSTREAM_TIMEOUT_MS) {
      if (buf.length >= count) {
        const out = buf.subarray(0, count);
        buf = buf.subarray(count);
        return Promise.resolve(out);
      }
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (waiting?.resolve === resolve) waiting = null;
          reject(new Error('Upstream proxy handshake timed out.'));
        }, timeoutMs);
        timer.unref();
        waiting = { count, resolve, reject, timer };
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('error', onFail);
      socket.off('close', onClose);
      socket.pause();
      if (buf.length) {
        const leftover = buf;
        buf = Buffer.alloc(0);
        socket.unshift(leftover);
      }
    },
  };
}

// RFC 1928 + RFC 1929 SOCKS5h tunnel: always sends target hostname (ATYP 0x03) so DNS resolves upstream.
async function openSocks5Tunnel(upstream, targetHost, targetPort) {
  const socket = await connectSocket(upstream.host, upstream.port, false);
  const reader = createSocketReader(socket);
  try {
    const hasAuth = Boolean(upstream.username);
    const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(methods);
    const greeting = await reader.readExact(2);
    if (greeting[0] !== 0x05 || greeting[1] === 0xff) {
      throw new Error('SOCKS5 proxy rejected authentication methods.');
    }
    if (greeting[1] === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 proxy requires credentials.');
      const userBuf = Buffer.from(upstream.username, 'utf8');
      const passBuf = Buffer.from(upstream.password, 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) throw new Error('SOCKS5 credentials exceed 255 bytes.');
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      const authReply = await reader.readExact(2);
      if (authReply[1] !== 0x00) throw new Error('SOCKS5 proxy authentication failed.');
    } else if (greeting[1] !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${greeting[1]}`);
    }

    let addrPacket;
    const ipType = net.isIP(targetHost);
    if (ipType === 4) {
      addrPacket = Buffer.from([0x01, ...targetHost.split('.').map(Number)]);
    } else {
      // SOCKS5h domain name (ATYP=0x03) prevents local DNS leak.
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length > 255) throw new Error('Target hostname exceeds 255 bytes.');
      addrPacket = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPacket, portBuf]));

    const replyHead = await reader.readExact(4);
    if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT rejected with status 0x${replyHead[1].toString(16)}.`);
    }
    const atyp = replyHead[3];
    if (atyp === 0x01) await reader.readExact(4 + 2);
    else if (atyp === 0x04) await reader.readExact(16 + 2);
    else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0] + 2);
    } else {
      throw new Error('Malformed SOCKS5 reply address type.');
    }
    reader.detach();
    return socket;
  } catch (error) {
    reader.detach();
    socket.destroy();
    throw error;
  }
}

function readHttpHeaderBlock(socket, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onError = err => fail(err);
    const onClose = () => fail(new Error('Upstream proxy closed before CONNECT response.'));
    const onData = chunk => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > 16384) return fail(new Error('Upstream CONNECT response headers too large.'));
      const combined = Buffer.concat(chunks, total);
      const marker = combined.indexOf('\r\n\r\n');
      if (marker !== -1) {
        settled = true;
        cleanup();
        socket.pause();
        const headerText = combined.subarray(0, marker).toString('latin1');
        const remainder = combined.subarray(marker + 4);
        if (remainder.length) socket.unshift(remainder);
        resolve(headerText);
      }
    };
    const timer = setTimeout(() => fail(new Error('Upstream CONNECT response timed out.')), timeoutMs);
    timer.unref();
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function openHttpProxyTunnel(upstream, targetHost, targetPort) {
  const socket = await connectSocket(upstream.host, upstream.port, upstream.scheme === 'https');
  try {
    const authority = net.isIP(targetHost) === 6 ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const auth = basicAuthHeader(upstream);
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
    ];
    if (auth) lines.push(`Proxy-Authorization: ${auth}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    const headerBlock = await readHttpHeaderBlock(socket);
    const statusLine = headerBlock.split('\r\n')[0] || '';
    const match = /^HTTP\/\d\.\d\s+(\d{3})\b/.exec(statusLine);
    const statusCode = match ? Number.parseInt(match[1], 10) : 0;
    if (statusCode < 200 || statusCode >= 300) {
      throw Object.assign(new Error(`Upstream proxy CONNECT failed (${statusCode || 'invalid'}).`), { statusCode });
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function openUpstreamTunnel(upstream, targetHost, targetPort) {
  if (!upstream) throw Object.assign(new Error('Profile proxy is unavailable.'), { statusCode: 503 });
  if (upstream.scheme === 'socks5') return openSocks5Tunnel(upstream, targetHost, targetPort);
  return openHttpProxyTunnel(upstream, targetHost, targetPort);
}

async function createProxyBridge({ upstream = null, allowLoopback = false, onError = () => {} } = {}) {
  let currentUpstream = normalizeUpstream(upstream);
  let closed = false;
  const activeSockets = new Set();

  function track(socket) {
    activeSockets.add(socket);
    const untrack = () => activeSockets.delete(socket);
    socket.once('close', untrack);
    socket.on('error', untrack);
    return socket;
  }

  function destroyActiveTunnels() {
    for (const socket of [...activeSockets]) {
      try { socket.destroy(); } catch {}
    }
    activeSockets.clear();
  }

  const server = http.createServer((req, res) => {
    if (closed) {
      res.writeHead(503, { Connection: 'close' }).end('Proxy bridge closed.');
      return;
    }
    const active = currentUpstream;
    if (!active) {
      // Fail closed: never fall back to direct network access.
      res.writeHead(503, { Connection: 'close' }).end('Profile proxy is unavailable.');
      return;
    }
    let parsed;
    try { parsed = new URL(req.url); }
    catch {
      res.writeHead(400, { Connection: 'close' }).end('Invalid proxy request URL.');
      return;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      res.writeHead(403, { Connection: 'close' }).end('Unsupported protocol.');
      return;
    }
    const targetHost = parsed.hostname;
    const targetPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
    if (!allowLoopback && isLoopbackHost(targetHost)) {
      res.writeHead(403, { Connection: 'close' }).end('Loopback target blocked.');
      return;
    }

    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];

    if (active.scheme === 'socks5') {
      req.pause();
      const bodyChunks = [];
      let reqEnded = req.readableEnded;
      const onChunk = c => bodyChunks.push(c);
      const onEnd = () => { reqEnded = true; };
      if (!reqEnded) {
        req.on('data', onChunk);
        req.once('end', onEnd);
        req.resume();
      }
      void openSocks5Tunnel(active, targetHost, targetPort).then(tunnel => {
        track(tunnel);
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => tunnel;
        const outReq = http.request({
          agent,
          method: req.method,
          hostname: targetHost,
          port: targetPort,
          path: parsed.pathname + parsed.search,
          headers: { ...headers, connection: 'close' },
        }, outRes => {
          res.writeHead(outRes.statusCode || 502, outRes.headers);
          outRes.pipe(res);
        });
        tunnel.resume();
        outReq.on('error', err => {
          onError(err);
          if (!res.headersSent) res.writeHead(502, { Connection: 'close' }).end('Upstream SOCKS5 request failed.');
          else res.destroy();
        });
        req.off('data', onChunk);
        req.off('end', onEnd);
        for (const chunk of bodyChunks) outReq.write(chunk);
        if (reqEnded) outReq.end();
        else req.pipe(outReq);
      }).catch(err => {
        req.off('data', onChunk);
        req.off('end', onEnd);
        onError(err);
        if (!res.headersSent) res.writeHead(502, { Connection: 'close' }).end('Upstream SOCKS5 proxy unreachable.');
      });
      return;
    }

    const auth = basicAuthHeader(active);
    if (auth) headers['proxy-authorization'] = auth;
    const transport = active.scheme === 'https' ? https : http;
    const outReq = transport.request({
      agent: false,
      host: active.host,
      port: active.port,
      method: req.method,
      path: parsed.href,
      headers: { ...headers, connection: 'close' },
      timeout: UPSTREAM_TIMEOUT_MS,
    }, outRes => {
      res.writeHead(outRes.statusCode || 502, outRes.headers);
      outRes.pipe(res);
    });
    outReq.on('socket', sock => track(sock));
    outReq.on('timeout', () => outReq.destroy(new Error('Upstream HTTP proxy timed out.')));
    outReq.on('error', err => {
      onError(err);
      if (!res.headersSent) res.writeHead(502, { Connection: 'close' }).end('Upstream HTTP proxy failed.');
      else res.destroy();
    });
    req.pipe(outReq);
  });

  server.on('clientError', (_err, socket) => {
    try { socket.destroy(); } catch {}
  });
  server.on('connection', socket => track(socket));

  server.on('connect', (req, clientSocket, head) => {
    track(clientSocket);
    if (closed) {
      clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const active = currentUpstream;
    if (!active) {
      // Fail closed: never fall back to direct network access.
      clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = parseAuthority(req.url);
    if (!target || (!allowLoopback && isLoopbackHost(target.host))) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    void openUpstreamTunnel(active, target.host, target.port).then(upstreamSocket => {
      track(upstreamSocket);
      if (closed || clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
      const cleanup = () => {
        upstreamSocket.destroy();
        clientSocket.destroy();
      };
      upstreamSocket.once('error', err => { onError(err); cleanup(); });
      clientSocket.once('error', cleanup);
    }).catch(err => {
      onError(err);
      if (!clientSocket.destroyed) {
        const code = err?.statusCode === 407 ? 502 : 502;
        clientSocket.end(`HTTP/1.1 ${code} Bad Gateway\r\nConnection: close\r\n\r\n`);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address();
  const proxyUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    proxyUrl,
    proxyServerArg: `http://127.0.0.1:${port}`,
    getUpstream: () => (currentUpstream ? { scheme: currentUpstream.scheme, host: currentUpstream.host, port: currentUpstream.port, hasCredentials: Boolean(currentUpstream.username) } : null),
    updateUpstream(nextUpstream) {
      currentUpstream = normalizeUpstream(nextUpstream);
      // Immediately terminate existing tunnels so Chrome routes the very next request through the new IP.
      destroyActiveTunnels();
    },
    destroyActiveTunnels,
    async close() {
      if (closed) return;
      closed = true;
      destroyActiveTunnels();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

function requestThroughHttpProxy(bridgePort, targetUrl, { timeoutMs = EXIT_TIMEOUT_MS, maxBytes = EXIT_MAX_BYTES, rejectUnauthorized = true } = {}) {
  const url = new URL(targetUrl);
  const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const isHttps = url.protocol === 'https:';
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('Exit probe timed out.'), { code: 'probe_timeout' })), timeoutMs);
    timer.unref();

    const finishResponse = res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          res.destroy();
          finish(new Error('Exit probe response too large.'));
          return;
        }
        chunks.push(chunk);
      });
      res.once('error', err => finish(err));
      res.once('end', () => finish(null, { statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    };

    if (!isHttps) {
      const req = http.request({
        agent: false,
        host: '127.0.0.1',
        port: bridgePort,
        method: 'GET',
        path: url.href,
        headers: { Host: url.host, 'Cache-Control': 'no-cache', Connection: 'close' },
      }, finishResponse);
      req.once('error', err => finish(err));
      req.end();
      return;
    }

    const connectReq = http.request({
      agent: false,
      host: '127.0.0.1',
      port: bridgePort,
      method: 'CONNECT',
      path: `${url.hostname}:${targetPort}`,
    });
    connectReq.once('error', err => finish(err));
    connectReq.once('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        finish(Object.assign(new Error(`Proxy tunnel failed (${connectRes.statusCode}).`), { code: 'proxy_error', statusCode: connectRes.statusCode }));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: net.isIP(url.hostname) ? undefined : url.hostname,
        rejectUnauthorized,
      });
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = () => tlsSocket;
      const req = https.request({
        agent,
        hostname: url.hostname,
        port: targetPort,
        method: 'GET',
        path: url.pathname + url.search,
        headers: { Host: url.host, 'Cache-Control': 'no-cache', Connection: 'close' },
      }, finishResponse);
      req.once('error', err => { tlsSocket.destroy(); finish(err); });
      req.end();
    });
    connectReq.end();
  });
}

function parseTraceExit(body) {
  const lines = String(body || '').split(/\r?\n/);
  const ips = lines.filter(line => line.startsWith('ip='));
  const locs = lines.filter(line => line.startsWith('loc='));
  if (ips.length !== 1 || locs.length !== 1) return null;
  const ip = ips[0].slice(3).trim();
  const country = locs[0].slice(4).trim();
  if (!net.isIP(ip) || !/^[A-Z]{2}$/.test(country)) return null;
  return { ip, country };
}

function parseJsonIpExit(body) {
  try {
    const parsed = JSON.parse(body);
    const ip = typeof parsed?.ip === 'string' ? parsed.ip.trim() : '';
    if (!net.isIP(ip)) return null;
    const country = typeof parsed?.country === 'string' && /^[A-Z]{2}$/.test(parsed.country) ? parsed.country : null;
    return { ip, country };
  } catch {
    return null;
  }
}

async function probeBridgeExit(bridgePort, {
  primaryUrl = DEFAULT_PRIMARY_EXIT_URL,
  fallbackUrl = DEFAULT_FALLBACK_EXIT_URL,
  timeoutMs = EXIT_TIMEOUT_MS,
  rejectUnauthorized = true,
} = {}) {
  let lastError;
  for (const candidate of [primaryUrl, fallbackUrl].filter(Boolean)) {
    try {
      const response = await requestThroughHttpProxy(bridgePort, candidate, { timeoutMs, rejectUnauthorized });
      if (response.statusCode >= 200 && response.statusCode < 300) {
        const parsed = parseTraceExit(response.body) || parseJsonIpExit(response.body);
        if (parsed) return { ok: true, state: 'verified', ip: parsed.ip, country: parsed.country };
      }
      if (response.statusCode === 502 || response.statusCode === 503) {
        return { ok: false, state: 'proxy_error', error: `代理链路异常 (${response.statusCode})` };
      }
    } catch (error) {
      lastError = error;
      if (error?.code === 'proxy_error') {
        return { ok: false, state: 'proxy_error', error: error.message };
      }
    }
  }
  return { ok: false, state: 'probe_unavailable', error: lastError?.message || '出口探测站暂时不可达' };
}

module.exports = {
  createProxyBridge,
  normalizeUpstream,
  parseJsonIpExit,
  parseTraceExit,
  probeBridgeExit,
  requestThroughHttpProxy,
};

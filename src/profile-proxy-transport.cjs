'use strict';

const { net } = require('electron');

function requestProfileExit({ session, url, credentials, signal, endpoint, maxBytes }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = net.request({ session, url, redirect: 'error', useSessionCookies: false,
      bypassCustomProtocolHandlers: true, headers: { 'Cache-Control': 'no-cache' } });
    let authenticated = false;
    const abort = () => {
      request.abort();
      fail(signal.reason);
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    const fail = error => { cleanup(); reject(error); };
    signal.addEventListener('abort', abort, { once: true });
    request.once('error', fail);
    request.on('login', (auth, respond) => {
      const exactProxy = auth.isProxy && auth.port === endpoint.port &&
        String(auth.host).toLowerCase().replace(/^\[|\]$/g, '') === endpoint.host.replace(/^\[|\]$/g, '');
      if (!authenticated && exactProxy && credentials) {
        authenticated = true;
        return respond(credentials.username, credentials.password);
      }
      respond();
    });
    request.once('response', response => {
      const ok = response.statusCode >= 200 && response.statusCode < 300;
      const body = [];
      let bytes = 0;
      response.once('error', fail);
      response.once('end', () => { cleanup(); resolve({ ok, body }); });
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          request.abort();
          fail(Error('Proxy exit response is too large.'));
        } else if (ok) body.push(chunk);
      });
    });
    request.end();
  });
}

module.exports = { requestProfileExit };

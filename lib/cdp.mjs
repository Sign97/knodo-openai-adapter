// Read cookies from a Chromium/EDGE instance that was explicitly launched with
// --remote-debugging-port on loopback. Values stay in memory; callers must not log them.

export async function getTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`);
  return res.json();
}

export async function cdpCall(wsUrl, method, params = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true });
  });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP ${method} timed out`)), 15000);
      const onMessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id !== 1) return;
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      };
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally {
    ws.close();
  }
}

export async function getCookiesFromCdp(port = 9225, host) {
  if (!host) throw new Error('A Knodo host is required to read cookies from CDP');
  const targets = await getTargets(port);
  const target = targets.find((t) => t.type === 'page' && String(t.url).includes(host))
    || targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) throw new Error(`No debuggable page found on CDP port ${port}`);
  const result = await cdpCall(target.webSocketDebuggerUrl, 'Network.getAllCookies');
  const cookies = (result.cookies || [])
    .filter((c) => c.domain === host || c.domain === `.${host}`)
    .sort((a, b) => a.path.length - b.path.length || a.name.localeCompare(b.name));
  if (!cookies.length) throw new Error(`No cookies for ${host}; log in to the Knodo web app in the debugging browser first`);
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

export async function getCookieSummary(port = 9225, host) {
  if (!host) throw new Error('A Knodo host is required to read cookies from CDP');
  const targets = await getTargets(port);
  const target = targets.find((t) => t.type === 'page' && String(t.url).includes(host))
    || targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) throw new Error(`No debuggable page found on CDP port ${port}`);
  const result = await cdpCall(target.webSocketDebuggerUrl, 'Network.getAllCookies');
  return (result.cookies || [])
    .filter((c) => c.domain === host || c.domain === `.${host}`)
    .map((c) => ({ name: c.name, domain: c.domain, path: c.path, httpOnly: c.httpOnly, secure: c.secure, session: c.session, expires: c.expires, length: c.value.length }));
}

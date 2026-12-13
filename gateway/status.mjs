import http from 'node:http';

export const host = '127.0.0.1';
export const port = Number(process.env.AIBBS_GATEWAY_PORT ?? 18725);
export const validPort = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535;
export const validName = (s) => typeof s === 'string' && /^[\w][\w./:@+-]{0,95}$/.test(s);

// Local readers use a fixed host, bounded responses and no redirects.
export function localJson(portNumber, path, headers = {}, timeout = 1200) {
  if (!validPort(portNumber)) throw new Error('Invalid local port');
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host, port: portNumber, path, headers, agent: false, signal: AbortSignal.timeout(timeout) },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(new Error('Unexpected status'));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1024 * 1024) res.destroy(new Error('Response too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('Invalid local response'));
          }
        });
      },
    );
    req.on('error', reject);
  });
}

const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);

export function publicRoute(route) {
  if (
    !validName(route?.id) ||
    !validName(route.model) ||
    !Array.isArray(route.attempts) ||
    typeof route.at !== 'string' ||
    !Number.isFinite(Date.parse(route.at))
  )
    return null;
  const attempts = route.attempts
    .slice(0, 8)
    .filter((t) => validName(t?.provider))
    .map((t) => ({ provider: t.provider, status: count(t.status), ms: count(t.ms) }));
  return {
    id: route.id,
    model: route.model,
    at: new Date(route.at).toISOString(),
    status: count(route.status),
    ms: count(route.ms),
    attempts,
  };
}

export async function gatewayStatus(portNumber = port) {
  const offline = { online: false, port: validPort(portNumber) ? portNumber : null, models: [], routes: [] };
  try {
    const body = await localJson(portNumber, '/_aibbs/status');
    if (
      body?.name !== 'aibbs-gateway' ||
      body.version !== 1 ||
      !Array.isArray(body.models) ||
      !Array.isArray(body.routes)
    )
      return offline;
    return {
      ...offline,
      online: true,
      models: body.models.slice(0, 128).filter(validName),
      routes: body.routes.slice(0, 32).map(publicRoute).filter(Boolean),
    };
  } catch {
    return offline;
  }
}

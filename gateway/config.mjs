import { host, validName } from './status.mjs';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function record(value, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object');
  const entries = Object.entries(value);
  check(entries.length > 0 && entries.length <= 128, 'Use 1–128 entries');
  for (const [key] of entries) {
    check(allowed ? allowed.includes(key) : validName(key), 'Invalid configuration field or alias');
  }
  return entries;
}

// Compile a fixed allowlist at startup. Request values never select URLs or credential names.
export function compileConfig(config, env) {
  record(config, ['providers', 'models', 'timeoutMs']);
  const { timeoutMs = 120000 } = config;
  check(
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 600000,
    'timeoutMs must be between 100 and 600000',
  );
  const token = env.AIBBS_GATEWAY_TOKEN;
  check(
    typeof token === 'string' && /^[a-zA-Z0-9_./+=~-]{24,512}$/.test(token),
    'Set AIBBS_GATEWAY_TOKEN to a random bearer token of at least 24 characters',
  );
  const providers = new Map();
  for (const [id, provider] of record(config.providers)) {
    record(provider, ['baseUrl', 'apiKeyEnv']);
    const { baseUrl, apiKeyEnv } = provider;
    check(typeof baseUrl === 'string' && URL.canParse(baseUrl), 'Invalid provider baseUrl');
    const url = new URL(baseUrl);
    check(
      (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === host)) &&
        !url.username &&
        !url.password &&
        !/[?#]/.test(baseUrl),
      'Use HTTPS or loopback HTTP without URL credentials, query or fragment',
    );
    url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
    let key;
    if (apiKeyEnv !== undefined) {
      check(
        typeof apiKeyEnv === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(apiKeyEnv),
        'Invalid provider apiKeyEnv',
      );
      key = env[apiKeyEnv];
      check(
        typeof key === 'string' && /^[!-~]{1,4096}$/.test(key) && key !== token,
        'Upstream key is missing, invalid or reuses the local token',
      );
    }
    providers.set(id, { url, key });
  }
  const models = new Map();
  for (const [alias, routes] of record(config.models)) {
    check(Array.isArray(routes) && routes.length > 0 && routes.length <= 8, 'Use 1–8 routes per model');
    models.set(
      alias,
      routes.map((route) => {
        record(route, ['provider', 'model']);
        check(providers.has(route.provider) && validName(route.model), 'Invalid model or unknown provider');
        return { ...providers.get(route.provider), provider: route.provider, model: route.model };
      }),
    );
  }
  return { token, models, timeoutMs };
}

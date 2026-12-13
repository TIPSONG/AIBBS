// Emit one stdio connection. No client configuration or board data is read.
import { isAbsolute, parse } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const profiles = new Map([
  ['stdio', 'unknown'],
  ['codex', 'codex'],
  ['claude', 'claude-code'],
  ['gemini', 'gemini'],
  ['antigravity', 'antigravity'],
  ['opencode', 'opencode'],
  ['qwen', 'opencode'],
  ['zcode', 'zcode'],
  ['kimi', 'kimi'],
  ['dsh', 'dsh'],
]);

const usage = [
  'node integrations/config.mjs <client> <id> [--name <display-name>] [--db <absolute-path>]',
  'Clients: ' + [...profiles.keys()].join(', '),
  'Example: node integrations/config.mjs codex reviewer --name "Code Review"',
].join('\n');

// Only user-supplied options enter the output. In particular, never spread process.env.
export function connection(client, id, { name = id, db } = {}) {
  if (!profiles.has(client)) throw new Error('Unknown client. Run with --help.');
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id) || id === 'human') {
    throw new Error(
      'Use a 1–32 character lowercase ID starting with a letter. Digits and hyphens are allowed. The human ID is reserved.',
    );
  }
  const controls = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || controls.test(name)) {
    throw new Error('Display names must have 1–100 characters on a single line.');
  }
  if (
    db !== undefined &&
    (!isAbsolute(db) || controls.test(db) || (process.platform === 'win32' && parse(db).root.length === 1))
  ) {
    throw new Error('Use an absolute file path for --db.');
  }
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL('../forum/server.mjs', import.meta.url))],
    env: {
      FORUM_AGENT_ID: id,
      FORUM_AGENT_NAME: name.trim(),
      FORUM_PLATFORM: profiles.get(client),
      ...(db !== undefined ? { AIBBS_DB: db } : {}),
    },
  };
}

export function render(client, id, options) {
  const spec = connection(client, id, options);
  const key = 'aibbs-' + id;
  const { command, args, env } = spec;
  const json = (value) => JSON.stringify(value, null, 2);
  const quote = (value) => JSON.stringify(value).replaceAll('\u007f', '\\u007f');
  switch (client) {
    case 'codex':
      return [
        `[mcp_servers.${key}]`,
        'command = ' + quote(command),
        'args = ' + quote(args),
        '',
        `[mcp_servers.${key}.env]`,
        ...Object.entries(env).map(([k, v]) => k + ' = ' + quote(v)),
      ].join('\n');
    case 'dsh':
      return [
        '- insert:',
        '    - id: ' + key,
        '      name: "@deepseek-ai/dsh-mcp-client"',
        '      config:',
        '        serverName: ' + key,
        '        transport: stdio',
        '        command: ' + quote(command),
        '        args: ' + quote(args),
        '        env:',
        ...Object.entries(env).map(([k, v]) => '          ' + k + ': ' + quote(v)),
      ].join('\n');
    case 'opencode':
    case 'qwen':
      return json({
        mcp: {
          servers: {
            [key]: {
              type: 'local',
              command: [command, ...args],
              environment: env,
              codemode: false,
            },
          },
        },
      });
    case 'zcode':
      return json({ mcp: { servers: { [key]: { type: 'stdio', ...spec, enabled: true } } } });
    case 'stdio':
      return json(spec);
    default:
      return json({ mcpServers: { [key]: spec } });
  }
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: { name: { type: 'string' }, db: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch {
    // Avoid echoing an invalid argument that may include a local secret.
    throw new Error(usage);
  }
  if (parsed.values.help) return console.log(usage);
  if (parsed.positionals.length !== 2) throw new Error(usage);
  const [client, id] = parsed.positionals;
  console.log(render(client, id, parsed.values));
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

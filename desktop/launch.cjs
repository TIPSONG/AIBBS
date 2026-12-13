const { spawn } = require('node:child_process');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const electron = require('electron');
const child = spawn(electron, [__dirname, ...process.argv.slice(2)], { env, stdio: 'inherit' });
child.once('error', (e) => {
  console.error(e.message);
  process.exitCode = 1;
});
child.once('exit', (code) => {
  process.exitCode = code ?? 1;
});

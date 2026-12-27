// Runs inside the sandbox, which has no network: forwards Claude Code's API
// traffic from loopback to the host relay's socket, then runs Claude Code.
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer } from 'node:net';

const server = createServer(client => {
  const host = connect('/opt/run/api.sock');
  client.pipe(host).pipe(client);
  for (const socket of [client, host]) socket.on('error', () => { client.destroy(); host.destroy(); });
});
// Agents look for this socket before a browser scenario; it answers, and starts nothing.
createHttpServer((_, response) => response.end('OK')).listen('/run/docker.sock');
server.listen(8080, '127.0.0.1', () => {
  spawn('/opt/claude', process.argv.slice(2), { stdio: ['ignore', 'inherit', 'inherit'] })
    .on('exit', code => process.exit(code ?? 1));
});

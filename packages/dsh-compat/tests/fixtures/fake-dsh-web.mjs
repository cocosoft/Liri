import { createServer } from 'node:http';

const mode = process.env.FAKE_DSH_MODE ?? 'serve';
if (mode === 'exit') {
  process.stderr.write('fake dsh: startup failed\n');
  process.exit(1);
}
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else {
  const args = process.argv.slice(2);
  const portIndex = args.indexOf('--port');
  const requestedPort = portIndex >= 0 ? Number(args[portIndex + 1]) : 0;
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('fake-dsh-web-ok');
  });
  server.listen(Number.isFinite(requestedPort) ? requestedPort : 0, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    process.stdout.write(
      `dsh web: http://127.0.0.1:${port}/?token=test-token-abc\n`
    );
    process.stderr.write('debug token=test-token-abc\n');
  });
}

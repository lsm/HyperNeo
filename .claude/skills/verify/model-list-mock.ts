import { createServer } from 'node:http';

const port = Number(process.env.VERIFY_MOCK_PORT ?? 8000);
createServer((req, res) => {
  process.stdout.write(`${req.method} ${req.url}\n`);
  res.statusCode = 404;
  res.end('{}');
}).listen(port, '127.0.0.1', () => {
  process.stdout.write(`mock Anthropic API ready on http://127.0.0.1:${port}\n`);
});

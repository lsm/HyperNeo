import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 0);
const transcript = process.argv[3];
const finalizeDelayMs = Number(process.argv[4] ?? 0);
const numbered = process.argv[5] === '--numbered';
const bursts = process.argv[5] === '--bursts';
const fadeCorrection = process.argv[5] === '--fade-correction';
const cjkDraft = process.argv[5] === '--cjk-draft';
const segments = process.argv[5] === '--segments' || fadeCorrection || cjkDraft;
const burstWords = [3, 1, 4, 2];
const burstGapsMs = [900, 300, 1200, 600];
const burstCount = (elapsedMs: number) => {
  let count = 0;
  for (let i = 0, at = 0; at <= elapsedMs; at += burstGapsMs[i % 4] ?? 0, i++)
    count += burstWords[i % 4] ?? 0;
  return count;
};
let utterances = 0;
const cancelled: number[] = [];
const words = (id: number, bytes: number) =>
  numbered ? `${transcript ?? 'Transcript'} ${id}.` : (transcript ?? `heard ${bytes} bytes`);
const http = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/fixture/status') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ utterances, cancelled }));
    return;
  }
  const id = ++utterances;
  let bytes = 0;
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  response.on('close', () => {
    if (!response.writableEnded) cancelled.push(id);
    clearTimeout(finalTimer);
  });
  request.on('data', (chunk) => {
    bytes += chunk.length;
  });
  request.on('end', () => {
    if (response.destroyed) return;
    const finish = () => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ text: words(id, bytes) }));
    };
    if (finalizeDelayMs) finalTimer = setTimeout(finish, finalizeDelayMs);
    else finish();
  });
});
const server = new WebSocketServer({ server: http });
const result = (transcript: string, isFinal: boolean) =>
  JSON.stringify({
    type: 'Results',
    is_final: isFinal,
    channel: { alternatives: [{ transcript }] },
  });
server.on('listening', () => {
  const address = server.address() as { port: number };
  console.log(`stub Deepgram-style ASR ready on ws://127.0.0.1:${address.port}/v1/listen`);
});
server.on('connection', (socket, request) => {
  const disconnect = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.has('disconnect');
  const id = ++utterances;
  const opened = Date.now();
  const heard = (bytes: number) =>
    bursts
      ? (transcript ?? '')
          .split(' ')
          .slice(0, burstCount(Date.now() - opened))
          .join(' ')
      : words(id, bytes);
  let bytes = 0;
  let segmentStarted = false;
  const segmentTimers: ReturnType<typeof setTimeout>[] = [];
  socket.on('close', () => segmentTimers.forEach(clearTimeout));
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  socket.on('close', () => clearTimeout(finalTimer));
  socket.on('message', (data: Buffer, isBinary: boolean) => {
    if (!isBinary) {
      const finish = () => {
        socket.send(result(words(id, bytes), true));
        socket.close(1000);
      };
      if (finalizeDelayMs) finalTimer = setTimeout(finish, finalizeDelayMs);
      else finish();
      return;
    }
    bytes += data.length;
    if (segments) {
      if (!segmentStarted) {
        segmentStarted = true;
        const frames = cjkDraft ? [
          [0, '\u5df2\u5b8c\u6210', true],
          [250, id % 2 ? '\u4e2d\u6587\u8349\u7a3f' : '\u4e2d\u6587\u8349\u7a3f  English', false],
        ] as const : fadeCorrection ? [[0, 'abc', false], [420, 'abX', false]] as const : [
          [0, 'hello strange', false],
          [2500, 'heLlo strange', false],
          [3500, 'heLlo', true],
          [4000, 'strange', false],
        ] as const;
        for (const [delay, text, final] of frames) segmentTimers.push(setTimeout(() => socket.send(result(text, final)), delay));
      }
    } else socket.send(result(heard(bytes), false));
    if (disconnect) socket.close(1011, 'synthetic streaming fallback');
  });
});
http.listen(port, '127.0.0.1');

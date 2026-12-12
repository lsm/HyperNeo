import assert from 'node:assert/strict';
import { writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyOwnerFileCards(page, { base, report, evidence, width }) {
  const calls = [];
  let checkSocket;
  let lastCheckId;
  page.on('websocket', socket => socket.on('framesent', frame => {
    try {
      const call = JSON.parse(String(frame.payload));
      if (call.method !== 'operation.invoke' || !/^(file\.reference|artifact\.)/.test(call.data?.name)) return;
      calls.push(call.data);
      if (call.data.name === 'file.reference.read' && call.data.input.reference === report && call.data.input.maxBytes === 0) {
        checkSocket = socket;
        lastCheckId = call.id;
      }
    } catch {}
  }));
  const shot = async (name) => {
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
    await page.screenshot({ path: join(evidence, `${name}-${width}.png`) });
  };
  await page.goto(`${base}/neo`);
  await page.getByText('CLAUDE.md', { exact: true }).waitFor();
  assert.equal(await page.getByRole('list', { name: 'Files in this message' }).getByRole('button').count(), 1);
  assert.equal(await page.getByRole('link', { name: 'Open preview: CLAUDE.md' }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Open preview: docs/guide.md' }).count(), 0);
  const card = page.getByRole('button', { name: 'Open current file: review-report.md', exact: true });
  await card.waitFor();
  assert.equal(await card.count(), 1);
  await shot('owner-cards');
  const close = async () => {
    const button = page.getByRole('button', { name: 'Close review-report.md', exact: true });
    if (await button.count()) await button.click();
    else await page.getByRole('button', { name: 'Back', exact: true }).click();
  };
  for (const version of ['A', 'B']) {
    await writeFile(report, `# Review ${version}\n`);
    await card.click();
    await page.getByRole('heading', { name: `Review ${version}`, exact: true }).waitFor();
    await shot(`owner-current-${version}`);
    await close();
  }
  await unlink(report);
  await card.click();
  await page.getByRole('region', { name: 'File preview' }).getByText("This file isn't there. It hasn't been made yet, or it was moved or deleted.", { exact: true }).waitFor();
  await shot('owner-missing');
  await close();
  await page.reload();
  const missing = page.getByRole('button', {name: /review-report\.md · This file isn't there/});
  await missing.waitFor();
  const reads = calls.filter(call => call.input.maxBytes > 0).length;
  const previousCheckId = lastCheckId;
  await Promise.all([
    checkSocket.waitForEvent('framereceived', ({payload}) => {
      const reply = JSON.parse(String(payload));
      return lastCheckId !== previousCheckId && reply.requestId === lastCheckId && reply.data?.reason === 'missing';
    }),
    missing.click(),
  ]);
  await missing.and(page.locator('button:enabled')).waitFor();
  assert.equal(calls.filter(call => call.input.maxBytes > 0).length, reads);
  await writeFile(report, '# Review A\n');
  await missing.click();
  await page.getByRole('heading', {name:'Review A', exact:true}).waitFor();
  assert(calls.some(call => call.input.offset === 0 && call.input.maxBytes === 0));
  await shot('owner-created-after-check');
  await close();
  assert(calls.filter(call => call.name === 'file.reference.read').length >= 3);
  assert(calls.every(call => call.name === 'file.reference.read' && call.input.reference === report && call.input.sourceMessageOrCard.kind === 'publication'));
  const observed = { calls, width, bareAndRelativeNotInteractive: true, absoluteCardWorks: true, currentReadEditDelete: true };
  await writeFile(join(evidence, `owner-web-${width}.json`), JSON.stringify(observed, null, 2));
  return observed;
}

export async function verifyReconnectedFileCard(page, { base, report }) {
  const attempts = [];
  await page.routeWebSocket('**/ws', socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const call = JSON.parse(String(raw));
      if (call.data?.name === 'file.reference.read' && call.data.input.maxBytes === 0 && call.data.input.reference === report) {
        attempts.push(Date.now());
        if (attempts.length <= 4) {
          socket.close({ code: 1012, reason: 'Synthetic reconnect' });
          server.close();
          return;
        }
      }
      server.send(raw);
    });
  });
  await page.goto(base + '/neo');
  await page.getByRole('button', {name: 'Open current file: review-report.md', exact: true}).waitFor();
  assert.equal(attempts.length, 5);
  const elapsed = attempts[4] - attempts[0];
  assert(elapsed < 10000, 'The restored row waited for a disconnected request to time out');
  return { disconnectedChecks: 4, elapsed };
}

export async function verifyMissingFileMethod(page, {base, report}) {
  const reads = [];
  await page.routeWebSocket('**/ws', socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const call = JSON.parse(String(raw));
      if (call.data?.name === 'file.reference.read') {
        reads.push(call.data.input.maxBytes);
        call.method = 'synthetic.missing';
        server.send(JSON.stringify(call));
      } else server.send(raw);
    });
  });
  await page.goto(base + '/neo');
  await page.getByRole('link', {name: 'Open preview: ' + report, exact:true}).click();
  const pane = page.getByRole('region', {name:'File preview'});
  const update = pane.getByText('Preview needs an updated daemon.', {exact:true});
  await update.waitFor({timeout:5000});
  const beforeRetry = reads.length;
  await pane.getByRole('button', {name:'Check again'}).click();
  await update.waitFor();
  assert.equal(reads.length, beforeRetry + 1);
  assert(reads.every(bytes => bytes === 0));
}

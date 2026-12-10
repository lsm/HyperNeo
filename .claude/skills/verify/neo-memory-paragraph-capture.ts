const [captureFile, paragraph] = process.argv.slice(2);
let hits = 0;
for (const line of (await Bun.file(captureFile).text()).split('\n')) {
  if (!line.startsWith('CAPTURE ')) continue;
  const request = JSON.parse(line.slice(8)) as {
    messages: { role: string; content: string | { text?: string }[] }[];
  };
  const messages = request.messages.map(({ role, content }) => ({
    role,
    text: typeof content === 'string' ? content : content.map((block) => block.text).join(''),
  }));
  const turn = messages.findLastIndex(
    ({ role, text }) => role === 'user' && text.includes(paragraph)
  );
  if (
    turn >= 0 &&
    messages
      .slice(turn)
      .some(({ text }) => text.includes('- ci-runs-tests: Let CI run the daemon tests'))
  ) {
    hits++;
  }
}
console.log(hits);

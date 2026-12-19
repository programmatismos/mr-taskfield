// Test preload: answers OpenAI-compatible provider calls from a JSON file.
import { readFileSync } from 'node:fs';

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input ?? '');
  if (url.startsWith('https://api.openai.com/') || url.startsWith('https://integrate.api.nvidia.com/')) {
    const replyFile = process.env.FAKE_AI_REPLY_FILE;
    if (!replyFile) throw new Error('FAKE_AI_REPLY_FILE is not set');
    const reply = JSON.parse(readFileSync(replyFile, 'utf8'));
    const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input, init);
};

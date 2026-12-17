// Tiny OpenAI-compatible server for offline smoke tests.
// Chat: echoes the last user message. Embeddings: bag-of-words hashing (paraphrases score high).
// GET /stats returns how many chat completions actually reached the "LLM".
import http from 'node:http';

const PORT = Number(process.env.PORT ?? 4010);
const DIM = 512;
const stats = { chat: 0, embeddings: 0, prompts: [] };

// Character-trigram hashing: paraphrases land around 0.9, different questions well below.
function embed(text) {
	const v = new Array(DIM).fill(0);
	const t = ' ' + String(text).toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim() + ' ';
	for (let i = 0; i < t.length - 2; i++) {
		let h = 2166136261;
		for (const c of t.slice(i, i + 3)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
		v[h % DIM] += 1;
	}
	const n = Math.hypot(...v) || 1;
	return v.map((x) => x / n);
}

// A few canned answers so demo screenshots read naturally.
const CANNED = [
	[/capital of france/i, 'The capital of France is Paris.'],
	[/capital of germany/i, 'The capital of Germany is Berlin.'],
	[/^\s*(hi|hello|hey)\b/i, 'Hello! How can I help you today?'],
];
const reply = (q) => CANNED.find(([re]) => re.test(q))?.[1] ?? `Here is an answer to: "${q}"`;

const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('') : '');

http
	.createServer((req, res) => {
		let body = '';
		req.on('data', (d) => (body += d));
		req.on('end', () => {
			const json = (code, obj) => {
				res.writeHead(code, { 'content-type': 'application/json' });
				res.end(JSON.stringify(obj));
			};
			if (req.method === 'GET' && req.url.endsWith('/stats')) return json(200, stats);
			if (req.method === 'GET' && req.url.endsWith('/models'))
				return json(200, { object: 'list', data: [{ id: 'gpt-fake', object: 'model' }] });
			const input = body ? JSON.parse(body) : {};

			if (req.url.endsWith('/embeddings')) {
				const inputs = Array.isArray(input.input) ? input.input : [input.input];
				stats.embeddings += inputs.length;
				return json(200, {
					object: 'list',
					model: input.model,
					usage: { prompt_tokens: 1, total_tokens: 1 },
					data: inputs.map((t, index) => {
						const e = embed(t);
						return {
							object: 'embedding',
							index,
							embedding:
								input.encoding_format === 'base64'
									? Buffer.from(new Float32Array(e).buffer).toString('base64')
									: e,
						};
					}),
				});
			}

			if (req.url.endsWith('/chat/completions')) {
				stats.chat++;
				const last = [...input.messages].reverse().find((m) => m.role === 'user');
				const content = reply(text(last?.content));
				stats.prompts.push(text(last?.content));
				const base = { id: `chatcmpl-${stats.chat}`, model: input.model, created: Math.floor(Date.now() / 1000) };
				const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
				if (input.stream) {
					res.writeHead(200, { 'content-type': 'text/event-stream' });
					const send = (o) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...o })}\n\n`);
					send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
					for (const w of content.split(/(?<= )/)) send({ choices: [{ index: 0, delta: { content: w }, finish_reason: null }] });
					send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage });
					res.end('data: [DONE]\n\n');
					return;
				}
				return json(200, {
					...base,
					object: 'chat.completion',
					choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
					usage,
				});
			}
			json(404, { error: { message: `no route ${req.url}` } });
		});
	})
	.listen(PORT, () => console.log(`fake openai on :${PORT}`));

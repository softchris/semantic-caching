import { randomUUID } from 'node:crypto';

export interface StoredEntry {
	query: string;
	vector: number[];
	/** Serialized LangChain generations (output of serializeGeneration) */
	generations: unknown[];
}

export interface SearchResult {
	similarity: number;
	query: string;
	generations: unknown[];
}

export interface SearchOutcome {
	/** Best match at or above the threshold, with its stored response */
	hit: SearchResult | null;
	/** Closest entry overall (useful for threshold tuning), even if below threshold */
	closest: { similarity: number; query: string } | null;
	scanned: number;
}

export interface CacheStore {
	search(scope: string, vector: number[], threshold: number): Promise<SearchOutcome>;
	add(scope: string, entry: StoredEntry, ttlSeconds: number, maxEntries: number): Promise<void>;
}

/** Minimal slice of the node-redis v4 client we use (keeps the store testable). */
export interface RedisLike {
	isOpen: boolean;
	connect(): Promise<unknown>;
	zRange(key: string, min: number, max: number, opts?: { REV?: true }): Promise<string[]>;
	zAdd(key: string, member: { score: number; value: string }): Promise<number>;
	zRem(key: string, members: string[]): Promise<number>;
	zRemRangeByRank(key: string, start: number, stop: number): Promise<number>;
	hmGet(key: string, fields: string[]): Promise<Array<string | null>>;
	hGet(key: string, field: string): Promise<string | undefined | null>;
	hSet(key: string, values: Record<string, string>): Promise<number>;
	expire(key: string, seconds: number): Promise<boolean>;
	del(keys: string[]): Promise<number>;
}

function encodeVector(v: number[]): string {
	return Buffer.from(new Float32Array(v).buffer).toString('base64');
}

function decodeVector(s: string): Float32Array {
	const buf = Buffer.from(s, 'base64');
	return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	if (na === 0 || nb === 0) return 0;
	return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Brute-force semantic store on plain Redis (no RediSearch module needed).
 *
 *   {prefix}:idx:{scope}   ZSET   entryId -> createdAt   (newest kept, trimmed to maxEntries)
 *   {prefix}:e:{entryId}   HASH   q (query), v (float32 base64), g (generations JSON)
 *
 * Every lookup scans one scope only, so cost is O(maxEntries) per call.
 */
export class RedisBruteForceStore implements CacheStore {
	constructor(
		private readonly getClient: () => Promise<RedisLike>,
		private readonly prefix: string,
	) {}

	private idxKey(scope: string) {
		return `${this.prefix}:idx:${scope}`;
	}

	private entryKey(id: string) {
		return `${this.prefix}:e:${id}`;
	}

	async search(scope: string, vector: number[], threshold: number): Promise<SearchOutcome> {
		const client = await this.getClient();
		const ids = await client.zRange(this.idxKey(scope), 0, -1, { REV: true });
		if (ids.length === 0) return { hit: null, closest: null, scanned: 0 };

		const rows = await Promise.all(ids.map((id) => client.hmGet(this.entryKey(id), ['v', 'q'])));

		const expired: string[] = [];
		let best: { id: string; similarity: number; query: string } | null = null;
		rows.forEach(([v, q], i) => {
			if (!v) {
				expired.push(ids[i]);
				return;
			}
			const stored = decodeVector(v);
			if (stored.length !== vector.length) return; // embedding model changed
			const similarity = cosine(vector, stored);
			if (!best || similarity > best.similarity) {
				best = { id: ids[i], similarity, query: q ?? '' };
			}
		});
		if (expired.length) await client.zRem(this.idxKey(scope), expired);
		const scanned = ids.length - expired.length;
		if (!best) return { hit: null, closest: null, scanned };

		const { id, similarity, query } = best as { id: string; similarity: number; query: string };
		const closest = { similarity, query };
		if (similarity < threshold) return { hit: null, closest, scanned };
		const raw = await client.hGet(this.entryKey(id), 'g');
		if (!raw) return { hit: null, closest, scanned };
		return { hit: { similarity, query, generations: JSON.parse(raw) as unknown[] }, closest, scanned };
	}

	async add(scope: string, entry: StoredEntry, ttlSeconds: number, maxEntries: number) {
		const client = await this.getClient();
		const id = randomUUID();
		const key = this.entryKey(id);
		const idx = this.idxKey(scope);

		await client.hSet(key, {
			q: entry.query,
			v: encodeVector(entry.vector),
			g: JSON.stringify(entry.generations),
		});
		if (ttlSeconds > 0) await client.expire(key, ttlSeconds);
		await client.zAdd(idx, { score: Date.now(), value: id });
		if (ttlSeconds > 0) await client.expire(idx, ttlSeconds);

		if (maxEntries > 0) {
			const evicted = await client.zRange(idx, 0, -(maxEntries + 1));
			if (evicted.length) {
				await client.zRemRangeByRank(idx, 0, -(maxEntries + 1));
				await client.del(evicted.map((e) => this.entryKey(e)));
			}
		}
	}
}

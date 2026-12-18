import { redis } from './_redis.js';

/** Counts one visit to the public page (called once per page load). */
export async function POST(): Promise<Response> {
  const db = redis();
  if (db) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      await Promise.all([db.incr('visit:total'), db.hincrby('visit:daily', day, 1)]);
    } catch {
      /* ignore */
    }
  }
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

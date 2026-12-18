import { redis } from './_redis.js';

/** Counts the download, then sends the latest ZIP. Counting never blocks the download. */
export async function GET(): Promise<Response> {
  const db = redis();
  if (db) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      await Promise.all([db.incr('dl:total'), db.hincrby('dl:daily', day, 1)]);
    } catch {
      /* storage down: still serve the file */
    }
  }
  return new Response(null, { status: 302, headers: { Location: '/snapshare-latest.zip', 'Cache-Control': 'no-store' } });
}

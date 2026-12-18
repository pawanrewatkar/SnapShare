import { timingSafeEqual } from 'node:crypto';
import { redis } from './_redis.js';

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Download stats for the admin page; requires the ADMIN_PASSWORD env var as a Bearer token. */
export async function GET(req: Request): Promise<Response> {
  const pass = process.env.ADMIN_PASSWORD ?? '';
  const given = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!pass || !same(given, pass)) return Response.json({ error: 'Wrong password' }, { status: 401 });
  const db = redis();
  if (!db) return Response.json({ error: 'Storage not connected (add Upstash Redis in Vercel)' }, { status: 500 });
  const [total, daily, visits, visitDaily] = await Promise.all([
    db.get<number>('dl:total'),
    db.hgetall<Record<string, number>>('dl:daily'),
    db.get<number>('visit:total'),
    db.hgetall<Record<string, number>>('visit:daily'),
  ]);
  return Response.json(
    { total: total ?? 0, daily: daily ?? {}, visits: visits ?? 0, visitDaily: visitDaily ?? {} },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

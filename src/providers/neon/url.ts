/**
 * Connection-string schemes.
 *
 * Neon hands out `postgresql://user:pass@host/db?sslmode=require&channel_binding=require`.
 * SQLAlchemy picks its driver from the scheme (`postgresql+psycopg://`), so a
 * Python backend may need another one. asyncpg is the awkward case:
 * SQLAlchemy passes the query parameters to `asyncpg.connect()` as keyword
 * arguments, which has `ssl` but no `sslmode` or `channel_binding`.
 */

const SCHEME = /^postgres(?:ql)?(?:\+[a-z0-9_]+)?:\/\//i;

function splitQuery(uri: string): { base: string; params: string[] } {
  const index = uri.indexOf('?');
  if (index === -1) return { base: uri, params: [] };
  return { base: uri.slice(0, index), params: uri.slice(index + 1).split('&').filter(Boolean) };
}

const keyOf = (param: string) => param.split('=')[0];
const valueOf = (param: string) => param.slice(param.indexOf('=') + 1);

/** `uri` with `scheme` (e.g. "postgresql+psycopg"); for asyncpg also `ssl=` instead of `sslmode=`. */
export function withUrlScheme(uri: string, scheme: string): string {
  if (!SCHEME.test(uri)) return uri;
  const replaced = uri.replace(SCHEME, `${scheme}://`);
  if (!/\+asyncpg$/i.test(scheme)) return replaced;

  const { base, params } = splitQuery(replaced);
  const sslmode = params.find((param) => keyOf(param) === 'sslmode');
  const kept = params.filter((param) => keyOf(param) !== 'sslmode' && keyOf(param) !== 'channel_binding');
  // asyncpg accepts the libpq mode names (disable ... verify-full) for ssl.
  if (!kept.some((param) => keyOf(param) === 'ssl')) kept.push(`ssl=${sslmode ? valueOf(sslmode) || 'require' : 'require'}`);
  return `${base}?${kept.join('&')}`;
}

/** Back to a plain libpq URL (`postgresql://...?sslmode=`), for tools like drizzle-kit and prisma. */
export function standardPostgresUrl(uri: string): string {
  if (!SCHEME.test(uri) || !/^[^:]*\+/.test(uri)) return uri;
  const replaced = uri.replace(SCHEME, 'postgresql://');
  const { base, params } = splitQuery(replaced);
  const ssl = params.find((param) => keyOf(param) === 'ssl');
  if (!ssl) return replaced;
  const kept = params.filter((param) => keyOf(param) !== 'ssl');
  if (!kept.some((param) => keyOf(param) === 'sslmode')) kept.push(`sslmode=${valueOf(ssl) || 'require'}`);
  return `${base}?${kept.join('&')}`;
}

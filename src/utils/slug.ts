/**
 * Name normalisation shared by every provider.
 *
 * Providers disagree on what a valid resource name is, so each has a dedicated
 * helper built on top of `slugify`. Deterministic output matters: it is what
 * makes deployments idempotent (the same project always maps to the same
 * Vercel project / Neon project / R2 bucket name).
 */

/** Lowercase, hyphen-separated, ASCII-only identifier. */
export function slugify(input: string, { maxLength = 63 }: { maxLength?: number } = {}): string {
  const slug = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, maxLength)
    .replace(/-+$/g, '');

  return slug || 'app';
}

/**
 * Vercel project names: lowercase alphanumerics and hyphens, 1-100 chars,
 * cannot contain '---' or start/end with a hyphen.
 */
export function vercelProjectName(input: string): string {
  return slugify(input, { maxLength: 100 }).replace(/-{3,}/g, '--');
}

/** Neon project names are free-form but we keep them slug-shaped. */
export function neonProjectName(input: string): string {
  return slugify(input, { maxLength: 60 });
}

/**
 * R2 / S3 bucket names: 3-63 chars, lowercase letters, digits and hyphens,
 * must start and end with a letter or digit, no consecutive hyphens.
 */
export function bucketName(input: string, suffix = '-files'): string {
  let name = slugify(input, { maxLength: 63 - suffix.length }) + suffix;
  name = name.replace(/-{2,}/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  if (name.length < 3) name = `${name}-app`.slice(0, 63);
  return name.slice(0, 63);
}

/** GitHub repository names allow dots and underscores; keep it conservative. */
export function repoName(input: string): string {
  return (
    input
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 100) || 'app'
  );
}

/** True when the string is a plausible email address. */
export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

/** True when the string parses as an absolute http(s) URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

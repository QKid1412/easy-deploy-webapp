/**
 * robots.txt
 *
 * API routes and the checkout return page are excluded: they are not content,
 * and the success page carries a session id in its query string.
 */
import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  const base = (process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000').replace(/\/$/, '');

  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/api/', '/checkout/'] }],
    sitemap: `${base}/sitemap.xml`,
  };
}

/**
 * Next.js configuration.
 *
 * The security headers are not decoration: they are the difference between a
 * demo and something you can put a real domain on.
 */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  // This example lives inside the vibe-deploy repository, which has its own
  // lockfile. Pinning the tracing root stops Next.js inferring the parent
  // directory as the workspace root.
  outputFileTracingRoot: dirname(fileURLToPath(import.meta.url)),

  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
        ],
      },
    ];
  },
};

export default nextConfig;

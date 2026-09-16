/**
 * Root layout, including the SEO metadata every page inherits.
 *
 * `metadataBase` is read from NEXT_PUBLIC_APP_URL, which vibe-deploy sets to
 * the real deployment URL - that is what makes Open Graph images and canonical
 * links resolve correctly in production without hardcoding a domain.
 */
import type { Metadata, Viewport } from 'next';
import './globals.css';

const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';

export const metadata: Metadata = {
  metadataBase: new URL(appUrl),
  title: {
    default: 'Demo SaaS - deployed with vibe-deploy',
    template: '%s | Demo SaaS',
  },
  description:
    'Reference application for vibe-deploy: Next.js on Vercel with Neon, Drizzle, Stripe, Cloudflare R2 and Resend.',
  applicationName: 'Demo SaaS',
  keywords: ['Next.js', 'Vercel', 'Neon', 'Drizzle', 'Stripe', 'Cloudflare R2', 'Resend'],
  authors: [{ name: 'vibe-deploy' }],
  openGraph: {
    type: 'website',
    url: appUrl,
    siteName: 'Demo SaaS',
    title: 'Demo SaaS - deployed with vibe-deploy',
    description: 'One command from an empty folder to a production URL.',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Demo SaaS - deployed with vibe-deploy',
    description: 'One command from an empty folder to a production URL.',
  },
  robots: { index: true, follow: true },
  alternates: { canonical: '/' },
};

export const viewport: Viewport = {
  themeColor: '#0f172a',
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        <div className="mx-auto flex min-h-screen max-w-3xl flex-col px-5 py-10">
          <header className="mb-10">
            <a href="/" className="text-sm font-semibold tracking-tight text-slate-300 hover:text-white">
              Demo SaaS
            </a>
          </header>

          <main className="flex-1">{children}</main>

          <footer className="mt-16 border-t border-slate-800 pt-6 text-xs text-slate-500">
            Deployed with{' '}
            <span className="font-mono text-slate-400">vibe-deploy</span> &middot;{' '}
            <a href="/api/health" className="hover:text-slate-300">
              health
            </a>
          </footer>
        </div>
      </body>
    </html>
  );
}

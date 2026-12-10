# SEO and AI Discovery

```bash
vibe-deploy seo-check          # report
vibe-deploy seo-check --fix    # create robots, sitemap and llms.txt if missing
```

## Supported frameworks

The framework is detected first, because each one does SEO differently:

| Framework | Where metadata is looked for | Fix creates |
| --- | --- | --- |
| Next.js App Router | `metadata` / `generateMetadata` in `app/**/layout|page` | `app/robots.ts`, `app/sitemap.ts` |
| Next.js Pages Router | `next/head`, `_document`, `next-seo` | `public/robots.txt`, `public/sitemap.xml` |
| Astro, SvelteKit, Nuxt, Remix | `<title>` / `<meta>` in layouts and heads | `public/` (or `static/`) files |
| Vite, plain HTML | `index.html` | `public/` or root files |

A backend-only project (an API, a Python service) has no pages to rank, so
Discovery is reported as not applicable.

## What is checked

| Check | Ready when |
| --- | --- |
| SEO title and description | Both are set at the root |
| Sitemap | `app/sitemap.ts`, `sitemap.xml`, or a sitemap package |
| Robots.txt | Present, and does **not** block the whole site (`Disallow: /` for all agents is flagged) |
| Canonical URLs | `metadataBase`, `alternates.canonical` or `<link rel="canonical">` |
| Open Graph metadata | `openGraph` / `og:` tags |
| Open Graph image | `opengraph-image.*` or `og:image` |
| Structured data | Any `application/ld+json` (optional) |
| Favicon | `app/icon.*`, `favicon.ico`, or a `<link rel="icon">` |
| Production URL | `marketing.siteUrl`, or the address from the last deploy |
| Private routes | `/dashboard`, `/admin`, `/account`... are kept out of robots and sitemap |
| llms.txt | Optional: a plain-text summary for AI assistants |

## The site address

Sitemaps and canonical links need absolute URLs. Vibe Deploy uses, in order:

1. `marketing.siteUrl` in `vibe.config.ts`
2. The production address recorded by the last deploy

```ts
marketing: {
  siteUrl: "https://acme.dev",
}
```

When set, it is also given to the website as `NEXT_PUBLIC_SITE_URL` (or the
framework's public prefix), so generated `robots.ts` / `sitemap.ts` read it.

Without an address, a static `sitemap.xml` cannot be generated; the check
explains why rather than writing a broken file.

## Preview deployments

The generated Next.js `robots.ts` allows crawling only when
`VERCEL_ENV === 'production'`. Preview URLs say `Disallow: /`, so search
engines never index half-finished work.

## Structured data

`vibe-deploy/seo` builds Schema.org JSON-LD from facts you pass. It has no
way to add ratings or reviews, because structured data that claims what the
page does not show can get a site penalised.

```tsx
import { softwareApplication, jsonLd } from 'vibe-deploy/seo';

const data = softwareApplication({
  name: 'Acme',
  applicationCategory: 'BusinessApplication',
  offers: { price: '19.00', priceCurrency: 'USD' }, // only a real price
});

<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(data) }} />
```

Builders: `organization`, `website`, `softwareApplication`, `product`,
`article`, `faqPage`, `breadcrumbList`. A missing required field throws
instead of being guessed. `jsonLd()` escapes `<` so content can never close
the script tag.

## llms.txt

[llms.txt](https://llmstxt.org) is an emerging convention: a short markdown
summary at the site root that AI assistants can read. The fix drafts one from
your README's first paragraph and `package.json` description. Review it
before deploying; it is a draft.

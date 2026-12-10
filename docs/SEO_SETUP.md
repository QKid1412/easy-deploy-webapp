# SEO and AI Discovery

`vibe-deploy marketing-check --only seo [--fix]` runs the Discovery part of
[marketing-check](MARKETING_READINESS.md), which explains statuses, scoring
and fix rules.

## Frameworks

Detected from `package.json` dependencies (static HTML: an `index.html`).

| Framework | Title and description looked for | Fixes |
| --- | --- | --- |
| Next.js App Router (`next` + `app/layout.*` or `src/app/layout.*`) | `export const metadata` with a `description`, or `generateMetadata`, in `app/**/layout\|page` | yes |
| Vite, Astro, Create React App (`react-scripts`), static HTML | Anywhere in the code: a title (`<title>`, `useSeoMeta(`, `<Title>`) and a description (`name="description"`, `description:`, `<NextSeo`, `DefaultSeo`) | yes |
| Next.js Pages Router, SvelteKit, Nuxt, Remix / React Router 7 | same as Vite | checks only |

## What is checked

| Check | Ready when |
| --- | --- |
| SEO title and description | Both found (see the table above) |
| Sitemap | `sitemap.ts`/`.js`/`.xml` or a `sitemap.xml/route.*` handler in `app/` or `src/app/`; `sitemap.xml` (root, `public/`, `static/`); a SvelteKit `src/routes/sitemap.xml/+server.*` or Astro `src/pages/sitemap.xml.*` endpoint; or a package: `next-sitemap`, `@astrojs/sitemap`, `@nuxtjs/sitemap`, `sitemap`, `vite-plugin-sitemap` |
| Robots.txt | A robots file in the same places as the sitemap (`robots.ts`, `robots.txt`, ...), or a package (`@nuxtjs/robots`, `next-sitemap`). `[!]` if it hides the whole site: `Disallow: /` under `User-agent: *`, or a `robots.ts` that disallows `/` without reading the environment |
| Canonical URLs | App Router: `metadataBase` or `alternates.canonical`. Others: `rel="canonical"` or `canonical:` |
| Open Graph metadata | `openGraph` (App Router), or `og:title` / `openGraph` / `ogTitle` |
| Open Graph image | An `opengraph-image.*` / `og-image.*` file, or `og:image` / `openGraph.images` / `ogImage`. Missing is `[!]` |
| Structured data | `application/ld+json`, a schema.org `@context`, or `vibe-deploy/seo` (optional) |
| Favicon | `favicon.*`, `icon.*`, `apple-icon.*`, or `<link rel="icon">` |
| Production URL | `marketing.siteUrl`, the last deploy's address, or code reading `*SITE_URL`, `NEXT_PUBLIC_APP_URL` or `metadataBase` |
| Private pages kept out of search | Shown only when a `robots.txt` exists and has no `Disallow:` line for a private-looking route (`dashboard`, `admin`, `account`, `settings`, `billing`, `auth`, `login`, `signup`, `onboarding`, `checkout`...). Routes come only from route folders (`app/`, `src/app/`, `pages/`, `src/pages/`, `src/routes/`); route groups such as `(auth)` are left out of the URL, as the frameworks do |
| llms.txt | `llms.txt` at the root, in `public/` or `static/` (optional, not scored) |

## The site address

Sitemaps and canonical links need absolute URLs. The address is
`marketing.siteUrl` in `vibe.config.ts`, else the production URL recorded by
the last deploy:

```ts
marketing: {
  siteUrl: "https://acme.dev",
}
```

When `siteUrl` is set, each deploy gives the website `<prefix>SITE_URL`
(see [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md)). Without any
address, a static `sitemap.xml` is not offered rather than written with
broken links.

## Files the fixes create

Paths are inside the website folder.

| Fix | Next.js App Router | Vite, Astro, Create React App, static HTML |
| --- | --- | --- |
| Robots | `app/robots.ts` (`.js` without `tsconfig.json`; `src/app/` if the root layout is there). Disallows everything unless production (`VERCEL_ENV === 'production'`, or `NODE_ENV` when `VERCEL_ENV` is unset); in production allows `/`, disallows the private routes, and points at the sitemap | `public/robots.txt`: `Allow: /`, the private-route rules, and a `Sitemap:` line when the address is known |
| Sitemap | `app/sitemap.ts`: the static public routes found (dynamic `[param]`, private and `@`/`_` folders skipped) | `public/sitemap.xml`; needs the site address. Pages: Astro's `src/pages` (`.astro`, `.md`, `.mdx`, `.html`; dynamic, `_`-prefixed, 404/500 and private pages skipped), otherwise the `.html` files |
| llms.txt | `public/llms.txt` | `public/llms.txt` |

Each private route `/x` gets two rules, `Disallow: /x/` and `Disallow: /x$`,
so `/x` and everything below it are hidden but `/xyz` is not. The generated
Next.js files use `NEXT_PUBLIC_SITE_URL`, else `NEXT_PUBLIC_APP_URL`, else
`https://` + `VERCEL_PROJECT_PRODUCTION_URL` (set by Vercel on every build),
else `http://localhost:3000`.

Static HTML without a `public/` folder gets the files at its root. The robots
and sitemap fixes are not offered when a robots file or sitemap is already
found (any place or package in [What is checked](#what-is-checked)).
Add dynamic routes (`/blog/[slug]`) to the generated sitemap yourself.

[llms.txt](https://llmstxt.org) is a short markdown summary for AI
assistants. The fix drafts one from the `package.json` name and description,
the README's first paragraph and the page list. Review it before deploying.

## Structured data: `vibe-deploy/seo`

Builds Schema.org JSON-LD only from facts you pass.

```tsx
import { softwareApplication, jsonLd } from 'vibe-deploy/seo';

const data = softwareApplication({
  name: 'Acme',
  applicationCategory: 'BusinessApplication',
  offers: { price: '19.00', priceCurrency: 'USD' }, // only a real price
});

<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(data) }} />
```

- Builders: `organization`, `website`, `softwareApplication`, `product`,
  `article`, `faqPage`, `breadcrumbList`.
- A missing required field throws instead of being guessed.
- There is no way to add ratings or reviews: structured data claiming what the
  page does not show can get a site penalised.
- `jsonLd()` escapes `<`, so content cannot close the script tag.

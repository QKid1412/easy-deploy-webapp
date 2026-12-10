/**
 * vibe-deploy/seo - Schema.org structured data built only from facts you pass.
 *
 *   import { organization, website, jsonLd } from 'vibe-deploy/seo';
 *
 *   <script type="application/ld+json"
 *     dangerouslySetInnerHTML={{ __html: jsonLd(website({ name: 'Acme', url: 'https://acme.dev' })) }} />
 *
 * There is deliberately no way to add ratings or reviews: structured data
 * that claims what the page does not show can get a site penalised. Every
 * builder outputs exactly the fields given and nothing invented; a missing
 * required field throws instead of being guessed.
 */

type Json = Record<string, unknown>;

function required(value: string | undefined, field: string, type: string): string {
  if (!value || !value.trim()) throw new Error(`${type}: "${field}" is required`);
  return value;
}

/** Drops undefined values so the output contains only what was provided. */
function compact(object: Json): Json {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0)));
}

export function organization(input: { name: string; url: string; logo?: string; sameAs?: string[] }): Json {
  return compact({
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: required(input.name, 'name', 'Organization'),
    url: required(input.url, 'url', 'Organization'),
    logo: input.logo,
    sameAs: input.sameAs,
  });
}

export function website(input: { name: string; url: string; description?: string }): Json {
  return compact({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: required(input.name, 'name', 'WebSite'),
    url: required(input.url, 'url', 'WebSite'),
    description: input.description,
  });
}

export interface Offer {
  /** As shown on your pricing page, e.g. "19.00". "0" for free. */
  price: string;
  priceCurrency: string;
}

function offer(input: Offer | undefined): Json | undefined {
  if (!input) return undefined;
  return { '@type': 'Offer', price: required(input.price, 'offers.price', 'Offer'), priceCurrency: required(input.priceCurrency, 'offers.priceCurrency', 'Offer') };
}

export function softwareApplication(input: {
  name: string;
  url?: string;
  description?: string;
  /** e.g. "BusinessApplication", "DeveloperApplication". */
  applicationCategory: string;
  operatingSystem?: string;
  /** Only a real price from your pricing page. */
  offers?: Offer;
}): Json {
  return compact({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: required(input.name, 'name', 'SoftwareApplication'),
    url: input.url,
    description: input.description,
    applicationCategory: required(input.applicationCategory, 'applicationCategory', 'SoftwareApplication'),
    operatingSystem: input.operatingSystem ?? 'Web',
    offers: offer(input.offers),
  });
}

export function product(input: { name: string; description?: string; image?: string; url?: string; offers?: Offer }): Json {
  return compact({
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: required(input.name, 'name', 'Product'),
    description: input.description,
    image: input.image,
    url: input.url,
    offers: offer(input.offers),
  });
}

export function article(input: { headline: string; datePublished: string; author: string; dateModified?: string; image?: string; url?: string }): Json {
  return compact({
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: required(input.headline, 'headline', 'Article'),
    datePublished: required(input.datePublished, 'datePublished', 'Article'),
    dateModified: input.dateModified,
    author: { '@type': 'Person', name: required(input.author, 'author', 'Article') },
    image: input.image,
    url: input.url,
  });
}

/** Only questions and answers that are visible on the page. */
export function faqPage(items: Array<{ question: string; answer: string }>): Json {
  if (items.length === 0) throw new Error('FAQPage: at least one question is required');
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: required(item.question, 'question', 'FAQPage'),
      acceptedAnswer: { '@type': 'Answer', text: required(item.answer, 'answer', 'FAQPage') },
    })),
  };
}

export function breadcrumbList(items: Array<{ name: string; url: string }>): Json {
  if (items.length === 0) throw new Error('BreadcrumbList: at least one item is required');
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: required(item.name, 'name', 'BreadcrumbList'),
      item: required(item.url, 'url', 'BreadcrumbList'),
    })),
  };
}

/**
 * Serialises for a <script type="application/ld+json"> tag, escaping "<" so
 * the content can never close the script element early.
 */
export function jsonLd(data: Json | Json[]): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

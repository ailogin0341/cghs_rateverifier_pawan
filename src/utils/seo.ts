export const PORTAL_PRODUCTION_ORIGIN = 'https://cghs-rateverifier-pawan.vercel.app';

export const HOME_SEO = {
  title: 'CISF Medical Claim Portal – ASG Nagpur',
  description:
    'Check CISF ASG Nagpur medical claim status online, download medical reimbursement forms and access claim information and the portal user guide.',
  canonical: `${PORTAL_PRODUCTION_ORIGIN}/`,
  robots: 'index, follow',
} as const;

export const ABOUT_SEO = {
  title: 'About CISF Medical Claim Portal | CISF Unit ASG Nagpur',
  description:
    'Overview, key features and transparency mission of the CISF Medical Claim Portal for CISF Unit ASG Nagpur personnel, developed by ASI/Min Pawan Kumar Choubey.',
  canonical: `${PORTAL_PRODUCTION_ORIGIN}/about`,
  robots: 'index, follow',
} as const;

export const USER_GUIDE_SEO = {
  title: 'CISF Medical Claim Status & Form Download | User Guide',
  description:
    'Step-by-step instructions for checking CISF Nagpur medical claim status, downloading medical claim PDF forms and accessing role-based portal workflows.',
  canonical: `${PORTAL_PRODUCTION_ORIGIN}/user-guide`,
  robots: 'index, follow',
} as const;

function upsertMetaTag(
  selectorAttr: 'name' | 'property',
  attrValue: string,
  content: string
): void {
  if (typeof document === 'undefined') return;
  let el = document.querySelector<HTMLMetaElement>(`meta[${selectorAttr}="${attrValue}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(selectorAttr, attrValue);
    document.head.appendChild(el);
  }
  if (el.getAttribute('content') !== content) {
    el.setAttribute('content', content);
  }
}

function upsertCanonicalLink(href: string): void {
  if (typeof document === 'undefined') return;
  let link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  if (link.getAttribute('href') !== href) {
    link.setAttribute('href', href);
  }
}

export function applyDocumentSeo(opts: {
  title: string;
  description?: string;
  canonical?: string;
  robots: 'index, follow' | 'noindex, nofollow';
}): void {
  if (typeof document === 'undefined') return;
  if (document.title !== opts.title) {
    document.title = opts.title;
  }
  // Never index copies served from a preview or development origin.
  const isProductionOrigin = typeof window !== 'undefined' &&
    window.location.origin === PORTAL_PRODUCTION_ORIGIN;
  upsertMetaTag('name', 'robots', isProductionOrigin ? opts.robots : 'noindex, nofollow');
  if (opts.description) {
    upsertMetaTag('name', 'description', opts.description);
    upsertMetaTag('property', 'og:description', opts.description);
    upsertMetaTag('name', 'twitter:description', opts.description);
  }
  upsertMetaTag('property', 'og:title', opts.title);
  upsertMetaTag('name', 'twitter:title', opts.title);
  if (opts.canonical) {
    upsertCanonicalLink(opts.canonical);
    upsertMetaTag('property', 'og:url', opts.canonical);
  }
}

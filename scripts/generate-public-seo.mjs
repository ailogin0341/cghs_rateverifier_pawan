// Generate route-specific initial HTML from the Vite output without executing
// React, opening Supabase, or rendering any personnel or claim information.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { HOME_SEO, ABOUT_SEO, USER_GUIDE_SEO } from '../src/utils/seo.ts';

const root = resolve('dist');
const source = await readFile(resolve(root, 'index.html'), 'utf8');
const preview = ['preview', 'development'].includes(process.env.VERCEL_ENV ?? '');
const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function replaceOne(html, re, replacement) {
  if (!re.test(html)) throw new Error('Expected SEO element missing: ' + re);
  return html.replace(re, () => replacement);
}
function render(meta, pageType) {
  let html = replaceOne(source, /<title>[^<]*<\/title>/, '<title>' + escape(meta.title) + '</title>');
  for (const [attr, name, value] of [
    ['name', 'description', meta.description],
    ['name', 'robots', preview ? 'noindex, nofollow' : meta.robots],
    ['property', 'og:title', meta.title],
    ['property', 'og:description', meta.description],
    ['property', 'og:url', meta.canonical],
    ['name', 'twitter:title', meta.title],
    ['name', 'twitter:description', meta.description],
  ]) {
    const pattern = new RegExp('<meta\\s+' + attr + '="' + name + '"[^>]*>', 'i');
    html = replaceOne(html, pattern, '<meta ' + attr + '="' + name + '" content="' + escape(value) + '" />');
  }
  html = replaceOne(html, /<link\s+rel="canonical"[^>]*>/i,
    '<link rel="canonical" href="' + escape(meta.canonical) + '" />');
  if (pageType) {
    const schema = {
      '@context': 'https://schema.org',
      '@type': pageType,
      '@id': meta.canonical + '#webpage',
      url: meta.canonical,
      name: meta.title,
      description: meta.description,
      isPartOf: { '@id': HOME_SEO.canonical + '#website' },
    };
    html = replaceOne(html, /<script\s+type="application\/ld\+json">[\s\S]*?<\/script>/i,
      '<script type="application/ld+json">' + JSON.stringify(schema).replaceAll('<', '\\u003c') + '</script>');
  }
  return html;
}

await mkdir(resolve(root, 'seo-pages'), { recursive: true });
await writeFile(resolve(root, 'index.html'), render(HOME_SEO), 'utf8');
await writeFile(resolve(root, 'seo-pages/about.html'), render(ABOUT_SEO, 'AboutPage'), 'utf8');
await writeFile(resolve(root, 'seo-pages/user-guide.html'), render(USER_GUIDE_SEO, 'WebPage'), 'utf8');
if (preview) await writeFile(resolve(root, 'robots.txt'), 'User-agent: *\nDisallow: /\n', 'utf8');
console.log('Generated public route metadata (no application rendering).');

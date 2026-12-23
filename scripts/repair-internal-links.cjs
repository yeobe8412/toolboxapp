'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { redirects } = require('../vercel.json');

const origin = 'https://www.toolboxapp.cc';
const languages = { en: '/', es: '/es/', de: '/de/', 'x-default': '/' };
const toolsPattern = /\bconst tools=(\[.*?\]);/;
const calculatorPath = /^\/(?:de\/|es\/)?calculator\/([a-z0-9_]+)\/$/;
const deCategories = '/de/calculator/categories/';

function readTools(html) {
  const block = html.match(toolsPattern);
  if (!block) throw new Error('Missing search data');
  return JSON.parse(block[1]);
}

module.exports = function repairLinks(out) {
  const fileFor = url => path.join(out, url, 'index.html');
  const pages = new Set();
  function collect(dir, prefix) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) collect(path.join(dir, item.name), prefix + item.name + '/');
      else if (item.name === 'index.html') pages.add(prefix);
    }
  }
  collect(out, '/');

  // Only follow literal, internal aliases whose targets exist in this build.
  const aliases = new Map();
  for (const { source, destination } of redirects) {
    if (!/^\/[a-z0-9_/-]+\/$/.test(source) || !pages.has(destination)) continue;
    if (pages.has(source)) throw new Error('Redirect would shadow ' + source);
    aliases.set(source, destination);
  }

  // German category pages include the complete tool lists, even for batches
  // that were not added to the homepage search data.
  const home = fs.readFileSync(fileFor('/de/'), 'utf8');
  const tools = new Map(readTools(home).map(tool => [tool.url, tool]));
  const categoryFor = new Map();
  const categoryLinks = /<a class="category-link" href="(\/de\/calculator\/categories\/[^"]+\/)">([^<]+)<\/a>/g;
  for (const [, url, title] of home.matchAll(categoryLinks)) {
    const category = title.replace(/&amp;/g, '&');
    for (const tool of readTools(fs.readFileSync(fileFor(url), 'utf8'))) {
      if (!pages.has(tool.url) || !tool.url.startsWith('/de/calculator/')) {
        throw new Error('Invalid category entry ' + tool.url);
      }
      categoryFor.set(tool.url, url);
      if (!tools.has(tool.url)) tools.set(tool.url, { name: tool.name, category, url: tool.url });
    }
  }
  const deTools = [...pages].filter(p => p.startsWith('/de/') && calculatorPath.test(p));
  if (deTools.length !== tools.size || deTools.some(p => !tools.has(p) || !categoryFor.has(p))) {
    throw new Error('German search data and category lists must cover every calculator');
  }

  // A few /de/ routes contain copies of the Spanish HTML. They already
  // declare the Spanish canonical. Never publish them as German alternates.
  // The exception retires automatically as the actual translations arrive.
  const untranslated = new Map();
  for (const url of deTools) {
    const html = fs.readFileSync(fileFor(url), 'utf8');
    const spanish = url.replace(/^\/de\//, '/es/');
    if (/<html\b[^>]*\blang="es"/i.test(html) && pages.has(spanish) &&
        html.includes('rel="canonical" href="' + origin + spanish + '"')) {
      untranslated.set(url, spanish);
    }
  }
  function catalogEntry(tool) {
    const url = untranslated.get(tool.url);
    return url ? { ...tool, name: tool.name + ' (ES)', url } : tool;
  }
  const sitemapPath = path.join(out, 'de', 'sitemap.xml');
  const xml = fs.readFileSync(sitemapPath, 'utf8');
  const filtered = xml.replace(/^[ \t]*<url>\s*<loc>([^<]+)<\/loc>\s*<\/url>\r?\n?/gm,
    (block, loc) => loc.startsWith(origin) && untranslated.has(loc.slice(origin.length)) ? '' : block);
  if (filtered !== xml) fs.writeFileSync(sitemapPath, filtered, 'utf8');

  let changed = 0, repaired = 0, added = 0, breadcrumbs = 0;
  for (const url of pages) {
    const file = fileFor(url);
    const original = fs.readFileSync(file, 'utf8');
    const match = calculatorPath.exec(url);
    let html = original;
    if (url === '/de/' || url.startsWith(deCategories)) {
      const catalog = url === '/de/' ? [...tools.values()] : readTools(original);
      const data = JSON.stringify(catalog.map(catalogEntry)).replace(/</g, '\\u003c');
      html = html.replace(toolsPattern, () => 'const tools=' + data + ';');
    }

    // Match whole paths, including canonical, Open Graph and JSON-LD URLs.
    // Do not replace path fragments inside other languages or expressions.
    html = html.replace(/(["'])(https?:\/\/(?:www\.)?toolboxapp\.cc)?(\/[a-z0-9_/-]*\/)\1/g,
      (all, quote, host, pathname) => {
        const target = aliases.get(pathname) || pathname;
        if (!pages.has(target) || (!host && target === pathname)) return all;
        const next = quote + (host ? origin : '') + target + quote;
        if (next !== all) repaired++;
        return next;
      });

    if (categoryFor.has(url)) {
      // Some breadcrumb anchors contain a translated label as their href.
      html = html.replace(/(<a\b[^>]*?\bhref=")([^"/:?#]+)("[^>]*>)([^<]+)(<\/a>)/gi,
        (all, start, label, end, text, close) => {
          if (label !== text || !label.includes(' ')) return all;
          breadcrumbs++;
          const category = categoryFor.get(url);
          if (!category.startsWith(deCategories)) throw new Error('Bad breadcrumb for ' + url);
          return start + category + end + text + close;
        });
      html = html.replace(/<link rel="icon" href="\/favicon\.ico" sizes="any" \/>[\s]*<link rel="apple-touch-icon" href="\/apple-touch-icon\.png" \/>/g,
        '<link rel="icon" href="/favicon.svg" type="image/svg+xml" />');
    }

    if (match) {
      const slug = match[1];
      const seen = new Set();
      const targetFor = lang => languages[lang] + 'calculator/' + slug + '/';
      html = html.replace(/<link\b[^>]*\bhreflang="(en|de|es|x-default)"[^>]*>/gi, (tag, lang) => {
        const target = targetFor(lang);
        if (untranslated.has(target)) return '';
        if (!pages.has(target) || seen.has(lang)) throw new Error('Invalid alternate at ' + url);
        seen.add(lang);
        return tag.replace(/\bhref="[^"]*"/, 'href="' + origin + target + '"');
      });
      for (const lang of Object.keys(languages)) {
        if (seen.has(lang)) continue;
        const target = targetFor(lang);
        if (!pages.has(target) || untranslated.has(target)) continue;
        const link = '<link rel="alternate" hreflang="' + lang + '" href="' + origin + target + '" />';
        html = html.replace(/<link\b[^>]*hreflang="x-default"[^>]*>|<\/head>/i, tag => link + '\n  ' + tag);
        added++;
      }
      const canonical = html.match(/<link\b[^>]*\brel="canonical"[^>]*>/i)?.[0];
      if (!canonical?.includes('href="' + origin + (untranslated.get(url) || url) + '"')) {
        throw new Error('Unexpected canonical at ' + url);
      }
    }
    if (html !== original) {
      fs.writeFileSync(file, html, 'utf8');
      changed++;
    }
  }
  console.log({ changed, repaired, breadcrumbs, added, germanSearch: tools.size, spanishFallbacks: untranslated.size });
};

import { deriveCv, normalize, resolveLocale } from '@takuhon/core';
import type { LocalizedTakuhon, Takuhon } from '@takuhon/core';
import { describe, expect, it } from 'vitest';

import { renderProfileHtml } from '../html/build-html.js';
import { renderCvHtml } from '../html/cv-html.js';
import { safeUrl } from '../html/html-helpers.js';

/** The scheme a browser gives `href`, per the WHATWG URL parser. */
function resolvedProtocol(href: string): string {
  return new URL(href, 'https://site.invalid/').protocol;
}

// Each value reads as relative to a scheme regex run on the raw string, yet a
// browser resolves it to `javascript:`: it drops ASCII tab and newlines
// anywhere in a URL, and C0 controls and spaces at either end. (No fixture
// starts with NUL: an HTML attribute turns NUL into U+FFFD, which the URL
// parser keeps, so such a value would not resolve to `javascript:` in a page.)
const DISGUISED_JAVASCRIPT: (readonly [string, string])[] = [
  ['a tab inside the scheme', 'java\tscript:alert(1)'],
  ['a line feed inside the scheme', 'java\nscript:alert(1)'],
  ['a carriage return inside the scheme', 'java\rscript:alert(1)'],
  ['a leading C0 control', '\x01javascript:alert(1)'],
  ['leading backspace and U+001F', '\x08\x1fjavascript:alert(1)'],
  ['a tab inside a mixed-case scheme', 'JaVa\tScRiPt:alert(1)'],
];

// `trim()` removes the no-break space but stops at the control character, so a
// check that trims first and then emits the trimmed value hands the browser
// `\x01javascript:`.
const NBSP_THEN_CONTROL = '\u00a0\x01javascript:alert(1)';

describe('safeUrl()', () => {
  it.each(DISGUISED_JAVASCRIPT)('rejects javascript: hidden by %s', (_label, url) => {
    // The fixture really is a javascript: link once a browser parses it.
    expect(resolvedProtocol(url)).toBe('javascript:');
    expect(safeUrl(url)).toBeUndefined();
  });

  it('rejects javascript: behind a no-break space and a C0 control', () => {
    expect(resolvedProtocol(NBSP_THEN_CONTROL.trim())).toBe('javascript:');
    expect(safeUrl(NBSP_THEN_CONTROL)).toBeUndefined();
  });

  it.each([
    ['leading spaces', '   javascript:alert(1)'],
    ['an uppercase scheme', 'JAVASCRIPT:alert(1)'],
    ['a trailing C0 control', 'javascript:alert(1)\x01'],
  ])('rejects javascript: with %s', (_label, url) => {
    expect(safeUrl(url)).toBeUndefined();
  });

  it('rejects other executable schemes hidden the same way', () => {
    expect(resolvedProtocol('vb\nscript:msgbox(1)')).toBe('vbscript:');
    expect(safeUrl('vb\nscript:msgbox(1)')).toBeUndefined();
    expect(resolvedProtocol('da\tta:text/html,x')).toBe('data:');
    expect(safeUrl('da\tta:text/html,x')).toBeUndefined();
  });

  it.each([
    'https://example.com',
    'HTTPS://Example.com/a?b=c#d',
    'http://example.com/path',
    'mailto:pat@example.com',
    '/relative/path',
    'relative/path',
    '//cdn.example.com/x.png',
    '#section',
    '?q=1',
  ])('keeps the valid URL %s unchanged', (url) => {
    expect(safeUrl(url)).toBe(url);
  });

  it('returns the form a browser resolves: ends stripped, tab and newlines removed', () => {
    expect(safeUrl('  https://example.com  ')).toBe('https://example.com');
    expect(safeUrl('\x01https://example.com\x01')).toBe('https://example.com');
    expect(safeUrl('https://exa\nmple.com/a\tb')).toBe('https://example.com/ab');
  });
});

/** Every `href`/`src` value in `html`, with the five escapes undone. */
function attributeUrls(html: string): string[] {
  return [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((m) =>
    (m[1] ?? '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'),
  );
}

/** An unvalidated document whose entry and link URLs carry `url`. */
function localizedWithUrl(url: string): LocalizedTakuhon {
  const doc = {
    schemaVersion: '0.5.0',
    profile: { displayName: { en: 'Pat Rivera' }, tagline: { en: 'Maintainer' } },
    links: [{ id: 'x', type: 'website', url, label: { en: 'Evil link' }, featured: true }],
    careers: [
      {
        id: 'job',
        organization: { en: 'Acme' },
        role: { en: 'Engineer' },
        startDate: '2020-01',
        url,
      },
    ],
    projects: [],
    skills: [],
    contact: {},
    settings: { defaultLocale: 'en', availableLocales: ['en'] },
    meta: { contentLicense: { spdxId: 'CC0-1.0' } },
  } as unknown as Takuhon;
  return resolveLocale(normalize(doc), 'en');
}

const RENDERED_CASES: (readonly [string, string])[] = [
  ...DISGUISED_JAVASCRIPT,
  ['a no-break space before a C0 control', NBSP_THEN_CONTROL],
];

describe('renderers with a disguised javascript: URL', () => {
  it.each(RENDERED_CASES)('the profile page emits no javascript: href for %s', (_label, url) => {
    const html = renderProfileHtml({
      localized: localizedWithUrl(url),
      alternates: [],
      localeNav: [],
      jsonLd: false,
    });
    for (const value of attributeUrls(html)) {
      expect(resolvedProtocol(value)).not.toBe('javascript:');
    }
    // The labels survive as plain text.
    expect(html).toContain('Evil link');
    expect(html).toContain('Engineer');
  });

  it.each(RENDERED_CASES)('the CV emits no javascript: href for %s', (_label, url) => {
    const html = renderCvHtml(deriveCv(localizedWithUrl(url)));
    for (const value of attributeUrls(html)) {
      expect(resolvedProtocol(value)).not.toBe('javascript:');
    }
    expect(html).toContain('Engineer');
  });
});

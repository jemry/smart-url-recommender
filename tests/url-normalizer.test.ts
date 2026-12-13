import { describe, expect, it } from 'vitest';
import { normalizeUrl } from '../src/shared/url-normalizer';

describe('url-normalizer', () => {
  it('sorts query params canonically and strips global tracking params', () => {
    const a = normalizeUrl('https://example.com/path?b=2&a=1');
    const b = normalizeUrl(
      'https://example.com/path?a=1&b=2&utm_source=twitter&utm_medium=social&fbclid=xyz&spm=123',
    );
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a?.normalizedUrl).toBe('https://example.com/path?a=1&b=2');
    expect(b?.normalizedUrl).toBe(a?.normalizedUrl);
  });

  it('normalizes trailing slashes, lowercase host, and default ports', () => {
    const a = normalizeUrl('HTTPS://Example.COM:443/docs/guide///');
    const b = normalizeUrl('https://example.com/docs/guide');
    expect(a?.normalizedUrl).toBe('https://example.com/docs/guide');
    expect(a?.normalizedUrl).toBe(b?.normalizedUrl);

    const root = normalizeUrl('https://example.com/');
    expect(root?.normalizedUrl).toBe('https://example.com');
  });

  it('preserves semantic SPA hashes while stripping section anchors', () => {
    const spaRoute = normalizeUrl('https://console.test.com/#/space/1/orders');
    const hashTab = normalizeUrl('https://console.test.com/dashboard#tab=metrics');
    const anchor = normalizeUrl('https://docs.test.com/api#section-2');

    expect(spaRoute?.normalizedUrl).toBe('https://console.test.com/#/space/1/orders');
    expect(hashTab?.normalizedUrl).toBe('https://console.test.com/dashboard#tab=metrics');
    expect(anchor?.normalizedUrl).toBe('https://docs.test.com/api');
  });

  it('filters browser internal protocols, OAuth/SSO callbacks, and blocked domains', () => {
    expect(normalizeUrl('chrome://settings/passwords')).toBeNull();
    expect(normalizeUrl('chrome-extension://abcdef/popup.html')).toBeNull();
    expect(normalizeUrl('about:blank')).toBeNull();
    expect(normalizeUrl('file:///Users/test/report.html')).toBeNull();
    expect(
      normalizeUrl('file:///Users/test/report.html', { includeFileUrls: true }),
    ).not.toBeNull();

    expect(
      normalizeUrl('https://app.company.com/oauth2/callback?code=abc&state=123'),
    ).toBeNull();
    expect(
      normalizeUrl('https://app.company.com/page?code=abc&state=123'),
    ).toBeNull();
    expect(
      normalizeUrl('https://sub.bank.com/account', {
        blockedDomains: ['*.bank.com'],
      }),
    ).toBeNull();
  });
});

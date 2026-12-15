import { describe, expect, it } from 'vitest';
import {
  classifyParamHeuristically,
  matchDomainPattern,
  matchesAnyDomainPattern,
  normalizeDomainPatternInput,
  updateDomainParamStats,
} from '../src/shared/site-rules';
import type { DomainProfile, SiteRule } from '../src/shared/types';
import { normalizeUrl } from '../src/shared/url-normalizer';

describe('site-rules & heuristic parameter governance', () => {
  it('applies explicit keepParams, dropParams, appKeyParams, and extracts paramTokens', () => {
    const rules: SiteRule[] = [
      {
        domainPattern: 'console.example.com',
        keepParams: ['spaceId', 'appId', 'tab'],
        dropParams: ['page', 't', 'timeRange'],
        appKeyParams: ['spaceId', 'appId'],
        keepHashPatterns: ['^#panel='],
        exemptDomainCap: true,
      },
    ];

    const res = normalizeUrl(
      'https://console.example.com/?spaceId=s1&appId=order&tab=deploy&page=3&t=170001&timeRange=7d#panel=cpu',
      { siteRules: rules },
    );

    expect(res).not.toBeNull();
    expect(res?.normalizedUrl).toBe(
      'https://console.example.com/?appId=order&spaceId=s1&tab=deploy#panel=cpu',
    );
    expect(res?.appKey).toBe('console.example.com::appid=order&spaceid=s1');
    expect(res?.paramTokens).toContain('order');
    expect(res?.paramTokens).toContain('deploy');
    expect(res?.paramTokens).toContain('s1');
  });

  it('heuristically retains recurring enum params and strips high-cardinality ephemeral params', () => {
    const domainProfile: DomainProfile = {
      domain: 'paas.internal.io',
      visitCount: 0,
      decayedFreq: 0,
      lastVisitAt: Date.now(),
      paramStats: {},
    };

    const tabs = ['overview', 'deploy', 'monitor', 'logs'];
    const now = Date.now();

    // Simulate 50 visits where `tab` cycles across 4 enum values and `cursor` is unique every time
    for (let i = 0; i < 50; i++) {
      const tabVal = tabs[i % tabs.length];
      const cursorVal = `cur_${i}_${Math.random().toString(36).slice(2, 10)}`;
      updateDomainParamStats(
        domainProfile,
        [
          ['tab', tabVal],
          ['cursor', cursorVal],
        ],
        now + i * 1000,
      );
    }

    expect(classifyParamHeuristically('tab', domainProfile)).toBe('identity');
    expect(classifyParamHeuristically('cursor', domainProfile)).toBe('ephemeral');

    // Now normalize 50 new URLs and verify they converge to exactly 4 unique URLs
    const converged = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const url = `https://paas.internal.io/app?tab=${tabs[i % tabs.length]}&cursor=uniq_${i}`;
      const norm = normalizeUrl(url, { domainProfile });
      expect(norm).not.toBeNull();
      converged.add(norm!.normalizedUrl);
    }

    expect(converged.size).toBe(4);
    expect(converged.has('https://paas.internal.io/app?tab=deploy')).toBe(true);
  });

  it('never drops protected identity params like appName even with >30 apps, and governs SPA hash query params', () => {
    const dp: DomainProfile = {
      domain: 'console.example.com',
      visitCount: 40,
      decayedFreq: 40,
      lastVisitAt: Date.now(),
      paramStats: {},
    };
    const now = Date.now();
    for (let i = 0; i < 40; i++) {
      updateDomainParamStats(dp, [['appName', `svc-${i}`]], now + i * 1000);
    }
    expect(dp.paramStats.appname.overflowed).toBe(true);
    expect(classifyParamHeuristically('appName', dp)).toBe('identity');

    const rules: SiteRule[] = [
      {
        domainPattern: 'console.example.com',
        keepParams: ['appName'],
        dropParams: ['page', 't'],
        appKeyParams: ['appName'],
        exemptDomainCap: true,
      },
    ];

    const hashSpa = normalizeUrl(
      'https://console.example.com/#/console/app?appName=shop-order&page=3&t=1700001',
      { siteRules: rules, domainProfile: dp },
    );
    expect(hashSpa?.normalizedUrl).toBe(
      'https://console.example.com/#/console/app?appName=shop-order',
    );
    expect(hashSpa?.appKey).toBe('console.example.com::appname=shop-order');
    expect(hashSpa?.paramTokens).toContain('shop');
    expect(hashSpa?.paramTokens).toContain('order');
  });

  it('supports optional port restrictions in domain patterns while keeping bare domains port-agnostic', () => {
    // Port-specific rule only matches that exact port
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1:3000', '3000')).toBe(true);
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1:3000', '8080')).toBe(false);
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1:3000', '80')).toBe(false);
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1:3000')).toBe(false);

    // Bare domain rule matches all ports
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1', '3000')).toBe(true);
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1', '8080')).toBe(true);
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1', '80')).toBe(true);
    expect(matchDomainPattern('127.0.0.1', '127.0.0.1')).toBe(true);

    // Wildcards, CIDR, and IPv6 with ports
    expect(matchDomainPattern('api.dev.local', '*.dev.local:8080', '8080')).toBe(true);
    expect(matchDomainPattern('api.dev.local', '*.dev.local:8080', '9000')).toBe(false);
    expect(matchDomainPattern('192.168.1.10', '192.168.0.0/16:3000', '3000')).toBe(true);
    expect(matchDomainPattern('192.168.1.10', '192.168.0.0/16:3000', '3001')).toBe(false);
    expect(matchDomainPattern('10.2.3.4', '10.*:5173', '5173')).toBe(true);
    expect(matchDomainPattern('[::1]', '[::1]:3000', '3000')).toBe(true);
    expect(matchDomainPattern('[::1]', '[::1]:3000', '4000')).toBe(false);
    expect(matchDomainPattern('[::1]', '::1', '3000')).toBe(true);

    // URL-aware list matching (including default http:80 / https:443)
    expect(
      matchesAnyDomainPattern('example.com', 'http://example.com/a', ['example.com:80']),
    ).toBe(true);
    expect(
      matchesAnyDomainPattern('example.com', 'https://example.com/a', ['example.com:80']),
    ).toBe(false);
    expect(
      matchesAnyDomainPattern('example.com', 'https://example.com/a', ['example.com:443']),
    ).toBe(true);

    // Input normalization & port validation
    expect(normalizeDomainPatternInput('http://127.0.0.1:3000/dashboard?x=1')).toBe(
      '127.0.0.1:3000',
    );
    expect(normalizeDomainPatternInput('HTTPS://Example.COM/path')).toBe('example.com');
    expect(normalizeDomainPatternInput('192.168.0.0/16:8080')).toBe('192.168.0.0/16:8080');
    expect(normalizeDomainPatternInput('127.0.0.1:0')).toBeNull();
    expect(normalizeDomainPatternInput('127.0.0.1:70000')).toBeNull();
    expect(normalizeDomainPatternInput('127.0.0.1:abc')).toBeNull();
  });
});

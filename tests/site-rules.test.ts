import { describe, expect, it } from 'vitest';
import {
  classifyParamHeuristically,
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
});

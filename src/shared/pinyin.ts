import { pinyin } from 'pinyin-pro';

export interface PinyinFields {
  pinyinFull: string;
  pinyinAbbr: string;
}

const HAS_CJK_RE = /[\u4e00-\u9fff]/;

/**
 * Pre-computes full pinyin and initial-letter abbreviations for offline storage.
 * Never called during hot search execution.
 */
export function computePinyinFields(
  title: string,
  alias?: string,
  bookmarkPath?: string,
  bookmarkTitle?: string,
): PinyinFields {
  const combined = [
    alias?.trim(),
    bookmarkPath?.trim(),
    bookmarkTitle?.trim(),
    title?.trim(),
  ]
    .filter(Boolean)
    .join(' ');
  if (!combined) {
    return { pinyinFull: '', pinyinAbbr: '' };
  }

  if (!HAS_CJK_RE.test(combined)) {
    const cleaned = combined.toLowerCase();
    const words = cleaned.split(/[^a-z0-9]+/).filter(Boolean);
    return {
      pinyinFull: words.join(''),
      pinyinAbbr: words.map((w) => w[0]).join(''),
    };
  }

  const fullArr = pinyin(combined, {
    toneType: 'none',
    type: 'array',
    nonZh: 'consecutive',
  });

  const fullTokens: string[] = [];
  const abbrTokens: string[] = [];

  for (const rawToken of fullArr) {
    const token = rawToken.trim().toLowerCase();
    if (!token) continue;
    const alnumParts = token.split(/[^a-z0-9]+/).filter(Boolean);
    for (const part of alnumParts) {
      fullTokens.push(part);
      abbrTokens.push(part[0]);
    }
  }

  return {
    pinyinFull: fullTokens.join(''),
    pinyinAbbr: abbrTokens.join(''),
  };
}

function decodeSafe(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function extractQueryTokens(query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const raw = q.split(/\s+/).filter(Boolean);
  const sub = q.split(/[\s\-_/\\:]+/).filter((t) => t.length >= 2);
  return Array.from(new Set([...raw, ...sub])).sort(
    (a, b) => b.length - a.length,
  );
}

/**
 * Formats a URL (without protocol) for compact UI display while guaranteeing
 * that any substring matching `query` remains visible instead of being clipped off.
 */
export function formatSmartUrlDisplay(
  rawOrNormalizedUrl: string,
  query: string,
  maxLen = 68,
): string {
  const noProto = decodeSafe(rawOrNormalizedUrl)
    .replace(/^https?:\/\//i, '')
    .replace(/\/$/, '');

  if (noProto.length <= maxLen) {
    return noProto;
  }

  const slashIdx = noProto.indexOf('/');
  const queryIdx = noProto.indexOf('?');
  const hashIdx = noProto.indexOf('#');
  const boundaryCandidates = [slashIdx, queryIdx, hashIdx].filter((i) => i !== -1);
  const hostEnd =
    boundaryCandidates.length > 0 ? Math.min(...boundaryCandidates) : noProto.length;
  const host = noProto.slice(0, hostEnd);
  const rest = noProto.slice(hostEnd);

  const tokens = extractQueryTokens(query);
  const restLower = rest.toLowerCase();

  let hitStart = -1;
  let hitLen = 0;
  for (const token of tokens) {
    const idx = restLower.indexOf(token);
    if (idx !== -1) {
      hitStart = idx;
      hitLen = token.length;
      break;
    }
  }

  // If no match in path/query/hash or the match is already comfortably near the start, simple tail truncation works
  if (hitStart === -1 || host.length + hitStart + hitLen <= maxLen - 2) {
    return `${noProto.slice(0, maxLen - 1)}…`;
  }

  // Keep domain + ellipsis + centered window around the matched substring in path/query/hash
  const prefix = `${host}/…`;
  const budget = Math.max(16, maxLen - prefix.length);
  const contextBefore = Math.min(10, Math.floor((budget - hitLen) / 3));
  const sliceStart = Math.max(0, hitStart - Math.max(0, contextBefore));
  const sliceEnd = Math.min(rest.length, sliceStart + budget);
  const tailEllipsis = sliceEnd < rest.length ? '…' : '';

  return `${prefix}${rest.slice(sliceStart, sliceEnd)}${tailEllipsis}`;
}

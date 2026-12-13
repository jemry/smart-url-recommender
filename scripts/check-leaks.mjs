import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const args = new Set(process.argv.slice(2));
const scanGitHistory = args.has('--git');

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'release',
  '.vite',
  'coverage',
]);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.zip',
  '.gz',
  '.woff',
  '.woff2',
  '.ttf',
  '.pdf',
]);

// Generic high-signal patterns safe to keep in a public repository
const SECRET_RULES = [
  { name: 'Private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'OpenAI/Anthropic-style API key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z\-_]{35}\b/g },
  { name: 'Slack token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'Bearer token literal', re: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g },
];

const LOCAL_PATH_RE =
  /(?:\/Users\/(?!test\/|yourname\/|username\/|example\/)[A-Za-z0-9._-]+\/|\/home\/(?!runner\/|test\/|user\/|ubuntu\/)[A-Za-z0-9._-]+\/|C:\\Users\\(?!test\\|user\\)[A-Za-z0-9._-]+\\)/g;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const ALLOWED_EMAIL_DOMAINS = new Set([
  'users.noreply.github.com',
  'example.com',
  'example.org',
  'example.net',
  'localhost',
]);

const SENSITIVE_PNG_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);

function redact(value) {
  if (value.length <= 10) return `${value.slice(0, 3)}***`;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function loadCustomDenylist() {
  const entries = [];
  const localFile = path.join(root, '.leak-denylist.local');
  if (fs.existsSync(localFile)) {
    const lines = fs.readFileSync(localFile, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      entries.push({ source: '.leak-denylist.local', pattern: line });
    }
  }
  const envRaw = process.env.LEAK_DENYLIST;
  if (envRaw) {
    for (const part of envRaw.split(',')) {
      const term = part.trim();
      if (term) entries.push({ source: 'LEAK_DENYLIST', pattern: term });
    }
  }
  return entries.map((item) => {
    const escaped = item.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return {
      source: item.source,
      label: item.pattern,
      re: new RegExp(escaped, 'gi'),
    };
  });
}

function listProjectFiles() {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
    );
    return out
      .split('\0')
      .filter(Boolean)
      .filter((rel) => fs.existsSync(path.join(root, rel)));
  } catch {
    const results = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          results.push(path.relative(root, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(root);
    return results;
  }
}

function scanTextContent(label, text, customRules, findings) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(line);
      if (m) {
        findings.push({
          location: `${label}:${lineNo}`,
          rule: rule.name,
          sample: redact(m[0]),
        });
      }
    }

    LOCAL_PATH_RE.lastIndex = 0;
    const pathMatch = LOCAL_PATH_RE.exec(line);
    if (pathMatch) {
      findings.push({
        location: `${label}:${lineNo}`,
        rule: 'Local filesystem user path',
        sample: pathMatch[0],
      });
    }

    EMAIL_RE.lastIndex = 0;
    let emailMatch;
    while ((emailMatch = EMAIL_RE.exec(line)) !== null) {
      const domain = emailMatch[1].toLowerCase();
      if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
        findings.push({
          location: `${label}:${lineNo}`,
          rule: 'Non-noreply email address',
          sample: redact(emailMatch[0]),
        });
      }
    }

    for (const custom of customRules) {
      custom.re.lastIndex = 0;
      const cm = custom.re.exec(line);
      if (cm) {
        findings.push({
          location: `${label}:${lineNo}`,
          rule: `Custom denylist (${custom.source})`,
          sample: redact(cm[0]),
        });
      }
    }
  }
}

function scanPngMetadata(relPath, findings) {
  const buf = fs.readFileSync(path.join(root, relPath));
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return;
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (SENSITIVE_PNG_CHUNKS.has(type)) {
      findings.push({
        location: relPath,
        rule: `PNG embedded metadata chunk (${type})`,
        sample: `${len} bytes`,
      });
    }
    pos += 12 + len;
  }
}

function scanPackageLock(relPath, findings) {
  const raw = fs.readFileSync(path.join(root, relPath), 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const packages = parsed.packages ?? {};
  for (const [pkgPath, meta] of Object.entries(packages)) {
    const resolved = meta && typeof meta.resolved === 'string' ? meta.resolved : null;
    if (resolved && !resolved.startsWith('https://registry.npmjs.org/')) {
      findings.push({
        location: `${relPath} (${pkgPath || 'root'})`,
        rule: 'Non-public npm registry URL',
        sample: resolved,
      });
    }
  }
}

function scanGitObjects(customRules, findings) {
  let objList;
  try {
    objList = execFileSync('git', ['rev-list', '--all', '--objects'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return;
  }

  const lines = objList.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const spaceIdx = line.indexOf(' ');
    const hash = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
    const objPath = spaceIdx === -1 ? '' : line.slice(spaceIdx + 1);
    if (objPath === 'package-lock.json') continue;
    if (objPath && BINARY_EXTS.has(path.extname(objPath).toLowerCase())) continue;

    let type;
    try {
      type = execFileSync('git', ['cat-file', '-t', hash], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
    } catch {
      continue;
    }
    if (type !== 'commit' && type !== 'blob') continue;
    if (objPath === 'scripts/check-leaks.mjs') continue;

    let content;
    try {
      content = execFileSync('git', ['cat-file', '-p', hash], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch {
      continue;
    }
    const label =
      type === 'commit' ? `git:commit:${hash.slice(0, 7)}` : `git:${hash.slice(0, 7)}:${objPath}`;
    scanTextContent(label, content, customRules, findings);
  }
}

const customRules = loadCustomDenylist();
const files = listProjectFiles();
const findings = [];

for (const rel of files) {
  if (rel === 'scripts/check-leaks.mjs') continue;

  const ext = path.extname(rel).toLowerCase();
  if (rel === 'package-lock.json') {
    scanPackageLock(rel, findings);
    continue;
  }
  if (ext === '.png') {
    scanPngMetadata(rel, findings);
    continue;
  }
  if (BINARY_EXTS.has(ext)) continue;

  const content = fs.readFileSync(path.join(root, rel), 'utf8');
  scanTextContent(rel, content, customRules, findings);
}

if (scanGitHistory) {
  scanGitObjects(customRules, findings);
}

if (findings.length > 0) {
  console.error(`\n[check:leaks] Found ${findings.length} potential leak(s):\n`);
  for (const f of findings) {
    console.error(`  - [${f.rule}] ${f.location} -> ${f.sample}`);
  }
  console.error('');
  process.exit(1);
}

console.log(
  `[check:leaks] Clean! Scanned ${files.length} files` +
    (scanGitHistory ? ' + full git history' : '') +
    (customRules.length > 0 ? ` (${customRules.length} custom denylist rule(s))` : '') +
    '.',
);

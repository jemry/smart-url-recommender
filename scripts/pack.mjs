import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseExpectedVersion(argv) {
  const idx = argv.indexOf('--expected-version');
  if (idx === -1) return null;
  const raw = argv[idx + 1];
  if (!raw) {
    console.error('Missing value for --expected-version');
    process.exit(1);
  }
  return raw.replace(/^v/, '');
}

function createZipArchive(sourceDir, outZip) {
  if (process.platform === 'win32') {
    const escapedDest = outZip.replace(/'/g, "''");
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '*' -DestinationPath '${escapedDest}' -Force`,
      ],
      { cwd: sourceDir, stdio: 'inherit' },
    );
    return;
  }

  try {
    execFileSync('zip', ['-r', '-q', outZip, '.'], { cwd: sourceDir });
    return;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw err;
    }
  }

  // Fallback when `zip` binary is unavailable on Unix-like systems
  const pyScript = [
    'import os, sys, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zf:',
    '    for root, _, files in os.walk(src):',
    '        for f in sorted(files):',
    '            full = os.path.join(root, f)',
    '            zf.write(full, os.path.relpath(full, src))',
  ].join('\n');
  execFileSync('python3', ['-c', pyScript, sourceDir, outZip], {
    stdio: 'inherit',
  });
}

const root = process.cwd();
const distDir = path.join(root, 'dist');
const pkgPath = path.join(root, 'package.json');
const manifestPath = path.join(distDir, 'manifest.json');

if (!fs.existsSync(manifestPath)) {
  console.error('dist/manifest.json not found. Run `npm run build` first.');
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));

if (pkg.version !== manifest.version) {
  console.error(
    `Version mismatch: package.json (${pkg.version}) !== manifest.json (${manifest.version})`,
  );
  process.exit(1);
}

const expectedVersion = parseExpectedVersion(process.argv.slice(2));
if (expectedVersion && expectedVersion !== manifest.version) {
  console.error(
    `Version mismatch: expected (${expectedVersion}) !== manifest.json (${manifest.version})`,
  );
  process.exit(1);
}

// Verify all files referenced in manifest.json exist inside dist/
const requiredFiles = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.options_page,
  ...Object.values(manifest.icons ?? {}),
  ...Object.values(manifest.action?.default_icon ?? {}),
].filter(Boolean);

for (const rel of requiredFiles) {
  const full = path.join(distDir, rel);
  if (!fs.existsSync(full)) {
    console.error(`Missing required extension artifact in dist/: ${rel}`);
    process.exit(1);
  }
}

const releaseDir = path.join(root, 'release');
fs.mkdirSync(releaseDir, { recursive: true });
const outZip = path.join(
  releaseDir,
  `smart-url-recommender-v${manifest.version}.zip`,
);
if (fs.existsSync(outZip)) {
  fs.unlinkSync(outZip);
}

createZipArchive(distDir, outZip);
const stat = fs.statSync(outZip);
console.log(
  `Packed ${path.relative(root, outZip)} (v${manifest.version}, ${(stat.size / 1024).toFixed(1)} KB)`,
);

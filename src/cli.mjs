#!/usr/bin/env node
import path from 'node:path';
import { cloneSite } from './pipeline.mjs';
import { normalizeViewportList } from './util.mjs';

function usage() {
  console.log(`site-cloner CLI

Usage:
  node src/cli.mjs <url> [--out <dir>] [--viewports desktop,tablet,mobile] [--mode static|live] [--quiet]

Examples:
  node src/cli.mjs https://example.com
  node src/cli.mjs example.com --out ./my-clone --viewports desktop,mobile --mode live`);
}

function parseArgs(argv) {
  const opts = { url: null, out: null, viewports: ['desktop', 'mobile'], quiet: false, mode: 'static' };
  const args = [...argv];
  while (args.length) {
    const a = args.shift();
    if (a === '--out' || a === '-o') opts.out = args.shift();
    else if (a === '--viewports' || a === '-v') opts.viewports = normalizeViewportList(args.shift());
    else if (a === '--mode' || a === '-m') opts.mode = args.shift() === 'live' ? 'live' : 'static';
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (!opts.url) opts.url = a;
    else {
      console.error(`Unknown argument: ${a}`);
      usage();
      process.exit(1);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help || !opts.url) {
  usage();
  process.exit(opts.help ? 0 : 1);
}

let url = opts.url.trim();
if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

const hostname = new URL(url).hostname.replace(/[^a-z0-9.-]/gi, '_');
const outDir = path.resolve(opts.out || `./clone-${hostname.replace(/\./g, '-')}`);
const zipRootName = `clone-${hostname}`;
const log = opts.quiet ? () => {} : (msg) => console.error(`  · ${msg}`);

console.log(`Cloning ${url}`);
console.log(`Output:  ${outDir}`);
console.log(`Mode:    ${opts.mode}`);
console.log(`Viewports: ${opts.viewports.join(', ')}\n`);

let lastPct = -1;
const t0 = Date.now();
try {
  const manifest = await cloneSite({
    url,
    outDir,
    viewports: opts.viewports,
    mode: opts.mode,
    zipRootName,
    log,
    onStage: (name, pct) => {
      if (opts.quiet) return;
      if (pct >= 100 || pct - lastPct >= 6) {
        lastPct = pct;
        process.stderr.write(`  [${String(pct).padStart(3)}%] ${name}\n`);
      }
    },
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('\nDone in ' + secs + 's');
  console.log(`  title:     ${manifest.title || '(none)'}`);
  console.log(`  assets:    ${manifest.stats.assets} (${manifest.stats.assetsHuman})`);
  console.log(`  fallbacks: ${manifest.stats.fallbacks}`);
  console.log(`  zip:       ${manifest.files.zip ? path.join(outDir, 'bundle.zip') : '(none)'}`);
  console.log(`  preview:   ${path.join(outDir, 'dist', 'index.html')}`);
  if (manifest.warnings.length) {
    console.log('  warnings:');
    for (const w of manifest.warnings.slice(0, 10)) console.log(`    - ${w}`);
  }
  process.exit(0);
} catch (err) {
  console.error(`\nClone failed: ${err.message}`);
  process.exit(1);
}

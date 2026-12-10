#!/usr/bin/env node
// SEO audit grounded in Google patents + technical checklist + Pre-Publish Dev Quick Check (CLI).
// Full audit:   node audit.mjs <url> [--max 300] [--brand "Tên,biệt danh"] [--file a.csv …] [--out file.html] [--no-psi] [--json]
// Pre-publish:  node audit.mjs <url> --preflight [--env staging|production] [--max 100] [--urls "u1,u2" | --urls-file list.txt]
//               [--auth "user:pass"] [--expected-host domain.com] [--psi] [--out file.html] [--md] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCsv, parseCsvRows, decodeBuffer } from './lib/csv.mjs';
import { runAudit, DEFAULT_CHECKLIST } from './lib/run.mjs';
import { runPreflight, MIN_PREFLIGHT_PAGES, detectEnvironment } from './lib/preflight.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const url = args.find((a) => /^https?:\/\//.test(a));
if (!url) {
  console.log('Cách dùng (Full SEO Audit):  node audit.mjs https://example.com [--max 300] [--brand "Tên"] [--file data.csv] [--out report.html]');
  console.log('Cách dùng (Dev Pre-Publish): node audit.mjs http://localhost:3000 --preflight [--env staging|production] [--max 100] [--urls "u1,u2"] [--auth "user:pass"] [--md]');
  process.exit(1);
}

const host = new URL(url).host.replace(/^www\./, '').replace(/:/g, '_');
const isPreflight = args.includes('--preflight');

if (isPreflight) {
  const envArg = opt('env', '');
  const env = envArg === 'staging' || envArg === 'production' ? envArg : detectEnvironment(url);
  const rawUrls = [
    ...(opt('urls', '') ? opt('urls', '').split(/[\s,]+/).filter(Boolean) : []),
    ...(opt('urls-file') ? fs.readFileSync(opt('urls-file'), 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#')) : []),
  ];
  const maxPages = rawUrls.length ? rawUrls.length : Math.max(MIN_PREFLIGHT_PAGES, Number(opt('max', MIN_PREFLIGHT_PAGES)) || MIN_PREFLIGHT_PAGES);
  const out = opt('out', path.join(here, 'reports', `${host}-preflight-${new Date().toISOString().slice(0, 10)}.html`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const runLog = [];
  const res = await runPreflight({
    url,
    env,
    maxPages,
    urls: rawUrls,
    auth: opt('auth', ''),
    expectedHost: opt('expected-host', ''),
    psi: args.includes('--psi'),
    psiKey: opt('psi-key', process.env.PSI_KEY || ''),
    delay: Number(opt('delay', 80)),
    concurrency: Number(opt('concurrency', 8)),
    runLog,
    log: (m) => { runLog.push([Date.now(), String(m)]); console.log(m); },
  });
  fs.writeFileSync(out, res.html);
  if (args.includes('--md')) fs.writeFileSync(out.replace(/\.html$/, '.md'), res.markdown);
  if (args.includes('--json')) fs.writeFileSync(out.replace(/\.html$/, '.json'), JSON.stringify(res.data, null, 2));

  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`Kết luận:       ${res.data.verdictLabel}`);
  console.log(`Điểm sẵn sàng:  ${res.data.readinessScore}/100  (${res.data.counts.blocker} đỏ · ${res.data.counts.warn} vàng · ${res.data.counts.reminder} nhắc Go-Live · ${res.data.counts.pass} đạt)`);
  console.log(`Đã quét:        ${res.data.site.crawled} URL (${res.data.site.html200} HTML 200 · TTFB trung vị ${res.data.site.medianTtfb}ms) trong ${res.data.meta.durationSec}s`);
  for (const c of res.data.checks.filter((x) => x.status === 'blocker' || x.status === 'reminder' || x.status === 'warn')) {
    const tag = c.status === 'blocker' ? '[ĐỎ - CHẶN]' : c.status === 'reminder' ? '[NHẮC GO-LIVE]' : '[VÀNG]';
    console.log(`  ${tag} ${c.title}`);
  }
  console.log(`✓ Báo cáo HTML: ${out}`);
  if (args.includes('--md')) console.log(`✓ Ticket MD:    ${out.replace(/\.html$/, '.md')}`);
  console.log(`══════════════════════════════════════════════════`);
  process.exit(res.data.verdict === 'BLOCK' ? 2 : 0);
}
const cacheFile = path.join(here, 'reports', host + '.crawl.json');
const probeFile = path.join(here, 'reports', host + '.probes.json');
const useCache = args.includes('--cache');
const out = opt('out', path.join(here, 'reports', `${host}-${new Date().toISOString().slice(0, 10)}.html`));
fs.mkdirSync(path.dirname(out), { recursive: true });

const checklistFile = args.includes('--no-checklist') ? null : opt('checklist', DEFAULT_CHECKLIST);
const runLog = [];
const res = await runAudit({
  runLog, log: (m) => { runLog.push([Date.now(), String(m)]); console.log(m); },
  url,
  brand: opt('brand', '').split(',').map((s) => s.trim()).filter(Boolean),
  maxPages: Number(opt('max', 300)), delay: Number(opt('delay', 250)), concurrency: Number(opt('concurrency', 4)),
  gscRows: opt('gsc') ? readCsv(opt('gsc')) : [],
  backlinkRows: opt('backlinks') ? readCsv(opt('backlinks')) : [],
  // --file can repeat: any GSC / Screaming Frog / Semrush / Ahrefs CSV, type is detected from its columns
  files: args.flatMap((a, i) => (a === '--file' ? [args[i + 1]] : [])).map((f) => ({ name: path.basename(f), ...parseCsvRows(decodeBuffer(fs.readFileSync(f))) })),
  checklistFile, psi: !args.includes('--no-psi'), psiKey: opt('psi-key', process.env.PSI_KEY || ''),
  site: useCache && fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : null,
  probes: useCache && fs.existsSync(probeFile) ? JSON.parse(fs.readFileSync(probeFile, 'utf8')) : null,
  xlsxOut: checklistFile ? out.replace(/\.html$/, '') + ' - ' + path.basename(checklistFile) : null,
});

fs.writeFileSync(cacheFile, JSON.stringify(res.site));
if (res.probes) fs.writeFileSync(probeFile, JSON.stringify(res.probes));
fs.writeFileSync(out, res.html);
if (args.includes('--json')) fs.writeFileSync(out.replace(/\.html$/, '.json'), JSON.stringify(res.data, null, 1));
const decisionsOut = out.replace(/\.html$/, '') + ' - Quyet dinh noi dung.xlsx';
if (res.decisionsXlsx) fs.writeFileSync(decisionsOut, res.decisionsXlsx);

console.log(`\nĐiểm tổng: ${res.score.overall}/100`);
for (const g of Object.values(res.score.groups)) console.log(`  ${g.priority} ${g.label.padEnd(30)} ${g.score === null ? '—' : g.score}  (${g.counts.high} cao · ${g.counts.medium} TB · ${g.counts.low} thấp)`);
console.log(`\n✓ Báo cáo: ${out}`);
if (checklistFile) console.log(`✓ Checklist đã điền: ${out.replace(/\.html$/, '')} - ${path.basename(checklistFile)}`);
if (res.decisionsXlsx) console.log(`✓ Bảng quyết định nội dung: ${decisionsOut}`);

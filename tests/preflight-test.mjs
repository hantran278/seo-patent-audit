// Automated regression tests for Pre-Publish / Dev Quick Check (offline local HTTP servers, zero external network).
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { runPreflight, MIN_PREFLIGHT_PAGES, detectEnvironment, normalizeEnv } from '../lib/preflight.mjs';

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ srv, origin: `http://127.0.0.1:${port}` });
    });
  });
}

const GOOD_TEXT = 'Enosta builds reliable digital products and web platforms with clear architecture, fast server rendering, accessible markup, structured data, and thorough automated testing before every production release. '.repeat(8);

function goodPage(origin, path, title, h1, extra = '') {
  const url = origin + path;
  return `<!doctype html><html lang="en"><head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <meta name="description" content="Practical description for ${title} with clear value and enough detail for search snippets.">
    <link rel="canonical" href="${url}">
    <link rel="icon" href="/favicon.ico">
    <meta property="og:title" content="${title}">
    <meta property="og:image" content="${origin}/og.png">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"${title}"}</script>
  </head><body>
    <header><nav><a href="/">Home</a><a href="/services">Services</a><a href="/about">About</a></nav></header>
    <main><h1>${h1}</h1><p>${GOOD_TEXT}</p>${extra}</main>
    <footer><p>Enosta Pty Ltd</p></footer>
  </body></html>`;
}

// ── 1. Clean site: PASS (when env='staging' or https — on http 127.0.0.1, test production HTTPS check separately) ──
{
  const { srv, origin } = await startServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`); }
    if (u === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url><url><loc>${origin}/services</loc></url><url><loc>${origin}/about</loc></url></urlset>`); }
    if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(goodPage(origin, '/', 'Home | Clean App', 'Build reliable software', '<a href="https://dev.to/author">Dev.to profile</a>')); }
    if (u === '/services') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(goodPage(origin, '/services', 'Services | Clean App', 'Software Services')); }
    if (u === '/about') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(goodPage(origin, '/about', 'About | Clean App', 'About Our Team')); }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>404</title></head><body><h1>Not Found</h1><a href="/">Home</a></body></html>');
  });
  try {
    // Pass maxPages=20 to verify min-100 floor enforcement in site mode
    const res = await runPreflight({ url: origin + '/', env: 'staging', maxPages: 20, delay: 0, log: () => {} });
    assert.equal(res.data.meta.targetMax, MIN_PREFLIGHT_PAGES, 'site mode must enforce min 100 pages');
    assert.equal(res.data.verdict, 'PASS', `expected PASS on clean site, got ${res.data.verdict}: ${JSON.stringify(res.data.checks.filter((c) => c.status !== 'pass'))}`);
    assert.equal(res.data.counts.blocker, 0);
    assert.equal(res.data.readinessScore, 100);
    // Verify rendered HTML inline <script> parses cleanly
    const scriptMatch = res.html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'HTML report must contain inline script');
    new vm.Script(scriptMatch[1]);
    assert.ok(res.markdown.includes('AN TOÀN ĐỂ PUBLISH'));
    console.log('PASS 1: clean site → PASS (100/100), min-100 floor enforced, HTML script valid');
  } finally {
    srv.close();
  }
}

// ── 2. Broken production site: BLOCK (canonical outside <head>, Soft-404 canonical target, /industries/undefined 404, staging leak, Lorem ipsum, bad JSON-LD) ──
{
  const { srv, origin } = await startServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('User-agent: *\nAllow: /\n'); }
    if (u === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      // Simulates Next.js streaming metadata putting <link rel="canonical"> inside <body>!
      return res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Broken Home</title></head>
        <body><main><h1>Welcome</h1><p>Lorem ipsum dolor sit amet, ${GOOD_TEXT}</p>
        <a href="/industries/undefined">Broken industry</a>
        <a href="/works/kaiso-showcase">Kaiso</a>
        <a href="https://staging.enosta.com/demo">Leaked staging link</a>
        <script type="application/ld+json">{ bad json, }</script>
        </main><link rel="canonical" href="${origin}/"/></body></html>`);
    }
    if (u === '/works/kaiso-showcase') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>Kaiso Case Study</title><link rel="canonical" href="${origin}/works/kaiso"></head><body><main><h1>Kaiso</h1><p>${GOOD_TEXT}</p><a href="/works/kaiso">Canonical target</a></main></body></html>`);
    }
    if (u === '/works/kaiso') {
      // Soft-404: returns HTTP 200 with "Not found" title!
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><head><title>Not found | Site</title><meta name="robots" content="noindex"></head><body><main><p>Sorry, page not found.</p></main></body></html>');
    }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>404</title></head><body>404</body></html>');
  });
  try {
    const res = await runPreflight({ url: origin + '/', env: 'production', maxPages: 100, delay: 0, log: () => {} });
    const ids = new Map(res.data.checks.map((c) => [c.id, c.status]));
    assert.equal(res.data.verdict, 'BLOCK');
    assert.equal(ids.get('pf-canonical-outside-head'), 'blocker', 'must catch canonical outside <head>');
    assert.equal(ids.get('pf-canonical-broken'), 'blocker', 'must catch canonical pointing to Soft-404');
    assert.equal(ids.get('pf-4xx-5xx'), 'blocker', 'must catch /industries/undefined 404');
    assert.equal(ids.get('pf-bad-link-patterns'), 'blocker', 'must catch /industries/undefined pattern');
    assert.equal(ids.get('pf-soft-404'), 'blocker', 'must catch Soft-404 /works/kaiso');
    assert.equal(ids.get('pf-staging-leaks'), 'blocker', 'must catch staging.enosta.com leak');
    assert.equal(ids.get('pf-placeholders'), 'blocker', 'must catch Lorem ipsum');
    assert.equal(ids.get('pf-schema-errors'), 'blocker', 'must catch invalid JSON-LD');
    assert.ok(res.data.readinessScore <= 69, 'score must stay <= 69 when blockers exist');
    console.log(`PASS 2: broken site → BLOCK (${res.data.counts.blocker} blockers caught, score ${res.data.readinessScore}/100)`);
  } finally {
    srv.close();
  }
}

// ── 3. Staging with Basic Auth + Disallow: / + noindex + explicit URL list ──
{
  const expectedAuth = 'Basic ' + Buffer.from('dev:secret123').toString('base64');
  const { srv, origin } = await startServer((req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Staging"' });
      return res.end('Unauthorized');
    }
    const u = req.url.split('?')[0];
    if (u === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /\n'); }
    if (u === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url><url><loc>${origin}/new-page</loc></url></urlset>`); }
    if (u === '/' || u === '/new-page' || u === '/extra-ignored') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' });
      return res.end(goodPage(origin, u, `Staging ${u}`, `Heading ${u}`, '<a href="/extra-ignored">Extra</a>'));
    }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>404</title></head><body>404</body></html>');
  });
  try {
    const res = await runPreflight({
      url: origin + '/',
      env: 'staging',
      urls: [origin + '/', origin + '/new-page'],
      auth: 'dev:secret123',
      delay: 0,
      log: () => {},
    });
    const ids = new Map(res.data.checks.map((c) => [c.id, c.status]));
    assert.equal(res.data.meta.onlyMode, true);
    assert.equal(res.data.site.crawled, 2, 'onlyUrls mode must crawl only the requested URLs');
    assert.equal(ids.get('pf-robots-block-all'), 'reminder', 'Staging Disallow:/ must be reminder, not blocker');
    assert.equal(ids.get('pf-noindex-pages'), 'reminder', 'Staging noindex must be reminder, not blocker');
    assert.equal(res.data.counts.blocker, 0, 'clean staging with Basic Auth should have 0 blockers');
    assert.ok(!res.html.includes('secret123') && !res.markdown.includes('secret123'), 'Basic Auth password must never appear in report');
    console.log(`PASS 3: staging Basic Auth + Disallow:/ + noindex + onlyUrls(2) → ${res.data.verdict} (${res.data.counts.reminder} reminders, 0 blockers, no password leak)`);
  } finally {
    srv.close();
  }
}

assert.equal(detectEnvironment('https://staging.enosta.com.au'), 'staging');
assert.equal(detectEnvironment('https://preview-abc.vercel.app'), 'staging');
assert.equal(detectEnvironment('http://localhost:3000'), 'staging');
assert.equal(detectEnvironment('https://enosta.com.au'), 'prelive');
assert.equal(normalizeEnv('live', 'https://enosta.com.au'), 'live');
assert.equal(normalizeEnv('production', 'https://enosta.com.au'), 'prelive');
console.log('PASS 4: environment auto-detection & normalization');

// ── 5. Live (already published) environment: extra live checks + structured playbooks on every issue ──
{
  const { srv, origin } = await startServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`); }
    if (u === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url><url><loc>${origin}/orphan-page</loc></url></urlset>`); }
    if (u === '/' || u === '/orphan-page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(goodPage(origin, u, `Live ${u}`, `Heading ${u}`));
    }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>404</title></head><body>404</body></html>');
  });
  try {
    const res = await runPreflight({ url: origin + '/', env: 'live', maxPages: 100, delay: 0, log: () => {} });
    const ids = new Map(res.data.checks.map((c) => [c.id, c.status]));
    assert.equal(res.data.meta.env, 'live');
    assert.equal(res.data.meta.envShort, 'LIVE');
    assert.ok(res.data.verdictLabel.includes('LIVE'), 'live verdict label must clearly indicate LIVE context');
    assert.equal(ids.get('pf-live-headers'), 'warn', 'live mode must check compression/HSTS/nosniff headers');
    assert.equal(ids.get('pf-orphan-sitemap'), 'warn', 'live mode must detect sitemap orphan page');
    assert.equal(ids.get('pf-ai-readiness-live'), 'warn', 'live mode must check /llms.txt & AI bots');
    // Every non-pass check must include owner, concrete steps[], and verify guidance
    for (const c of res.data.checks.filter((x) => x.status !== 'pass')) {
      assert.ok(c.owner && c.owner.length > 0, `check ${c.id} missing owner`);
      assert.ok(Array.isArray(c.steps) && c.steps.length >= 1, `check ${c.id} missing remediation steps`);
      assert.ok(c.verify && c.verify.length > 5, `check ${c.id} missing verify step`);
    }
    assert.ok(res.markdown.includes('Hướng xử lý từng bước:'), 'Markdown ticket must include step-by-step fix guidance');
    assert.ok(res.html.includes('Hướng xử lý'), 'HTML report must render remediation playbooks');
    console.log(`PASS 5: live environment (${res.data.checks.length} checks, all issues include owner + steps + verify)`);
  } finally {
    srv.close();
  }
}

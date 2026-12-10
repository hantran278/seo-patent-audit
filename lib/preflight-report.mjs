// Standalone HTML report + Dev-ready Markdown ticket renderer for Pre-Publish & Live Quick Check (SEO Tool techy design system).
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function badgeFor(status, env) {
  if (status === 'blocker') return { label: env === 'live' ? 'SỬA NGAY (LIVE)' : 'CHẶN PUBLISH', cls: 'blocker' };
  if (status === 'warn') return { label: 'NÊN SỬA', cls: 'warn' };
  if (status === 'reminder') return { label: 'NHẮC GO-LIVE', cls: 'reminder' };
  return { label: 'ĐẠT', cls: 'pass' };
}

export function formatPreflightMarkdown(data) {
  const L = [];
  const isLive = data.meta?.env === 'live';
  const envLabel = data.meta?.envLabel || (data.meta?.env === 'staging' ? 'Staging / Preview' : isLive ? 'Đã Publish (Live)' : 'Chuẩn bị Go-Live');
  const icon = data.verdict === 'BLOCK' ? '🔴' : data.verdict === 'WARN' ? '🟡' : '🟢';
  L.push(`# ${icon} ${isLive ? 'Live Quick Check' : 'Pre-Publish Check'}: ${data.site.host}`);
  L.push('');
  L.push(`- **Kết luận:** ${data.verdictLabel}`);
  L.push(`- **Điểm sẵn sàng:** ${data.readinessScore}/100`);
  L.push(`- **Môi trường:** ${envLabel} · **Chế độ:** ${data.meta.onlyMode ? `Danh sách ${data.site.crawled} URL` : `Quét nhanh ${data.site.crawled} URL`} · **Thời gian:** ${data.meta.durationSec}s`);
  L.push(`- **Tóm tắt:** ${data.counts.blocker} lỗi đỏ · ${data.counts.warn} cảnh báo vàng · ${data.counts.reminder} nhắc Go-Live · ${data.counts.pass} đạt`);
  L.push(`- **Thống kê:** ${data.site.html200} HTML 200 · ${data.site.indexable} indexable · Sitemap ${data.site.sitemapCount} URL · TTFB trung vị ${data.site.medianTtfb}ms · ${data.site.errors4xx5xx} lỗi 4xx/5xx`);
  L.push(`- **Thời điểm:** ${data.meta.date}`);

  const sections = [
    ['blocker', isLive ? '## 🔴 Lỗi khẩn cấp trên Live (cần sửa ngay)' : '## 🔴 Lỗi CHẶN PUBLISH (phải sửa trước khi mở cho Googlebot)'],
    ['reminder', '## 🟣 Nhắc mở khi Go-Live (đang cấu hình Staging)'],
    ['warn', '## 🟡 Cảnh báo nên xử lý sớm'],
    ['pass', '## 🟢 Hạng mục đã đạt'],
  ];

  for (const [st, heading] of sections) {
    const list = (data.checks || []).filter((c) => c.status === st);
    if (!list.length) continue;
    L.push('', heading, '');
    if (st === 'pass') {
      for (const c of list) L.push(`- [x] **${c.title}** — ${c.summary}`);
      continue;
    }
    for (const c of list) {
      L.push(`### ${c.title}`);
      L.push(`- **Phụ trách:** ${c.owner || 'Dev'} · **Nhóm:** ${data.groups?.[c.group]?.label || c.group} · **Mã:** \`${c.id}\``);
      L.push(`- **Hiện trạng:** ${c.summary}`);
      if (c.steps?.length) {
        L.push('- **Hướng xử lý từng bước:**');
        c.steps.forEach((step, idx) => L.push(`  ${idx + 1}. ${step}`));
      } else if (c.fix) {
        L.push(`- **Hướng xử lý:** ${c.fix}`);
      }
      if (c.verify) L.push(`- **Cách kiểm chứng sau khi sửa:** ${c.verify}`);
      if (c.urls?.length) {
        L.push(`- **URL cần xử lý (${c.count}):**`);
        for (const u of c.urls.slice(0, 12)) L.push(`  - ${u.url}${u.note ? ` — ${u.note}` : ''}`);
        if (c.count > 12) L.push(`  - _…và ${c.count - 12} URL khác_`);
      }
      L.push('');
    }
  }
  return L.join('\n').trim() + '\n';
}

export function renderPreflightHtml(data) {
  const md = formatPreflightMarkdown(data);
  const env = data.meta?.env || 'prelive';
  const envLabel = data.meta?.envLabel || (env === 'staging' ? 'Staging / Preview' : env === 'live' ? 'Đã Publish (Live)' : 'Chuẩn bị Go-Live');
  const envShort = data.meta?.envShort || (env === 'staging' ? 'STAGING' : env === 'live' ? 'LIVE' : 'PRE-LIVE');
  const verdictCls = data.verdict === 'BLOCK' ? 'v-block' : data.verdict === 'WARN' ? 'v-warn' : 'v-pass';
  const order = { blocker: 0, reminder: 1, warn: 2, pass: 3 };
  const sorted = [...(data.checks || [])].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));

  const cards = sorted.map((c) => {
    const b = badgeFor(c.status, env);
    const grp = data.groups?.[c.group]?.label || c.group;
    const stepsHtml = c.steps?.length
      ? `<div class="playbook">
          <div class="pb-head">
            <span class="pb-title">Hướng xử lý</span>
            <span class="owner-tag">Phụ trách: ${esc(c.owner || 'Dev')}</span>
          </div>
          <ol class="pb-steps">${c.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
          ${c.verify ? `<div class="pb-verify"><strong>Xác minh sau khi sửa:</strong> ${esc(c.verify)}</div>` : ''}
        </div>`
      : (c.fix ? `<div class="playbook"><div class="pb-head"><span class="pb-title">Hướng xử lý</span><span class="owner-tag">${esc(c.owner || 'Dev')}</span></div><p style="margin:6px 0 0">${esc(c.fix)}</p></div>` : '');
    const urlRows = (c.urls || []).length
      ? `<div class="url-block">
          <div class="url-head">URL bị ảnh hưởng (${c.count})</div>
          <ul class="urls">${c.urls.map((u) => `<li><a href="${esc(u.url)}" target="_blank" rel="noopener">${esc(u.url)}</a>${u.note ? `<span class="note">${esc(u.note)}</span>` : ''}</li>`).join('')}${c.count > c.urls.length ? `<li class="more">…và ${c.count - c.urls.length} URL khác</li>` : ''}</ul>
        </div>`
      : '';
    const open = (c.status === 'blocker' || c.status === 'reminder') ? ' open' : '';
    return `<details class="item st-${b.cls}" data-status="${b.cls}"${open}>
      <summary>
        <span class="badge ${b.cls}">${b.label}</span>
        <span class="it-title">${esc(c.title)}</span>
        ${c.status !== 'pass' ? `<span class="it-owner">${esc(c.owner || 'Dev')}</span>` : ''}
        <span class="it-code">${esc(c.id)}</span>
        <span class="it-grp">${esc(grp)}</span>
        ${c.count ? `<span class="it-cnt">${c.count}</span>` : ''}
      </summary>
      <div class="it-body">
        <p class="sum">${esc(c.summary)}</p>
        ${stepsHtml}
        ${urlRows}
      </div>
    </details>`;
  }).join('\n');

  const pageRows = (data.pages || []).slice(0, 300).map((p) => {
    const stCls = (p.status >= 400 || p.status === 0 || p.soft404) ? 'bad' : p.status >= 300 ? 'warn' : 'ok';
    const flags = [
      p.canonicalInHead === false && '<span class="tag bad">canonical ngoài &lt;head&gt;</span>',
      p.noindex && '<span class="tag rem">noindex</span>',
      p.soft404 && '<span class="tag bad">Soft-404</span>',
      p.ttfb > 1000 && `<span class="tag warn">${p.ttfb}ms</span>`,
    ].filter(Boolean).join(' ');
    return `<tr>
      <td><span class="code ${stCls}">${esc(p.status || p.error || 'ERR')}</span></td>
      <td class="u"><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url)}</a></td>
      <td>${esc((p.title || '').slice(0, 65))}</td>
      <td class="num">${p.words || 0}</td>
      <td class="num">${p.ttfb || 0}ms</td>
      <td>${flags || '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${env === 'live' ? 'Live Quick Check' : 'Pre-Publish Check'} · ${esc(data.site.host)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root {
  --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Consolas, monospace;
  --bg: #F8F8F6;
  --panel: #FFFFFF;
  --field: #F3F3F0;
  --ink: #1E1D1B;
  --mute: #5E5B55;
  --faint: #8F8C85;
  --line: #E5E4E0;
  --accent: #4F46E5;
  --accent-soft: #EEEDFD;
  --bad: #B8392C;
  --bad-soft: #FBECEA;
  --warn: #9A630A;
  --warn-soft: #FBF1DE;
  --rem: #7148C7;
  --rem-soft: #F3EEFC;
  --good: #1F7A4D;
  --good-soft: #E5F3EB;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #141413;
    --panel: #1B1B19;
    --field: #242421;
    --ink: #ECEBE7;
    --mute: #ABA8A1;
    --faint: #7A776F;
    --line: #2E2D2A;
    --accent: #8C94F7;
    --accent-soft: rgba(140, 148, 247, 0.15);
    --bad: #EE8577;
    --bad-soft: rgba(238, 133, 119, 0.14);
    --warn: #E2AE4F;
    --warn-soft: rgba(226, 174, 79, 0.14);
    --rem: #B49BF0;
    --rem-soft: rgba(180, 155, 240, 0.15);
    --good: #5CC08A;
    --good-soft: rgba(92, 192, 138, 0.14);
  }
}
:root[data-theme="dark"] {
  --bg: #141413;
  --panel: #1B1B19;
  --field: #242421;
  --ink: #ECEBE7;
  --mute: #ABA8A1;
  --faint: #7A776F;
  --line: #2E2D2A;
  --accent: #8C94F7;
  --accent-soft: rgba(140, 148, 247, 0.15);
  --bad: #EE8577;
  --bad-soft: rgba(238, 133, 119, 0.14);
  --warn: #E2AE4F;
  --warn-soft: rgba(226, 174, 79, 0.14);
  --rem: #B49BF0;
  --rem-soft: rgba(180, 155, 240, 0.15);
  --good: #5CC08A;
  --good-soft: rgba(92, 192, 138, 0.14);
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.55 var(--font-sans); }
.wrap { max-width: 1120px; margin: 0 auto; padding: 20px 18px 56px; }
.banner {
  border-radius: 12px;
  padding: 18px 20px;
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  border: 1px solid var(--line);
  background:
    radial-gradient(color-mix(in srgb, var(--line) 75%, transparent) 1px, transparent 1px) 0 0 / 16px 16px,
    var(--panel);
}
.banner.v-block { border-color: color-mix(in srgb, var(--bad) 55%, var(--line)); }
.banner.v-warn { border-color: color-mix(in srgb, var(--warn) 55%, var(--line)); }
.banner.v-pass { border-color: color-mix(in srgb, var(--good) 55%, var(--line)); }
.pill-row { display: flex; align-items: center; gap: 7px; margin-bottom: 7px; flex-wrap: wrap; }
.verdict-pill {
  font: 700 11px/1 var(--font-mono);
  letter-spacing: 0.06em;
  padding: 4px 9px;
  border-radius: 5px;
  color: #fff;
}
.v-block .verdict-pill { background: var(--bad); }
.v-warn .verdict-pill { background: var(--warn); }
.v-pass .verdict-pill { background: var(--good); }
.env-pill {
  font: 600 11px/1 var(--font-mono);
  letter-spacing: 0.05em;
  padding: 4px 8px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent);
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
}
h1 { font-size: 19px; font-weight: 800; letter-spacing: -0.02em; margin: 0 0 5px; }
.meta { color: var(--mute); font-size: 12.5px; font-family: var(--font-mono); }
.score-box { text-align: right; margin-left: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 10px 14px; }
.score { font: 800 34px/1 var(--font-mono); letter-spacing: -0.03em; }
.v-block .score { color: var(--bad); }
.v-warn .score { color: var(--warn); }
.v-pass .score { color: var(--good); }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin: 14px 0; }
.kpi { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; }
.kpi .n { font: 700 22px/1.1 var(--font-mono); font-variant-numeric: tabular-nums; }
.kpi .l { font-size: 12px; color: var(--mute); margin-top: 4px; }
.kpi.bad .n { color: var(--bad); }
.kpi.warn .n { color: var(--warn); }
.kpi.rem .n { color: var(--rem); }
.kpi.good .n { color: var(--good); }
.toolbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 16px 0 12px; }
.fbtn {
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--mute);
  border-radius: 999px;
  padding: 6px 12px;
  font: 600 12.5px/1.2 var(--font-sans);
  cursor: pointer;
}
.fbtn:hover { background: var(--field); color: var(--ink); }
.fbtn.active { background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 40%, transparent); color: var(--accent); }
.tb-right { margin-left: auto; display: flex; gap: 7px; flex-wrap: wrap; }
.copybtn {
  border: 1px solid transparent;
  background: var(--accent);
  color: #fff;
  border-radius: 8px;
  padding: 7px 13px;
  font: 600 12.5px/1.2 var(--font-sans);
  cursor: pointer;
}
:root[data-theme="dark"] .copybtn { color: #0F0F14; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .copybtn { color: #0F0F14; } }
.togglebtn {
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--ink);
  border-radius: 8px;
  padding: 7px 12px;
  font: 600 12.5px/1.2 var(--font-sans);
  cursor: pointer;
}
.togglebtn:hover { background: var(--field); }
.list { display: grid; gap: 9px; }
.item { background: var(--panel); border: 1px solid var(--line); border-left: 3.5px solid var(--line); border-radius: 10px; overflow: hidden; }
.item.st-blocker { border-left-color: var(--bad); }
.item.st-warn { border-left-color: var(--warn); }
.item.st-reminder { border-left-color: var(--rem); }
.item.st-pass { border-left-color: var(--good); }
.item summary { list-style: none; cursor: pointer; padding: 11px 14px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.item summary::-webkit-details-marker { display: none; }
.item summary:hover { background: var(--field); }
.badge { font: 700 10.5px/1 var(--font-mono); letter-spacing: 0.04em; padding: 4px 8px; border-radius: 5px; white-space: nowrap; }
.badge.blocker { background: var(--bad-soft); color: var(--bad); }
.badge.warn { background: var(--warn-soft); color: var(--warn); }
.badge.reminder { background: var(--rem-soft); color: var(--rem); }
.badge.pass { background: var(--good-soft); color: var(--good); }
.it-title { font-weight: 600; flex: 1; min-width: 220px; }
.it-owner { font: 600 11px/1 var(--font-mono); color: var(--accent); background: var(--accent-soft); padding: 3px 7px; border-radius: 5px; }
.it-code { font: 500 11px/1 var(--font-mono); color: var(--faint); background: var(--field); padding: 3px 6px; border-radius: 4px; border: 1px solid var(--line); }
.it-grp { font-size: 12px; color: var(--mute); }
.it-cnt { font: 700 11.5px/1 var(--font-mono); background: var(--field); border: 1px solid var(--line); padding: 3px 7px; border-radius: 999px; }
.it-body { padding: 12px 15px 15px; border-top: 1px solid var(--line); display: grid; gap: 10px; }
.sum { margin: 0; color: var(--ink); font-size: 13.5px; }
.playbook {
  background: var(--field);
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 11px 14px;
}
.pb-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 7px; flex-wrap: wrap; }
.pb-title { font: 700 11.5px/1 var(--font-mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--ink); }
.owner-tag { font: 600 11px/1 var(--font-mono); color: var(--accent); background: var(--accent-soft); padding: 3px 7px; border-radius: 5px; }
.pb-steps { margin: 0; padding-left: 19px; display: grid; gap: 5px; font-size: 13px; color: var(--ink); }
.pb-steps li { line-height: 1.5; }
.pb-verify {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
  font-size: 12.5px;
  color: var(--mute);
}
.pb-verify strong { color: var(--good); }
.url-block { border: 1px solid var(--line); border-radius: 9px; padding: 10px 13px; background: var(--panel); }
.url-head { font: 600 11px/1 var(--font-mono); text-transform: uppercase; letter-spacing: 0.05em; color: var(--mute); margin-bottom: 7px; }
.urls { margin: 0; padding-left: 18px; font-size: 12.5px; display: grid; gap: 5px; }
.urls a { color: var(--accent); font-family: var(--font-mono); font-size: 12px; text-decoration: none; word-break: break-all; }
.urls a:hover { text-decoration: underline; }
.note { color: var(--mute); margin-left: 6px; font-size: 12px; }
.more { color: var(--mute); font-style: italic; }
.pages-box { margin-top: 20px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; }
.pages-box summary { cursor: pointer; font-weight: 700; font-size: 13.5px; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 10px; }
th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--mute); font: 600 11px/1 var(--font-mono); text-transform: uppercase; letter-spacing: 0.04em; }
td.u { max-width: 340px; word-break: break-all; font-family: var(--font-mono); font-size: 11.5px; }
td.u a { color: var(--accent); text-decoration: none; }
td.u a:hover { text-decoration: underline; }
td.num { text-align: right; white-space: nowrap; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.code { font: 700 11px/1 var(--font-mono); padding: 3px 6px; border-radius: 5px; }
.code.ok { background: var(--good-soft); color: var(--good); }
.code.warn { background: var(--warn-soft); color: var(--warn); }
.code.bad { background: var(--bad-soft); color: var(--bad); }
.tag { display: inline-block; font: 600 10.5px/1.2 var(--font-mono); padding: 2px 6px; border-radius: 4px; margin: 1px 2px; }
.tag.bad { background: var(--bad-soft); color: var(--bad); }
.tag.warn { background: var(--warn-soft); color: var(--warn); }
.tag.rem { background: var(--rem-soft); color: var(--rem); }
.muted { color: var(--faint); }
.hidden { display: none !important; }
</style>
</head>
<body>
<div class="wrap">
  <div class="banner ${verdictCls}">
    <div>
      <div class="pill-row">
        <span class="verdict-pill">${esc(data.verdict)}</span>
        <span class="env-pill">${esc(envShort)} · ${esc(envLabel)}</span>
      </div>
      <h1>${esc(data.verdictLabel)}</h1>
      <div class="meta">${esc(data.site.url)} · ${data.site.crawled} URL · ${data.meta.durationSec}s · ${esc(data.meta.date)}</div>
    </div>
    <div class="score-box">
      <div class="meta" style="margin-bottom:4px">${env === 'live' ? 'LIVE HEALTH' : 'READINESS'}</div>
      <div class="score">${data.readinessScore}/100</div>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi bad"><div class="n">${data.counts.blocker}</div><div class="l">${env === 'live' ? 'Lỗi sửa ngay (Đỏ)' : 'Lỗi chặn (Đỏ)'}</div></div>
    <div class="kpi warn"><div class="n">${data.counts.warn}</div><div class="l">Cảnh báo (Vàng)</div></div>
    <div class="kpi rem"><div class="n">${data.counts.reminder}</div><div class="l">Nhắc Go-Live</div></div>
    <div class="kpi good"><div class="n">${data.counts.pass}</div><div class="l">Hạng mục đạt</div></div>
    <div class="kpi"><div class="n">${data.site.crawled}</div><div class="l">URL đã quét</div></div>
    <div class="kpi"><div class="n">${data.site.medianTtfb}ms</div><div class="l">TTFB trung vị</div></div>
  </div>

  <div class="toolbar">
    <button class="fbtn active" data-filter="all">Tất cả (${data.checks.length})</button>
    <button class="fbtn" data-filter="blocker">${env === 'live' ? 'Sửa ngay' : 'Chặn Publish'} (${data.counts.blocker})</button>
    <button class="fbtn" data-filter="warn">Cảnh báo (${data.counts.warn})</button>
    ${data.counts.reminder ? `<button class="fbtn" data-filter="reminder">Nhắc Go-Live (${data.counts.reminder})</button>` : ''}
    <button class="fbtn" data-filter="pass">Đạt (${data.counts.pass})</button>
    <div class="tb-right">
      <button class="togglebtn" id="toggleAll">Mở hết hướng xử lý</button>
      <button class="copybtn" id="copyMd">Copy Markdown Ticket</button>
    </div>
  </div>

  <div class="list" id="checkList">
    ${cards}
  </div>

  <details class="pages-box">
    <summary>Danh sách trang đã quét (${data.pages.length} URL)</summary>
    <div style="overflow:auto">
      <table>
        <thead><tr><th>HTTP</th><th>URL</th><th>Title</th><th style="text-align:right">Words</th><th style="text-align:right">TTFB</th><th>Flags</th></tr></thead>
        <tbody>${pageRows}</tbody>
      </table>
    </div>
  </details>
</div>
<script>
const MD = ${JSON.stringify(md).replace(/</g, '\\u003c')};
document.querySelectorAll('.fbtn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.fbtn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const f = btn.dataset.filter;
    document.querySelectorAll('#checkList .item').forEach((el) => {
      el.classList.toggle('hidden', f !== 'all' && el.dataset.status !== f);
    });
  };
});
let expanded = false;
document.getElementById('toggleAll').onclick = (e) => {
  expanded = !expanded;
  document.querySelectorAll('#checkList .item:not(.st-pass)').forEach((el) => { el.open = expanded; });
  e.target.textContent = expanded ? 'Thu gọn hướng xử lý' : 'Mở hết hướng xử lý';
};
document.getElementById('copyMd').onclick = async (e) => {
  const b = e.target;
  try { await navigator.clipboard.writeText(MD); b.textContent = '✓ Đã copy Markdown'; }
  catch { const t = document.createElement('textarea'); t.value = MD; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); b.textContent = '✓ Đã copy Markdown'; }
  setTimeout(() => { b.textContent = 'Copy Markdown Ticket'; }, 2200);
};
</script>
</body>
</html>`;
}

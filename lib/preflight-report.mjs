// Standalone HTML report + Dev-ready Markdown ticket renderer for Pre-Publish Check.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BADGE = {
  blocker: { label: 'CHẶN PUBLISH', short: 'ĐỎ', cls: 'blocker' },
  warn: { label: 'NÊN SỬA', short: 'VÀNG', cls: 'warn' },
  reminder: { label: 'NHẮC GO-LIVE', short: 'NHẮC', cls: 'reminder' },
  pass: { label: 'ĐẠT', short: 'ĐẠT', cls: 'pass' },
};

export function formatPreflightMarkdown(data) {
  const L = [];
  const icon = data.verdict === 'BLOCK' ? '🔴' : data.verdict === 'WARN' ? '🟡' : '🟢';
  L.push(`# ${icon} Pre-Publish Check: ${data.site.host}`);
  L.push('');
  L.push(`- **Kết luận:** ${data.verdictLabel}`);
  L.push(`- **Điểm sẵn sàng:** ${data.readinessScore}/100`);
  L.push(`- **Môi trường:** ${data.meta.env === 'staging' ? 'Staging / Preview' : 'Production / Go-Live'} · **Chế độ:** ${data.meta.onlyMode ? `Danh sách ${data.site.crawled} URL` : `Quét nhanh ${data.site.crawled} URL`} · **Thời gian:** ${data.meta.durationSec}s`);
  L.push(`- **Tóm tắt:** ${data.counts.blocker} lỗi chặn (Đỏ) · ${data.counts.warn} cảnh báo (Vàng) · ${data.counts.reminder} nhắc Go-Live · ${data.counts.pass} đạt`);
  L.push(`- **Thống kê:** ${data.site.html200} HTML 200 · ${data.site.indexable} indexable · Sitemap ${data.site.sitemapCount} URL · TTFB trung vị ${data.site.medianTtfb}ms · ${data.site.errors4xx5xx} lỗi 4xx/5xx`);
  L.push(`- **Thời điểm:** ${data.meta.date}`);

  const sections = [
    ['blocker', '## 🔴 Lỗi CHẶN PUBLISH (phải sửa trước khi mở cho Googlebot)'],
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
      L.push(`- **Nhóm:** ${data.groups?.[c.group]?.label || c.group} · **Mã:** \`${c.id}\``);
      L.push(`- **Hiện trạng:** ${c.summary}`);
      if (c.fix) L.push(`- **Cách sửa cho Dev:** ${c.fix}`);
      if (c.urls?.length) {
        L.push(`- **URL cần sửa (${c.count}):**`);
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
  const verdictCls = data.verdict === 'BLOCK' ? 'v-block' : data.verdict === 'WARN' ? 'v-warn' : 'v-pass';
  const order = { blocker: 0, reminder: 1, warn: 2, pass: 3 };
  const sorted = [...(data.checks || [])].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));

  const cards = sorted.map((c) => {
    const b = BADGE[c.status] || BADGE.pass;
    const grp = data.groups?.[c.group]?.label || c.group;
    const urlRows = (c.urls || []).length
      ? `<ul class="urls">${c.urls.map((u) => `<li><a href="${esc(u.url)}" target="_blank" rel="noopener">${esc(u.url)}</a>${u.note ? `<span class="note">${esc(u.note)}</span>` : ''}</li>`).join('')}${c.count > c.urls.length ? `<li class="more">…và ${c.count - c.urls.length} URL khác</li>` : ''}</ul>`
      : '';
    const open = c.status === 'blocker' ? ' open' : '';
    return `<details class="item st-${b.cls}" data-status="${b.cls}"${open}>
      <summary>
        <span class="badge ${b.cls}">${b.label}</span>
        <span class="it-title">${esc(c.title)}</span>
        <span class="it-grp">${esc(grp)}</span>
        ${c.count ? `<span class="it-cnt">${c.count}</span>` : ''}
      </summary>
      <div class="it-body">
        <p class="sum">${esc(c.summary)}</p>
        ${c.fix ? `<div class="fix"><strong>Cách sửa (Dev):</strong> ${esc(c.fix)}</div>` : ''}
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
<title>Pre-Publish Check · ${esc(data.site.host)}</title>
<style>
:root{--bg:#f6f5f1;--panel:#fff;--ink:#1c1c1a;--mute:#6b6b66;--line:#e4e2dc;--accent:#2f5bd3;--bad:#c93a2e;--warn:#b87408;--rem:#6b46c1;--good:#237a4b;--field:#fbfaf7}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--panel:#1d1d1b;--ink:#ecebe6;--mute:#9a9992;--line:#2e2e2b;--accent:#7b9cff;--bad:#ff7b6b;--warn:#f0b44c;--rem:#b794f4;--good:#5cc98b;--field:#232321}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14.5px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:22px 16px 60px}
.banner{border-radius:14px;padding:20px 22px;display:flex;align-items:center;gap:18px;flex-wrap:wrap;border:1.5px solid var(--line);background:var(--panel)}
.banner.v-block{border-color:var(--bad);background:color-mix(in srgb,var(--bad) 9%,var(--panel))}
.banner.v-warn{border-color:var(--warn);background:color-mix(in srgb,var(--warn) 9%,var(--panel))}
.banner.v-pass{border-color:var(--good);background:color-mix(in srgb,var(--good) 9%,var(--panel))}
.verdict-pill{font-size:12px;font-weight:700;letter-spacing:.04em;padding:4px 10px;border-radius:99px;display:inline-block;margin-bottom:6px;color:#fff}
.v-block .verdict-pill{background:var(--bad)}.v-warn .verdict-pill{background:var(--warn)}.v-pass .verdict-pill{background:var(--good)}
h1{font-size:21px;margin:0 0 4px}
.meta{color:var(--mute);font-size:13px}
.score-box{text-align:right;margin-left:auto}
.score{font-size:38px;font-weight:800;line-height:1}
.v-block .score{color:var(--bad)}.v-warn .score{color:var(--warn)}.v-pass .score{color:var(--good)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:16px 0}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.kpi .n{font-size:24px;font-weight:700;line-height:1.1}.kpi .l{font-size:12px;color:var(--mute);margin-top:3px}
.kpi.bad .n{color:var(--bad)}.kpi.warn .n{color:var(--warn)}.kpi.rem .n{color:var(--rem)}.kpi.good .n{color:var(--good)}
.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:16px 0 12px}
.fbtn{border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:99px;padding:6px 13px;font-size:13px;cursor:pointer}
.fbtn.active{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.copybtn{margin-left:auto;border:1px solid var(--accent);background:var(--accent);color:#fff;border-radius:8px;padding:7px 14px;font-size:13px;font-weight:600;cursor:pointer}
.list{display:grid;gap:10px}
.item{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--line);border-radius:10px;overflow:hidden}
.item.st-blocker{border-left-color:var(--bad)}.item.st-warn{border-left-color:var(--warn)}.item.st-reminder{border-left-color:var(--rem)}.item.st-pass{border-left-color:var(--good)}
.item summary{list-style:none;cursor:pointer;padding:12px 14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.item summary::-webkit-details-marker{display:none}
.badge{font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;white-space:nowrap}
.badge.blocker{background:color-mix(in srgb,var(--bad) 15%,transparent);color:var(--bad)}
.badge.warn{background:color-mix(in srgb,var(--warn) 16%,transparent);color:var(--warn)}
.badge.reminder{background:color-mix(in srgb,var(--rem) 16%,transparent);color:var(--rem)}
.badge.pass{background:color-mix(in srgb,var(--good) 15%,transparent);color:var(--good)}
.it-title{font-weight:600;flex:1;min-width:220px}
.it-grp{font-size:12px;color:var(--mute)}
.it-cnt{font-size:12px;font-weight:700;background:var(--field);border:1px solid var(--line);padding:1px 8px;border-radius:99px}
.it-body{padding:0 14px 14px;border-top:1px solid var(--line)}
.sum{margin:10px 0 8px}
.fix{background:var(--field);border:1px solid var(--line);border-radius:8px;padding:9px 12px;font-size:13.5px;margin-bottom:8px}
.urls{margin:8px 0 0;padding-left:18px;font-size:13px;display:grid;gap:4px}
.urls a{color:var(--accent);text-decoration:none;word-break:break-all}.urls a:hover{text-decoration:underline}
.note{color:var(--mute);margin-left:6px;font-size:12.5px}
.more{color:var(--mute);font-style:italic}
.pages-box{margin-top:22px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px}
.pages-box summary{cursor:pointer;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:10px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mute);font-size:12px;font-weight:600}
td.u{max-width:340px;word-break:break-all}td.num{text-align:right;white-space:nowrap}
.code{font-weight:700;padding:2px 6px;border-radius:6px;font-size:12px}
.code.ok{background:color-mix(in srgb,var(--good) 15%,transparent);color:var(--good)}
.code.warn{background:color-mix(in srgb,var(--warn) 16%,transparent);color:var(--warn)}
.code.bad{background:color-mix(in srgb,var(--bad) 16%,transparent);color:var(--bad)}
.tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:6px;margin:1px 2px}
.tag.bad{background:color-mix(in srgb,var(--bad) 15%,transparent);color:var(--bad)}
.tag.warn{background:color-mix(in srgb,var(--warn) 16%,transparent);color:var(--warn)}
.tag.rem{background:color-mix(in srgb,var(--rem) 16%,transparent);color:var(--rem)}
.muted{color:var(--mute)}
.hidden{display:none!important}
</style>
</head>
<body>
<div class="wrap">
  <div class="banner ${verdictCls}">
    <div>
      <span class="verdict-pill">${esc(data.verdict)}</span>
      <h1>${esc(data.verdictLabel)}</h1>
      <div class="meta">${esc(data.site.url)} · Môi trường: <strong>${data.meta.env === 'staging' ? 'Staging / Preview' : 'Production / Go-Live'}</strong> · Quét ${data.site.crawled} URL trong ${data.meta.durationSec}s · ${esc(data.meta.date)}</div>
    </div>
    <div class="score-box">
      <div class="meta">Điểm sẵn sàng</div>
      <div class="score">${data.readinessScore}/100</div>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi bad"><div class="n">${data.counts.blocker}</div><div class="l">Lỗi chặn (Đỏ)</div></div>
    <div class="kpi warn"><div class="n">${data.counts.warn}</div><div class="l">Cảnh báo (Vàng)</div></div>
    <div class="kpi rem"><div class="n">${data.counts.reminder}</div><div class="l">Nhắc Go-Live</div></div>
    <div class="kpi good"><div class="n">${data.counts.pass}</div><div class="l">Hạng mục đạt</div></div>
    <div class="kpi"><div class="n">${data.site.crawled}</div><div class="l">URL đã quét</div></div>
    <div class="kpi"><div class="n">${data.site.medianTtfb}ms</div><div class="l">TTFB trung vị</div></div>
  </div>

  <div class="toolbar">
    <button class="fbtn active" data-filter="all">Tất cả (${data.checks.length})</button>
    <button class="fbtn" data-filter="blocker">Chặn Publish (${data.counts.blocker})</button>
    <button class="fbtn" data-filter="warn">Cảnh báo (${data.counts.warn})</button>
    ${data.counts.reminder ? `<button class="fbtn" data-filter="reminder">Nhắc Go-Live (${data.counts.reminder})</button>` : ''}
    <button class="fbtn" data-filter="pass">Đạt (${data.counts.pass})</button>
    <button class="copybtn" id="copyMd">Copy Markdown Ticket</button>
  </div>

  <div class="list" id="checkList">
    ${cards}
  </div>

  <details class="pages-box">
    <summary>Danh sách trang đã quét (${data.pages.length} URL)</summary>
    <div style="overflow:auto">
      <table>
        <thead><tr><th>HTTP</th><th>URL</th><th>Title</th><th style="text-align:right">Từ</th><th style="text-align:right">TTFB</th><th>Cảnh báo nhanh</th></tr></thead>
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

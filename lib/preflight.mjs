// Pre-Publish & Live Quick Check engine for Dev / SEO teams.
// Supports 3 environments:
//   - 'staging'  : Staging / Preview (ignores robots.txt Disallow to crawl content; turns Disallow/noindex into Go-Live reminders)
//   - 'prelive'  : Ready to Go-Live (alias: 'production') — blocks publish on critical SEO/crawl issues
//   - 'live'     : Already Published (Live Production) — urgent live checks + exposed staging subdomains, security/cache headers, sitemap orphans, AI bot readiness
// Every check includes structured remediation guidance: owner, why, concrete steps[], and verify instruction.
import { crawl, fetchWithChain } from './crawler.mjs';
import { extract } from './extract.mjs';
import { runProbes } from './probes.mjs';
import { isHtml200, isIndexable } from '../checks/common.mjs';
import { renderPreflightHtml, formatPreflightMarkdown } from './preflight-report.mjs';

export const MIN_PREFLIGHT_PAGES = 100;
export const MAX_PREFLIGHT_WEB_PAGES = 500;

export const PREFLIGHT_ENVS = {
  prelive: { key: 'prelive', label: 'Chuẩn bị Go-Live', short: 'PRE-LIVE' },
  live: { key: 'live', label: 'Đã Publish (Live)', short: 'LIVE' },
  staging: { key: 'staging', label: 'Staging / Preview', short: 'STAGING' },
};

export const PREFLIGHT_GROUPS = {
  indexation: { label: 'Indexation & Môi trường', order: 1 },
  canonical: { label: 'Canonical & <head> SSR', order: 2 },
  status: { label: 'Link hỏng, 404 & Redirect', order: 3 },
  render: { label: 'Render, Bot & Tốc độ', order: 4 },
  onpage: { label: 'On-Page, Schema & Social', order: 5 },
  hygiene: { label: 'Nội dung mẫu & Hygiene', order: 6 },
  liveops: { label: 'Vận hành Live (Bảo mật, Cache & AI)', order: 7 },
};

// Require ≥3 labels for subdomain prefixes (dev.example.com, staging.foo.vn) so real 2-label sites like dev.to are never flagged
const STAGING_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|(?:staging|stg|dev|test|preview|qa|uat|sandbox|beta)\.[^.]+(?:\.[^.]+)+|.+\.(?:vercel\.app|netlify\.app|pages\.dev|wpengine\.com|pantheonsite\.io|kinsta\.cloud|local|test))$/i;

export function normalizeEnv(env, url = '') {
  const v = String(env || '').toLowerCase().trim();
  if (v === 'staging') return 'staging';
  if (v === 'live' || v === 'published') return 'live';
  if (v === 'prelive' || v === 'production' || v === 'prod') return 'prelive';
  return detectEnvironment(url);
}

export function detectEnvironment(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return STAGING_HOST_RE.test(h) ? 'staging' : 'prelive';
  } catch {
    return 'prelive';
  }
}

export function buildAuthHeaders(auth) {
  if (!auth) return null;
  if (typeof auth === 'string') {
    const trimmed = auth.trim();
    if (!trimmed) return null;
    return { Authorization: 'Basic ' + Buffer.from(trimmed, 'utf8').toString('base64') };
  }
  const user = String(auth.user || '').trim();
  const pass = String(auth.pass || '');
  if (!user && !pass) return null;
  return { Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64') };
}

function checkItem({ id, group, title, status, summary, owner = 'Dev', fix = '', steps = [], verify = '', urls = [], count = null }) {
  return {
    id,
    group,
    title,
    status, // 'blocker' | 'warn' | 'reminder' | 'pass'
    owner,
    summary,
    fix: fix || (steps[0] || ''),
    steps,
    verify,
    count: count ?? urls.length,
    urls: urls.slice(0, 30),
  };
}

function hasNoindex(p) {
  return /noindex/i.test(p.robotsMeta || '') || /noindex/i.test(p.xRobots || '');
}

function isRobotsBlockingAll(robots) {
  if (!robots || robots.status !== 200) return false;
  const raw = String(robots.raw || '');
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  let targetAll = false;
  let blocksRoot = false;
  let allowsRoot = false;
  for (const line of lines) {
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') targetAll = (v === '*' || /^googlebot$/i.test(v));
    else if (targetAll && k === 'disallow' && v === '/') blocksRoot = true;
    else if (targetAll && k === 'allow' && v === '/') allowsRoot = true;
  }
  return blocksRoot && !allowsRoot;
}

function isAiBotBlockedInRobots(robots) {
  if (!robots || robots.status !== 200) return [];
  const raw = String(robots.raw || '');
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  const targets = ['OAI-SearchBot', 'GPTBot', 'PerplexityBot', 'ClaudeBot'];
  let curAgents = [];
  const blocked = new Set();
  for (const line of lines) {
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') curAgents.push(v.toLowerCase());
    else {
      if (k === 'disallow' && v === '/') {
        for (const t of targets) if (curAgents.includes(t.toLowerCase())) blocked.add(t);
      }
      if (k !== 'disallow' && k !== 'allow' && k !== 'crawl-delay') curAgents = [];
    }
  }
  return [...blocked];
}

export function evaluatePreflight(site, probes, { env = 'prelive', expectedHost = '' } = {}) {
  const normEnv = normalizeEnv(env, site.start);
  const isStaging = normEnv === 'staging';
  const isLive = normEnv === 'live';
  const checks = [];
  const pages = site.pages || [];
  const html200 = pages.filter(isHtml200);
  const indexable = pages.filter(isIndexable);
  const pageByUrl = new Map(pages.map((p) => [p.url, p]));
  const home = pages.find((p) => p.url === site.start) || html200[0] || pages[0] || null;
  const normExpected = String(expectedHost || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/^www\./i, '').toLowerCase();
  const bareSiteHost = String(site.host || '').replace(/^www\./i, '').toLowerCase();

  // ── 1. INDEXATION & MÔI TRƯỜNG ──
  const blockAll = isRobotsBlockingAll(site.robots);
  const blockedUrls = pages.filter((p) => p.blockedByRobots || p.robotsDisallowed);
  if (blockAll) {
    checks.push(checkItem({
      id: 'pf-robots-block-all',
      group: 'indexation',
      owner: 'Dev + Infra',
      title: 'robots.txt đang chặn toàn bộ bot (Disallow: /)',
      status: isStaging ? 'reminder' : 'blocker',
      summary: isStaging
        ? 'Đúng cho Staging (tránh Google index bản thử nghiệm). Nhớ mở Disallow: / ngay lúc cắt sang Production.'
        : isLive
          ? 'Site đang Live nhưng robots.txt có dòng Disallow: / — Googlebot bị chặn toàn bộ, trang sẽ dần rớt khỏi kết quả tìm kiếm.'
          : 'robots.txt có dòng Disallow: / — Googlebot sẽ không thể crawl website sau khi publish.',
      steps: isStaging
        ? [
          'Giữ nguyên Disallow: / khi còn ở Staging để tránh rò rỉ index.',
          'Tạo checklist deploy: tự động đổi robots.txt sang Allow: / + dòng Sitemap khi biến môi trường là production.',
        ]
        : [
          'Mở file /robots.txt (Next.js: app/robots.ts; WordPress: Rank Math / Yoast → Edit robots.txt hoặc Settings → Reading bỏ tick "Discourage search engines").',
          'Xoá dòng "Disallow: /" dưới User-agent: * và User-agent: Googlebot, giữ lại "Allow: /".',
          `Thêm dòng "Sitemap: ${site.origin}/sitemap_index.xml" (hoặc /sitemap.xml) ở cuối file.`,
          ...(isLive ? ['Vào Google Search Console → Settings → robots.txt bấm Request recrawl sau khi sửa.'] : []),
        ],
      verify: `Mở ${site.origin}/robots.txt và xác nhận trả HTTP 200, không còn "Disallow: /" ở nhóm *.`,
      urls: [{ url: site.origin + '/robots.txt', note: 'Disallow: /' }],
      count: 1,
    }));
  } else if (site.robots?.status && site.robots.status >= 500) {
    checks.push(checkItem({
      id: 'pf-robots-5xx',
      group: 'indexation',
      owner: 'Dev + Infra',
      title: `robots.txt trả lỗi máy chủ (${site.robots.status})`,
      status: 'blocker',
      summary: 'Khi robots.txt trả 5xx, Googlebot buộc phải tạm dừng crawl toàn bộ website cho tới khi hết lỗi.',
      steps: [
        'Kiểm tra log server / middleware / route handler xử lý /robots.txt.',
        'Đảm bảo GET /robots.txt luôn trả static text/plain HTTP 200 OK (không phụ thuộc query database nặng).',
      ],
      verify: `Chạy curl -I ${site.origin}/robots.txt → phải trả HTTP 200 OK.`,
      urls: [{ url: site.origin + '/robots.txt', note: `HTTP ${site.robots.status}` }],
      count: 1,
    }));
  } else if (blockedUrls.length) {
    checks.push(checkItem({
      id: 'pf-robots-disallowed',
      group: 'indexation',
      owner: 'Dev + SEO',
      title: `${blockedUrls.length} URL đang bị robots.txt chặn`,
      status: isStaging ? 'reminder' : 'warn',
      summary: isStaging
        ? 'Các URL này đang khớp luật Disallow trong robots.txt (crawler vẫn quét nhờ chế độ Staging). Rà kỹ trước khi Go-Live.'
        : 'Có liên kết nội bộ hoặc trang trong sitemap đang bị chặn bởi luật Disallow trong robots.txt.',
      steps: [
        'Đối chiếu từng URL bên dưới với các dòng Disallow trong /robots.txt.',
        'Nếu là trang cần index: bỏ hoặc thu hẹp luật Disallow tương ứng.',
        'Nếu là trang quản trị/bộ lọc không muốn index: gỡ link khỏi XML Sitemap và menu chính.',
      ],
      verify: 'Kiểm tra lại bằng công cụ kiểm tra URL trong GSC hoặc chạy lại quét nhanh.',
      urls: blockedUrls.map((p) => ({ url: p.url, note: 'bị Disallow trong robots.txt' })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-robots-ok',
      group: 'indexation',
      owner: 'Dev',
      title: 'robots.txt cho phép bot crawl',
      status: 'pass',
      summary: site.robots?.status === 200 ? 'robots.txt trả 200 OK và không chặn toàn site.' : `robots.txt trả ${site.robots?.status || '404'} (mặc định cho phép crawl).`,
      count: 0,
    }));
  }

  const noindexPages = html200.filter(hasNoindex);
  const homeNoindex = home && hasNoindex(home);
  if (noindexPages.length) {
    const status = isStaging ? 'reminder' : (homeNoindex || noindexPages.length >= Math.max(3, Math.ceil(html200.length * 0.2))) ? 'blocker' : 'warn';
    checks.push(checkItem({
      id: 'pf-noindex-pages',
      group: 'indexation',
      owner: 'Dev + SEO',
      title: homeNoindex
        ? `Trang chủ và ${noindexPages.length} trang đang gắn noindex`
        : `${noindexPages.length} trang HTML đang gắn noindex`,
      status,
      summary: isStaging
        ? 'An toàn cho Staging. Nhớ gỡ meta robots noindex / X-Robots-Tag noindex khi deploy lên Production.'
        : homeNoindex
          ? 'Trang chủ đang gắn noindex — Google sẽ loại trang chủ và tụt mạnh hiển thị toàn domain.'
          : 'Các trang trả 200 OK nhưng đang mang tín hiệu noindex (meta robots hoặc HTTP header X-Robots-Tag).',
      steps: isStaging
        ? [
          'Giữ noindex ở Staging; đảm bảo điều kiện bật noindex đọc từ biến môi trường (vd. VERCEL_ENV !== "production").',
          'Kiểm tra file vercel.json / nginx.conf không gắn cứng header X-Robots-Tag: noindex cho domain chính.',
        ]
        : [
          'Kiểm tra nguồn gắn noindex: thẻ <meta name="robots" content="noindex"> trong layout/CMS hoặc header HTTP X-Robots-Tag trên server/Cloudflare/Vercel.',
          'Với WordPress: kiểm tra Settings → Reading và cài đặt Rank Math/Yoast của từng trang/post type.',
          'Với Next.js: kiểm tra metadata.robots trong app/layout.tsx và từng page.tsx.',
          'Nếu trang nào cố tình không cho index (trang cảm ơn, tìm kiếm nội bộ): đảm bảo đã loại khỏi XML Sitemap.',
        ],
      verify: 'Kiểm tra source HTML và response headers (curl -I) của các URL trên: không còn chữ "noindex".',
      urls: noindexPages.map((p) => ({ url: p.url, note: [p.robotsMeta && `meta: ${p.robotsMeta}`, p.xRobots && `X-Robots: ${p.xRobots}`].filter(Boolean).join(' · ') })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-noindex-ok',
      group: 'indexation',
      owner: 'Dev',
      title: 'Không có trang chính bị gắn noindex',
      status: 'pass',
      summary: `0/${html200.length} trang HTML bị gắn noindex.`,
      count: 0,
    }));
  }

  const leakPages = html200.filter((p) => (p.stagingLeaks || []).length > 0);
  if (leakPages.length) {
    checks.push(checkItem({
      id: 'pf-staging-leaks',
      group: 'indexation',
      owner: 'Dev',
      title: `${leakPages.length} trang rò rỉ URL staging / localhost`,
      status: 'blocker',
      summary: 'Phát hiện link, canonical, ảnh, OG hoặc script còn trỏ tới domain staging/dev/localhost khác host hiện tại.',
      steps: [
        'Tìm kiếm toàn repo/CMS theo domain bị rò rỉ (vd. localhost, staging., .vercel.app).',
        'Thay toàn bộ URL viết cứng bằng biến môi trường NEXT_PUBLIC_SITE_URL / home_url() hoặc đường dẫn tương đối (/assets/...).',
        'Với WordPress sau khi migrate: chạy WP-CLI search-replace từ domain staging sang domain chính và xóa cache.',
      ],
      verify: 'Chạy lại Pre-Publish trên các trang bị lỗi → mục "Rò rỉ URL staging" phải về 0.',
      urls: leakPages.map((p) => ({ url: p.url, note: 'chứa: ' + p.stagingLeaks.slice(0, 2).join(', ') })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-staging-leaks-ok',
      group: 'indexation',
      owner: 'Dev',
      title: 'Không rò rỉ URL staging / localhost',
      status: 'pass',
      summary: 'Không thấy link, canonical, ảnh hay script nào trỏ nhầm sang localhost/staging/dev.',
      count: 0,
    }));
  }

  // Sitemap check
  const smErrors = site.sitemap?.errors || [];
  const smCount = site.sitemap?.count || 0;
  const smSet = new Set(site.sitemap?.urls || []);
  const smBadPages = pages.filter((p) => smSet.has(p.url) && ((p.status >= 400 || p.status === 0) || p.chain?.length || hasNoindex(p) || (p.canonical && p.canonical !== p.url)));
  if (smCount === 0 || smErrors.length) {
    checks.push(checkItem({
      id: 'pf-sitemap-missing',
      group: 'indexation',
      owner: 'Dev + SEO',
      title: smErrors.length ? 'Sitemap lỗi khi tải' : 'Chưa tìm thấy XML Sitemap hợp lệ',
      status: !isStaging && site.robots?.sitemaps?.length && smErrors.length ? 'blocker' : 'warn',
      summary: smErrors.length
        ? `Không tải được sitemap: ${smErrors.map((e) => `${e.sitemap} (${e.status})`).join(', ')}.`
        : 'Không thấy /sitemap.xml hoặc /sitemap_index.xml chứa URL.',
      steps: [
        'Tạo XML Sitemap tự động (Next.js: app/sitemap.ts hoặc next-sitemap; WordPress: bật Sitemap trong Rank Math/Yoast).',
        'Đảm bảo sitemap chỉ xuất URL canonical trả 200 OK và khai báo "Sitemap: <url>" trong /robots.txt.',
        ...(isLive ? ['Vào Google Search Console → Sitemaps nộp duy nhất 1 sitemap index chuẩn (xoá bản trùng nếu có).'] : []),
      ],
      verify: `Mở ${site.origin}/sitemap.xml (hoặc sitemap_index.xml) thấy XML hợp lệ, trả HTTP 200 và có danh sách <loc>.`,
      urls: smErrors.map((e) => ({ url: e.sitemap, note: `HTTP ${e.status}` })),
      count: smErrors.length || 1,
    }));
  } else if (smBadPages.length) {
    checks.push(checkItem({
      id: 'pf-sitemap-dirty',
      group: 'indexation',
      owner: 'Dev + SEO',
      title: `${smBadPages.length} URL trong sitemap không phải trang chuẩn`,
      status: 'warn',
      summary: 'Sitemap đang chứa URL trả 4xx/5xx, redirect, noindex hoặc canonical trỏ sang trang khác — làm lãng phí crawl budget.',
      steps: [
        'Lọc nguồn sinh XML Sitemap: chỉ lấy các bản ghi đã publish, trả 200 OK và không gắn noindex.',
        'Chuẩn hoá dấu "/" cuối (trailing slash) giữa URL trong sitemap và URL canonical thực tế.',
        'Nếu một URL trong sitemap đang trỏ canonical sang trang khác, gỡ URL đó khỏi sitemap.',
      ],
      verify: 'Tải lại sitemap XML và xác nhận các URL liệt kê bên dưới đã được loại bỏ hoặc sửa về 200 self-canonical.',
      urls: smBadPages.map((p) => ({ url: p.url, note: p.status >= 400 ? `HTTP ${p.status}` : p.chain?.length ? `redirect ${p.chain[0].status}` : hasNoindex(p) ? 'noindex' : `canonical → ${p.canonical}` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-sitemap-ok',
      group: 'indexation',
      owner: 'Dev',
      title: `XML Sitemap hợp lệ (${smCount} URL)`,
      status: 'pass',
      summary: `Đọc được ${site.sitemap.files.length} file sitemap với ${smCount} URL; không thấy URL lỗi trong mẫu đã quét.`,
      count: 0,
    }));
  }

  // ── 2. CANONICAL & <head> SSR ──
  const canOutsideHead = html200.filter((p) => p.headPlacement?.canonicalInHead === false);
  const botCanOutside = [];
  for (const botName of ['googlebot', 'GPTBot']) {
    for (const r of probes?.ua?.[botName] || []) {
      if (r.status === 200 && r.canonicalInHead === false) botCanOutside.push({ url: r.url, note: `${botName} thấy <link rel="canonical"> nằm ngoài <head>` });
    }
  }
  if (canOutsideHead.length || botCanOutside.length) {
    const merged = [
      ...canOutsideHead.map((p) => ({ url: p.url, note: '<link rel="canonical"> nằm trong <body> (sau </head>)' })),
      ...botCanOutside.filter((b) => !canOutsideHead.some((p) => p.url === b.url)),
    ];
    checks.push(checkItem({
      id: 'pf-canonical-outside-head',
      group: 'canonical',
      owner: 'Dev (Frontend/SSR)',
      title: `${merged.length} trang có <link rel="canonical"> rơi ra ngoài <head>`,
      status: 'blocker',
      summary: 'Thẻ canonical xuất hiện sau thẻ đóng </head> (rất hay gặp ở Next.js App Router streaming metadata / Suspense). Googlebot bỏ qua hoàn toàn canonical trong <body> và AI crawler cũng không đọc được.',
      steps: [
        'Với Next.js 15.2+: kiểm tra cấu hình htmlLimitedBots trong next.config.ts/mjs để ép blocking metadata (đưa <title>, <meta>, <link rel="canonical"> vào đúng <head>) cho cả Googlebot, Bingbot, GPTBot, ClaudeBot, PerplexityBot.',
        'Kiểm tra app/layout.tsx và các page.tsx dynamic: tránh để generateMetadata() bị stream chậm sau ranh giới <Suspense> hoặc dùng component client để chèn <link rel="canonical">.',
        'Đảm bảo metadataBase được khai báo đúng domain chuẩn trong root layout.',
      ],
      verify: 'Chạy curl -sA "Googlebot" <URL> và kiểm tra vị trí <link rel="canonical"> phải nằm TRƯỚC thẻ </head>.',
      urls: merged,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-canonical-head-ok',
      group: 'canonical',
      owner: 'Dev',
      title: 'Thẻ canonical nằm đúng bên trong <head>',
      status: 'pass',
      summary: 'Mọi trang có thẻ canonical đều đặt đúng trước </head> (đã kiểm trên HTML thô & Googlebot/GPTBot).',
      count: 0,
    }));
  }

  const metaOutside = html200.filter((p) => p.headPlacement && (p.headPlacement.titleInHead === false || p.headPlacement.robotsInHead === false || p.headPlacement.metaDescInHead === false));
  if (metaOutside.length) {
    const hasRobotsOut = metaOutside.some((p) => p.headPlacement.robotsInHead === false);
    checks.push(checkItem({
      id: 'pf-meta-outside-head',
      group: 'canonical',
      owner: 'Dev (Frontend/SSR)',
      title: `${metaOutside.length} trang có <title>/meta bị đẩy ra ngoài <head>`,
      status: hasRobotsOut ? 'blocker' : 'warn',
      summary: 'Thẻ <title>, <meta name="description"> hoặc <meta name="robots"> đang nằm trong <body> thay vì <head>; bot không chạy JS sẽ bỏ qua hoặc đọc sai.',
      steps: [
        'Sửa cùng nguyên nhân streaming metadata như lỗi canonical ở trên (đưa toàn bộ metadata vào blocking <head> của phản hồi SSR đầu tiên).',
        'Không render thẻ <title> hoặc <meta> bên trong JSX body/component con.',
      ],
      verify: 'Xem View Source (Ctrl+U) các trang mẫu: <title>, <meta description>, <meta robots> phải nằm gọn trong cặp <head>…</head>.',
      urls: metaOutside.map((p) => {
        const bad = [p.headPlacement.titleInHead === false && 'title', p.headPlacement.metaDescInHead === false && 'meta description', p.headPlacement.robotsInHead === false && 'meta robots'].filter(Boolean);
        return { url: p.url, note: 'ngoài <head>: ' + bad.join(', ') };
      }),
    }));
  }

  const multiCan = html200.filter((p) => (p.canonicalCount || 0) > 1);
  const brokenCan = html200.filter((p) => {
    if (!p.canonical || p.canonical === p.url) return false;
    const t = pageByUrl.get(p.canonical);
    if (t && (t.status >= 400 || t.status === 0 || t.soft404 || (!isStaging && hasNoindex(t)))) return true;
    try {
      const ch = new URL(p.canonical).host.replace(/^www\./, '').toLowerCase();
      if (ch !== bareSiteHost && (!normExpected || ch !== normExpected)) return true;
    } catch { return true; }
    return false;
  });
  if (multiCan.length || brokenCan.length) {
    const list = [
      ...multiCan.map((p) => ({ url: p.url, note: `có ${p.canonicalCount} thẻ canonical` })),
      ...brokenCan.map((p) => {
        const t = pageByUrl.get(p.canonical);
        const reason = !t ? `trỏ khác domain (${p.canonical})` : t.soft404 ? `trỏ tới Soft-404 (${p.canonical})` : t.status >= 400 ? `trỏ tới lỗi ${t.status} (${p.canonical})` : `trỏ tới trang noindex (${p.canonical})`;
        return { url: p.url, note: reason };
      }),
    ];
    checks.push(checkItem({
      id: 'pf-canonical-broken',
      group: 'canonical',
      owner: 'Dev + SEO',
      title: `${list.length} trang lỗi canonical (nhiều thẻ / trỏ 404, Soft-404, noindex hoặc sai domain)`,
      status: 'blocker',
      summary: 'Canonical trỏ sang URL lỗi, Soft-404 hoặc noindex sẽ khiến Google loại bỏ chính trang đang hoạt động khỏi chỉ mục.',
      steps: [
        'Với trang có ≥ 2 thẻ canonical: kiểm tra xung đột giữa plugin SEO (Rank Math/Yoast) và theme/code tay, chỉ giữ 1 nguồn xuất canonical duy nhất.',
        'Với trang trỏ canonical sang 404 / Soft-404 / noindex: sửa lại field Canonical URL trong CMS/Strapi về đúng slug thật đang trả 200 OK (hoặc làm trang đích hoạt động rồi 301 trang cũ).',
        'Với trang trỏ nhầm domain cũ/khác: cập nhật canonical về đúng domain hiện tại.',
      ],
      verify: 'Dán danh sách các URL trên vào chế độ "Danh sách URL cụ thể" và quét lại → mục Canonical phải báo ĐẠT.',
      urls: list,
    }));
  } else {
    const missingCan = indexable.filter((p) => !p.canonical);
    if (missingCan.length) {
      checks.push(checkItem({
        id: 'pf-canonical-missing',
        group: 'canonical',
        owner: 'Dev',
        title: `${missingCan.length} trang indexable thiếu thẻ self-canonical`,
        status: 'warn',
        summary: 'Thiếu canonical tự trỏ dễ gây nhân bản URL khi người dùng/quảng cáo gắn ?utm_, ?fbclid, ?service= hoặc ?page=.',
        steps: [
          'Thiết lập template mặc định tự xuất <link rel="canonical" href="<URL sạch không có query rác>"> cho mọi trang.',
          'Với URL có query lọc (?service=, ?utm_): luôn trỏ canonical về URL gốc không tham số.',
        ],
        verify: 'Mở View Source 1–2 URL bên dưới và kiểm tra đã có đúng 1 thẻ <link rel="canonical"> trong <head>.',
        urls: missingCan.map((p) => ({ url: p.url, note: 'thiếu canonical' })),
      }));
    } else {
      checks.push(checkItem({
        id: 'pf-canonical-ok',
        group: 'canonical',
        owner: 'Dev',
        title: 'Canonical hợp lệ trên các trang đã quét',
        status: 'pass',
        summary: `0 lỗi canonical hỏng/nhiều thẻ; ${indexable.length}/${indexable.length} trang indexable có canonical.`,
        count: 0,
      }));
    }
  }

  // ── 3. LINK HỎNG, 404 & REDIRECT ──
  const errPages = pages.filter((p) => !p.blockedByRobots && (p.status >= 400 || p.status === 0));
  if (errPages.length) {
    checks.push(checkItem({
      id: 'pf-4xx-5xx',
      group: 'status',
      owner: 'Dev',
      title: `${errPages.length} URL nội bộ trả lỗi 4xx / 5xx / timeout`,
      status: 'blocker',
      summary: isLive
        ? 'Có liên kết nội bộ trên site Live đang dẫn tới trang lỗi 4xx/5xx — Googlebot và người dùng đang chạm lỗi trực tiếp.'
        : 'Có trang hoặc liên kết nội bộ bị gãy trước khi publish — Googlebot và người dùng sẽ gặp trang lỗi ngay khi mở site.',
      steps: [
        'Mở các trang nguồn (ghi sau chữ "link từ …" ở danh sách dưới) để tìm thẻ <a> bị sai đường dẫn.',
        'Nếu là lỗi 404 do đổi slug: cập nhật href sang URL mới và cài 301 redirect từ URL cũ sang URL mới.',
        'Nếu là lỗi 5xx / timeout: kiểm tra error log server/hosting, query chậm hoặc cấu hình cache.',
        'Nếu là /cdn-cgi/l/email-protection (404): tắt Cloudflare Email Address Obfuscation trong Scrape Shield.',
      ],
      verify: 'Chạy lại quét nhanh → tổng số lỗi 4xx/5xx phải về 0.',
      urls: errPages.map((p) => {
        const src = p.inlinks?.[0]?.from;
        return { url: p.url, note: `HTTP ${p.status || p.error}${src ? ` · link từ ${src}` : ''}${p.inlinks?.length > 1 ? ` (+${p.inlinks.length - 1})` : ''}` };
      }),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-4xx-5xx-ok',
      group: 'status',
      owner: 'Dev',
      title: 'Không có URL nội bộ lỗi 4xx / 5xx',
      status: 'pass',
      summary: `0/${pages.length} URL đã quét bị lỗi HTTP 4xx/5xx/timeout.`,
      count: 0,
    }));
  }

  const badPatternMap = new Map();
  for (const p of html200) {
    for (const bad of p.badLinkPatterns || []) {
      const list = badPatternMap.get(bad) || [];
      list.push(p.url);
      badPatternMap.set(bad, list);
    }
  }
  if (badPatternMap.size) {
    const items = [...badPatternMap.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([bad, sources]) => ({
        url: bad,
        note: `xuất hiện trên ${sources.length} trang (vd. ${sources[0]})`,
      }));
    checks.push(checkItem({
      id: 'pf-bad-link-patterns',
      group: 'status',
      owner: 'Dev (Frontend)',
      title: `Phát hiện ${items.length} URL lỗi pattern code (/undefined, /null, /cdn-cgi/email-protection…)`,
      status: 'blocker',
      summary: 'Link nội bộ có dấu hiệu bug code render biến rỗng (/undefined, /null) hoặc Cloudflare Email Obfuscation xung đột với route.',
      steps: [
        'Với /undefined hoặc /null: tìm component sinh href (thường dạng `/industries/${item.slug}`), kiểm tra field từ API/CMS và thêm guard `if (!item?.slug) return null`.',
        'Với /cdn-cgi/l/email-protection: vào Cloudflare Dashboard → Scrape Shield → tắt "Email Address Obfuscation" (hoặc cấu hình route/proxy bỏ qua /cdn-cgi/*).',
      ],
      verify: 'Deploy bản sửa và quét lại trang chủ + 1 trang con: 0 link chứa /undefined hoặc /cdn-cgi/l/email-protection.',
      urls: items,
    }));
  }

  const soft404Pages = html200.filter((p) => p.soft404);
  const bad404Probe = probes?.notFound && probes.notFound.status !== 404 && probes.notFound.status !== 410;
  if (soft404Pages.length || bad404Probe) {
    const urls = [
      ...(bad404Probe ? [{ url: probes.notFound.url, note: `URL không tồn tại trả HTTP ${probes.notFound.status} thay vì 404` }] : []),
      ...soft404Pages.map((p) => ({ url: p.url, note: `HTTP 200 nhưng tiêu đề/H1 báo Not Found ("${(p.title || p.h1?.[0] || '').slice(0, 60)}")` })),
    ];
    checks.push(checkItem({
      id: 'pf-soft-404',
      group: 'status',
      owner: 'Dev',
      title: 'Lỗi Soft-404 (trang không tồn tại vẫn trả HTTP 200)',
      status: 'blocker',
      summary: 'URL không có dữ liệu vẫn trả HTTP 200 OK khiến Google hiểu nhầm là trang thật, index trang trống và làm gãy canonical.',
      steps: [
        'Với Next.js App Router: khi truy vấn CMS/API trả null cho slug dynamic, gọi `notFound()` từ `next/navigation` thay vì render component "Not found" với status 200.',
        'Với SPA / Nginx / Hosting tĩnh: không rewrite mọi đường dẫn lạ về /index.html với mã 200; cấu hình trang 404 trả đúng HTTP 404.',
        'Với WordPress: đảm bảo không có plugin/redirect nuốt lỗi 404 về 200.',
      ],
      verify: `Chạy curl -I ${site.origin}/khong-ton-tai-test-404 → dòng đầu phải là HTTP/2 404 (hoặc 410).`,
      urls,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-soft-404-ok',
      group: 'status',
      owner: 'Dev',
      title: 'Trang 404 trả đúng mã HTTP 404',
      status: 'pass',
      summary: probes?.notFound ? `URL thử nghiệm không tồn tại trả HTTP ${probes.notFound.status}, không phát hiện Soft-404.` : 'Không phát hiện trang Soft-404.',
      count: 0,
    }));
  }

  const loops = pages.filter((p) => /redirect loop|too many hops/i.test(p.error || ''));
  const chains = pages.filter((p) => (p.chain?.length || 0) >= 2);
  const internalRedirs = pages.filter((p) => (p.chain?.length || 0) === 1 && (p.inlinks?.length || 0) > 0);
  if (loops.length || chains.length) {
    checks.push(checkItem({
      id: 'pf-redirect-chains',
      group: 'status',
      owner: 'Dev + Infra',
      title: loops.length ? `${loops.length} vòng lặp redirect & ${chains.length} chuỗi redirect dài` : `${chains.length} chuỗi redirect (≥ 2 bước)`,
      status: loops.length ? 'blocker' : 'warn',
      summary: 'Chuỗi redirect nhiều bước làm chậm tải trang và rơi rớt tín hiệu; vòng lặp redirect khiến Googlebot không vào được trang.',
      steps: [
        'Kiểm tra bảng rule redirect ở Cloudflare / Vercel / Nginx / .htaccess / Rank Math.',
        'Gộp mọi chuỗi A → B → C thành 1 bước duy nhất A → C (HTTP 301).',
        'Xử lý dứt điểm xung đột redirect giữa tầng CDN (http/https, www) và tầng ứng dụng (trailing slash).',
      ],
      verify: 'Chạy curl -sIL <URL> và đảm bảo chỉ qua tối đa 1 hop 301 rồi trả 200 OK.',
      urls: [
        ...loops.map((p) => ({ url: p.url, note: 'vòng lặp redirect' })),
        ...chains.map((p) => ({ url: p.url, note: `${p.chain.length} bước → ${p.finalUrl}` })),
      ],
    }));
  }
  if (internalRedirs.length) {
    checks.push(checkItem({
      id: 'pf-internal-redirects',
      group: 'status',
      owner: 'Dev + Content',
      title: `${internalRedirs.length} link nội bộ đang trỏ qua URL redirect`,
      status: 'warn',
      summary: 'Menu, footer hoặc bài viết đang dùng đường dẫn cũ phải qua 301/308 mới tới trang đích (có nguy cơ redirect nhầm trang).',
      steps: [
        'Mở trang nguồn và thay trực tiếp href sang URL đích cuối cùng (sau dấu →).',
        'Kiểm tra kỹ xem URL đích có đúng chủ đề hay bị redirect nhầm sang bài/dự án khác.',
      ],
      verify: 'Click kiểm tra hoặc quét lại: 0 internal link đi qua 301/308.',
      urls: internalRedirs.map((p) => ({ url: p.url, note: `${p.chain[0].status} → ${p.finalUrl} · từ ${p.inlinks[0].from}` })),
    }));
  }

  const trailingDup = probes?.trailing && probes.trailing.status === 200;
  const hostVariants200 = (site.variants || []).filter((v) => v.status === 200);
  const uniqueFinalHosts = new Set(hostVariants200.map((v) => v.to));
  if (!isStaging && (trailingDup || uniqueFinalHosts.size > 1)) {
    const urls = [];
    if (uniqueFinalHosts.size > 1) for (const v of hostVariants200) urls.push({ url: v.from, note: `kết thúc tại ${v.to} (200 OK)` });
    if (trailingDup) urls.push({ url: probes.trailing.tested, note: `trả 200 OK song song với ${probes.trailing.canonical}` });
    checks.push(checkItem({
      id: 'pf-url-consistency',
      group: 'status',
      owner: 'Dev + Infra',
      title: 'URL chưa nhất quán (www/non-www, http/https hoặc trailing slash)',
      status: 'warn',
      summary: 'Nhiều biến thể của cùng một trang cùng trả 200 OK thay vì quy về 1 bản chuẩn duy nhất, dễ chia tách tín hiệu xếp hạng.',
      steps: [
        'Chốt 1 biến thể duy nhất cho toàn site (https + non-www hoặc www; thống nhất có hoặc không có "/" cuối).',
        'Cài redirect 301 cấp Cloudflare/Nginx/Vercel cho tất cả biến thể còn lại về bản chuẩn.',
      ],
      verify: 'Test cả 4 biến thể http/https × www/non-www và bản thêm/bỏ "/": đều phải 301 về 1 URL duy nhất.',
      urls,
    }));
  }

  // ── 4. RENDER, BOT ACCESS & TỐC ĐỘ ──
  const emptyRaw = html200.filter((p) => (p.bodyWords ?? p.words ?? 0) < 40 || (p.appShell && (p.bodyWords ?? p.words ?? 0) < 100));
  if (emptyRaw.length) {
    checks.push(checkItem({
      id: 'pf-raw-html-empty',
      group: 'render',
      owner: 'Dev (Frontend/SSR)',
      title: `${emptyRaw.length} trang có HTML thô gần như rỗng (phụ thuộc JS để hiện chữ)`,
      status: emptyRaw.some((p) => p.url === site.start) || emptyRaw.length >= 3 ? 'blocker' : 'warn',
      summary: 'HTML server trả về có rất ít chữ trước khi chạy JavaScript. AI crawler (không chạy JS) và đợt crawl đầu của Googlebot sẽ thấy trang trắng.',
      steps: [
        'Chuyển các khối nội dung chính (H1, mô tả dịch vụ, danh sách link chính, bằng chứng) sang Server Component / SSR / SSG thay vì fetch bằng useEffect phía client.',
        'Với WordPress/Elementor: tránh load nội dung trang chủ qua AJAX hoặc ẩn mặc định bằng JS animation.',
      ],
      verify: 'Mở View Source (Ctrl+U) hoặc tắt JavaScript trong DevTools: toàn bộ chữ chính và link điều hướng vẫn phải đọc được.',
      urls: emptyRaw.map((p) => ({ url: p.url, note: `${p.bodyWords ?? p.words ?? 0} từ trong HTML thô${p.appShell ? ' · app shell JS' : ''}` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-raw-html-ok',
      group: 'render',
      owner: 'Dev',
      title: 'HTML thô có đủ nội dung (không bị trang trắng chờ JS)',
      status: 'pass',
      summary: `Toàn bộ ${html200.length} trang HTML trả nội dung chữ ngay trong HTML thô.`,
      count: 0,
    }));
  }

  // Bot access probe (Googlebot + GPTBot)
  const browserByUrl = new Map((probes?.ua?.browser || []).map((r) => [r.url, r]));
  const gbotBlocked = [];
  const aiBlocked = [];
  for (const r of probes?.ua?.googlebot || []) {
    const base = browserByUrl.get(r.url);
    if (r.status >= 400 || r.status === 0 || r.challenge) gbotBlocked.push({ url: r.url, note: r.challenge ? 'dính trang chặn bot/WAF' : `HTTP ${r.status || 'lỗi'}` });
    else if (base && base.words >= 150 && r.words < base.words * 0.5) gbotBlocked.push({ url: r.url, note: `Googlebot nhận ít nội dung (${r.words} vs ${base.words} từ)` });
  }
  for (const r of probes?.ua?.GPTBot || []) {
    const base = browserByUrl.get(r.url);
    if (r.status >= 400 || r.status === 0 || r.challenge) aiBlocked.push({ url: r.url, note: r.challenge ? 'GPTBot dính WAF/challenge' : `GPTBot nhận HTTP ${r.status || 'lỗi'}` });
    else if (base && base.words >= 150 && r.words < base.words * 0.5) aiBlocked.push({ url: r.url, note: `GPTBot nhận ít nội dung (${r.words} vs ${base.words} từ)` });
  }
  if (gbotBlocked.length) {
    checks.push(checkItem({
      id: 'pf-googlebot-blocked',
      group: 'render',
      owner: 'Dev + Infra',
      title: `Googlebot bị chặn hoặc nhận thiếu nội dung trên ${gbotBlocked.length} trang mẫu`,
      status: 'blocker',
      summary: 'WAF/Cloudflare hoặc middleware đang trả lỗi/challenge hoặc nội dung khác biệt cho Googlebot.',
      steps: [
        'Kiểm tra Cloudflare Security → WAF / Bot Fight Mode: đảm bảo không challenge Verified Bots (Googlebot).',
        'Kiểm tra code middleware/edge không chặn theo User-Agent hoặc geo-IP (Googlebot thường crawl từ US).',
      ],
      verify: 'Test bằng curl -I -A "Googlebot" <URL> hoặc URL Inspection → Test Live URL trong GSC phải trả 200 OK và đủ nội dung.',
      urls: gbotBlocked,
    }));
  } else if (aiBlocked.length) {
    checks.push(checkItem({
      id: 'pf-aibot-blocked',
      group: 'render',
      owner: 'Dev + Infra',
      title: `AI Bot (GPTBot) bị chặn trên ${aiBlocked.length} trang mẫu`,
      status: 'warn',
      summary: 'Googlebot vào bình thường nhưng GPTBot bị chặn/challenge — làm giảm khả năng website được trích dẫn trên AI Search.',
      steps: [
        'Vào Cloudflare → Security → Bots → tắt mục "Block AI Scrapers and Crawlers" nếu doanh nghiệp muốn xuất hiện trên ChatGPT/AI Search.',
        'Kiểm tra WAF custom rule không chặn User-Agent GPTBot / OAI-SearchBot / PerplexityBot.',
      ],
      verify: 'Chạy lại quét nhanh và kiểm tra mục "Googlebot & AI Bot" chuyển sang ĐẠT.',
      urls: aiBlocked,
    }));
  } else if ((probes?.ua?.googlebot || []).length) {
    checks.push(checkItem({
      id: 'pf-bots-ok',
      group: 'render',
      owner: 'Dev + Infra',
      title: 'Googlebot & AI Bot truy cập bình thường',
      status: 'pass',
      summary: `Kiểm tra ${probes.ua.googlebot.length} trang mẫu: Googlebot và GPTBot đều nhận 200 OK và đủ nội dung.`,
      count: 0,
    }));
  }

  // TTFB speed
  const ttfbs = html200.map((p) => p.ttfb || 0).filter((v) => v > 0).sort((a, b) => a - b);
  const medianTtfb = ttfbs.length ? ttfbs[Math.floor(ttfbs.length / 2)] : 0;
  const slowPages = html200.filter((p) => (p.ttfb || 0) > 1000).sort((a, b) => (b.ttfb || 0) - (a.ttfb || 0));
  if (slowPages.length) {
    const verySlow = medianTtfb >= 2500 || slowPages.some((p) => (p.ttfb || 0) >= 5000);
    checks.push(checkItem({
      id: 'pf-ttfb-slow',
      group: 'render',
      owner: 'Dev + Infra',
      title: `${slowPages.length}/${html200.length} trang có TTFB > 1 giây (trung vị ${medianTtfb}ms)`,
      status: verySlow ? 'blocker' : 'warn',
      summary: verySlow
        ? 'Server phản hồi rất chậm — dễ gây 503/timeout và làm Googlebot giảm mạnh tốc độ crawl khi vào đồng loạt.'
        : 'Một số trang phản hồi > 1 giây; nên tối ưu cache để giữ TTFB ổn định dưới 600ms.',
      steps: [
        'Với WordPress: bật Full-Page Cache (WP Rocket / LiteSpeed / FastCGI Cache) + Redis Object Cache; kiểm tra query nặng của plugin/Elementor.',
        'Với Next.js: bật ISR (`export const revalidate = 3600`) hoặc cache response API từ Strapi thay vì gọi API không cache ở mỗi request.',
        'Trên Cloudflare: cấu hình Cache Rules (Cache Everything cho HTML khách chưa đăng nhập, bypass `/wp-admin/` và cookie đăng nhập) để hết `cf-cache-status: DYNAMIC`.',
      ],
      verify: 'Kiểm tra header `cf-cache-status: HIT` (hoặc TTFB trung vị < 600ms) ở lần quét tiếp theo.',
      urls: slowPages.map((p) => ({ url: p.url, note: `${p.ttfb}ms` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-ttfb-ok',
      group: 'render',
      owner: 'Dev + Infra',
      title: `Tốc độ phản hồi server tốt (trung vị ${medianTtfb}ms)`,
      status: 'pass',
      summary: `0/${html200.length} trang HTML có TTFB vượt quá 1 giây.`,
      count: 0,
    }));
  }

  // HTTPS / Mixed content / Viewport
  const mixedPages = html200.filter((p) => (p.mixed || 0) > 0);
  const noViewport = html200.filter((p) => !p.viewport);
  const nonHttpsProd = !isStaging && !/^https:/i.test(site.start);
  if (nonHttpsProd || mixedPages.length || noViewport.length) {
    checks.push(checkItem({
      id: 'pf-https-viewport',
      group: 'render',
      owner: 'Dev + Infra',
      title: nonHttpsProd ? 'Website chưa chạy HTTPS' : 'Lỗi Mixed Content (HTTP) hoặc thiếu thẻ viewport mobile',
      status: nonHttpsProd ? 'blocker' : 'warn',
      summary: [
        nonHttpsProd && 'URL chính không dùng HTTPS.',
        mixedPages.length && `${mixedPages.length} trang nhúng tài nguyên http:// trên trang HTTPS.`,
        noViewport.length && `${noViewport.length} trang thiếu <meta name="viewport"> cho mobile.`,
      ].filter(Boolean).join(' '),
      steps: [
        ...(nonHttpsProd ? ['Cài chứng chỉ SSL/TLS hợp lệ và bật Always Use HTTPS (redirect 301 toàn bộ http:// → https://).'] : []),
        ...(mixedPages.length ? ['Đổi toàn bộ URL ảnh, script, stylesheet, iframe từ http:// sang https:// (hoặc đường dẫn tương đối).'] : []),
        ...(noViewport.length ? ['Thêm `<meta name="viewport" content="width=device-width, initial-scale=1">` vào `<head>` layout chung.'] : []),
      ],
      verify: 'Mở Chrome DevTools → Console & Security tab: không còn cảnh báo Mixed Content và hiển thị đúng trên Mobile.',
      urls: [
        ...(nonHttpsProd ? [{ url: site.start, note: 'chưa dùng HTTPS' }] : []),
        ...mixedPages.map((p) => ({ url: p.url, note: `${p.mixed} tài nguyên http://` })),
        ...noViewport.map((p) => ({ url: p.url, note: 'thiếu meta viewport' })),
      ],
    }));
  }

  // ── 5. ON-PAGE, SCHEMA & SOCIAL ──
  const missingTitle = indexable.filter((p) => !p.title);
  const titleMap = new Map();
  for (const p of indexable) if (p.title) { const k = p.title.toLowerCase(); titleMap.set(k, [...(titleMap.get(k) || []), p.url]); }
  const dupTitles = [...titleMap.entries()].filter(([, arr]) => arr.length > 1);
  if (missingTitle.length || dupTitles.length) {
    const urls = [
      ...missingTitle.map((p) => ({ url: p.url, note: 'thiếu <title>' })),
      ...dupTitles.flatMap(([t, arr]) => arr.slice(0, 3).map((u) => ({ url: u, note: `trùng title (${arr.length} trang): "${t.slice(0, 50)}"` }))),
    ];
    checks.push(checkItem({
      id: 'pf-title-issues',
      group: 'onpage',
      owner: 'Dev + SEO',
      title: missingTitle.length
        ? `${missingTitle.length} trang thiếu <title>${dupTitles.length ? ` · ${dupTitles.length} nhóm trùng title` : ''}`
        : `${dupTitles.length} nhóm trang indexable dùng chung <title>`,
      status: missingTitle.length ? 'blocker' : 'warn',
      summary: 'Mỗi trang indexable cần <title> riêng, rõ nội dung để Google không tự viết lại hoặc hiểu nhầm trùng lặp.',
      steps: [
        'Điền <title> duy nhất (khoảng 30–60 ký tự) cho từng trang chưa có.',
        'Với trang phân trang (?page=2, /page/2): tự động nối thêm " - Page N" vào cuối title và meta description trong code template.',
        'Với URL có query CTA (?service=...): đặt canonical về URL gốc không tham số (hoặc bỏ query khỏi link nội bộ).',
      ],
      verify: 'Quét lại và kiểm tra 0 trang thiếu title, 0 nhóm trùng title trên trang indexable.',
      urls,
      count: missingTitle.length + dupTitles.reduce((s, [, a]) => s + a.length, 0),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-title-ok',
      group: 'onpage',
      owner: 'SEO',
      title: 'Thẻ <title> đầy đủ và không trùng lặp',
      status: 'pass',
      summary: `${indexable.length}/${indexable.length} trang indexable đều có <title> riêng biệt.`,
      count: 0,
    }));
  }

  const missingH1 = indexable.filter((p) => !(p.h1 || []).length);
  const multiH1 = indexable.filter((p) => (p.h1 || []).length > 1);
  if (missingH1.length || multiH1.length) {
    checks.push(checkItem({
      id: 'pf-h1-issues',
      group: 'onpage',
      owner: 'Dev + Content',
      title: `${missingH1.length} trang thiếu H1 · ${multiH1.length} trang có nhiều hơn 1 H1`,
      status: 'warn',
      summary: 'Mỗi trang nên có đúng 1 thẻ <h1> mô tả chủ đề chính để giữ cấu trúc ngữ nghĩa rõ ràng.',
      steps: [
        'Với trang thiếu H1: đổi tiêu đề hero chính từ <div>/<p>/<h2> sang <h1>.',
        'Với trang có nhiều H1: hạ các tiêu đề phụ/logo header từ <h1> xuống <span> hoặc <h2>.',
      ],
      verify: 'Kiểm tra DOM mỗi trang trong danh sách chỉ có đúng 1 thẻ <h1>.',
      urls: [
        ...missingH1.map((p) => ({ url: p.url, note: 'thiếu H1' })),
        ...multiH1.map((p) => ({ url: p.url, note: `${p.h1.length} thẻ H1` })),
      ],
    }));
  }

  const missingMeta = indexable.filter((p) => !p.metaDesc);
  if (missingMeta.length) {
    checks.push(checkItem({
      id: 'pf-meta-missing',
      group: 'onpage',
      owner: 'Content + SEO',
      title: `${missingMeta.length} trang indexable thiếu Meta Description`,
      status: 'warn',
      summary: 'Thiếu meta description khiến Google tự cắt đoạn ngẫu nhiên trên kết quả tìm kiếm, giảm tỷ lệ click (CTR).',
      steps: [
        'Bổ sung Meta Description riêng (120–155 ký tự, nêu rõ lợi ích/từ khoá chính) trong CMS hoặc generateMetadata().',
        'Thêm fallback tóm tắt tự động từ đoạn mở đầu (excerpt) để không bao giờ để trống hoàn toàn.',
      ],
      verify: 'Kiểm tra lại thẻ <meta name="description"> trên các URL bên dưới.',
      urls: missingMeta.map((p) => ({ url: p.url, note: 'thiếu meta description' })),
    }));
  }

  const badSchema = html200.filter((p) => (p.schemaErrors || 0) > 0);
  if (badSchema.length) {
    checks.push(checkItem({
      id: 'pf-schema-errors',
      group: 'onpage',
      owner: 'Dev',
      title: `${badSchema.length} trang có Schema JSON-LD lỗi cú pháp`,
      status: 'blocker',
      summary: 'Khối <script type="application/ld+json"> không parse được JSON (thừa dấu phẩy, ngoặc kép chưa escape…) khiến Google bỏ qua toàn bộ dữ liệu có cấu trúc.',
      steps: [
        'Tìm khối sinh JSON-LD trong code/template của các trang bên dưới.',
        'Dùng `JSON.stringify(schemaObj)` thay vì nối chuỗi thủ công (escape ký tự `<` thành `\\u003c` để an toàn XSS).',
      ],
      verify: 'Dán URL vào Google Rich Results Test / Schema Markup Validator → 0 lỗi cú pháp JSON.',
      urls: badSchema.map((p) => ({ url: p.url, note: `${p.schemaErrors} khối JSON-LD lỗi parse` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-schema-ok',
      group: 'onpage',
      owner: 'Dev',
      title: 'Schema JSON-LD đúng cú pháp',
      status: 'pass',
      summary: 'Không phát hiện khối JSON-LD nào bị lỗi cú pháp trên các trang đã quét.',
      count: 0,
    }));
  }

  const brokenImgs = (probes?.images || []).filter((i) => i.status >= 400 || i.status === 0);
  const heavyImgs = (probes?.images || []).filter((i) => i.bytes && i.bytes > 500 * 1024);
  const noAltPages = indexable.filter((p) => (p.imgNoAlt || 0) > 0);
  const missingOgHome = home && (!home.og?.title || !home.og?.image || !home.favicon);
  if (brokenImgs.length || heavyImgs.length || noAltPages.length || missingOgHome) {
    const urls = [
      ...brokenImgs.map((i) => ({ url: i.src, note: `ảnh hỏng HTTP ${i.status || 'lỗi'}` })),
      ...heavyImgs.map((i) => ({ url: i.src, note: `ảnh nặng ${Math.round(i.bytes / 1024)} KB` })),
      ...(missingOgHome ? [{ url: home.url, note: 'thiếu ' + [!home.og?.title && 'og:title', !home.og?.image && 'og:image', !home.favicon && 'favicon'].filter(Boolean).join(', ') }] : []),
      ...noAltPages.slice(0, 10).map((p) => ({ url: p.url, note: `${p.imgNoAlt}/${p.imgCount} ảnh thiếu alt` })),
    ];
    checks.push(checkItem({
      id: 'pf-images-social',
      group: 'onpage',
      owner: 'Dev + Content',
      title: brokenImgs.length
        ? `${brokenImgs.length} ảnh hỏng (4xx) & kiểm tra alt / Open Graph`
        : 'Ảnh nặng, thiếu thuộc tính alt hoặc thiếu Open Graph / Favicon',
      status: brokenImgs.length ? 'blocker' : 'warn',
      summary: [
        brokenImgs.length && `${brokenImgs.length} ảnh trả lỗi khi tải.`,
        heavyImgs.length && `${heavyImgs.length} ảnh > 500 KB làm chậm LCP.`,
        noAltPages.length && `${noAltPages.length} trang có ảnh thiếu thuộc tính alt.`,
        missingOgHome && 'Trang chủ thiếu thẻ Open Graph (og:title/og:image) hoặc favicon (share link lên mạng xã hội sẽ bị vỡ).',
      ].filter(Boolean).join(' '),
      steps: [
        ...(brokenImgs.length ? ['Tải lại hoặc sửa đường dẫn cho các ảnh trả 4xx.'] : []),
        ...(heavyImgs.length ? ['Nén ảnh nặng sang WebP/AVIF (< 250 KB) và đặt đúng kích thước hiển thị (width/height).'] : []),
        ...(noAltPages.length ? ['Điền mô tả ngắn gọn cho thuộc tính `alt` của ảnh nội dung; với icon/ảnh trang trí thuần túy đặt `alt=""` tường minh.'] : []),
        ...(missingOgHome ? ['Gắn đủ `og:title`, `og:description`, `og:image` (1200×630) và `<link rel="icon">` trong layout chung.'] : []),
      ],
      verify: 'Kiểm tra lại bằng quét nhanh và Facebook/LinkedIn Sharing Debugger cho trang chủ.',
      urls,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-images-social-ok',
      group: 'onpage',
      owner: 'Dev',
      title: 'Ảnh, alt và Open Graph/Favicon đạt chuẩn cơ bản',
      status: 'pass',
      summary: 'Không thấy ảnh hỏng hay ảnh > 500 KB trong mẫu kiểm tra; trang chủ đủ Open Graph và favicon.',
      count: 0,
    }));
  }

  // ── 6. RÁC NỘI DUNG & PLACEHOLDER ──
  const phPages = html200.filter((p) => (p.placeholders || []).length > 0);
  const deadSocialPages = html200.filter((p) => (p.placeholderSocial || []).length > 0);
  const severePh = phPages.filter((p) => p.placeholders.some((x) => /Lorem ipsum|dolor sit amet|consectetur adipiscing|TODO|FIXME|Placeholder|Email mẫu/i.test(x)));
  if (phPages.length || deadSocialPages.length) {
    const urls = [
      ...phPages.map((p) => ({ url: p.url, note: 'nội dung mẫu: ' + p.placeholders.join(', ') })),
      ...deadSocialPages.slice(0, 8).map((p) => ({ url: p.url, note: 'link social href="#": ' + p.placeholderSocial.join(', ') })),
    ];
    checks.push(checkItem({
      id: 'pf-placeholders',
      group: 'hygiene',
      owner: 'Content + Dev',
      title: phPages.length
        ? `${phPages.length} trang còn sót chữ mẫu (Lorem ipsum / TODO / Coming soon)`
        : `${deadSocialPages.length} trang có link mạng xã hội để href="#"`,
      status: severePh.length ? 'blocker' : 'warn',
      summary: 'Còn sót chữ mẫu hoặc liên kết giả từ giai đoạn dựng giao diện — không nên để Google index trang chưa hoàn thiện.',
      steps: [
        ...(phPages.length ? ['Thay toàn bộ nội dung mẫu bằng nội dung thật, hoặc chuyển trang chưa xong về Draft / gắn noindex và gỡ khỏi sitemap.'] : []),
        ...(deadSocialPages.length ? ['Cập nhật link profile mạng xã hội thật vào footer/header, hoặc ẩn icon mạng xã hội chưa sử dụng thay vì để href="#".'] : []),
      ],
      verify: 'Quét lại danh sách URL trên → 0 cảnh báo chữ mẫu và link social chết.',
      urls,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-placeholders-ok',
      group: 'hygiene',
      owner: 'Content',
      title: 'Không phát hiện chữ mẫu (Lorem ipsum / TODO) hay link social chết',
      status: 'pass',
      summary: 'Không có dấu hiệu placeholder text hay nút social trỏ # trên các trang đã quét.',
      count: 0,
    }));
  }

  const hiddenPages = html200.filter((p) => (p.hidden || []).length > 0);
  if (hiddenPages.length) {
    checks.push(checkItem({
      id: 'pf-hidden-text',
      group: 'hygiene',
      owner: 'Dev (Frontend)',
      title: `${hiddenPages.length} trang có khối văn bản ẩn bằng CSS inline`,
      status: 'warn',
      summary: 'Có đoạn chữ dài > 40 ký tự bị ẩn bằng display:none / visibility:hidden nằm ngoài các thành phần FAQ/tab/modal.',
      steps: [
        'Mở các trang bên dưới và tìm phần tử HTML có style="display:none" hoặc "visibility:hidden" chứa văn bản thừa.',
        'Xóa hẳn block HTML không dùng thay vì ẩn bằng CSS inline (hoặc dùng đúng semantic <details>/aria-controls nếu là UI tương tác).',
      ],
      verify: 'Quét lại các URL bị báo để xác nhận sạch cảnh báo hidden-text.',
      urls: hiddenPages.map((p) => ({ url: p.url, note: `"${p.hidden[0].slice(0, 60)}…"` })),
    }));
  }

  // ── 7. CHECK ĐẶC THÙ CHO MÔI TRƯỜNG ĐÃ PUBLISH (LIVE) ──
  if (isLive) {
    // 7a. Subdomain staging/dev bị mở công khai gây trùng lặp với site live
    const exposedStaging = (probes?.staging || []).filter((s) => s.status >= 200 && s.status < 400 && !s.noindex && !s.auth);
    if (exposedStaging.length) {
      checks.push(checkItem({
        id: 'pf-public-staging',
        group: 'liveops',
        owner: 'Dev + Infra',
        title: `Phát hiện ${exposedStaging.length} subdomain staging/dev đang mở công khai không noindex`,
        status: 'blocker',
        summary: 'Bản staging/dev đang trả 200 OK công khai mà không có Basic Auth hay noindex — Google có thể index đè lên website Live!',
        steps: [
          'Bật Basic Auth / Cloudflare Zero Trust Access (hoặc IP whitelist) cho toàn bộ subdomain staging/dev.',
          'Bổ sung đồng thời HTTP header `X-Robots-Tag: noindex, nofollow` trên các subdomain này để Google loại nhanh nếu lỡ index.',
        ],
        verify: 'Mở các subdomain bên dưới bằng trình duyệt ẩn danh: phải hỏi mật khẩu (401/403) hoặc trả X-Robots-Tag: noindex.',
        urls: exposedStaging.map((s) => ({ url: `https://${s.host}/`, note: `HTTP ${s.status} · công khai, thiếu noindex/auth` })),
      }));
    } else {
      checks.push(checkItem({
        id: 'pf-public-staging-ok',
        group: 'liveops',
        owner: 'Infra',
        title: 'Không thấy subdomain staging/dev lộ công khai',
        status: 'pass',
        summary: 'Đã rà các tiền tố staging/stg/dev/test/beta/demo: không có bản mở công khai thiếu bảo vệ.',
        count: 0,
      }));
    }

    // 7b. Header bảo mật, nén (gzip/br) và CDN cache trên Live
    const hh = probes?.homeHeaders || {};
    const enc = String(hh['content-encoding'] || '').toLowerCase();
    const hasComp = /br|gzip|zstd/.test(enc);
    const hasHsts = !!hh['strict-transport-security'];
    const hasNosniff = /nosniff/i.test(hh['x-content-type-options'] || '');
    const cfCache = String(hh['cf-cache-status'] || '').toUpperCase();
    const missingLiveHeaders = [
      !hasComp && 'thiếu nén gzip/Brotli',
      !hasHsts && 'thiếu HSTS (Strict-Transport-Security)',
      !hasNosniff && 'thiếu X-Content-Type-Options: nosniff',
      cfCache === 'DYNAMIC' && medianTtfb > 800 && 'Cloudflare HTML đang DYNAMIC kèm TTFB > 800ms',
    ].filter(Boolean);
    if (missingLiveHeaders.length) {
      checks.push(checkItem({
        id: 'pf-live-headers',
        group: 'liveops',
        owner: 'Infra + Dev',
        title: `Cấu hình bảo mật / nén / cache trên Live còn thiếu (${missingLiveHeaders.length} mục)`,
        status: 'warn',
        summary: `Trang chủ Live ${missingLiveHeaders.join('; ')}.`,
        steps: [
          ...(!hasComp ? ['Bật nén Brotli / Gzip trên Cloudflare hoặc Nginx/hosting để giảm 60–75% dung lượng truyền tải.'] : []),
          ...(!hasHsts ? ['Bật HSTS (`Strict-Transport-Security: max-age=31536000; includeSubDomains`) trên Cloudflare SSL/TLS hoặc server headers.'] : []),
          ...(!hasNosniff ? ['Thêm header `X-Content-Type-Options: nosniff` trong cấu hình server/CDN/next.config.'] : []),
          ...(cfCache === 'DYNAMIC' && medianTtfb > 800 ? ['Tạo Cloudflare Cache Rule cache HTML cho khách chưa đăng nhập (bypass admin/cookie đăng nhập) để giảm tải origin.'] : []),
        ],
        verify: `Chạy curl -sI -H "Accept-Encoding: br, gzip" ${site.start} và kiểm tra đủ các header trên.`,
        urls: [{ url: site.start, note: missingLiveHeaders.join(' · ') }],
        count: missingLiveHeaders.length,
      }));
    } else {
      checks.push(checkItem({
        id: 'pf-live-headers-ok',
        group: 'liveops',
        owner: 'Infra',
        title: 'Header nén (Brotli/Gzip) & bảo mật cơ bản trên Live đã bật',
        status: 'pass',
        summary: `Trang chủ có nén (${enc || 'ok'}), HSTS và X-Content-Type-Options: nosniff.`,
        count: 0,
      }));
    }

    // 7c. Trang mồ côi trong sitemap trên Live (nằm trong sitemap nhưng không đi tới được từ trang chủ)
    if (!site.onlyMode && (site.orphanCount || 0) > 0) {
      const orphanSample = pages.filter((p) => p.depth === null && p.status === 200).slice(0, 15);
      checks.push(checkItem({
        id: 'pf-orphan-sitemap',
        group: 'liveops',
        owner: 'SEO + Content',
        title: `${site.orphanCount} trang trong sitemap là trang mồ côi (không có link từ trang chủ)`,
        status: 'warn',
        summary: 'Các URL này có trong XML Sitemap nhưng crawler đi theo link nội bộ từ trang chủ không chạm tới được — nhận rất ít PageRank nội bộ.',
        steps: [
          'Bổ sung internal link ngữ cảnh từ trang dịch vụ, trang hub danh mục (/resources, /insights) hoặc bài viết liên quan trỏ tới các trang này.',
          'Nếu là trang cũ không còn dùng: gỡ khỏi XML Sitemap và cân nhắc 301 về bài thay thế phù hợp.',
        ],
        verify: 'Quét lại sau khi gắn internal link → mục trang mồ côi giảm về 0.',
        urls: orphanSample.map((p) => ({ url: p.url, note: 'có trong sitemap nhưng depth = null' })),
        count: site.orphanCount,
      }));
    }

    // 7d. Sẵn sàng AI Search (robots.txt AI bots + /llms.txt)
    const blockedAiRobots = isAiBotBlockedInRobots(site.robots);
    const hasLlms = probes?.llms?.status === 200 && probes.llms.size > 40;
    if (blockedAiRobots.length || !hasLlms) {
      checks.push(checkItem({
        id: 'pf-ai-readiness-live',
        group: 'liveops',
        owner: 'SEO + Dev',
        title: blockedAiRobots.length
          ? `robots.txt đang chặn ${blockedAiRobots.join(', ')}`
          : 'Site Live chưa có file /llms.txt cho AI Search',
        status: 'warn',
        summary: blockedAiRobots.length
          ? `Các bot tìm kiếm AI (${blockedAiRobots.join(', ')}) bị Disallow: / trong robots.txt.`
          : 'Thiếu file /llms.txt (chuẩn Markdown tóm tắt cấu trúc dịch vụ & trang Pillar cho hệ thống AI đọc nhanh).',
        steps: [
          ...(blockedAiRobots.length ? ['Rà lại chính sách AI Search của thương hiệu; nếu muốn được trích dẫn trên ChatGPT/Perplexity/Claude, cho phép OAI-SearchBot / PerplexityBot / ClaudeBot trong /robots.txt.'] : []),
          ...(!hasLlms ? ['Tạo file /llms.txt dạng Markdown (tiêu đề thương hiệu, mô tả ngắn, danh sách URL dịch vụ chính & bài pillar guides) đặt ở thư mục gốc public/.'] : []),
        ],
        verify: `Mở ${site.origin}/llms.txt trả HTTP 200 (text/plain hoặc text/markdown) và robots.txt đúng chính sách AI của bạn.`,
        urls: [
          ...(blockedAiRobots.length ? [{ url: site.origin + '/robots.txt', note: 'đang chặn: ' + blockedAiRobots.join(', ') }] : []),
          ...(!hasLlms ? [{ url: site.origin + '/llms.txt', note: `HTTP ${probes?.llms?.status || 404}` }] : []),
        ],
      }));
    } else {
      checks.push(checkItem({
        id: 'pf-ai-readiness-ok',
        group: 'liveops',
        owner: 'SEO',
        title: 'Sẵn sàng cho AI Search (/llms.txt & AI bots)',
        status: 'pass',
        summary: `/llms.txt trả 200 OK (${probes.llms.size} bytes) và robots.txt không chặn bot tìm kiếm AI.`,
        count: 0,
      }));
    }
  }

  // Optional PSI summary if user turned it on
  const psiFails = (probes?.psi || []).filter((p) => p.lab && p.lab.perf !== null && p.lab.perf < 50);
  if (psiFails.length) {
    checks.push(checkItem({
      id: 'pf-psi-low',
      group: 'render',
      owner: 'Dev (Frontend)',
      title: `${psiFails.length} trang mẫu có điểm PageSpeed Mobile < 50`,
      status: 'warn',
      summary: 'Hiệu năng di động thấp (Lighthouse Lab < 50), ảnh hưởng trải nghiệm người dùng và Core Web Vitals.',
      steps: [
        'Tối ưu ảnh hero LCP: chuyển WebP/AVIF, đặt `fetchpriority="high"`, không gắn `loading="lazy"` cho ảnh đầu màn hình.',
        'Giảm JavaScript chặn render (defer/dynamic import các widget không dùng ngay ở đầu trang) và đặt `font-display: swap`.',
      ],
      verify: 'Chạy lại PageSpeed Insights Mobile cho 4 trang mẫu đạt ≥ 70/100.',
      urls: psiFails.map((p) => ({ url: p.url, note: `Performance ${p.lab.perf}/100 · LCP ${p.lab.lcp ? Math.round(p.lab.lcp) + 'ms' : '—'}` })),
    }));
  }

  // ── Tổng hợp Verdict & Readiness Score ──
  const counts = {
    blocker: checks.filter((c) => c.status === 'blocker').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    reminder: checks.filter((c) => c.status === 'reminder').length,
    pass: checks.filter((c) => c.status === 'pass').length,
  };
  let readinessScore = 100 - counts.blocker * 15 - counts.warn * 4;
  if (counts.blocker > 0) readinessScore = Math.min(readinessScore, 69);
  readinessScore = Math.max(0, Math.min(100, readinessScore));

  const verdict = counts.blocker > 0 ? 'BLOCK' : counts.warn > 0 ? 'WARN' : 'PASS';
  const verdictLabel = isLive
    ? (verdict === 'BLOCK'
      ? `KHẨN CẤP (LIVE) — Đang có ${counts.blocker} lỗi đỏ ảnh hưởng Googlebot`
      : verdict === 'WARN'
        ? `LIVE ỔN — Còn ${counts.warn} cảnh báo nên tối ưu`
        : 'LIVE KHỎE — Đạt toàn bộ tiêu chí kỹ thuật')
    : (verdict === 'BLOCK'
      ? `CHẶN PUBLISH — Cần sửa ${counts.blocker} lỗi đỏ trước khi mở bot`
      : verdict === 'WARN'
        ? `CÓ THỂ PUBLISH — Nên xử lý thêm ${counts.warn} cảnh báo`
        : 'AN TOÀN ĐỂ PUBLISH — Đạt toàn bộ tiêu chí kiểm tra');

  return {
    verdict,
    verdictLabel,
    readinessScore,
    counts,
    checks,
    stats: {
      crawled: pages.length,
      html200: html200.length,
      indexable: indexable.length,
      sitemapCount: smCount,
      medianTtfb,
      errors4xx5xx: errPages.length,
    },
  };
}

export async function runPreflight({
  url,
  env = 'prelive',
  maxPages = MIN_PREFLIGHT_PAGES,
  urls = [],
  auth = null,
  expectedHost = '',
  psi = false,
  psiKey = '',
  delay = 100,
  concurrency = 8,
  deadline = Infinity,
  log = console.log,
  runLog = null,
} = {}) {
  const t0 = Date.now();
  const cleanUrls = [...new Set((urls || []).map((u) => String(u || '').trim()).filter(Boolean))];
  const onlyMode = cleanUrls.length > 0;
  const targetMax = onlyMode ? cleanUrls.length : Math.max(MIN_PREFLIGHT_PAGES, Number(maxPages) || MIN_PREFLIGHT_PAGES);
  const resolvedEnv = normalizeEnv(env, url);
  const envMeta = PREFLIGHT_ENVS[resolvedEnv] || PREFLIGHT_ENVS.prelive;
  const extraHeaders = buildAuthHeaders(auth);

  log(`▶ Quick Check (${envMeta.label}): ${url}`);
  log(onlyMode
    ? `  Chế độ danh sách URL cụ thể: ${cleanUrls.length} URL${extraHeaders ? ' · dùng Basic Auth' : ''}`
    : `  Chế độ quét nhanh site: mục tiêu ${targetMax} URL (tối thiểu ${MIN_PREFLIGHT_PAGES})${resolvedEnv === 'staging' ? ' · bỏ qua Disallow robots.txt để quét nội dung' : ''}${extraHeaders ? ' · dùng Basic Auth' : ''}`);

  const site = await crawl(url, {
    maxPages: targetMax,
    concurrency,
    delay,
    log,
    deadline: deadline - 25000,
    ignoreRobots: resolvedEnv === 'staging',
    extraHeaders,
    onlyUrls: cleanUrls,
    skipVariants: onlyMode,
  });
  log(`✓ Quét xong ${site.pages.length} URL trong ${Math.round((Date.now() - t0) / 1000)}s`);

  // Verify up to 8 uncrawled same-host non-self canonical targets (catches canonical → 404 / Soft-404 / noindex even with 0 inlinks)
  const crawledSet = new Set(site.pages.map((p) => p.url));
  const bareHost = String(site.host || '').replace(/^www\./, '').toLowerCase();
  const uncrawledCanonicals = [...new Set(site.pages
    .filter((p) => p.status === 200 && p.canonical && p.canonical !== p.url && !crawledSet.has(p.canonical))
    .map((p) => p.canonical)
    .filter((u) => { try { return new URL(u).host.replace(/^www\./, '').toLowerCase() === bareHost; } catch { return false; } }))].slice(0, 8);
  if (uncrawledCanonicals.length && Date.now() < deadline - 20000) {
    const extras = await Promise.all(uncrawledCanonicals.map(async (cu) => {
      const r = await fetchWithChain(cu, 5, { extraHeaders, authHost: bareHost });
      const pg = { url: cu, finalUrl: r.url, depth: null, status: r.status, error: r.error, chain: r.chain, ttfb: r.ttfb, type: r.type, xRobots: r.xRobots, inlinks: [], canonicalTargetCheck: true };
      if (r.status === 200 && (r.type || '').includes('html')) Object.assign(pg, extract(r.body, r.url));
      return pg;
    }));
    site.pages.push(...extras);
  }

  log('▶ Kiểm tra nhanh server (404, trailing slash, Googlebot, GPTBot, mẫu ảnh' + (resolvedEnv === 'live' ? ', staging lộ, headers Live, /llms.txt' : '') + (psi ? ', PageSpeed' : '') + ')…');
  const cand = site.pages
    .filter((p) => p.status === 200 && p.words && p.url !== site.start && (!p.canonical || p.canonical === p.url))
    .sort((a, b) => (b.inlinks?.length || 0) - (a.inlinks?.length || 0))
    .map((p) => p.url);
  const pick = [
    cand.find((u) => /blog|tin|bai-viet|insight|news|resource/.test(u)),
    cand.find((u) => /dich-vu|service|san-pham|product|work|project/.test(u)),
    cand.find((u) => /gioi-thieu|about|contact/.test(u)),
  ].filter(Boolean);
  const samples = [...new Set([...pick, ...cand])].slice(0, 3);
  const probes = await runProbes(site, {
    fast: true,
    psi,
    psiKey,
    samples,
    imageLimit: 25,
    deadline,
    extraHeaders,
    skipStagingCheck: resolvedEnv !== 'live',
    log,
  });

  const evalRes = evaluatePreflight(site, probes, { env: resolvedEnv, expectedHost });
  const durationSec = Math.max(1, Math.round((Date.now() - t0) / 1000));
  const data = {
    kind: 'preflight',
    meta: {
      date: new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
      durationSec,
      env: resolvedEnv,
      envLabel: envMeta.label,
      envShort: envMeta.short,
      onlyMode,
      targetMax,
      expectedHost: expectedHost || '',
    },
    site: {
      url: site.start,
      host: site.host,
      origin: site.origin,
      ...evalRes.stats,
    },
    verdict: evalRes.verdict,
    verdictLabel: evalRes.verdictLabel,
    readinessScore: evalRes.readinessScore,
    counts: evalRes.counts,
    groups: PREFLIGHT_GROUPS,
    checks: evalRes.checks,
    pages: site.pages.map((p) => ({
      url: p.url,
      status: p.status,
      ttfb: p.ttfb || 0,
      words: p.words || 0,
      title: p.title || '',
      canonicalInHead: p.headPlacement?.canonicalInHead ?? null,
      noindex: hasNoindex(p),
      soft404: !!p.soft404,
      error: p.error || '',
    })),
    runLog: runLog ? runLog.map(([t, m]) => ({ t, m })) : null,
  };

  log(`✓ Kết luận: ${data.verdictLabel} (${data.counts.blocker} đỏ · ${data.counts.warn} vàng · ${data.counts.reminder} nhắc Go-Live · ${data.counts.pass} đạt) trong ${durationSec}s`);
  return {
    data,
    markdown: formatPreflightMarkdown(data),
    html: renderPreflightHtml(data),
    site,
    probes,
  };
}

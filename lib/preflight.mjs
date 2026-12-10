// Pre-Publish / Go-Live Quick Check engine for Dev teams.
// Zero SEO tool inputs required: fast crawl (min 100 pages for site mode, or an explicit URL list) + lightweight probes
// → clear PASS / WARN / BLOCK verdict with actionable dev fixes and Markdown ticket export.
import { crawl, fetchWithChain } from './crawler.mjs';
import { extract } from './extract.mjs';
import { runProbes } from './probes.mjs';
import { isHtml200, isIndexable } from '../checks/common.mjs';
import { renderPreflightHtml, formatPreflightMarkdown } from './preflight-report.mjs';

export const MIN_PREFLIGHT_PAGES = 100;
export const MAX_PREFLIGHT_WEB_PAGES = 500;

export const PREFLIGHT_GROUPS = {
  indexation: { label: 'Indexation & Môi trường', order: 1 },
  canonical: { label: 'Canonical & <head> SSR', order: 2 },
  status: { label: 'Link hỏng, 404 & Redirect', order: 3 },
  render: { label: 'Render, Bot & Tốc độ', order: 4 },
  onpage: { label: 'On-Page, Schema & Social', order: 5 },
  hygiene: { label: 'Nội dung mẫu & Hygiene', order: 6 },
};

const STAGING_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|(?:staging|stg|dev|test|preview|qa|uat|sandbox|beta)\.[^.]+(?:\.[^.]+)+|.+\.(?:vercel\.app|netlify\.app|pages\.dev|wpengine\.com|pantheonsite\.io|kinsta\.cloud|local|test))$/i;

export function detectEnvironment(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return STAGING_HOST_RE.test(h) ? 'staging' : 'production';
  } catch {
    return 'production';
  }
}

export function buildAuthHeaders(auth) {
  if (!auth) return null;
  if (typeof auth === 'string') {
    const trimmed = auth.trim();
    if (!trimmed) return null;
    const token = Buffer.from(trimmed, 'utf8').toString('base64');
    return { Authorization: 'Basic ' + token };
  }
  const user = String(auth.user || '').trim();
  const pass = String(auth.pass || '');
  if (!user && !pass) return null;
  const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  return { Authorization: 'Basic ' + token };
}

function checkItem({ id, group, title, status, summary, fix, urls = [], count = null }) {
  return {
    id,
    group,
    title,
    status, // 'blocker' | 'warn' | 'reminder' | 'pass'
    summary,
    fix: fix || '',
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

export function evaluatePreflight(site, probes, { env = 'production', expectedHost = '' } = {}) {
  const isStaging = env === 'staging';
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
      title: 'robots.txt đang chặn toàn bộ bot (Disallow: /)',
      status: isStaging ? 'reminder' : 'blocker',
      summary: isStaging
        ? 'Đúng cho Staging (tránh Google index sớm). Nhớ mở Disallow: / ngay khi publish lên Production.'
        : 'robots.txt có dòng Disallow: / — Googlebot sẽ không thể crawl toàn bộ website.',
      fix: isStaging
        ? 'Khi deploy Production, đổi robots.txt sang Allow: / và khai báo Sitemap.'
        : 'Sửa /robots.txt: bỏ "Disallow: /" dưới User-agent: * / Googlebot và thêm dòng Sitemap.',
      urls: [{ url: site.origin + '/robots.txt', note: 'Disallow: /' }],
      count: 1,
    }));
  } else if (site.robots?.status && site.robots.status >= 500) {
    checks.push(checkItem({
      id: 'pf-robots-5xx',
      group: 'indexation',
      title: `robots.txt trả lỗi máy chủ (${site.robots.status})`,
      status: 'blocker',
      summary: 'Khi robots.txt trả 5xx, Googlebot sẽ tạm dừng crawl toàn bộ site.',
      fix: 'Đảm bảo GET /robots.txt luôn trả HTTP 200 OK (hoặc 404 nếu không dùng).',
      urls: [{ url: site.origin + '/robots.txt', note: `HTTP ${site.robots.status}` }],
      count: 1,
    }));
  } else if (blockedUrls.length) {
    checks.push(checkItem({
      id: 'pf-robots-disallowed',
      group: 'indexation',
      title: `${blockedUrls.length} URL đang bị robots.txt chặn`,
      status: isStaging ? 'reminder' : 'warn',
      summary: isStaging
        ? 'Các URL này đang bị robots.txt chặn (crawler vẫn quét nội dung do bật chế độ Staging). Rà kỹ trước khi Go-Live.'
        : 'Có link nội bộ/sitemap đang bị chặn bởi luật Disallow trong robots.txt.',
      fix: 'Kiểm tra lại luật Disallow trong /robots.txt, đảm bảo không chặn nhầm trang dịch vụ/bài viết/tài nguyên chính.',
      urls: blockedUrls.map((p) => ({ url: p.url, note: 'bị Disallow trong robots.txt' })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-robots-ok',
      group: 'indexation',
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
      title: homeNoindex
        ? `Trang chủ và ${noindexPages.length} trang đang gắn noindex`
        : `${noindexPages.length} trang HTML đang gắn noindex`,
      status,
      summary: isStaging
        ? 'An toàn cho Staging. Nhớ gỡ meta robots noindex / X-Robots-Tag noindex trước khi mở Production.'
        : (homeNoindex ? 'Trang chủ đang bị noindex — toàn site có nguy cơ biến mất khỏi Google.' : 'Các trang trả 200 OK nhưng gắn noindex (meta robots hoặc header X-Robots-Tag).'),
      fix: isStaging
        ? 'Kiểm tra biến môi trường (NEXT_PUBLIC_SITE_ENV / WordPress "Discourage search engines") khi deploy Production.'
        : 'Gỡ meta robots noindex và header X-Robots-Tag: noindex trên các trang cần hiển thị trên Google.',
      urls: noindexPages.map((p) => ({ url: p.url, note: [p.robotsMeta && `meta: ${p.robotsMeta}`, p.xRobots && `X-Robots: ${p.xRobots}`].filter(Boolean).join(' · ') })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-noindex-ok',
      group: 'indexation',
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
      title: `${leakPages.length} trang rò rỉ URL staging / localhost`,
      status: 'blocker',
      summary: 'Phát hiện link, canonical, ảnh, OG hoặc script còn trỏ tới domain staging/dev/localhost khác host hiện tại.',
      fix: 'Đổi các URL cứng (hardcoded) sang biến môi trường SITE_URL hoặc đường dẫn tương đối trước khi publish.',
      urls: leakPages.map((p) => ({ url: p.url, note: 'chứa: ' + p.stagingLeaks.slice(0, 2).join(', ') })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-staging-leaks-ok',
      group: 'indexation',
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
      title: smErrors.length ? 'Sitemap lỗi khi tải' : 'Chưa tìm thấy XML Sitemap hợp lệ',
      status: !isStaging && site.robots?.sitemaps?.length && smErrors.length ? 'blocker' : 'warn',
      summary: smErrors.length
        ? `Không tải được sitemap: ${smErrors.map((e) => `${e.sitemap} (${e.status})`).join(', ')}.`
        : 'Không thấy /sitemap.xml hoặc /sitemap_index.xml chứa URL.',
      fix: 'Tạo XML Sitemap chỉ gồm các URL canonical 200 OK và khai báo dòng Sitemap: trong /robots.txt.',
      urls: smErrors.map((e) => ({ url: e.sitemap, note: `HTTP ${e.status}` })),
      count: smErrors.length || 1,
    }));
  } else if (smBadPages.length) {
    checks.push(checkItem({
      id: 'pf-sitemap-dirty',
      group: 'indexation',
      title: `${smBadPages.length} URL trong sitemap không phải trang chuẩn`,
      status: 'warn',
      summary: 'Sitemap đang chứa URL bị lỗi 4xx/5xx, redirect, noindex hoặc canonical trỏ sang trang khác.',
      fix: 'Chỉ đưa URL trả 200 OK, self-canonical, không noindex vào XML Sitemap.',
      urls: smBadPages.map((p) => ({ url: p.url, note: p.status >= 400 ? `HTTP ${p.status}` : p.chain?.length ? `redirect ${p.chain[0].status}` : hasNoindex(p) ? 'noindex' : `canonical → ${p.canonical}` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-sitemap-ok',
      group: 'indexation',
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
      title: `${merged.length} trang có <link rel="canonical"> rơi ra ngoài <head>`,
      status: 'blocker',
      summary: 'Thẻ canonical nằm sau </head> (thường do Next.js streaming metadata / Suspense). Googlebot bỏ qua hoàn toàn canonical trong <body>!',
      fix: 'Cấu hình htmlLimitedBots trong next.config.* hoặc dùng blocking metadata (tránh để generateMetadata stream sau Suspense) để canonical luôn render trong <head>.',
      urls: merged,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-canonical-head-ok',
      group: 'canonical',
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
      title: `${metaOutside.length} trang có <title>/meta bị đẩy ra ngoài <head>`,
      status: hasRobotsOut ? 'blocker' : 'warn',
      summary: 'Thẻ <title>, <meta description> hoặc <meta robots> nằm trong <body> thay vì <head>; crawler không chạy JS sẽ đọc sót.',
      fix: 'Đảm bảo SSR trả đầy đủ <title> và <meta> ngay trong <head> của HTML phản hồi đầu tiên.',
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
      title: `${list.length} trang lỗi canonical (nhiều thẻ / trỏ 404, Soft-404, noindex hoặc sai domain)`,
      status: 'blocker',
      summary: 'Canonical trỏ sang trang hỏng/noindex/Soft-404 sẽ tự hủy index của trang thật (vd. case study trỏ về slug không tồn tại).',
      fix: 'Mỗi trang chỉ giữ đúng 1 thẻ <link rel="canonical"> trỏ về URL 200 OK hợp lệ cùng domain chuẩn.',
      urls: list,
    }));
  } else {
    const missingCan = indexable.filter((p) => !p.canonical);
    if (missingCan.length) {
      checks.push(checkItem({
        id: 'pf-canonical-missing',
        group: 'canonical',
        title: `${missingCan.length} trang indexable thiếu thẻ self-canonical`,
        status: 'warn',
        summary: 'Thiếu canonical tự trỏ dễ gây trùng lặp khi URL có tham số UTM, ?page=, ?service= hoặc phân biệt dấu /.',
        fix: 'Thêm <link rel="canonical" href="..."> trỏ về URL sạch của chính trang đó trong <head>.',
        urls: missingCan.map((p) => ({ url: p.url, note: 'thiếu canonical' })),
      }));
    } else {
      checks.push(checkItem({
        id: 'pf-canonical-ok',
        group: 'canonical',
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
      title: `${errPages.length} URL nội bộ trả lỗi 4xx / 5xx / timeout`,
      status: 'blocker',
      summary: 'Có trang hoặc liên kết nội bộ bị gãy trước khi publish — Googlebot và người dùng sẽ gặp trang lỗi.',
      fix: 'Sửa link hỏng trong code/CMS, khôi phục trang thiếu hoặc cài redirect 301 hợp lệ.',
      urls: errPages.map((p) => {
        const src = p.inlinks?.[0]?.from;
        return { url: p.url, note: `HTTP ${p.status || p.error}${src ? ` · link từ ${src}` : ''}${p.inlinks?.length > 1 ? ` (+${p.inlinks.length - 1})` : ''}` };
      }),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-4xx-5xx-ok',
      group: 'status',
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
      title: `Phát hiện ${items.length} URL lỗi pattern code (/undefined, /null, /cdn-cgi/email-protection…)`,
      status: 'blocker',
      summary: 'Link nội bộ có dấu hiệu bug template render biến rỗng (/undefined, /null) hoặc Cloudflare Email Obfuscation hỏng.',
      fix: 'Kiểm tra component tạo href (chặn render link khi slug rỗng) và tắt Cloudflare Email Address Obfuscation nếu trả 404.',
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
      title: 'Lỗi Soft-404 (trang không tồn tại vẫn trả HTTP 200)',
      status: 'blocker',
      summary: 'Trang không tồn tại trả mã 200 OK khiến Google hiểu nhầm là trang thật, lãng phí crawl budget và làm hỏng canonical.',
      fix: 'Trả đúng mã HTTP 404 (Next.js gọi notFound(), WordPress dùng 404 template chuẩn) cho mọi slug không có dữ liệu.',
      urls,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-soft-404-ok',
      group: 'status',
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
      title: loops.length ? `${loops.length} vòng lặp redirect & ${chains.length} chuỗi redirect dài` : `${chains.length} chuỗi redirect (≥ 2 bước)`,
      status: loops.length ? 'blocker' : 'warn',
      summary: 'Redirect nhiều bước làm chậm tải trang và thất thoát tín hiệu liên kết; vòng lặp redirect khiến bot không vào được trang.',
      fix: 'Rút gọn rule redirect để trỏ thẳng từ URL nguồn sang URL đích cuối cùng trong 1 bước 301.',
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
      title: `${internalRedirs.length} link nội bộ đang trỏ qua URL redirect`,
      status: 'warn',
      summary: 'Menu, footer hoặc bài viết đang gắn URL cũ phải qua 301/308 mới tới trang đích.',
      fix: 'Cập nhật trực tiếp href trong code/CMS sang URL đích cuối cùng (tránh thừa/thiếu dấu / hoặc slug cũ).',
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
      title: 'URL chưa nhất quán (www/non-www, http/https hoặc trailing slash)',
      status: 'warn',
      summary: 'Nhiều biến thể của cùng 1 URL đều trả 200 OK thay vì redirect 301 về 1 bản chuẩn duy nhất.',
      fix: 'Ép redirect 301 cấp server/CDN cho 1 biến thể duy nhất (https + www hoặc non-www; có hoặc không có dấu / cuối).',
      urls,
    }));
  }

  // ── 4. RENDER, BOT ACCESS & TỐC ĐỘ ──
  const emptyRaw = html200.filter((p) => (p.bodyWords ?? p.words ?? 0) < 40 || (p.appShell && (p.bodyWords ?? p.words ?? 0) < 100));
  if (emptyRaw.length) {
    checks.push(checkItem({
      id: 'pf-raw-html-empty',
      group: 'render',
      title: `${emptyRaw.length} trang có HTML thô gần như rỗng (nguy cơ phụ thuộc JS để hiện chữ)`,
      status: emptyRaw.some((p) => p.url === site.start) || emptyRaw.length >= 3 ? 'blocker' : 'warn',
      summary: 'HTML server trả về có rất ít chữ trước khi chạy JavaScript. AI crawler (không chạy JS) và đợt crawl đầu của Googlebot sẽ thấy trang trắng.',
      fix: 'Bật SSR/SSG cho nội dung chính (heading, đoạn mô tả, liên kết dịch vụ) thay vì render toàn bộ bằng JS phía client.',
      urls: emptyRaw.map((p) => ({ url: p.url, note: `${p.bodyWords ?? p.words ?? 0} từ trong HTML thô${p.appShell ? ' · app shell JS' : ''}` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-raw-html-ok',
      group: 'render',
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
      title: `Googlebot bị chặn hoặc nhận thiếu nội dung trên ${gbotBlocked.length} trang mẫu`,
      status: 'blocker',
      summary: 'WAF/Cloudflare hoặc server đang trả lỗi/challenge hoặc nội dung khác biệt cho Googlebot.',
      fix: 'Whitelist Verified Bots (Googlebot) trong Cloudflare/WAF và kiểm tra middleware không phân biệt User-Agent.',
      urls: gbotBlocked,
    }));
  } else if (aiBlocked.length) {
    checks.push(checkItem({
      id: 'pf-aibot-blocked',
      group: 'render',
      title: `AI Bot (GPTBot) bị chặn trên ${aiBlocked.length} trang mẫu`,
      status: 'warn',
      summary: 'Googlebot vào bình thường nhưng GPTBot bị chặn/challenge — có thể giảm khả năng được trích dẫn trên AI Search.',
      fix: 'Kiểm tra cấu hình Bot Fight Mode / WAF trên Cloudflare nếu muốn cho phép AI Search đọc nội dung.',
      urls: aiBlocked,
    }));
  } else if ((probes?.ua?.googlebot || []).length) {
    checks.push(checkItem({
      id: 'pf-bots-ok',
      group: 'render',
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
      title: `${slowPages.length}/${html200.length} trang có TTFB > 1 giây (trung vị ${medianTtfb}ms)`,
      status: verySlow ? 'blocker' : 'warn',
      summary: verySlow
        ? 'Server phản hồi rất chậm (dễ gây timeout/503 khi Googlebot tràn vào crawl đồng loạt sau khi publish).'
        : 'Một số trang phản hồi > 1 giây; nên bật page cache trước khi publish.',
      fix: 'Bật Full-Page Cache (WordPress cache / Next.js ISR-SSR cache) và cấu hình Cloudflare Cache Rules cho HTML khách.',
      urls: slowPages.map((p) => ({ url: p.url, note: `${p.ttfb}ms` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-ttfb-ok',
      group: 'render',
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
      title: nonHttpsProd ? 'Site Production chưa chạy HTTPS' : 'Lỗi Mixed Content (HTTP) hoặc thiếu thẻ viewport mobile',
      status: nonHttpsProd ? 'blocker' : 'warn',
      summary: [
        nonHttpsProd && 'URL chính không dùng HTTPS.',
        mixedPages.length && `${mixedPages.length} trang nhúng tài nguyên http:// trên trang HTTPS.`,
        noViewport.length && `${noViewport.length} trang thiếu <meta name="viewport"> cho mobile.`,
      ].filter(Boolean).join(' '),
      fix: 'Bật SSL + chuyển toàn bộ ảnh/script sang https://; thêm <meta name="viewport" content="width=device-width, initial-scale=1"> trong <head>.',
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
      title: missingTitle.length
        ? `${missingTitle.length} trang thiếu <title>${dupTitles.length ? ` · ${dupTitles.length} nhóm trùng title` : ''}`
        : `${dupTitles.length} nhóm trang indexable dùng chung <title>`,
      status: missingTitle.length ? 'blocker' : 'warn',
      summary: 'Mỗi trang indexable cần có <title> riêng, rõ nội dung để Google không tự viết lại hoặc hiểu nhầm trùng lặp.',
      fix: 'Điền <title> duy nhất (khoảng 30–60 ký tự) cho từng trang và từng trang phân trang (?page=N thêm "Page N").',
      urls,
      count: missingTitle.length + dupTitles.reduce((s, [, a]) => s + a.length, 0),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-title-ok',
      group: 'onpage',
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
      title: `${missingH1.length} trang thiếu H1 · ${multiH1.length} trang có nhiều hơn 1 H1`,
      status: 'warn',
      summary: 'Mỗi trang nên có đúng 1 thẻ <h1> mô tả chủ đề chính.',
      fix: 'Đảm bảo template mỗi trang có đúng 1 <h1> (không dùng H1 cho logo header hoặc lặp lại nhiều block).',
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
      title: `${missingMeta.length} trang indexable thiếu Meta Description`,
      status: 'warn',
      summary: 'Thiếu meta description khiến Google tự cắt đoạn ngẫu nhiên trên kết quả tìm kiếm, giảm CTR.',
      fix: 'Viết meta description riêng (120–155 ký tự) cho từng trang quan trọng.',
      urls: missingMeta.map((p) => ({ url: p.url, note: 'thiếu meta description' })),
    }));
  }

  const badSchema = html200.filter((p) => (p.schemaErrors || 0) > 0);
  if (badSchema.length) {
    checks.push(checkItem({
      id: 'pf-schema-errors',
      group: 'onpage',
      title: `${badSchema.length} trang có Schema JSON-LD lỗi cú pháp`,
      status: 'blocker',
      summary: 'Khối <script type="application/ld+json"> bị lỗi JSON (dư dấu phẩy, ngoặc kép chưa escape…) khiến Google không đọc được.',
      fix: 'Kiểm tra và sửa JSON-LD bằng JSON.stringify chuẩn (tránh ghép chuỗi thủ công trong template).',
      urls: badSchema.map((p) => ({ url: p.url, note: `${p.schemaErrors} khối JSON-LD lỗi parse` })),
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-schema-ok',
      group: 'onpage',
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
      title: brokenImgs.length
        ? `${brokenImgs.length} ảnh hỏng (4xx) & kiểm tra alt / Open Graph`
        : 'Ảnh nặng, thiếu thuộc tính alt hoặc thiếu Open Graph / Favicon',
      status: brokenImgs.length ? 'blocker' : 'warn',
      summary: [
        brokenImgs.length && `${brokenImgs.length} ảnh trả lỗi khi tải.`,
        heavyImgs.length && `${heavyImgs.length} ảnh > 500 KB.`,
        noAltPages.length && `${noAltPages.length} trang có ảnh thiếu alt.`,
        missingOgHome && 'Trang chủ thiếu thẻ Open Graph (og:title/og:image) hoặc favicon.',
      ].filter(Boolean).join(' '),
      fix: 'Thay ảnh hỏng, nén WebP/AVIF < 300 KB, điền alt mô tả cho ảnh nội dung và gắn og:title, og:image, favicon đầy đủ.',
      urls,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-images-social-ok',
      group: 'onpage',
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
      title: phPages.length
        ? `${phPages.length} trang còn sót chữ mẫu (Lorem ipsum / TODO / Coming soon)`
        : `${deadSocialPages.length} trang có link mạng xã hội để href="#"`,
      status: severePh.length ? 'blocker' : 'warn',
      summary: 'Còn sót chữ mẫu hoặc liên kết giả từ giai đoạn dựng giao diện — không nên để Google index nội dung chưa hoàn thiện.',
      fix: 'Thay toàn bộ nội dung mẫu bằng nội dung thật (hoặc gỡ trang chưa làm xong khỏi menu/sitemap và gắn noindex).',
      urls,
    }));
  } else {
    checks.push(checkItem({
      id: 'pf-placeholders-ok',
      group: 'hygiene',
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
      title: `${hiddenPages.length} trang có khối văn bản ẩn bằng CSS inline`,
      status: 'warn',
      summary: 'Có đoạn chữ dài > 40 ký tự bị ẩn bằng display:none / visibility:hidden ngoài các thành phần FAQ/tab/modal.',
      fix: 'Xóa hẳn các khối HTML thừa thay vì ẩn bằng inline style.',
      urls: hiddenPages.map((p) => ({ url: p.url, note: `"${p.hidden[0].slice(0, 60)}…"` })),
    }));
  }

  // Optional PSI summary if user turned it on
  const psiFails = (probes?.psi || []).filter((p) => p.lab && p.lab.perf !== null && p.lab.perf < 50);
  if (psiFails.length) {
    checks.push(checkItem({
      id: 'pf-psi-low',
      group: 'render',
      title: `${psiFails.length} trang mẫu có điểm PageSpeed Mobile < 50`,
      status: 'warn',
      summary: 'Hiệu năng di động thấp (Lighthouse Lab < 50).',
      fix: 'Tối ưu LCP (ảnh hero, preload font), giảm JS chặn render và nén ảnh WebP/AVIF.',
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
  const verdictLabel = verdict === 'BLOCK'
    ? `CHẶN PUBLISH — Cần sửa ${counts.blocker} lỗi đỏ trước khi mở bot`
    : verdict === 'WARN'
      ? `CÓ THỂ PUBLISH — Nên xử lý thêm ${counts.warn} cảnh báo`
      : 'AN TOÀN ĐỂ PUBLISH — Đạt toàn bộ tiêu chí kiểm tra';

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
  env = 'production',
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
  const resolvedEnv = env === 'staging' ? 'staging' : 'production';
  const extraHeaders = buildAuthHeaders(auth);

  log(`▶ Pre-Publish Check (${resolvedEnv === 'staging' ? 'Staging / Preview' : 'Production / Go-Live'}): ${url}`);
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
    const authHost = bareHost;
    const extras = await Promise.all(uncrawledCanonicals.map(async (cu) => {
      const r = await fetchWithChain(cu, 5, { extraHeaders, authHost });
      const pg = { url: cu, finalUrl: r.url, depth: null, status: r.status, error: r.error, chain: r.chain, ttfb: r.ttfb, type: r.type, xRobots: r.xRobots, inlinks: [], canonicalTargetCheck: true };
      if (r.status === 200 && (r.type || '').includes('html')) Object.assign(pg, extract(r.body, r.url));
      return pg;
    }));
    site.pages.push(...extras);
  }

  log('▶ Kiểm tra nhanh server (404, trailing slash, Googlebot, GPTBot, mẫu ảnh' + (psi ? ', PageSpeed' : '') + ')…');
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
    skipStagingCheck: resolvedEnv === 'staging' || onlyMode,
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

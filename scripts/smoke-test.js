// smoke-test.js — standalone browser smoke suite for the whole site.
//
// PURPOSE: frontend changes break silently (no build step, no type checker) —
// this converts the manual verify-every-page pattern into a one-command gate
// that any model/human can run without judgment. Checks every page loads, key
// UI renders with data-driven expected counts, interactions work, the theme
// round-trips, mobile layout responds, and NO console errors occur (favicon
// 404 allowlisted).
//
// Run:  npm run smoke        (spawns its own static server on :3141, ~30s)
// Exit: 0 all green, 1 any failure. Requires devDependency playwright
// (npx playwright install chromium once per machine).

'use strict';
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 3141;
const BASE = `http://localhost:${PORT}`;

// Data-driven expectations from the real cache
const cache = require(path.join(ROOT, 'data/cache.json'));
const { billSlug } = require(path.join(ROOT, 'util.js'));
const BILLS = cache.bills.length;
// The bill list PAGINATES (2026-07: BILL_PAGE_SIZE in app-state.js, "Show 24
// more" pager). This test asserted `.bill-card === BILLS` (whole corpus) long
// after that shipped, so it was permanently red -- and a permanently-red gate
// gives no signal and gets ignored. Read the cap from the app source so the
// assertion tracks the app instead of drifting from it again.
const PAGE_SIZE = (() => {
  const m = fs.readFileSync(path.join(ROOT, 'app-state.js'), 'utf8').match(/const BILL_PAGE_SIZE\s*=\s*(\d+)/);
  if (!m) throw new Error('smoke: BILL_PAGE_SIZE not found in app-state.js');
  return Number(m[1]);
})();
const FIRST_PAGE = Math.min(PAGE_SIZE, BILLS);
// An omnibus WITH division-structured text (HR-1 is flagged omnibus but its
// reconciliation text uses TITLEs, not DIVISION headers — no bt-div anchors).
const omnibus = cache.bills.find(b => b.isOmnibus && (b.divisions || []).some(d => /^[A-Z]$/.test(d.divisionKey)));
const regular = cache.bills.find(b => !b.isOmnibus && b.analyzed);
const repId = (cache.bills.find(b => b.sponsor_bioguide) || {}).sponsor_bioguide;

let passN = 0, failN = 0;
const pass = m => { passN++; console.log(`  ✓ ${m}`); };
const fail = m => { failN++; console.log(`  ✗ ${m}`); };
const check = (cond, m) => cond ? pass(m) : fail(m);

async function waitForServer(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

(async () => {
  console.log(`smoke-test — ${BILLS} bills in cache; omnibus=${omnibus?.id}, regular=${regular?.id}, rep=${repId}`);
  const server = spawn('npx', ['serve', '.', '--listen', String(PORT)], { cwd: ROOT, shell: true, stdio: 'ignore' });
  if (!await waitForServer(BASE + '/')) { console.error('server failed to start'); server.kill(); process.exit(1); }

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const consoleErrors = [];
  const netFailures = [];   // request URLs that failed at the network layer or returned 4xx/5xx
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', e => consoleErrors.push('PAGEERROR: ' + e.message));
  // Network failures are judged by URL, not by the console text — the browser logs a
  // bare, URL-less "Failed to load resource: net::ERR_FAILED" for CORS/network drops
  // (e.g. the ipapi geo-lookup rate-limit), which no origin filter on the string can
  // classify. These events always carry the URL, so first-party vs third-party is
  // decidable here and every cross-origin degrade (ipapi/zippopotam/fonts/CDNs) is
  // allowlisted automatically by the origin check in the gate below.
  // Skip ERR_ABORTED: pages boot with <img src="logo.svg"> then the theme script swaps
  // src to logo-dark.svg, cancelling the in-flight logo.svg request. A cancelled request
  // is not a broken resource, so it must not fail the gate.
  page.on('requestfailed', req => { if (!/ERR_ABORTED/i.test(req.failure()?.errorText || '')) netFailures.push(req.url()); });
  page.on('response', r => { if (r.status() >= 400) netFailures.push(r.url()); });

  const go = async url => { await page.goto(BASE + url, { waitUntil: 'load', timeout: 20000 }); await page.waitForTimeout(700); };
  const count = sel => page.locator(sel).count();

  // ── Home ──
  console.log('\n— index');
  await go('/');
  check(await count('.bill-card') === FIRST_PAGE, `first page renders (${FIRST_PAGE} of ${BILLS})`);
  check(await count('#billPagerMore') === 1, 'pager button present below the fold');
  check(await count('.rep-strip-card') > 0, 'rep strip populated');
  check(await count('.shock-quote-card') > 0, 'shock-quote carousel populated');
  check(await count('[data-main]') === 4, 'four filter tabs');
  // interactions: filter switch + card expand + theme round-trip
  const filtered = await page.evaluate(() => {
    document.querySelector('[data-main="pipeline"]')?.click();
    const n = document.querySelectorAll('.bill-card').length;
    document.querySelector('[data-main="recent"]')?.click();
    return n;
  });
  check(filtered > 0 && filtered < BILLS, `pipeline filter re-renders (${filtered} of ${BILLS})`);
  const theme = await page.evaluate(() => {
    toggleTheme(false);
    const light = document.documentElement.getAttribute('data-theme') === 'light' && document.querySelector('.logo-img')?.src.endsWith('logo.svg');
    toggleTheme(true);
    const dark = document.documentElement.getAttribute('data-theme') === 'dark' && document.querySelector('.logo-img')?.src.endsWith('logo-dark.svg');
    return light && dark;
  });
  check(theme, 'theme round-trips light↔dark with logo swap');

  // ── Bills page ──
  console.log('— bills');
  await go('/bills.html');
  check(await count('.bill-card') === FIRST_PAGE, `first page renders (${FIRST_PAGE} of ${BILLS})`);
  check(await count('.shock-quote-card') === 0, 'carousel suppressed on bills page');

  // ── Bill pages ──
  // Bills now live at static /bill/<slug>/ pages (server-rendered + progressively
  // upgraded by bill.js). Navigate to the canonical slug URL, not the legacy ?id=.
  if (regular) {
    console.log(`— bill (regular: ${regular.id} -> /bill/${billSlug(regular)}/)`);
    await go(`/bill/${billSlug(regular)}/`);
    check(await count('.bp-title') === 1, 'server-rendered bill h1 present');
    // renderBillPage() emits a .bill-page container (not .bill-card) — its presence
    // confirms bill.js progressively upgraded the server-rendered summary.
    check(await count('.bill-page') === 1, 'bill page renders (client upgrade)');
    check(await count('.bt-section[id], .bt-title[id]') > 0, 'bill-text anchors present');
  }
  if (omnibus) {
    console.log(`— bill (omnibus: ${omnibus.id} -> /bill/${billSlug(omnibus)}/)`);
    await go(`/bill/${billSlug(omnibus)}/`);
    check(await count('.bt-division[id]') > 0, 'bt-div division anchors present');
    check(await count('.status-omnibus') > 0, 'OMNIBUS badge shown');
  }
  // «Show votes» on a static /bill/<slug>/ page. The vote file was fetched with a
  // RELATIVE path ('data/votes/...'), which from two folders deep asks for
  // /bill/<slug>/data/votes/<id>.json -> 404 -> «Vote detail unavailable.» on every
  // bill page (HOTFIX-VOTE-DETAIL, 2026-12-10). Only a click runs that fetch, so
  // click the first button and expect member rows.
  const voted = cache.bills.find(b => (b.votes || []).some(v => !v.method)
    && fs.existsSync(path.join(ROOT, 'data/votes', b.id + '.json')));
  if (voted) {
    console.log(`— bill (votes: ${voted.id} -> /bill/${billSlug(voted)}/)`);
    await go(`/bill/${billSlug(voted)}/`);
    await page.locator('.vote-expand-btn').first().click({ timeout: 10000 });
    await page.waitForSelector('.vote-detail-inner, .vote-detail-error', { timeout: 10000 }).catch(() => {});
    check(await count('.vote-detail-error') === 0 && await count('.vote-detail-inner .vote-member') > 0,
      '«Show votes» loads member rows (not «Vote detail unavailable.»)');
    // Member links built in JS must be root-absolute too: the 'rep?id=' fallback
    // (member missing from the slug index) resolved under /bill/<slug>/ and 404'd.
    check(await page.evaluate(() => repProfileHref({}, 'B001319', 'home').startsWith('/rep?id=')),
      'member-link fallback is root-absolute (/rep?id=)');
  } else {
    fail('no bill with a recorded vote + vote file to test «Show votes»');
  }

  // ── Floor / Reps / Rep / Favorites ──
  console.log('— floor');
  await go('/floor.html');
  check(await count('.floor-entry, [class*="quote-entry"], .fq-entry') > 0, 'floor quote entries render');

  console.log('— reps');
  await go('/reps.html');
  check(await count('.reps-rep-card') > 400, 'reps library populated (>400 members)');

  if (repId) {
    console.log(`— rep (${repId})`);
    // Old ?id= URLs hit the rep.html redirector and land on /rep/<slug>/ —
    // wait for the handoff, then assert the (server-rendered) profile.
    await go(`/rep?id=${repId}&ref=reps`);
    await page.waitForURL(/\/rep\/[a-z0-9-]+\//, { timeout: 10000 });
    check((await page.locator('h1, .rep-name').first().textContent() || '').trim().length > 0, 'rep name renders (via redirector)');
  }

  console.log('— favorites');
  await go('/favorites.html');
  check(await count('.section-label') > 0, 'saved view renders');

  // ── Static pages styled ──
  console.log('— static pages');
  for (const p of ['/privacy.html', '/terms.html', '/bill-pending.html']) {
    await go(p);
    const styled = await page.evaluate(() =>
      [...document.styleSheets].filter(s => (s.href || '').includes('styles-')).length === 3
      && getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)');
    check(styled, `${p} loads all 3 stylesheets and paints`);
  }

  // ── Mobile viewport ──
  console.log('— mobile 375px');
  await page.setViewportSize({ width: 375, height: 720 });
  await go('/');
  check(await count('.bill-card') === FIRST_PAGE, `mobile: first page renders (${FIRST_PAGE} of ${BILLS})`);
  check(await page.locator('[data-main]').first().isVisible(), 'mobile: filter tabs visible');

  // ── 320px: no horizontal overflow ──
  //
  // WHY 320 AND NOT 375: this suite only ever tested 375px, so it was BLIND to a
  // real defect that shipped and sat live — every vote-bearing bill page overflowed
  // a 320px viewport (`.vote-row-left` was flex-shrink: 0, and a long result badge
  // like "Cloture on the Motion to Proceed Rejected" pushed the document to 525px
  // against a 320px screen). 320 is the narrowest viewport in real use (iPhone SE
  // 1st gen, Galaxy Fold cover screen) and it is where a fixed-width or unwrappable
  // element first shows. A page that fits 320 fits everything above it.
  //
  // The assertion is deliberately structural — scrollWidth vs clientWidth on the
  // documentElement — because that is exactly what a reader feels as the page
  // sliding sideways, and it needs no per-element knowledge to stay true.
  console.log('— narrow 320px (horizontal overflow)');
  await page.setViewportSize({ width: 320, height: 720 });
  const NARROW = [
    '/', '/bills.html', '/floor.html', '/reps.html', '/favorites.html',
    '/search.html', '/about.html', '/changelog/', '/articles/', '/topics/',
    regular ? `/bill/${billSlug(regular)}/` : null,
    omnibus ? `/bill/${billSlug(omnibus)}/` : null,
  ].filter(Boolean);
  for (const p of NARROW) {
    await go(p);
    const m = await page.evaluate(() => ({
      s: document.documentElement.scrollWidth,
      c: document.documentElement.clientWidth,
    }));
    check(m.s <= m.c, `320px: ${p} does not scroll horizontally (${m.s} <= ${m.c})`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // ── Console errors ──
  // The gate catches OUR bugs: JS exceptions, same-origin failures, and CSP
  // violations (a broken CSP surfaces as "...Content Security Policy..." — those
  // must always fail). It ALLOWLISTS third-party network/CORS conditions the app
  // is designed to degrade from (ipapi/zippopotam geo-lookup rate-limits, font/
  // portrait CDN hiccups) and the dev-server favicon 404 — none are our code.
  // (1) Network failures that matter = first-party (same-origin) resources only, minus
  // the dev-server favicon 404. Cross-origin failures are third-party degrades the app
  // is built to survive, so the origin check allowlists them without naming any domain.
  // Brand icons referenced by every page's <head>. favicon.ico plus the two PNG
  // icons (favicon-32.png / apple-touch-icon.png) are produced by a separate asset
  // task; until they land, the dev server 404s them — a pending-asset condition,
  // not a code bug, so allowlist all three the same way.
  const isFavicon = u => /favicon\.ico|favicon-32\.png|apple-touch-icon\.png/.test(u);
  const netErrs = [...new Set(netFailures)].filter(u => u.startsWith(BASE) && !isFavicon(u));
  // (2) Console errors that matter = CSP violations (always) and real JS exceptions, but
  // NOT URL-less resource-load lines — those are covered authoritatively by netErrs above.
  const isCsp = e => /content security policy/i.test(e);
  // Network noise the URL-based netErrs check owns: bare resource-load / net::ERR_ lines
  // AND cross-origin CORS rejections (same-origin requests never trigger CORS, so a CORS
  // error is always a third-party degrade — e.g. the ipapi geo-lookup rate-limit).
  const isNetNoise = e => /Failed to load resource|net::ERR_|blocked by CORS policy|Access-Control-Allow-Origin/i.test(e);
  const jsErrs = consoleErrors.filter(e => isCsp(e) || !isNetNoise(e));
  const errs = [...jsErrs, ...netErrs.map(u => `first-party resource failed: ${u.replace(BASE, '')}`)];
  check(errs.length === 0, errs.length ? `console errors: ${errs.slice(0, 3).join(' | ')}` : 'zero first-party/CSP console errors across all pages');

  await browser.close();
  server.kill();
  console.log(`\n${failN === 0 ? '✅' : '❌'} smoke: ${passN} passed, ${failN} failed`);
  process.exit(failN === 0 ? 0 : 1);
})().catch(e => { console.error('smoke crashed:', e); process.exit(1); });

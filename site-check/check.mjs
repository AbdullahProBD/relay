// Opens every page of a built static site in Chromium on desktop and mobile.
// For each page it saves a first-screen and a full-page screenshot, and records
// console errors, script errors, failed requests, sideways overflow, content that
// stayed hidden after scrolling, and accessibility problems found by axe-core.
//
// Settings come from environment variables:
//   SITE_DIR      built site folder (default: dist)
//   OUT_DIR       where results go (default: site-check-results)
//   PAGES         comma-separated paths to check (default: every .html file in SITE_DIR)
//   MENU_BUTTON   CSS selector of the mobile menu button; when set, the open menu is captured on mobile
//   REVEAL_SELECTOR  elements that animate in on scroll (default: [data-reveal])
//   LIVE_URL      when set, check this live site (e.g. https://example.com) instead of serving SITE_DIR;
//                 SITE_DIR is still used to list the pages when PAGES is empty
//   FAIL_ON       comma list of problem kinds that fail the run
//                 (default: console,font,pageerror,request,overflow,hidden,axe-serious)
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { serve } from './serve.mjs';

const SITE_DIR = process.env.SITE_DIR || 'dist';
const OUT_DIR = process.env.OUT_DIR || 'site-check-results';
const MENU_BUTTON = process.env.MENU_BUTTON || '';
const REVEAL = process.env.REVEAL_SELECTOR || '[data-reveal]';
const LOG_SHOTS = process.env.LOG_SCREENSHOTS || 'all'; // all | first-screen | none
// path|selector pairs, comma-separated: frames of a section's scroll animation, to check motion by eye
const TOUR_PAGES = (process.env.TOUR_PAGES || '').split(',').map((s) => s.trim()).filter(Boolean);
// path|section|play button|range input, comma-separated: press play, log frames at start, middle and end,
// and how evenly the range moves from one animation frame to the next
// path|step ; step ; ... specs, joined with ~~. Steps: fill:selector=value, click:selector, key:Name,
// wait:ms, scroll:selector, at:selector, by:N or Nvh, shot:name, state:selector (logs aria-expanded, aria-activedescendant, value).
const INTERACT = (process.env.INTERACT || '').split('~~').map((s) => s.trim()).filter((s) => s.includes('|'));
const PLAY_FRAMES = (process.env.PLAY_FRAMES || '').split(',').map((s) => s.trim()).filter((s) => s.split('|').length >= 3);
const MOTION_FRAMES = (process.env.MOTION_FRAMES || '').split(',').map((s) => s.trim()).filter((s) => s.includes('|'));
const logged = [];
const FAIL_ON = new Set((process.env.FAIL_ON || 'console,font,pageerror,request,overflow,hidden,axe-serious').split(',').map((s) => s.trim()).filter(Boolean));

// extra screen sizes for interact steps only, picked with '/page@wide|…'
const interactOnly = { wide: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  laptop: { viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1 },
  hd920: { viewport: { width: 1920, height: 920 }, deviceScaleFactor: 1 },
  lap800: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  lap768: { viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1 },
  ipadland: { viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  tablet: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  phone395: { viewport: { width: 395, height: 845 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  phone360: { viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  phone430: { viewport: { width: 430, height: 932 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  ipad: { viewport: { width: 768, height: 1024 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  wide3x: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 3 } };
const viewports = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
};

async function htmlPages(dir) {
  const out = [];
  async function walk(d) {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.html')) out.push(p);
    }
  }
  await walk(dir);
  return out.map((p) => {
    const r = '/' + relative(dir, p).split(sep).join('/');
    if (r === '/index.html') return '/';
    if (r === '/404.html') return '/this-page-does-not-exist';
    return r.replace(/\/index\.html$/, '/').replace(/\.html$/, '');
  }).sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
}

const slug = (path) => (path === '/' ? 'home' : path.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-'));

async function scrollThrough(page) {
  await page.evaluate(async () => {
    const step = Math.round(innerHeight * 0.6);
    for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
      scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 140));
    }
    scrollTo(0, document.documentElement.scrollHeight);
    await new Promise((r) => setTimeout(r, 600));
  });
  await page.waitForTimeout(1600); // let the last reveals finish
}

async function checkPage(browser, base, path, vpName) {
  const ctx = await browser.newContext({ ...viewports[vpName] });
  const page = await ctx.newPage();
  const found = { path, viewport: vpName, font: [], fonts: [], console: [], pageerror: [], request: [], overflow: [], hidden: [], axe: [], motion: null, shots: [] };
  page.on('console', (m) => {
    // a font the browser rejects is only a warning in the console, but it means a fallback font or a second download
    if (m.type() === 'warning' && /font|OTS/i.test(m.text())) { found.font.push(m.text().slice(0, 300)); return; }
    if (m.type() !== 'error') return;
    // the not-found probe answers 404 on purpose; Chromium logs that as an error
    if (path === '/this-page-does-not-exist' && /status of 404/.test(m.text()) && (m.location()?.url || '') === base + path) return;
    found.console.push(m.text().slice(0, 300));
  });
  page.on('pageerror', (e) => found.pageerror.push(String(e.message || e).slice(0, 300)));
  page.on('requestfailed', (r) => {
    const why = r.failure()?.errorText || 'failed';
    // A third-party frame that the browser cancels (for example a map embed when the page closes) is not a site fault.
    if (why === 'net::ERR_ABORTED' && !r.url().startsWith(base) && r.frame() !== page.mainFrame()) return;
    found.request.push(`${why} ${r.url().replace(base, '')}`);
  });
  page.on('response', (r) => {
    const own = r.url().startsWith(base);
    const expected404 = path === '/this-page-does-not-exist' && r.url() === base + path;
    if (r.status() >= 400 && !expected404) found.request.push(`${r.status()} ${own ? r.url().replace(base, '') : r.url()}`);
  });

  await page.goto(base + path, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts && document.fonts.ready);
  await page.waitForTimeout(1800); // first-screen entrance motion
  const name = `${slug(path)}-${vpName}`;
  await page.screenshot({ path: join(OUT_DIR, 'screens', `${name}-first-screen.png`) });
  if (LOG_SHOTS !== 'none') logged.push({ name: `${name}-first-screen`, data: await page.screenshot({ type: 'jpeg', quality: 60, scale: 'css' }) });
  found.shots.push(`screens/${name}-first-screen.png`);

  await scrollThrough(page);
  // read the motion state after scrolling, since a site may load its animation library on first scroll
  await page.waitForTimeout(600);
  found.motion = await page.evaluate(() => ({
    svm: window.SVM || null,
    gsap: !!window.gsap, scrollTrigger: !!window.ScrollTrigger,
    motionOk: document.documentElement.classList.contains('motion-ok'),
  }));

  found.overflow = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= vw + 1) return [];
    const wide = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > vw + 1 || r.left < -1)) {
        const cs = getComputedStyle(el);
        if (cs.position === 'fixed' || el.closest('[aria-hidden="true"]')) continue;
        wide.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} (right edge ${Math.round(r.right)}px, page ${vw}px)`);
        if (wide.length >= 8) break;
      }
    }
    return [`page is ${document.documentElement.scrollWidth}px wide on a ${vw}px screen`, ...wide];
  });

  found.hidden = await page.evaluate((sel) => {
    const out = [];
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const kids = [el, ...el.querySelectorAll('*')].slice(0, 30);
      const invisible = kids.some((k) => {
        const cs = getComputedStyle(k);
        return parseFloat(cs.opacity) < 0.05 || cs.visibility === 'hidden';
      });
      if (invisible) out.push(`${el.tagName.toLowerCase()}[data-reveal=${el.getAttribute('data-reveal')}] "${(el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60)}"`);
    }
    return out.slice(0, 10);
  }, REVEAL);

  found.fonts = await page.evaluate(() => [...document.fonts].map((f) => `${f.family} ${f.weight} ${f.status}`));
  for (const f of found.fonts) if (/error$/.test(f)) found.font.push(`font failed to load: ${f}`);
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(500);
  // a full-page picture that never finishes is itself a finding (often a height tied to the window, which grows as the picture is taken)
  console.log(`  full-page picture ${path} ${vpName}, page ${await page.evaluate(() => document.documentElement.scrollHeight)}px tall`);
  try {
    await page.screenshot({ path: join(OUT_DIR, 'screens', `${name}-full.png`), fullPage: true, timeout: 20000 });
    if (LOG_SHOTS === 'all') logged.push({ name: `${name}-full`, data: await page.screenshot({ type: 'jpeg', quality: 45, scale: 'css', fullPage: true, timeout: 20000 }) });
    found.shots.push(`screens/${name}-full.png`);
  } catch (e) {
    found.screenshot = [`full-page picture failed: ${String(e.message).split('\n')[0].slice(0, 160)}`];
  }

  try {
    const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    found.axe = res.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, count: v.nodes.length,
      targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')) }));
  } catch (e) { found.axe = [{ id: 'axe-error', impact: 'minor', help: String(e.message).slice(0, 200), count: 0, targets: [] }]; }

  if (vpName === 'mobile' && MENU_BUTTON && path === '/') {
    const btn = page.locator(MENU_BUTTON).first();
    if (await btn.count()) {
      await btn.click();
      await page.waitForTimeout(700);
      await page.screenshot({ path: join(OUT_DIR, 'screens', `home-mobile-menu-open.png`) });
      if (LOG_SHOTS !== 'none') logged.push({ name: 'home-mobile-menu-open', data: await page.screenshot({ type: 'jpeg', quality: 60, scale: 'css' }) });
      found.shots.push('screens/home-mobile-menu-open.png');
      found.menu = await page.evaluate((s) => ({ expanded: document.querySelector(s)?.getAttribute('aria-expanded') }), MENU_BUTTON);
    } else found.menu = { error: `no element matches ${MENU_BUTTON}` };
  }

  await ctx.close();
  return found;
}

// Frames of one section's scroll animation: as it enters (mid-animation), when it has settled,
// and scrolled further up. A fresh page each time, so earlier scrolling has not revealed it already.
async function motionFrames(browser, base) {
  for (const pair of MOTION_FRAMES) {
    const [path, sel] = pair.split('|');
    for (const vp of Object.keys(viewports)) {
      const ctx = await browser.newContext({ ...viewports[vp] });
      const page = await ctx.newPage();
      try {
        await page.goto(base + path, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(1200);
        const top = await page.evaluate((s) => { const el = document.querySelector(s); return el ? el.getBoundingClientRect().top + scrollY : null; }, sel);
        if (top === null) { await ctx.close(); continue; }
        const name = `motion-${slug(path)}-${sel.replace(/[^a-z0-9]+/gi, '')}-${vp}`;
        // 'instant' because the site may set scroll-behavior: smooth on html
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), Math.max(0, top - viewports[vp].viewport.height * 0.8));
        await page.waitForTimeout(250);
        logged.push({ name: `${name}-1-entering`, data: await page.screenshot({ type: 'jpeg', quality: 55, scale: 'css' }) });
        await page.waitForTimeout(1300);
        logged.push({ name: `${name}-2-settled`, data: await page.screenshot({ type: 'jpeg', quality: 55, scale: 'css' }) });
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), Math.max(0, top - viewports[vp].viewport.height * 0.4));
        await page.waitForTimeout(700);
        logged.push({ name: `${name}-3-further`, data: await page.screenshot({ type: 'jpeg', quality: 55, scale: 'css' }) });
      } catch (e) {
        console.log(`motion frames failed for ${pair} ${vp}: ${String(e.message || e).slice(0, 200)}`);
      }
      await ctx.close();
    }
  }
}

// Drives a page the way a visitor would (fill, click, keys) and logs a picture of the screen
// at each shot step, so open menus, dropdowns and form steps can be checked by eye.
async function interact(browser, base) {
  for (const spec of INTERACT) {
    const [target, script] = spec.split('|');
    const [path, only] = target.split('@'); // '/page@mobile|…' runs the steps on one viewport only
    const steps = script.split(';').map((s) => s.trim()).filter(Boolean);
    for (const vp of only ? [only] : Object.keys(viewports)) {
      const size = viewports[vp] || interactOnly[vp];
      if (!size) { console.log(`interact: unknown viewport ${vp}`); continue; }
      const ctx = await browser.newContext({ ...size });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => console.log(`interact page error ${path} ${vp}: ${String(e.message || e).slice(0, 200)}`));
      lastStep = `interact ${path}@${vp}`;
      try {
        await page.goto(base + path, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(1500);
        let n = 0;
        for (const step of steps) {
          lastStep = `interact ${path}@${vp} ${step}`;
          const i = step.indexOf(':'), op = step.slice(0, i), arg = step.slice(i + 1);
          if (op === 'fill') { const j = arg.indexOf('='); await page.locator(arg.slice(0, j)).first().fill(arg.slice(j + 1)); }
          else if (op === 'click') await page.locator(arg).first().click();
          else if (op === 'hover') await page.locator(arg).first().hover();
          else if (op === 'key') await page.keyboard.press(arg);
          else if (op === 'wait') await page.waitForTimeout(+arg);
          else if (op === 'scroll') { await page.evaluate((s) => { const el = document.querySelector(s); el && el.scrollIntoView({ block: 'center', behavior: 'instant' }); }, arg); await page.waitForTimeout(900); }
          // at:selector puts the element's top at the top of the screen; by:N or by:Nvh scrolls down that far (both instant)
          else if (op === 'at') { await page.evaluate((s) => { const el = document.querySelector(s); if (el) window.scrollTo({ top: el.getBoundingClientRect().top + scrollY, behavior: 'instant' }); }, arg); await page.waitForTimeout(700); }
          else if (op === 'by') { await page.evaluate((a) => { const px = a.endsWith('vh') ? parseFloat(a) / 100 * innerHeight : +a; window.scrollBy({ top: px, behavior: 'instant' }); }, arg); await page.waitForTimeout(500); }
          // wheel:selector=dy turns the mouse wheel by dy pixels with the pointer over the element; pos:selector logs its scrollTop and the page's scrollY
          else if (op === 'wheel') { const j = arg.lastIndexOf('='); const box = await page.locator(arg.slice(0, j)).first().boundingBox(); if (box) { await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 60)); for (let k = 0; k < 4; k++) { await page.mouse.wheel(0, +arg.slice(j + 1) / 4); await page.waitForTimeout(60); } } await page.waitForTimeout(700); }
          else if (op === 'pos') console.log(`interact pos ${path} ${vp} ${arg}: ` + await page.evaluate((s) => { const el = document.querySelector(s); return JSON.stringify({ scrollTop: el ? Math.round(el.scrollTop) : 'missing', scrollHeight: el ? el.scrollHeight : 0, clientHeight: el ? el.clientHeight : 0, scrollY: Math.round(scrollY), lenis: !!window.Lenis }); }, arg));
          else if (op === 'state') console.log(`interact state ${path} ${vp} ${arg}: ` + await page.evaluate((s) => { const el = document.querySelector(s); if (!el) return 'missing'; const a = document.activeElement; return JSON.stringify({ expanded: el.getAttribute('aria-expanded'), activedescendant: el.getAttribute('aria-activedescendant'), value: el.value, text: (el.textContent || '').trim().slice(0, 80), focus: a ? (a.id || a.className || a.tagName) : null }); }, arg));
          else if (op === 'overflow') console.log(`interact overflow ${path} ${vp} ${arg}: ` + await page.evaluate(() => { const w = window.innerWidth, out = []; document.querySelectorAll('body *').forEach((el) => { const r = el.getBoundingClientRect(); if (r.width && r.right > w + 1 && out.length < 8) out.push((el.id ? '#' + el.id : el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : '')) + ' ' + Math.round(r.left) + '-' + Math.round(r.right)); }); return JSON.stringify({ innerWidth: w, scrollWidth: document.documentElement.scrollWidth, scale: window.visualViewport && window.visualViewport.scale, scrollX: window.scrollX, wide: out }); }));
          // fit:selector logs where the element ends against the screen height (from the top of the page)
          else if (op === 'fit') console.log(`interact fit ${path} ${vp} ${arg}: ` + await page.evaluate((s) => { const el = document.querySelector(s); if (!el) return 'missing'; const r = el.getBoundingClientRect(); const b = Math.round(r.bottom + scrollY); return JSON.stringify({ bottom: b, screen: innerHeight, fits: b <= innerHeight }); }, arg));
          else if (op === 'eshot') logged.push({ name: `interact-${slug(path)}-${vp}-${String(++n).padStart(2, '0')}-e${arg.replace(/[^a-z0-9]+/gi, '').slice(0, 24)}`, data: await page.locator(arg).first().screenshot({ type: 'jpeg', quality: 95, scale: 'device' }) });
          else if (op === 'shot') logged.push({ name: `interact-${slug(path)}-${vp}-${String(++n).padStart(2, '0')}-${arg.replace(/[^a-z0-9]+/gi, '')}`, data: await page.screenshot({ type: 'jpeg', quality: 72, scale: 'css' }) });
        }
      } catch (e) {
        console.log(`interact failed for ${path} ${vp}: ${String(e.message || e).slice(0, 240)}`);
      }
      await ctx.close();
    }
  }
}

async function playFrames(browser, base) {
  for (const spec of PLAY_FRAMES) {
    const [path, sel, btn, rangeSel] = spec.split('|');
    for (const vp of Object.keys(viewports)) {
      const ctx = await browser.newContext({ ...viewports[vp] });
      const page = await ctx.newPage();
      const name = `play-${slug(path)}-${sel.replace(/[^a-z0-9]+/gi, '')}-${vp}`;
      try {
        await page.goto(base + path, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(1200);
        await page.evaluate((s) => { const el = document.querySelector(s); el && el.scrollIntoView({ block: 'center', behavior: 'instant' }); }, sel);
        await page.waitForTimeout(13000);   // let any autoplay run to its end
        const section = page.locator(sel).first();
        logged.push({ name: `${name}-0-after-autoplay`, data: await section.screenshot({ type: 'jpeg', quality: 70, scale: 'css' }) });
        await page.locator(btn).first().click();
        // sample the range value on every animation frame for two seconds
        const rec = page.evaluate(([r]) => new Promise((done) => {
          const el = document.querySelector(r), out = [], t0 = performance.now();
          (function f(now) { out.push([Math.round(now - t0), el ? +el.value : NaN]); if (now - t0 < 2000) requestAnimationFrame(f); else done(out); })(t0);
        }), [rangeSel || 'input[type=range]']);
        await page.waitForTimeout(150);
        logged.push({ name: `${name}-1-start`, data: await section.screenshot({ type: 'jpeg', quality: 70, scale: 'css' }) });
        const s = await rec;
        const steps = s.slice(1).map((p, i) => +(p[1] - s[i][1]).toFixed(3)).filter((d) => !Number.isNaN(d));
        const moving = steps.filter((d) => d > 0);
        const gaps = s.slice(1).map((p, i) => p[0] - s[i][0]);
        console.log(`play frames ${path} ${vp}: ${s.length} frames in 2 s, value ${s[0][1]} to ${s[s.length - 1][1]}, frames that moved ${moving.length}, frames that did not ${steps.length - moving.length}, step min ${Math.min(...moving)} max ${Math.max(...moving)}, longest frame ${Math.max(...gaps)} ms`);
        await page.waitForTimeout(3000);
        logged.push({ name: `${name}-2-middle`, data: await section.screenshot({ type: 'jpeg', quality: 70, scale: 'css' }) });
        await page.waitForTimeout(7000);
        logged.push({ name: `${name}-3-end`, data: await section.screenshot({ type: 'jpeg', quality: 70, scale: 'css' }) });
      } catch (e) {
        console.log(`play frames failed for ${spec} ${vp}: ${String(e.message || e).slice(0, 200)}`);
      }
      await ctx.close();
    }
  }
}

// A walk down each page as a visitor would: scroll one screen at a time, let the motion settle,
// and log a picture of every screen, so each section can be checked as it really looks.
async function tour(browser, base) {
  for (const path of TOUR_PAGES) {
    for (const vp of Object.keys(viewports)) {
      const ctx = await browser.newContext({ ...viewports[vp] });
      const page = await ctx.newPage();
      try {
        await page.goto(base + path, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(1500);
        const h = viewports[vp].viewport.height;
        const step = Math.round(h * 0.8);
        let y = 0, n = 0;
        for (;;) {
          logged.push({ name: `tour-${slug(path)}-${vp}-${String(n).padStart(2, '0')}`, data: await page.screenshot({ type: 'jpeg', quality: 50, scale: 'css' }) });
          const total = await page.evaluate(() => document.documentElement.scrollHeight);
          if (y + h >= total - 2 || n >= 40) break;
          y = Math.min(y + step, total - h); n++;
          await page.evaluate((t) => window.scrollTo({ top: t, behavior: 'instant' }), y);
          await page.waitForTimeout(1400);
        }
      } catch (e) {
        console.log(`tour failed for ${path} ${vp}: ${String(e.message || e).slice(0, 200)}`);
      }
      await ctx.close();
    }
  }
}

async function reducedMotionCheck(browser, base) {
  const ctx = await browser.newContext({ ...viewports.desktop, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForTimeout(800);
  const hidden = await page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width && r.height && parseFloat(getComputedStyle(el).opacity) < 0.05;
  }).length, REVEAL);
  await page.screenshot({ path: join(OUT_DIR, 'screens', 'home-desktop-reduced-motion.png') });
  await ctx.close();
  return { hidden, shot: 'screens/home-desktop-reduced-motion.png' };
}

function problems(r) {
  const p = [];
  if (FAIL_ON.has('console') && r.console.length) p.push('console');
  if (FAIL_ON.has('font') && r.font.length) p.push('font');
  if (FAIL_ON.has('pageerror') && r.pageerror.length) p.push('pageerror');
  if (FAIL_ON.has('request') && r.request.length) p.push('request');
  if (FAIL_ON.has('overflow') && r.overflow.length) p.push('overflow');
  if (FAIL_ON.has('hidden') && r.hidden.length) p.push('hidden');
  if (r.screenshot?.length) p.push('screenshot');
  if (FAIL_ON.has('axe-serious') && r.axe.some((v) => v.impact === 'serious' || v.impact === 'critical')) p.push('axe');
  return p;
}

function markdown(results, rm) {
  const lines = ['## Site check', ''];
  const bad = results.filter((r) => problems(r).length);
  lines.push(bad.length ? `**${bad.length} of ${results.length} page views have problems.**` : `**All ${results.length} page views passed.**`, '');
  lines.push('| Page | View | Console | Fonts | Script errors | Failed requests | Overflow | Stayed hidden | Accessibility | GSAP |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const axe = r.axe.length ? r.axe.map((v) => `${v.id} (${v.impact}, ${v.count})`).join('<br>') : '0';
    lines.push(`| ${r.path} | ${r.viewport} | ${r.console.length} | ${r.font.length ? r.font.length + ' problem' + (r.font.length > 1 ? 's' : '') : 'ok'} | ${r.pageerror.length} | ${r.request.length} | ${r.overflow.length ? 'yes' : 'no'} | ${r.hidden.length} | ${axe} | ${r.motion?.gsap && r.motion?.scrollTrigger ? 'yes' : 'no'} |`);
  }
  lines.push('', `Reduced motion: ${rm.hidden} animated elements left hidden on the home page.`, '');
  const detail = results.filter((r) => problems(r).length || r.axe.length);
  if (detail.length) {
    lines.push('<details><summary>Details</summary>', '');
    for (const r of detail) {
      lines.push(`**${r.path} (${r.viewport})**`);
      for (const k of ['console', 'font', 'pageerror', 'request', 'overflow', 'hidden']) for (const x of r[k]) lines.push(`- ${k}: ${x.replace(/\|/g, '/')}`);
      for (const v of r.axe) lines.push(`- axe ${v.id} (${v.impact}): ${v.help}. ${v.targets.join(', ')}`);
      lines.push('');
    }
    lines.push('</details>', '');
  }
  lines.push('Screenshots and the full report are in the run\'s `site-check-results` artifact.');
  return lines.join('\n');
}

// Watchdog: if anything hangs, say where and stop before the job's own time limit, so the log is kept.
let lastStep = 'start';
const WATCHDOG_MIN = +(process.env.WATCHDOG_MIN || 22);
setTimeout(() => { console.log(`watchdog: stopped after ${WATCHDOG_MIN} minutes, last step: ${lastStep}`); process.exit(3); }, WATCHDOG_MIN * 60000).unref();
const withLimit = (p, ms, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`timed out after ${ms / 1000}s: ${what}`)), ms))]);
await mkdir(join(OUT_DIR, 'screens'), { recursive: true });
const LIVE_URL = (process.env.LIVE_URL || '').trim().replace(/\/+$/, '');
const { server, port } = LIVE_URL ? { server: null, port: 0 } : await serve(SITE_DIR);
const base = LIVE_URL || `http://127.0.0.1:${port}`;
if (LIVE_URL) console.log(`Checking the live site at ${LIVE_URL}`);
const pages = process.env.PAGES ? process.env.PAGES.split(',').map((s) => s.trim()).filter(Boolean) : await htmlPages(SITE_DIR);
const browser = await chromium.launch();
const results = [];
for (const path of pages) {
  for (const vp of Object.keys(viewports)) {
    lastStep = `page ${path} ${vp}`;
    const r = await checkPage(browser, base, path, vp);
    results.push(r);
    console.log(`${problems(r).length ? 'PROBLEM' : 'ok     '} ${path} ${vp} ${problems(r).join(' ')}`);
  }
}
lastStep = 'reduced motion';
const rm = await reducedMotionCheck(browser, base);
lastStep = 'motion frames';
if (MOTION_FRAMES.length) await motionFrames(browser, base);
lastStep = 'play frames';
if (PLAY_FRAMES.length) await playFrames(browser, base);
if (INTERACT.length) await interact(browser, base);
lastStep = 'tour';
if (TOUR_PAGES.length) await tour(browser, base);
await browser.close();
server?.close();

const md = markdown(results, rm);
await writeFile(join(OUT_DIR, 'report.json'), JSON.stringify({ pages, results, reducedMotion: rm }, null, 2));
await writeFile(join(OUT_DIR, 'summary.md'), md);
console.log('\n' + md);
// Screenshots also go to the job log as base64 JPEG between marker lines, so
// tools that can read logs but not artifacts can still see them.
if (logged.length) {
  console.log('\n::group::Screenshots (base64 JPEG)');
  for (const { name, data } of logged) {
    console.log(`=====SITE-CHECK-SHOT ${name}.jpg=====`);
    const b64 = data.toString('base64');
    for (let i = 0; i < b64.length; i += 8000) console.log(b64.slice(i, i + 8000));
    console.log('=====SITE-CHECK-END=====');
  }
  console.log('::endgroup::');
}
const failed = results.some((r) => problems(r).length) || rm.hidden > 0;
process.exitCode = failed ? 1 : 0; // not process.exit(): it would cut off log output still being written

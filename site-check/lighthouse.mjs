// Runs Lighthouse (mobile and desktop) on a few pages of a built static site and
// writes scores to OUT_DIR/lighthouse. Needs the lighthouse CLI and Chrome on the machine.
//   SITE_DIR, OUT_DIR as in check.mjs
//   LIGHTHOUSE_PAGES  comma-separated paths (default: /)
//   LIGHTHOUSE_RUNS   runs per page; the median run is reported (default: 3)
//   LIVE_URL          when set, test this live site instead of serving SITE_DIR
//   CHROME_PATH       Chrome to use (Lighthouse finds one if unset)
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { serve } from './serve.mjs';

const run = promisify(execFile);
const SITE_DIR = process.env.SITE_DIR || 'dist';
const OUT = join(process.env.OUT_DIR || 'site-check-results', 'lighthouse');
const pages = (process.env.LIGHTHOUSE_PAGES || '/').split(',').map((s) => s.trim()).filter(Boolean);
const LH = process.env.LIGHTHOUSE_BIN || 'lighthouse';
// Lighthouse speed scores swing from run to run on shared machines, so each page runs
// several times and the table shows the median run, with every run's score beside it
const RUNS = Math.max(1, parseInt(process.env.LIGHTHOUSE_RUNS || '3', 10));

await mkdir(OUT, { recursive: true });
const LIVE_URL = (process.env.LIVE_URL || '').trim().replace(/\/+$/, '');
const { server, port } = LIVE_URL ? { server: null, port: 0 } : await serve(SITE_DIR);
const base = LIVE_URL || `http://127.0.0.1:${port}`;
const rows = [];
for (const path of pages) {
  for (const form of ['mobile', 'desktop']) {
   const tries = [];
   for (let n = 1; n <= RUNS; n++) {
    const name = `${path === '/' ? 'home' : path.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-')}-${form}${RUNS > 1 ? '-run' + n : ''}`;
    const args = [`${base}${path}`, '--quiet', '--output=json', '--output=html',
      `--output-path=${join(OUT, name)}`, '--chrome-flags=--headless=new --no-sandbox',
      '--only-categories=performance,accessibility,best-practices,seo'];
    if (form === 'desktop') args.push('--preset=desktop');
    try {
      await run(LH, args, { maxBuffer: 64 * 1024 * 1024 });
      const j = JSON.parse(await readFile(join(OUT, `${name}.report.json`), 'utf8'));
      const s = (k) => Math.round((j.categories[k]?.score ?? 0) * 100);
      const a = (k) => j.audits[k]?.displayValue || '';
      const notes = [];
      const lcpEl = j.audits['largest-contentful-paint-element']?.details?.items || [];
      for (const it of lcpEl) {
        if (it.items?.[0]?.node) notes.push(`LCP element: ${it.items[0].node.snippet || it.items[0].node.selector}`);
        else if (it.items && it.headings) for (const ph of it.items) if (ph.phase) notes.push(`LCP ${ph.phase}: ${Math.round(ph.timing)} ms`);
      }
      if (!notes.length) {
        const findNode = (o) => { if (!o || typeof o !== 'object') return null; if (o.type === 'node' && (o.snippet || o.selector)) return o; for (const v of Object.values(o)) { const f = findNode(v); if (f) return f; } return null; };
        const n = findNode(j.audits['lcp-breakdown-insight']?.details) || findNode(j.audits['largest-contentful-paint-element']?.details);
        if (n) notes.push(`LCP element: ${String(n.snippet || n.selector).slice(0, 220)}`);
        const sub = (j.audits['lcp-breakdown-insight']?.details?.items || []).find((x) => Array.isArray(x.items) && x.items[0]?.subpart);
        if (sub) for (const r of sub.items) notes.push(`LCP ${r.label || r.subpart}: ${Math.round(r.duration)} ms`);
      }
      for (const it of (j.audits['bootup-time']?.details?.items || []).slice(0, 5)) notes.push(`script ${it.url.replace(/^https?:\/\/[^/]+/, '')}: ${Math.round(it.total)} ms total, ${Math.round(it.scripting)} ms running`);
      for (const it of (j.audits['mainthread-work-breakdown']?.details?.items || []).slice(0, 4)) notes.push(`main thread ${it.groupLabel}: ${Math.round(it.duration)} ms`);
      for (const it of (j.audits['long-tasks']?.details?.items || []).slice(0, 5)) notes.push(`long task ${Math.round(it.duration)} ms at ${Math.round(it.startTime)} ms from ${String(it.url).replace(/^https?:\/\/[^/]+/, '')}`);
      for (const k of ['render-blocking-resources', 'render-blocking-insight', 'lcp-discovery-insight', 'image-delivery-insight', 'uses-responsive-images', 'unused-javascript', 'font-display-insight'])
        if (j.audits[k] && j.audits[k].score !== null && j.audits[k].score < 0.9) notes.push(`${k}: ${j.audits[k].displayValue || j.audits[k].title}`);
      for (const it of (j.audits['network-requests']?.details?.items || []).sort((a, b) => b.transferSize - a.transferSize).slice(0, 6)) notes.push(`request ${it.url.replace(/^https?:\/\/[^/]+/, '')}: ${Math.round(it.transferSize / 1024)} KB, ends ${Math.round(it.networkEndTime)} ms`);
      console.log(`--- ${name}\n` + notes.join('\n'));
      tries.push({ path, form, notes, performance: s('performance'), accessibility: s('accessibility'), bestPractices: s('best-practices'),
        seo: s('seo'), lcp: a('largest-contentful-paint'), cls: a('cumulative-layout-shift'), tbt: a('total-blocking-time') });
    } catch (e) {
      tries.push({ path, form, error: String(e.stderr || e.message).slice(0, 300) });
    }
    console.log(JSON.stringify(tries.at(-1)));
   }
   const ok = tries.filter((t) => !t.error).sort((a, b) => a.performance - b.performance);
   const pick = ok.length ? ok[Math.floor((ok.length - 1) / 2)] : tries[0];
   rows.push({ ...pick, runs: tries.map((t) => t.error ? 'error' : t.performance).join(', ') });
  }
}
server?.close();
await writeFile(join(OUT, 'scores.json'), JSON.stringify(rows, null, 2));
const md = ['', `### Lighthouse${LIVE_URL ? ' (live: ' + LIVE_URL + ')' : ''}`, '', `| Page | Form | Performance${RUNS > 1 ? ' (median of ' + RUNS + ')' : ''} | Each run | Accessibility | Best practices | SEO | LCP | CLS | TBT |`, '|---|---|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => r.error ? `| ${r.path} | ${r.form} | error: ${r.error.replace(/\|/g, '/').replace(/\n/g, ' ')} |||||||| `
    : `| ${r.path} | ${r.form} | ${r.performance} | ${r.runs} | ${r.accessibility} | ${r.bestPractices} | ${r.seo} | ${r.lcp} | ${r.cls} | ${r.tbt} |`),
  '', 'SEO scores are low on purpose when a site is set to noindex.', ''].join('\n');
await appendFile(join(process.env.OUT_DIR || 'site-check-results', 'summary.md'), md);
console.log(md);

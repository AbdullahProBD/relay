// Runs Lighthouse (mobile and desktop) on a few pages of a built static site and
// writes scores to OUT_DIR/lighthouse. Needs the lighthouse CLI and Chrome on the machine.
//   SITE_DIR, OUT_DIR as in check.mjs
//   LIGHTHOUSE_PAGES  comma-separated paths (default: /)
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

await mkdir(OUT, { recursive: true });
const { server, port } = await serve(SITE_DIR);
const rows = [];
for (const path of pages) {
  for (const form of ['mobile', 'desktop']) {
    const name = `${path === '/' ? 'home' : path.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-')}-${form}`;
    const args = [`http://127.0.0.1:${port}${path}`, '--quiet', '--output=json', '--output=html',
      `--output-path=${join(OUT, name)}`, '--chrome-flags=--headless=new --no-sandbox',
      '--only-categories=performance,accessibility,best-practices,seo'];
    if (form === 'desktop') args.push('--preset=desktop');
    try {
      await run(LH, args, { maxBuffer: 64 * 1024 * 1024 });
      const j = JSON.parse(await readFile(join(OUT, `${name}.report.json`), 'utf8'));
      const s = (k) => Math.round((j.categories[k]?.score ?? 0) * 100);
      const a = (k) => j.audits[k]?.displayValue || '';
      rows.push({ path, form, performance: s('performance'), accessibility: s('accessibility'), bestPractices: s('best-practices'),
        seo: s('seo'), lcp: a('largest-contentful-paint'), cls: a('cumulative-layout-shift'), tbt: a('total-blocking-time') });
    } catch (e) {
      rows.push({ path, form, error: String(e.stderr || e.message).slice(0, 300) });
    }
    console.log(JSON.stringify(rows.at(-1)));
  }
}
server.close();
await writeFile(join(OUT, 'scores.json'), JSON.stringify(rows, null, 2));
const md = ['', '### Lighthouse', '', '| Page | Form | Performance | Accessibility | Best practices | SEO | LCP | CLS | TBT |', '|---|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => r.error ? `| ${r.path} | ${r.form} | error: ${r.error.replace(/\|/g, '/').replace(/\n/g, ' ')} ||||||| `
    : `| ${r.path} | ${r.form} | ${r.performance} | ${r.accessibility} | ${r.bestPractices} | ${r.seo} | ${r.lcp} | ${r.cls} | ${r.tbt} |`),
  '', 'SEO scores are low on purpose when a site is set to noindex.', ''].join('\n');
await appendFile(join(process.env.OUT_DIR || 'site-check-results', 'summary.md'), md);
console.log(md);

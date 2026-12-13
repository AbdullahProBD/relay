# relay

GitHub Actions workflows and scripts that build and test Abdullah's sites and apps on GitHub's machines.

## Site check

`.github/workflows/site-check.yml` is a reusable workflow. It builds a static site, opens every page in Chromium on desktop (1440 x 900) and mobile (390 x 844), and for each page:

- saves a first-screen and a full-page screenshot
- records console errors, script errors and failed requests
- checks that nothing makes the page scroll sideways
- checks that animated content (`[data-reveal]` by default) ends up visible after scrolling
- runs axe-core accessibility checks (WCAG 2.1 A and AA)

It also checks the home page with reduced motion turned on, can capture the open mobile menu, and runs Lighthouse (mobile and desktop) on the pages you list.

Results land in three places: the run summary, a comment on the pull request (updated on every push), and a `site-check-results` artifact with every screenshot and the Lighthouse HTML reports.

Call it from a site repository:

```yaml
name: Site check
on:
  pull_request:
  workflow_dispatch:
jobs:
  site-check:
    uses: AbdullahProBD/relay/.github/workflows/site-check.yml@main
    permissions:
      contents: read
      pull-requests: write
    with:
      build-command: node build.mjs
      output-dir: dist
      menu-button: '[data-menu]'
      lighthouse-pages: /,/home-solar,/quote
      lighthouse-runs: 3            # each page runs this many times; the table shows the median
```

The scripts in `site-check/` also run on their own: `npm ci`, `npx playwright install chromium`, then `SITE_DIR=../path/to/dist node check.mjs`.

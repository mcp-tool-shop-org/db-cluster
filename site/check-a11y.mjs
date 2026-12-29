import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'astro';

const server = await preview({ server: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, colorScheme: 'light' });
  const base = 'http://127.0.0.1:' + server.port + '/db-cluster/';
  for (const path of [
    "",
    "handbook/architecture/",
    "handbook/cli/",
    "handbook/getting-started/",
    "handbook/",
    "handbook/mcp/",
    "handbook/operations/",
    "handbook/policy-and-redaction/",
    "handbook/sdk/"
]) {
    assert.equal((await page.goto(base + path)).status(), 200);
    assert.equal(await page.locator('h1').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, path);
    if (path) {
      const ratio = await page.evaluate(() => {
        const root = document.documentElement;
        const probe = document.createElement('a');
        root.append(probe);
        const luminance = name => {
          probe.style.color = 'var(--sl-color-' + name + ')';
          const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map(v => {
            const c = v / 255;
            return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
          });
          return .2126*r + .7152*g + .0722*b;
        };
        return (luminance('bg') + .05) / (luminance('text-accent') + .05);
      });
      assert.ok(ratio >= 4.5, path + ' contrast ' + ratio);
      console.log(path, ratio.toFixed(2));
      continue;
    }
    for (const selector of ['[data-copy-card] pre']) {
      const regions = page.locator(selector);
      assert.ok(await regions.count());
      for (const region of await regions.all()) {
        assert.equal(await region.getAttribute('tabindex'), '0');
        assert.ok(await region.getAttribute('aria-label'));
        assert.equal(await region.evaluate(el => getComputedStyle(el).overflowX), 'auto');
      }
    }
    await page.keyboard.press('Tab');
    const footer = page.locator('footer a').first();
    await footer.focus({ timeout: 3000 });
    assert.equal(await footer.evaluate(el => getComputedStyle(el).outlineColor), 'rgb(167, 243, 208)');
    assert.equal(await page.locator('button[data-site-theme-copy]').first().evaluate(el => getComputedStyle(el).borderColor), 'rgb(113, 113, 122)');
  }

  // Desktop 1280x800 light-mode checks: Starlight search Label-in-Name (WCAG 2.5.3),
  // search border non-text contrast >= 3.0:1 (WCAG 1.4.11), and keyboard-scrollable
  // handbook table wrappers (WCAG 2.1.1 / 1.4.10 / 1.3.1).
  const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const handbookPathsWithTables = [
    'handbook/cli/',
    'handbook/mcp/',
    'handbook/policy-and-redaction/',
  ];
  for (const path of handbookPathsWithTables) {
    assert.equal((await desktopPage.goto(base + path)).status(), 200);

    // Search button: no <kbd> inside button, visible label matches aria-label, border contrast >= 3.0:1
    const searchBtn = desktopPage.locator('site-search button[data-open-modal]');
    assert.equal(await searchBtn.count(), 1, path + ' missing search button');
    assert.equal(await searchBtn.locator('kbd').count(), 0, path + ' search button must not contain <kbd> shortcut');
    const searchInfo = await searchBtn.evaluate((el) => {
      const style = getComputedStyle(el);
      const parseRgb = (str) => (str.match(/\d+/g) ?? []).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => {
        const toLin = (v) => {
          const c = v / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
      };
      const bgLum = lum(parseRgb(style.backgroundColor));
      const borderLum = lum(parseRgb(style.borderTopColor));
      const ratio = (Math.max(bgLum, borderLum) + 0.05) / (Math.min(bgLum, borderLum) + 0.05);
      return {
        ariaLabel: el.getAttribute('aria-label') ?? '',
        visibleText: (el.innerText ?? '').trim(),
        borderColor: style.borderTopColor,
        ratio,
      };
    });
    assert.ok(
      searchInfo.ariaLabel.toLowerCase().includes(searchInfo.visibleText.toLowerCase()) && searchInfo.visibleText.length > 0,
      `${path} search Label-in-Name mismatch: aria-label="${searchInfo.ariaLabel}" visible="${searchInfo.visibleText}"`,
    );
    assert.ok(
      searchInfo.ratio >= 3.0,
      `${path} search border contrast too low: ${searchInfo.ratio.toFixed(2)} (${searchInfo.borderColor})`,
    );

    // Every Markdown table must be wrapped in a keyboard-focusable .st-table-wrap group with unique aria-label and scope="col"
    const wraps = desktopPage.locator('.sl-markdown-content .st-table-wrap');
    const wrapCount = await wraps.count();
    assert.ok(wrapCount > 0, `${path} expected at least one .st-table-wrap`);
    const seenLabels = new Set();
    for (const wrap of await wraps.all()) {
      assert.equal(await wrap.getAttribute('tabindex'), '0', `${path} .st-table-wrap missing tabindex=0`);
      assert.equal(await wrap.getAttribute('role'), 'group', `${path} .st-table-wrap missing role=group`);
      const label = (await wrap.getAttribute('aria-label')) ?? '';
      assert.ok(label.length > 0, `${path} .st-table-wrap missing aria-label`);
      assert.ok(!seenLabels.has(label), `${path} duplicate table wrapper aria-label: ${label}`);
      seenLabels.add(label);
      assert.equal(await wrap.evaluate((el) => getComputedStyle(el).overflowX), 'auto', `${path} .st-table-wrap overflowX`);
      const missingScope = await wrap.locator('thead th:not([scope="col"])').count();
      assert.equal(missingScope, 0, `${path} thead th missing scope="col"`);
    }
    const unwrappedTables = await desktopPage.locator('.sl-markdown-content > table').count();
    assert.equal(unwrappedTables, 0, `${path} found unwrapped top-level table`);
    console.log('desktop-a11y', path, `searchBorder=${searchInfo.ratio.toFixed(2)}:1`, `tables=${wrapCount}`);
  }
} finally {
  await browser?.close();
  await server.stop();
}

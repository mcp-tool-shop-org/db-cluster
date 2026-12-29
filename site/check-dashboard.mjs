import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--disable-gpu'] });
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 740 } });
  page.on('pageerror', e => console.error(e.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 240)); });
  await page.route('https://localhost/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (!/^\/dashboard\/[\w./-]+$/.test(path) && path !== '/package.json') return route.abort();
    const contentType = path.endsWith('.css') ? 'text/css' : path.endsWith('.html') ? 'text/html' : path.endsWith('.json') ? 'application/json' : 'text/javascript';
    return route.fulfill({ body: await readFile(new URL('..' + path, import.meta.url)), contentType });
  });
  await page.goto('https://localhost/dashboard/index.html');
  page.setDefaultTimeout(8000);
  const toggle = page.getByRole('checkbox', { name: /show source truth only/ });
  await toggle.waitFor();
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  async function check() {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    const result = await page.evaluate(async () => {
      const r = await axe.run(document, {
        runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'],
      });
      return {
        violations: r.violations.map(v => [v.id, v.nodes.length, v.nodes.slice(0, 3).map(n => [n.target, n.failureSummary])]),
        prohibitedIncomplete: r.incomplete
          .filter(v => v.id === 'aria-prohibited-attr')
          .map(v => [v.id, v.nodes.length, v.nodes.slice(0, 3).map(n => [n.target, n.failureSummary])]),
      };
    });
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.prohibitedIncomplete, []);
  }
  await check();
  await toggle.press('Space');
  assert.ok(await toggle.isChecked());
  await toggle.press('Space');
  const graph = page.locator('svg [role=button]').first();
  assert.ok((await graph.boundingBox()).height >= 24);
  await graph.press('Enter');
  const trigger = page.getByRole('button', {name: /propose mutation/});
  await trigger.click();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  assert.ok(await page.locator('#action-panel button:focus').count());
  const input = page.getByLabel('new value (JSON)');
  await input.fill('invalid');
  assert.equal(await input.getAttribute('aria-invalid'), 'true');
  assert.match(await page.locator('#value-help').textContent(), /Invalid JSON/);
  await check();
  await input.fill('true');
  assert.equal(await input.getAttribute('aria-invalid'), 'false');
  await input.press('Escape');
  assert.ok(await trigger.evaluate(el => el === document.activeElement));
  // Optional panels are available to embedding applications.
  await page.evaluate(() => {
    const host = document.createElement('section');
    document.querySelector('main').append(host);
    const h = React.createElement;
    const view = { trustZone: 'internal', principal: 'reader', visible: [], redacted: [] };
    ReactDOM.createRoot(host).render(h('div', null,
      h(window.PolicyViewToggle, { views: { reader: view, writer: view }, currentView: 'reader' }),
      h(window.OperationsPanel, { opsData: { overall: 'degraded',
        repairSuggestions: [{ severity: 'warn', command: 'doctor', description: 'Check health' }] } }),
      h(window.CommandPreviewPanel, { commandState: {
        id: 'cmd-1',
        verb: 'update_entity',
        status: 'rejected',
        proposedBy: 'agent:claude',
        proposedAt: '2026-05-01T00:00:00Z',
        rejectedBy: 'operator:alice',
        rejectionReason: 'policy denied',
        payload: { field: 'name', value: 'v2' },
      } }),
      h(window.StateBoundary, {
        state: {
          kind: 'redacted',
          markers: [{ _redacted: true, field: 'secret' }],
          reason: 'capability_denied',
        },
      })));
  });
  await page.getByText('warn ·').waitFor();
  assert.equal(await page.getByRole('button', { name: 'reader' }).getAttribute('aria-pressed'), 'true');
  await check();
  console.log('Dashboard checks passed');
} finally {
  await browser.close();
}

/* Update test: an app that stays open picks up a newly published version by itself, without being
   closed and reopened, and never while something is half done.
   It serves index.html with an ETag, "publishes" a changed copy, and checks when the open page reloads.
   Run: node tests/update.cjs   (needs: npm i -D playwright && npx playwright install chromium) */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const FAKE = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
const ORIGINAL = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.json': 'application/json' };

const now = Date.now();
const DATA = {
  users: { u1: { company_id: 'c1', profile: { name: 'Pat', phone: '2045550100' } } },
  companies: { c1: { name: 'Acme Supply', owner_uid: 'u1', join_code: 'ABCD2345', members: { u1: { name: 'Pat', email: 'pat@acme.ca', role: 'owner' } }, address_book: {} } },
  requests: {
    r1: { ref_no: 1201, status: 'new', company_id: 'c1', company_name: 'Acme Supply', customer_uid: 'u1', pickup: { name: 'Acme Supply', address: '12 Main St' }, delivery: { name: 'Smith Co', address: '40 Park Ave' }, items: [{ qty: 2, type: 'box' }], items_text: '2 boxes', payment: 'prepaid', when: 'asap', created_at: now - 25 * 60000 }
  },
  counters: { request_no: 1203 }
};
const FAKE_CFG = { user: { uid: 'u1', email: 'pat@acme.ca', displayName: 'Pat' }, data: DATA };

// The "website": index.html is whichever version is published now, with an ETag like GitHub Pages sends
const site = { html: ORIGINAL, etag: '"v1"', heads: 0, gets: 0 };
const publish = (html, etag) => { site.html = html; site.etag = etag; };
const marked = (n) => ORIGINAL.replace('</head>', `<meta name="t-ver" content="${n}">\n</head>`);

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/index.html' || u.pathname === '/') {
        if (req.method === 'HEAD') site.heads++; else if (u.searchParams.has('update-check')) site.gets++;
        res.writeHead(200, { 'Content-Type': 'text/html', ETag: site.etag, 'Cache-Control': 'max-age=600' });
        res.end(req.method === 'HEAD' ? undefined : site.html);
        return;
      }
      const p = path.join(ROOT, decodeURIComponent(u.pathname));
      if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
      fs.createReadStream(p).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function open(browser, url, { serviceWorkers = 'block' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e) + (process.env.STACK ? e.stack : '')));
  await page.addInitScript((f) => {
    window.__FAKE = f;
    try { if (!sessionStorage.getItem('t')) { localStorage.clear(); sessionStorage.setItem('t', '1'); } } catch (e) { /* */ }
    // Lets the test put the app "in the background" (sessionStorage so it lasts through a reload)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => sessionStorage.getItem('t-hidden') === '1' });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (sessionStorage.getItem('t-hidden') === '1' ? 'hidden' : 'visible') });
  }, FAKE_CFG);
  await page.route(/googleapis\.com|gstatic\.com\/(?!firebasejs)|cloudfunctions\.net/, (r) => r.abort());
  await page.route(/gstatic\.com\/firebasejs/, (r) => r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat/.test(r.request().url()) ? FAKE : '' }));
  await page.clock.install();
  await page.goto(url);
  await page.waitForSelector('#view-app:not([hidden])');
  return { page, errors, ctx };
}
const ver = (page) => page.evaluate(() => (document.querySelector('meta[name=t-ver]') || {}).content || '1');
const setHidden = (page, h) => page.evaluate((hid) => { sessionStorage.setItem('t-hidden', hid ? '1' : '0'); document.dispatchEvent(new Event('visibilitychange')); }, h);
// Runs the update check now and waits for it to finish
const check = (page) => page.evaluate(async () => { await window.__ecUpdate.check(); return window.__ecUpdate.state(); });
const reloaded = (page) => page.waitForEvent('load', { timeout: 15000 });

(async () => {
  const srv = await serve();
  const url = `http://127.0.0.1:${srv.address().port}/index.html`;
  const browser = await chromium.launch();
  try {
    // 1. Left open on History: notices the new version, says so, and switches after 30 s without a tap, back on History
    {
      publish(ORIGINAL, '"v1"');
      const { page, errors, ctx } = await open(browser, url);
      await page.click('.tab[data-nav=history]');
      let st = await check(page);
      assert.ok(st.base && st.stampSeen === '"v1"' && !st.pending, 'first look only remembers the published version');
      // Published again with the same page (e.g. only tests changed): not an update
      publish(ORIGINAL, '"v1b"');
      st = await check(page);
      assert.ok(!st.pending, 'same content under a new ETag is not an update');
      publish(marked(2), '"v2"');
      st = await check(page);
      assert.ok(st.pending, 'a changed page is an update');
      await page.waitForSelector('.toast:has-text("A new version of the app is ready")');
      await page.clock.fastForward(20000);
      assert.strictEqual(await ver(page), '1', 'waits for 30 s without a tap');
      const load = reloaded(page);
      await page.clock.fastForward(15000);
      await load;
      await page.waitForSelector('#view-app:not([hidden])');
      assert.strictEqual(await ver(page), '2', 'now on the new version');
      await page.waitForSelector('section[data-tab=history]:not([hidden])');
      await page.waitForSelector('.toast:has-text("App updated")');
      st = await check(page);
      assert.ok(!st.pending, 'no second reload into the same version');
      assert.deepStrictEqual(errors, [], 'no script errors');
      await ctx.close();
    }

    // 2. The Update button on the notice switches straight away
    {
      publish(marked(2), '"v2"');
      const { page, errors, ctx } = await open(browser, url);
      await check(page);
      publish(marked(3), '"v3"');
      await check(page);
      const load = reloaded(page);
      await page.click('.toast:has-text("A new version") .toast-act');
      await load;
      await page.waitForSelector('#view-app:not([hidden])');
      assert.strictEqual(await ver(page), '3');
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    }

    // 3. Half-filled pickup: never on screen, not after a short break, but after 30 min away it updates
    //    and the pickup comes back on the same step
    {
      publish(marked(3), '"v3"');
      const { page, errors, ctx } = await open(browser, url);
      await check(page);
      await page.fill('#pickup-name', 'Acme Supply');
      await page.fill('#pickup-address', '12 Main St');
      await page.evaluate(() => document.activeElement.blur());
      publish(marked(4), '"v4"');
      await check(page);
      await page.clock.fastForward(5 * 60000);
      assert.strictEqual(await ver(page), '3', 'no update on screen with a half-filled pickup');
      await setHidden(page, true);
      await page.clock.fastForward(10 * 60000);
      await setHidden(page, false);
      assert.strictEqual(await ver(page), '3', 'a 10 minute break is too short');
      assert.strictEqual(await page.inputValue('#pickup-name'), 'Acme Supply');
      await setHidden(page, true);
      const load = reloaded(page);
      await page.clock.fastForward(31 * 60000);
      await load;
      await page.waitForSelector('#view-app:not([hidden])');
      assert.strictEqual(await ver(page), '4');
      await page.waitForFunction(() => document.querySelector('#pickup-name').value === 'Acme Supply');
      assert.strictEqual(await page.inputValue('#pickup-address'), '12 Main St', 'the pickup came back');
      assert.ok(await page.isHidden('#draft-banner'), 'restored, not just offered');
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    }

    // 4. A message being typed or a sheet open: never, not even in the background
    {
      publish(marked(4), '"v4"');
      const { page, errors, ctx } = await open(browser, url);
      await check(page);
      await page.click('.tab[data-nav=messages]');
      await page.fill('#msgs-body .msg-form textarea', 'Back door please');
      await page.evaluate(() => document.activeElement.blur());
      publish(marked(5), '"v5"');
      await check(page);
      await setHidden(page, true);
      await page.clock.fastForward(60 * 60000);
      await setHidden(page, false);
      await page.clock.fastForward(60000);
      assert.strictEqual(await ver(page), '4', 'kept the typed message');
      assert.strictEqual(await page.inputValue('#msgs-body .msg-form textarea'), 'Back door please');
      // Message sent or cleared: the app is free, and it switches when it comes back to the front
      await page.fill('#msgs-body .msg-form textarea', '');
      await page.evaluate(() => document.activeElement.blur());
      await setHidden(page, true);
      await page.evaluate(() => { sessionStorage.setItem('t-hidden', '0'); });
      const load = reloaded(page);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await load;
      await page.waitForSelector('#view-app:not([hidden])');
      assert.strictEqual(await ver(page), '5');
      await page.waitForSelector('section[data-tab=messages]:not([hidden])');
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    }

    // 5. In the background with nothing half done: switches a few seconds after the app is left
    {
      publish(marked(5), '"v5"');
      const { page, errors, ctx } = await open(browser, url);
      await check(page);
      await setHidden(page, true);
      publish(marked(6), '"v6"');
      // the regular 3-minute check only runs on screen, so this is the check on the way back... run it now
      await check(page);
      const load = reloaded(page);
      await page.clock.fastForward(5000);
      await load;
      assert.strictEqual(await ver(page), '6');
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    }

    // 6. With the real service worker: the version on screen is read from its saved copy (no extra download)
    {
      publish(marked(6), '"v6"');
      const { page, errors, ctx } = await open(browser, url, { serviceWorkers: 'allow' });
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await page.waitForSelector('#view-app:not([hidden])');
      await page.evaluate(() => navigator.serviceWorker.controller || new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r)));
      await page.clock.fastForward(1000);
      const gets = site.gets;
      let st = await check(page);
      assert.ok(st.base && !st.pending, 'up to date');
      assert.strictEqual(site.gets, gets, 'the page on screen came from the saved copy');
      publish(marked(7), '"v7"');
      st = await check(page);
      assert.ok(st.pending, 'update found through the service worker');
      const load = reloaded(page);
      await page.clock.fastForward(35000);
      await load;
      await page.waitForSelector('#view-app:not([hidden])');
      assert.strictEqual(await ver(page), '7', 'the service worker served the new version');
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    }
    console.log('update test passed');
  } finally {
    await browser.close();
    srv.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });

'use strict';
/**
 * Renders src/renderer/trayTemplate.svg into the PNG files used for the
 * macOS menu bar icon:
 *   trayTemplate.png     32 x 18 px (1x)
 *   trayTemplate@2x.png  64 x 36 px (Retina)
 * macOS treats images whose name ends in "Template" as template images:
 * only the alpha channel is used, the colour comes from the system.
 *
 * Only needed after changing the SVG. Requires Playwright with Chromium
 * (not a dependency of MailSpace):  node scripts/render-tray-icon.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const dir = path.join(__dirname, '..', 'src', 'renderer');
const svg = fs.readFileSync(path.join(dir, 'trayTemplate.svg'), 'utf8');

(async () => {
  const browser = await chromium.launch();
  for (const [scale, name] of [[1, 'trayTemplate.png'], [2, 'trayTemplate@2x.png']]) {
    const page = await browser.newPage({ viewport: { width: 32, height: 18 }, deviceScaleFactor: scale });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:32px;height:18px}</style>${svg}`);
    await page.screenshot({ path: path.join(dir, name), omitBackground: true });
    await page.close();
    console.log(`wrote ${name}`);
  }
  await browser.close();
})();

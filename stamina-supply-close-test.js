// 锁 12-21 cw6 钓鱼 0 竿链路（stamina-supply.js 读包裹/关包裹，不联网、不登录、不碰真号）：
//   12-21 00:00 cw6 到威尼斯码头后补给读体力宝：点开包裹 2.6s 仍停在「包裹 加载中... 负重：0/0」，
//   旧 bagOpen 只认页签组 → 判「包裹没打开」直接 return，opened 仍 false → finally 不关包 →
//   包裹浮层一直盖着页面，ensureDock 30s/60s 全超时，最终钓鱼 0 竿。
// 现在锁的行为：
//   A. 点开包裹后加载中 4.5s 才渲染页签 → 轮询等到、正常读总数、结束必须关掉包裹
//   B. 点开包裹后页面文本读空（12-21 现场）→ 按 0 记「包裹没打开」，但仍必须关掉包裹并告警
//   C. 点包裹没任何反应（本来就关着）→ 回 null，但不能乱点左上返回
//   D. 正常读取：多个体力宝条目求和、非体力宝条目不计，Escape 关闭
// 跑法：node stamina-supply-close-test.js
const { chromium } = require('playwright');
const { createStaminaSupply } = require('./stamina-supply.js');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✔ ${name}`); }
    else { fail++; console.log(`  ✘ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假页面：主城（威尼斯码头）+「包裹」按钮；点开先显示加载中，loadDelayMs 后渲染页签；点「药水」渲染列表行
function mockPage({ loadDelayMs = 0, escWorks = true, bagResponds = true, rows = [] }) {
    return `<!doctype html><meta charset="utf-8">
<body style="margin:0;font-size:16px">
<div style="position:absolute;top:400px;left:100px">当前城市：威尼斯 【城内地图】 码头 鱼老板</div>
<button id="bagBtn" style="position:absolute;top:300px;left:50px;width:80px;height:40px">包裹</button>
<script>
  window.__clicks = { bag: 0, back: 0, esc: 0 };
  window.__bagOpen = () => !!document.getElementById('bag');
  const ROWS = ${JSON.stringify(rows)};
  document.getElementById('bagBtn').onclick = () => {
    window.__clicks.bag++;
    if (!${bagResponds}) return;
    const d = document.createElement('div');
    d.id = 'bag';
    d.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:600px;background:#fff;z-index:9';
    d.innerHTML = '<div id="closeZone" style="position:fixed;left:0;top:0;width:40px;height:40px;z-index:20;background:#eee" onclick="window.__clicks.back++;window.__closeBag()">返回</div>' +
      '<div id="bagBody" style="margin-top:120px;padding:8px">包裹 加载中... 负重：0/0</div>';
    document.body.appendChild(d);
    setTimeout(renderLoaded, ${loadDelayMs});
  };
  function renderLoaded() {
    const b = document.getElementById('bagBody');
    if (!b) return;
    b.innerHTML = '<div id="tabs">包裹 ' +
      '<span id="tabEquip" style="display:inline-block;padding:6px;margin-right:6px;background:#eee">装备</span>' +
      '<span id="tabPotion" style="display:inline-block;padding:6px;margin-right:6px;background:#eee">药水</span>' +
      '<span id="tabMat" style="display:inline-block;padding:6px;margin-right:6px;background:#eee">材料</span>' +
      '<span id="tabGem" style="display:inline-block;padding:6px;background:#eee">宝石</span></div>' +
      '<div id="pane">空</div>';
    document.getElementById('tabPotion').onclick = () => {
      document.getElementById('pane').innerHTML = ROWS.map((r) => '<div class="row">' + r + '</div>').join('');
    };
  }
  window.__closeBag = () => { const b = document.getElementById('bag'); if (b) b.remove(); };
  document.addEventListener('keydown', (e) => { if (${escWorks} && e.key === 'Escape') { window.__clicks.esc++; window.__closeBag(); } });
</script></body>`;
}

const innerText = (page) => page.evaluate(() => document.body.innerText || '');

(async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        // A. 加载中持续 4.5s → 轮询等到页签再读
        console.log('[A] 点开包裹后加载中 4.5s（旧判据 2.6s 就判「没打开」且不关包）');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(mockPage({
                loadDelayMs: 4500, escWorks: true,
                rows: ['[绑]体力宝(1级) 数量：41', '[绑]小体力宝(1级) 数量：8', '体力宝(1级) 数量：3'],
            }));
            const logs = [];
            const supply = createStaminaSupply({ log: (m) => logs.push(String(m)), getPageText: innerText });
            const r = await supply.readStock(page);
            check('加载中不被判「没打开」，最终读到读数', !!r && r.total === 52, JSON.stringify(r));
            check('rows 3 条', !!r && r.rows.length === 3);
            check('没有「包裹没打开」', !logs.some((m) => m.includes('包裹没打开')));
            check('结束时包裹浮层已关', (await page.evaluate(() => window.__bagOpen())) === false);
            const clicks = await page.evaluate(() => window.__clicks);
            check('走 Escape 关掉，没乱点左上返回', clicks.back === 0 && clicks.esc >= 1, JSON.stringify(clicks));
            await page.close();
        }

        // B. 点开包裹后页面文本读空（12-21 cw6 现场）→ 仍要关包并告警
        console.log('[B] 点开包裹后页面文本读空（12-21 cw6 现场复现）');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(mockPage({ loadDelayMs: 0, escWorks: false, rows: [] }));
            const logs = [];
            const getPageText = async (p) => {
                const c = await p.evaluate(() => window.__clicks);
                if (c.bag > 0) return '';              // 点开包裹后读空
                return await innerText(p);
            };
            const supply = createStaminaSupply({ log: (m) => logs.push(String(m)), getPageText });
            const r = await supply.readStock(page);
            check('读空 → 返回 null', r === null, JSON.stringify(r));
            check('日志记「包裹没打开」', logs.some((m) => m.includes('包裹没打开')));
            check('包裹浮层最终被关掉（左上返回兜底）', (await page.evaluate(() => window.__bagOpen())) === false);
            check('走了一次左上返回点击', (await page.evaluate(() => window.__clicks.back)) === 1);
            check('读不到状态时打了 warning', logs.some((m) => m.includes('::warning::') && m.includes('包裹状态读不到')));
            await page.close();
        }

        // C. 点包裹没任何反应（本来就没打开）→ 回 null，不乱点左上
        console.log('[C] 点包裹没反应（主城文本正常）→ 不误报、不乱点');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(mockPage({ loadDelayMs: 0, escWorks: true, bagResponds: false, rows: [] }));
            const logs = [];
            const supply = createStaminaSupply({ log: (m) => logs.push(String(m)), getPageText: innerText });
            const r = await supply.readStock(page);
            check('返回 null', r === null);
            check('日志记「包裹没打开」', logs.some((m) => m.includes('包裹没打开')));
            check('没有乱点左上返回', (await page.evaluate(() => window.__clicks.back)) === 0);
            check('没有误报警告', !logs.some((m) => m.includes('::warning::')));
            await page.close();
        }

        // D. 正常读取：多个体力宝条目求和、非体力宝条目不计
        console.log('[D] 正常读取（多条目求和，非体力宝条目不计）');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(mockPage({
                loadDelayMs: 0, escWorks: true,
                rows: ['[绑]体力宝(1级) 数量：41', '[绑]小体力宝(1级) 数量：45', '体力宝(1级) 数量：9', '[绑]白の银月弯刀(30级) 数量：1'],
            }));
            const logs = [];
            const supply = createStaminaSupply({ log: (m) => logs.push(String(m)), getPageText: innerText });
            const r = await supply.readStock(page);
            check('合计 95（41+45+9），非体力宝条目不计', !!r && r.total === 95, JSON.stringify(r));
            check('rows 3 条', !!r && r.rows.length === 3);
            check('日志打印合计', logs.some((m) => m.includes('合计 95')));
            check('结束时包裹浮层已关', (await page.evaluate(() => window.__bagOpen())) === false);
            await page.close();
        }
    } finally {
        await browser.close().catch(() => { });
    }

    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    if (fail) process.exit(1);
})();

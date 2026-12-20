// 锁 12-20 大号基德未完成链路（bag-read.js 关包裹兜底，不联网、不登录、不碰真号）：
//   基线读包点了「包裹」，随后页面文本读空 → 旧代码 opened=false 没关包裹 →
//   包裹浮层留在页面上，导航 8 轮点不到入口，整趟基德作废。
//   另锁「包裹 加载中...」算浮层开着（旧判据只认页签组）。
// 跑法：node bag-close-test.js
const { chromium } = require('playwright');
const { createBagReader, bagStillOpen } = require('./bag-read.js');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✔ ${name}`); }
    else { fail++; console.log(`  ✘ ${name} ${extra}`); }
}

// ---- 1. 纯判据 ----
console.log('[1] bagStillOpen 判据');
const LOADING = '出航 包裹 加载中... 负重：0/0网格列表 刷新完成';
const OPENED = '包裹 装备 药水 材料 宝石 关闭';
const HOME = '纵横四海 更新公告 当前城市：阿姆斯特丹 【城内地图】 包裹 状态 出航 邮件';
check('加载中「包裹 加载中... 负重：0/0」→ 开着', bagStillOpen(LOADING) === true);
check('页签渲染完 → 开着', bagStillOpen(OPENED) === true);
check('主城页（只有「包裹」入口按钮）→ 关着', bagStillOpen(HOME) === false);
check('空文本 → 不判开着（由 closeBag 单独处理读空）', bagStillOpen('') === false);

// ---- 2. 假页面行为 ----
// 点「包裹」→ 浮层先停在「包裹 加载中... 负重：0/0」；Escape / 左上返回区(14,26) 都能关。
const PAGE = (escWorks) => `<!doctype html><meta charset="utf-8">
<body style="margin:0">
<div id="main">
  <div>当前城市：阿姆斯特丹</div>
  <button id="bagBtn">包裹</button>
  <div>城内地图</div>
</div>
<script>
  const ESC = ${escWorks};
  const clicks = { bag: 0, back: 0 };
  window.__clicks = () => clicks;
  window.__bagOpen = () => !!document.getElementById('bag');
  window.__closeBag = () => { clicks.back++; const b = document.getElementById('bag'); if (b) b.remove(); };
  document.getElementById('bagBtn').onclick = () => {
    clicks.bag++;
    const d = document.createElement('div');
    d.id = 'bag';
    d.style.cssText = 'position:fixed;inset:0;background:#fff';
    d.innerHTML = '<div id="closeZone" style="position:fixed;left:0;top:0;width:40px;height:40px" onclick="window.__closeBag()">返回</div>包裹 加载中... 负重：0/0';
    document.body.appendChild(d);
  };
  document.addEventListener('keydown', (e) => { if (ESC && e.key === 'Escape') window.__closeBag(); });
</script>
</body>`;

const realTxt = (page) => page.evaluate(() => document.body.innerText || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        // 2.1 正常：加载中的浮层也算开着，read 结束必须关掉
        console.log('[2] read 点开包裹后（加载中）结束必须关掉');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(PAGE(true));
            const bag = createBagReader({ getPageText: realTxt, log: () => { } });
            const v = await bag.readBagItemsVerbose(page, ['藏宝图碎片']);
            check('opened=true', v.opened === true);
            check('包裹浮层已关（加载中不再被当「没打开」）', (await page.evaluate(() => window.__bagOpen())) === false);
            await page.close();
        }

        // 2.2 现场复现：点开包裹后页面文本读空（Escape 也无效）→ 仍要关包裹并告警
        console.log('[3] 点开包裹后文本读空（12-20 大号原场景）');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(PAGE(false));
            const logs = [];
            const getPageText = async (p) => {
                const c = await p.evaluate(() => window.__clicks());
                if (c.bag > 0) return '';           // 点开包裹后读空
                return await realTxt(p);
            };
            const bag = createBagReader({ getPageText, log: (m) => logs.push(String(m)) });
            const v = await bag.readBagItemsVerbose(page, ['藏宝图碎片']);
            check('返回 opened=true（不再误记「没打开」）', v.opened === true);
            check('包裹浮层最终被关掉（左上返回兜底）', (await page.evaluate(() => window.__bagOpen())) === false);
            check('走了一次左上返回点击', (await page.evaluate(() => window.__clicks().back)) === 1);
            check('读不到状态时打了 warning', logs.some((m) => m.includes('包裹状态读不到')));
            await page.close();
        }

        // 2.3 主界面本来就关着：closeBag 不能乱点左上返回
        console.log('[4] 主界面包裹本就关着 → 不乱点');
        {
            const page = await (await browser.newContext()).newPage();
            await page.setContent(PAGE(true));
            const logs = [];
            const bag = createBagReader({ getPageText: realTxt, log: (m) => logs.push(String(m)) });
            const ok = await bag.closeBag(page);
            check('closeBag 返回 true', ok === true);
            check('没有乱点左上返回', (await page.evaluate(() => window.__clicks().back)) === 0);
            check('没有误报警告', !logs.some((m) => m.includes('::warning::')));
            await page.close();
        }
    } finally {
        await browser.close().catch(() => { });
    }

    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    if (fail) process.exit(1);
})();

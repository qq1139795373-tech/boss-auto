// 包裹浮层「加载中」判据 + 开关行为单测（不联网、不登录、不碰真号）
// 锁 12-16 修的 12-15 大号攻城 0 杀链路：
//   包裹点开后先显示「包裹 加载中... 负重：0/0」，旧 bagOpened 只认页签组 →
//   判成「没打开」→ closeBagPanel 直接当已关返回，包裹渲染完盖住页面 30 分钟读不到怪、点不到刷新。
// 跑法：node bag-panel-test.js
const { chromium } = require('playwright');
const drain = require('./dungeon-recover.js');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✔ ${name}`); }
    else { fail++; console.log(`  ✘ ${name} ${extra}`); }
}

// ---- 1. 纯判据 ----
console.log('[1] 判据');
const LOADING = '出航 包裹 加载中... 负重：0/0网格列表 刷新完成';
const OPENED = '包裹 装备 药水 材料 宝石 关闭';
const HOME = '纵横四海 更新公告 当前城市：荷姆兹 【城内地图】 包裹 状态 出航 邮件';
check('加载中文案 → bagLoading=true', drain.bagLoading(LOADING) === true);
check('加载中文案 → bagOpened=false（旧判据看不到）', drain.bagOpened(LOADING) === false);
check('加载中文案 → bagPanelOn=true（浮层在页面上）', drain.bagPanelOn(LOADING) === true);
check('页签渲染完 → bagOpened=true', drain.bagOpened(OPENED) === true);
check('主城页（有「包裹」入口但无浮层）→ bagPanelOn=false', drain.bagPanelOn(HOME) === false);
check('含「负重」但无「包裹」→ 不算包裹浮层', drain.bagLoading('负重：10/50') === false);

// ---- 2. 假页面行为测试 ----
// 点「包裹」→ 先出加载中文案 LOAD_MS，再渲染页签；点「关闭」收起浮层。
const PAGE = (loadMs) => `<!doctype html><meta charset="utf-8">
<body>
<div id="app">
  <div>当前城市：荷姆兹</div>
  <button id="bagBtn">包裹</button>
  <button id="refreshBtn">刷新</button>
</div>
<script>
  const LOAD_MS = ${loadMs};
  let timer = null, clicks = {};
  window.__clicks = () => clicks;
  document.getElementById('bagBtn').onclick = () => {
    clicks.bag = (clicks.bag || 0) + 1;
    if (document.getElementById('bag')) { closeBag(); return; }
    const d = document.createElement('div');
    d.id = 'bag';
    d.innerHTML = '包裹 加载中... 负重：0/0';
    document.body.appendChild(d);
    timer = setTimeout(() => {
      const b = document.getElementById('bag');
      if (!b) return;
      b.innerHTML = '包裹 <span>装备</span> <span>药水</span> <span>材料</span> <span>宝石</span> <button id="closeBtn">关闭</button>';
      document.getElementById('closeBtn').onclick = closeBag;
    }, LOAD_MS);
  };
  function closeBag() {
    if (timer) { clearTimeout(timer); timer = null; }
    const b = document.getElementById('bag');
    if (b) b.remove();
  }
  document.getElementById('refreshBtn').onclick = () => { clicks.refresh = (clicks.refresh || 0) + 1; };
</script>
</body>`;

(async () => {
    const browser = await chromium.launch({ headless: true });
    const g = require('./gongcheng.js');

    // 2.1 慢加载：openBagPanel 应等加载完并成功（旧代码 1.2s 就判失败）
    console.log('[2] openBagPanel 等慢加载');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE(1600));
        const t0 = Date.now();
        const ok = await drain.openBagPanel(page, { inDungeon: false, log: (m) => console.log('    log:', m) });
        const ms = Date.now() - t0;
        const txt = await drain.visibleText(page);
        check('加载 1.6s → openBagPanel 返回 true', ok === true, `(${ms}ms)`);
        check('页签已渲染出来', /装备[\s\S]{0,10}药水/.test(txt));
        await page.close();
    }

    // 2.2 加载中直接关：closeBagPanel 必须能关掉（不能当「已关」放走）
    console.log('[3] closeBagPanel 处理加载中浮层（12-15 大号原场景）');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE(1500));
        await page.evaluate(() => document.getElementById('bagBtn').click());
        let txt = await drain.visibleText(page);
        check('先确认处于加载中（无页签）', txt.includes('加载中') && !drain.bagOpened(txt));
        const ok = await drain.closeBagPanel(page, { log: (m) => console.log('    log:', m) });
        txt = await drain.visibleText(page);
        check('closeBagPanel 返回 true', ok === true);
        check('加载中浮层已从页面消失（不再盖住列表）', !/加载中|负重/.test(txt) && await page.evaluate(() => !document.getElementById('bag')));
        await page.close();
    }

    // 2.3 加载慢到 openBagPanel 放弃时，healBlood 风格的失败分支仍必须能关掉浮层
    console.log('[4] openBagPanel 超时放弃后由 closeBagPanel 兜底关掉');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE(20000));   // 很长时间不渲染页签
        // 缩短等待：直接先点开让它进加载中
        await page.evaluate(() => document.getElementById('bagBtn').click());
        const ok = await drain.closeBagPanel(page, { log: (m) => console.log('    log:', m) });
        const txt = await drain.visibleText(page);
        check('一直加载中的浮层也能被关掉', ok === true && !/加载中|负重/.test(txt) && await page.evaluate(() => !document.getElementById('bag')), txt.slice(0, 80));
        const c = await page.evaluate(() => window.__clicks());
        check('关浮层没有反复乱点「包裹」（最多 1 次切换）', (c.bag || 0) <= 2, JSON.stringify(c));
        await page.close();
    }

    // 2.4 gongcheng.refreshList：被包裹浮层盖住时先关浮层再点到刷新
    console.log('[5] refreshList 遇浮层遮挡能自愈');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE(100));
        // 把包裹打开并渲染完，页面无「关闭」？不，有「关闭」——真实主界面被浮层盖住时外面列表不可点，
        // 这里用浮层存在 + 刷新按钮仍在 DOM 来模拟「刷新点不到/看不到」；先隐藏刷新按钮再触发。
        await page.evaluate(() => {
            document.getElementById('bagBtn').click();
            // 直接渲染成页签态
            const b = document.getElementById('bag');
            b.innerHTML = '包裹 <span>装备</span> <span>药水</span> <span>关闭</span>';
            b.querySelector('span:last-child').onclick = () => b.remove();
            document.getElementById('refreshBtn').style.display = 'none';
            const origRemove = b.remove.bind(b);
            b.remove = () => { origRemove(); document.getElementById('refreshBtn').style.display = ''; };
        });
        const hit = await g.refreshList(page, 100);
        const c = await page.evaluate(() => window.__clicks());
        check('refreshList 关掉浮层后点到「刷新」', hit === true && (c.refresh || 0) >= 1, JSON.stringify(c));
        const txt = await drain.visibleText(page);
        check('浮层已关', !txt.includes('装备'));
        await page.close();
    }

    await browser.close();
    const total = pass + fail;
    console.log(`\n===== ${pass}/${total} 通过 =====`);
    if (fail) process.exit(1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });

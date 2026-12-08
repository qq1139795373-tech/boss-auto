// resolveBattle 真实调用测试（假页面 + 真函数，不是复刻逻辑）
// 目的：验证 11-07 晚两处改动的真实行为
//   1) 出现「攻击失败」（不含「已被击杀」）→ 不撤退，继续打，最终能 win
//   2) 出现「操作失败，该怪已被击杀」→ 立即撤退，判 lost
//   3) 正常回合结算节奏下能打到 0 血并识别胜利
// 跑法：node gc-battle-mock-test.js
const { chromium } = require('playwright');

process.env.GC_POLL = '80';

const PAGE = (mode) => `<!doctype html><meta charset="utf-8">
<body>
<div>攻城斥候·测试</div>
<div>聊天：玩家甲 已被击杀，玩家乙 已消失</div>
<div>体力：<span id="hp">32000</span>/32000</div>
<button id="atk">攻击</button>
<button>自动攻击</button>
<button>查看</button>
<button id="rt">撤退</button>
<div id="msg"></div>
<div id="stale"></div>
<script>
const MODE = ${JSON.stringify(mode)};
if (MODE === 'stale') document.getElementById('stale').textContent = '操作失败，该怪物已被击杀';
if (MODE === 'stalepanel') document.getElementById('msg').textContent = '操作失败，该怪物已被击杀';
let hp = 32000, busy = false, round = 0;
document.getElementById('atk').onclick = function () {
  if (busy) return;
  busy = true;
  // corpse = 列表里的尸体：面板照样能开、显示的还是满血快照，
  // 但一点攻击就提示「已被击杀」，且体力永不下降（用户 11-07 描述的机制）
  if (MODE === 'corpse') {
    setTimeout(function () {
      busy = false; round++;
      document.getElementById('msg').textContent = '操作失败，该怪物已被击杀';
    }, 600);
    return;
  }
  setTimeout(function () {
    busy = false; round++;
    hp = Math.max(0, hp - 4000);
    if (hp === 0) {
      document.body.innerHTML = '<div>你战胜了攻城斥候·测试</div><button>关闭</button>';
      return;
    }
    document.getElementById('hp').textContent = hp;
    if (MODE === 'atkfail' && round >= 2) document.getElementById('msg').textContent = '攻击失败';
    if (MODE === 'lost' && round >= 2) document.getElementById('msg').textContent = '操作失败，该怪已被击杀';
  }, 800);
};
document.getElementById('rt').onclick = function () {
  document.body.innerHTML = '<div>城门列表</div>';
};
</script>
</body>`;

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✅ ${name}`); }
    else { fail++; console.log(`  ❌ ${name} ${extra}`); }
}

// 场景 D 用的列表页（没有攻击/撤退，只有残留提示）
const LIST_PAGE = `<!doctype html><meta charset="utf-8"><body>
<div>攻城斥候·圣乔治 攻城斥候·圣乔治</div>
<div>操作失败，该怪物已被击杀</div>
</body>`;

(async () => {
    const g = require('./gongcheng.js');
    const browser = await chromium.launch({ headless: true });

    // ---- 场景 A：正常结算，8 回合打赢 ----
    console.log('\n[场景A] 正常回合结算');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE('normal'));
        const t0 = Date.now();
        const res = await g.resolveBattle(page, 1200);
        const ms = Date.now() - t0;
        console.log(`  结果=${res} 耗时=${(ms / 1000).toFixed(1)}s`);
        check('判为 win', res === 'win', `实际 ${res}`);
        check('确实打完 8 回合（耗时>5s）', ms > 5000, `${ms}ms`);
        await page.close();
    }

    // ---- 场景 B：页面挂着「攻击失败」，不该撤退 ----
    console.log('\n[场景B] 面板出现「攻击失败」');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE('atkfail'));
        const res = await g.resolveBattle(page, 1200);
        console.log(`  结果=${res}`);
        check('不撤退、最终 win', res === 'win', `实际 ${res}`);
        const txt = await page.evaluate(() => document.body.innerText);
        check('确实走到胜利收尾', /你战胜了/.test(txt));
        await page.close();
    }

    // ---- 场景 C：「该怪已被击杀」必须立刻撤 ----
    console.log('\n[场景C] 面板出现「操作失败，该怪已被击杀」');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE('lost'));
        const t0 = Date.now();
        const res = await g.resolveBattle(page, 1200);
        const ms = Date.now() - t0;
        console.log(`  结果=${res} 耗时=${(ms / 1000).toFixed(1)}s`);
        check('判为 lost', res === 'lost', `实际 ${res}`);
        check('撤得快（<6s，没干等到超时）', ms < 6000, `${ms}ms`);
        await page.close();
    }

    // ---- 场景 D：列表页残留「操作失败，该怪物已被击杀」→ 必须算 dead，不能一路 lost ----
    console.log('\n[场景D] 列表页残留击杀提示');
    {
        const page = await browser.newPage();
        await page.setContent(LIST_PAGE);
        const res = await g.resolveBattle(page, 1200);
        console.log(`  结果=${res}`);
        check('判为 dead（不是 lost）', res === 'dead', `实际 ${res}`);
        await page.close();
    }

    // ---- 场景 E：面板一打开就挂着「该怪物已被击杀」（上一只残留）→ 忽略，照样能打赢 ----
    console.log('\n[场景E] 面板第一帧就有残留击杀提示');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE('stalepanel'));
        const res = await g.resolveBattle(page, 1200);
        console.log(`  结果=${res}`);
        check('忽略残句、最终 win', res === 'win', `实际 ${res}`);
        await page.close();
    }

    // ---- 场景 F：尸体 —— 能点进去、面板显示满血，攻击一次才提示已被击杀 ----
    console.log('\n[场景F] 尸体：面板满血快照 + 攻击后才提示击败');
    {
        const page = await browser.newPage();
        await page.setContent(PAGE('corpse'));
        const t0 = Date.now();
        const res = await g.resolveBattle(page, 1200);
        const ms = Date.now() - t0;
        console.log(`  结果=${res} 耗时=${(ms / 1000).toFixed(1)}s`);
        check('判为 dead（尸体，不是 lost）', res === 'dead', `实际 ${res}`);
        check('3 秒内判掉，不干等', ms < 3000, `实际 ${ms}ms`);
        await page.close();
    }

    // ---- 场景 G：第一次点空、第二次才弹面板 → 必须重试救回来，不能判 dead ----
    // 12-08 周二小号 0/5 的主因之一：列表刚刷新完，第一次点没弹面板就丢这只。
    console.log('\n[场景G] 第一次点空，重试后弹出面板');
    {
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><meta charset="utf-8"><body>
<div id="row">攻城斥候·测试</div>
<script>
window.__n = 0;
document.getElementById('row').onclick = function () {
  window.__n++;
  if (window.__n < 2) return;   // 第一次点击无反应（点空）
  document.body.innerHTML = '<div>攻城斥候·测试</div><div>体力：4000/4000</div>' +
    '<button id="atk">攻击</button><button>自动攻击</button><button>撤退</button>';
  document.getElementById('atk').onclick = function () {
    document.body.innerHTML = '<div>你战胜了攻城斥候·测试</div><button>关闭</button>';
  };
};
</script></body>`);
        // 主循环先点了一次（clickMonster），这次点空 —— 页面无反应
        await page.click('#row');
        let reclicked = 0;
        const res = await g.resolveBattle(page, 1200, async () => {
            reclicked++;
            await page.click('#row').catch(() => { });
            return { done: false, pick: 0, total: 1 };
        });
        const n = await page.evaluate(() => window.__n);
        console.log(`  结果=${res} 重试回调=${reclicked} 次 页面点击=${n} 次`);
        check('重试一次救回，最终 win', res === 'win', `实际 ${res}`);
        check('只重试一次（不超过）', reclicked === 1, `${reclicked} 次`);
        check('页面确实被点了两次（第二次才开面板）', n === 2, `${n} 次`);
        await page.close();
    }

    // ---- 场景 H：不传 reclick 时行为不变（点空仍判 dead） ----
    console.log('\n[场景H] 不传 reclick 仍判 dead（向后兼容）');
    {
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><meta charset="utf-8"><body>
<div>攻城斥候·测试</div><div>聊天：随便</div></body>`);
        const t0 = Date.now();
        const res = await g.resolveBattle(page, 1200);
        const ms = Date.now() - t0;
        console.log(`  结果=${res} 耗时=${(ms / 1000).toFixed(1)}s`);
        check('判为 dead', res === 'dead', `实际 ${res}`);
        check('没有多等（<4s）', ms < 4000, `${ms}ms`);
        await page.close();
    }

    await browser.close();
    console.log(`\n=== 通过 ${pass} / 失败 ${fail}`);
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.error('测试异常:', e);
    process.exit(2);
});

// login-click.js 离线单测：点「登录」遇 uni-toast 常驻遮罩时的三段兜底
// 跑法：node login-click-test.js
//
// 背景（12-12 00:00 cw2 镇妖塔实证）：上一个动作留下的
// `<uni-toast data-duration="100000000">` 用 `<div class="uni-mask">` 盖住页面，
// Playwright 的 click 会**同步抛错**（locator.click: Timeout 30000ms exceeded /
// intercepts pointer events），整步任务被判异常跳过。
const assert = require('assert');
const { clickLogin, clearLoginMasks } = require('./login-click.js');

let pass = 0, fail = 0;
function t(name, fn) {
    try { fn(); console.log(`  ✓ ${name}`); pass++; }
    catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); fail++; }
}

// 假页面：clickSeq 决定每次 click 是成功(true) 还是被拦(false→抛错)
// evaluate 按回调源码区分两种调用：清遮罩（含 .uni-mask）/ 合成事件（含 body *）
function fakePage({ clickSeq, synthOk = false }) {
    const st = { clicks: 0, clears: 0, sents: 0 };
    let i = 0;
    const page = {
        evaluate: async (fn) => {
            const src = String(fn);
            if (src.includes('.uni-mask')) { st.clears++; return 2; }   // 每次清掉 2 个节点
            st.sents++;
            return synthOk;
        },
        getByText: () => ({
            first: () => ({
                click: async () => {
                    st.clicks++;
                    const ok = clickSeq[Math.min(i++, clickSeq.length - 1)];
                    if (!ok) throw new Error('locator.click: Timeout 30000ms exceeded  →  <div class="uni-mask"> intercepts pointer events');
                    return undefined;
                },
            }),
        }),
    };
    return { page, st };
}

(async () => {
    console.log('\n[1] 正常情况：先清遮罩，一次点到');
    {
        const { page, st } = fakePage({ clickSeq: [true] });
        const ok = await clickLogin(page);
        t('返回 true', () => assert.strictEqual(ok, true));
        t('点之前清过遮罩（clearLoginMasks 被调用）', () => assert.ok(st.clears >= 1, `clears=${st.clears}`));
        t('只点 1 次', () => assert.strictEqual(st.clicks, 1));
    }

    console.log('\n[2] 第一次被遮罩拦住（抛错）→ 再清一次再点，救回');
    {
        const { page, st } = fakePage({ clickSeq: [false, true] });
        const ok = await clickLogin(page);
        t('返回 true（不抛出、不让整步任务异常跳过）', () => assert.strictEqual(ok, true));
        t('清了 2 次遮罩', () => assert.strictEqual(st.clears, 2));
        t('点了 2 次', () => assert.strictEqual(st.clicks, 2));
    }

    console.log('\n[3] 两次点击都被拦 → 合成事件穿透');
    {
        const { page, st } = fakePage({ clickSeq: [false, false], synthOk: true });
        const ok = await clickLogin(page);
        t('返回 true（合成事件生效）', () => assert.strictEqual(ok, true));
        t('确实走了合成事件', () => assert.strictEqual(st.sents, 1));
    }

    console.log('\n[4] 三次都不行 → 返回 false（调用方据此重试，不静默当成功）');
    {
        const { page, st } = fakePage({ clickSeq: [false, false], synthOk: false });
        const ok = await clickLogin(page);
        t('返回 false', () => assert.strictEqual(ok, false));
        t('点了 2 次后放弃', () => assert.strictEqual(st.clicks, 2));
    }

    console.log('\n[5] ★ 证伪：clickLogin 必须真的清遮罩，不能只 catch 掉异常');
    {
        // 只 catch 不清理：第 2 次点击仍会被同一遮罩拦 → 走不到合成事件 → 结果取决于 synthOk。
        // 这里断言「清遮罩被调用」这一不变量，删掉 clearLoginMasks 的调用就会红。
        const { page, st } = fakePage({ clickSeq: [true] });
        await clickLogin(page);
        t('clearLoginMasks 一定被调用过', () => assert.ok(st.clears > 0));
        const p2 = { evaluate: async () => { throw new Error('boom'); }, getByText: () => ({ first: () => ({ click: async () => { } }) }) };
        const n = await clearLoginMasks(p2);
        t('页面已卸载/evaluate 抛错时清遮罩返回 0（不冒泡）', () => assert.strictEqual(n, 0));
    }

    console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
    process.exit(fail ? 1 : 0);
})();

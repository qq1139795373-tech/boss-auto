// 登录页「登录」按钮的统一点法（2026-12-12 立）。
//
// 背景（12-12 00:00 cw2 镇妖塔实测）：上一步奔月领奖会留下一个
// `<uni-toast data-duration="100000000">`（时长 1 亿毫秒≈27 小时，永不自动消失），
// 它的 `<div class="uni-mask">` 盖住整个页面，Playwright 的 actionability 检查
// 直接报 `locator.click: Timeout 30000ms exceeded … intercepts pointer events`。
// 那是**同步抛错**，不是返回 false —— 整步任务被判异常跳过（tasks 恒 exit=0，
// 后面的步骤照跑，所以日志里只剩一行 ::error::，很容易被当成偶发）。
//
// 顺序：清遮罩 → 点（8s 超时，不再白等 30s）→ 再清一次再点 → 合成事件穿透。
// 返回 true=点到了 / false=没点到（调用方各自决定要不要重试）。
async function clearLoginMasks(page) {
    return await page.evaluate(() => {
        let n = 0;
        for (const el of document.querySelectorAll('.uni-mask, uni-toast')) { el.remove(); n++; }
        return n;
    }).catch(() => 0);
}

async function clickLogin(page, opts = {}) {
    const timeout = opts.timeout || 8000;
    const find = opts.find || ((p) => p.getByText('登录').first());
    const log = opts.log || (() => { });

    await clearLoginMasks(page);
    if (await find(page).click({ timeout }).then(() => true).catch(() => false)) return true;

    const n = await clearLoginMasks(page);
    if (await find(page).click({ timeout }).then(() => true).catch(() => false)) {
        log(`「登录」被遮罩拦住 → 清 ${n} 个遮罩节点后点到了`);
        return true;
    }

    // 合成事件：直接对叶子节点 dispatch click，绕过命中检测（遮罩还挂着也能生效）
    const ok = await page.evaluate(() => {
        const hit = [...document.querySelectorAll('body *')].filter((el) => {
            if (el.children.length) return false;
            if ((el.textContent || '').trim() !== '登录') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        })[0];
        if (!hit) return false;
        hit.click();
        return true;
    }).catch(() => false);
    if (ok) log(`「登录」两次点击都被拦 → 清 ${n} 个遮罩节点后改用合成事件点击`);
    return ok;
}

module.exports = { clickLogin, clearLoginMasks };

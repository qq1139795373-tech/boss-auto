// farm 出航前「先回城」单测（11-29）
//
// 事故：11-29 00:00 波次 6 个号（大号+5 小号）farm 全部失败，日志统一为
//   「未看到出航确认框 ×3 → 传送面板未打开 ×3 → farm 出航失败：未到达广州」，21 分钟退出、击杀 0。
// 原因：daily 每日任务最后一步是打怪，人停在怪物房间（大号在亚特兰蒂斯·火山洞穴、
//   小号在大阪/杭州/雅典·杜松林/泉州），页面上没有「出航」叶子。
//   farm 的兜底是「先点城内地图 → 再点码头」，点「城内地图」只会弹出目的地列表（人不动）
//   并挡住后续点击，于是 3 轮全空。
// 修法：farm 出航前借用 daily.backToCity（优先点带方位的「码头」出口把人走过去），
//   并把传送兜底里的顺序也纠正为「先码头、后城内地图」。
//
// 本测试是源码守卫 + 假页面实跑，防止以后被改回旧顺序。
const fs = require('fs');
const path = require('path');
const daily = require('./daily.js');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✔ ' + m); } else { fail++; console.log('  ✖ ' + m); } };

const farm = fs.readFileSync(path.join(__dirname, 'farm.js'), 'utf8');

// ---------- [1] 检测器本身：能在给定文本里判出「回城在点出航之前」 ----------
function backBeforeSail(src) {
    const iBack = src.indexOf('daily.backToCity');
    const iSail = src.indexOf("clickText(page, '出航', 2000)");
    return iBack >= 0 && iSail >= 0 && iBack < iSail;
}
function pierBeforeMap(src) {
    const start = src.indexOf('async function openTeleportPanel');
    if (start < 0) return false;
    const body = src.slice(start, src.indexOf('\n}', start));
    const iPier = body.indexOf("clickText(page, '码头', 2000)");
    const iMap = body.indexOf("clickText(page, '城内地图')");
    return iPier >= 0 && iMap >= 0 && iPier < iMap;
}

ok(backBeforeSail('a daily.backToCity(b) c clickText(page, \'出航\', 2000)'), '检测器：回城在出航之前 → true');
ok(!backBeforeSail("a clickText(page, '出航', 2000) b daily.backToCity(b)"), '证伪：顺序颠倒必须判 false（否则守卫是假的）');
ok(!backBeforeSail("a clickText(page, '出航', 2000)"), '证伪：没有回城调用必须判 false');

// ---------- [2] farm.js 实际内容 ----------
ok(backBeforeSail(farm), 'farm.js：pickConfirm 里先 daily.backToCity 再点「出航」');
ok(/require\('\.\/daily\.js'\)/.test(farm), 'farm.js：已 require daily.js（借用 backToCity，不复制一份实现）');
ok(pierBeforeMap(farm), 'farm.js openTeleportPanel：先点「码头」叶子，点不到才点「城内地图」');
ok(!/if \(!\(await getPageText\(page\)\)\.includes\('出航'\)\) \{\s*await clickText\(page, '城内地图'\)/.test(farm),
    'farm.js：不存在「没有出航就先点城内地图」的旧写法');

// ---------- [3] daily.backToCity 真能被 farm 调到（假页面实跑） ----------
function fakePage(texts, piers) {
    let i = 0;
    return {
        evaluate: async (fn) => {
            const src = String(fn);
            // 读页面文本（daily.getPageText 的注入脚本里一定有 getComputedStyle）
            if (src.includes('getComputedStyle')) {
                const t = texts[Math.min(i++, texts.length - 1)];
                return t;
            }
            // 找「码头」叶子：按预设序列给，null 表示这一轮页面没有码头
            if (src.includes('码头')) return piers.length ? piers.shift() : null;
            return false;   // clickLeaf 等合成事件点击
        },
        keyboard: { press: async () => { } },
        mouse: { click: async () => { } },
        getByText: () => ({ first: () => ({ isVisible: async () => false, click: async () => { } }) }),
    };
}

(async () => {
    // 页面已有「出航」→ 直接 true，不该去点任何东西
    {
        const p = fakePage(['当前城市：广州 你看到：传送 出航'], []);
        const r = await daily.backToCity(p);
        ok(r === true, '假页面：页面已有「出航」→ backToCity 直接 true（不做多余点击）');
    }
    // 页面无「出航」也没有码头叶子 → 循环跑完返回 false，不抛错
    {
        const p = fakePage(['当前城市：亚特兰蒂斯 你看到：火岩结晶 北：火山洞穴'], [null, null, null, null]);
        let threw = null, r = null;
        try { r = await daily.backToCity(p, 2); } catch (e) { threw = e; }
        ok(!threw, `假页面：无码头无出航时不抛错${threw ? '（实际抛了 ' + threw.message + '）' : ''}`);
        ok(r === false, '假页面：无码头无出航 → 返回 false（farm 会打印「回城未成功，继续按原流程尝试」）');
    }

    // ---------- [5] 沙滩导航失败时「先判登录页、重登再走一次」必须在 exit 之前（12-01 事故） ----------
    ok(/async function onLoginPage\(page\)/.test(farm),
        'farm.js：定义了 onLoginPage（两个 input 或含「请输入账号密码」判为登录页）');
    function loginRetryBeforeFail(src) {
        const iRetry = src.indexOf('beachOk = (await relogin(page)) && (await gotoBeach(page))');
        const iFail = src.indexOf('::error::farm 沙滩导航失败');
        return iRetry > 0 && iFail > 0 && iRetry < iFail;
    }
    ok(loginRetryBeforeFail(farm), 'farm.js：沙滩导航失败分支里，重登重试写在 exit/::error:: 之前');
    // 证伪：把重登重试整段删掉，必须判 false（证明这条守卫真的看代码，不是恒真）
    {
        const broken = farm.replace(/beachOk = \(await relogin\(page\)\) && \(await gotoBeach\(page\)\);/, '');
        ok(!loginRetryBeforeFail(broken), '证伪：删掉重登重试后守卫必须判 false');
    }
    // 证伪 2：把重登重试那一行挪到 ::error:: 之后，必须判 false
    {
        const line = 'beachOk = (await relogin(page)) && (await gotoBeach(page));';
        const iRetry = farm.indexOf(line);
        const moved = (farm.slice(0, iRetry) + farm.slice(iRetry + line.length))
            .replace('::error::farm 沙滩导航失败', '::error::farm 沙滩导航失败' + line);
        ok(!loginRetryBeforeFail(moved), '证伪：重登重试挪到 ::error:: 之后必须判 false');
    }

    console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
    process.exit(fail ? 1 : 0);
})();

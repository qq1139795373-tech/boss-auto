const { LOGIN_URL } = require('./game-url.js');
const { clickLogin } = require('./login-click.js');
const { chromium } = require('playwright');
const drain = require('./dungeon-recover.js');

const ACCOUNT = process.env.GAME_ACCOUNT;
const PASSWORD = process.env.GAME_PASSWORD;
// DAILY_DRY=1 只读模式：登录→解析每日任务→打印按城市聚合的执行计划，不杀怪不出航
const DRY = process.env.DAILY_DRY === '1';

// 城市所属海域（用户提供的出航选择全图 zhsh/地区城市分布/；地区栏可左右滚动，最右第6区未截图）
const CITY_REGION = {
    // 地中海
    '里斯本': '地中海', '威尼斯': '地中海', '亚历山大': '地中海', '突尼斯': '地中海',
    '马赛': '地中海', '雅典': '地中海', '伊斯坦堡': '地中海', '阿尔及尔': '地中海',
    '拉古扎': '地中海', '伊斯坦布尔': '地中海',
    // 北海
    '爱丁堡': '北海', '伦敦': '北海', '南特': '北海', '阿姆斯特丹': '北海',
    '汉堡': '北海', '奥斯陆': '北海', '哥本哈根': '北海',
    // 非洲
    '亚特兰蒂斯': '非洲', '莫桑比克': '非洲', '马达加斯加': '非洲', '蒙巴萨': '非洲',
    '达喀尔': '非洲', '圣乔治': '非洲', '卢旺达': '非洲', '开普敦': '非洲',
    // 东亚
    '长安': '东亚', '扬州': '东亚', '杭州': '东亚', '泉州': '东亚',
    '广州': '东亚', '马六甲': '东亚', '大阪': '东亚', '京都': '东亚',
    // 印度洋
    '亚丁': '印度洋', '荷姆兹': '印度洋', '锡兰': '印度洋', '孟买': '印度洋',
};
// 地区栏可左右滚动：前5区能看到，最右「新大陆」需横滚才露出来（用户实证）
const ALL_REGIONS = ['地中海', '北海', '非洲', '东亚', '印度洋', '新大陆'];

// 「用户手动告知」的特殊任务：地图寻路拿不到目标的那几条（详情无「城市·野区」、点寻路弹「没有目标地图」）。
// 用户口头告知后在这里记一行（城市 + 掉落它的怪），脚本只做一件事：去这座城再点一次寻路。
//
// ★ 严禁靠野怪分布表（monster-map.json）自动反查推断 —— 用户 10-26 明确：
//   「你检索我给你的文本你自己看不出来的，比如铁矿石，如果我不告知你是偷矿者掉落，你能判断吗？」
//   怪表只作为人工查询资料留在仓库里，不参与自动决策。
//
// ★ 也不许为了这类任务跨海域白跑：10-26 21:35 实测 coldwind0 专程航行到威尼斯，铁矿石寻路**仍然**弹
//   「没有目标地图」（游戏没给这条任务配目标地图，不是城市问题）→ 空烧一路铜贝。所以默认留空：
//   寻路不通就直接记账放着（`未完成·寻路无目标地图…等你告知城市`），等用户在场时手动带着走。
const MANUAL_HINTS = {
    // 格式：{ 任务名: { city, monster, area, walk? } }
    //   walk = 用户告知的**固定走法**（只点这个方向，不做任何自动探索/推断）
    //   没有 walk 的 hint 只表示「去这座城再点一次寻路」，多数没用（游戏没配目标地图，白跑一趟）
    //
    // ★ 用户 10-28 纠正：不是「特殊任务一律不动」，而是**告知过走法就要执行**，没告知过的才放着。
    '铁矿石': {
        city: '威尼斯',
        monster: '偷矿者',
        area: '矿山',
        // 用户 2026-10-26 告知并实测（probe-walk-ore.run5.log 18 杀 3/3）：
        // 威尼斯城内「北：西城门」→ 北：铁匠铺 → 北：居民区 → 北：北城门 → 北：矿山
        // → 病鸡 → 野猪 → 野狼 → 僵尸 → 老虎 → 空层 → 第 12 层（偷矿者 + 白虎王）
        // 一路只点「北」；空层那步合成事件点不动，必须补真实坐标点击。
        walk: { dir: '北', maxSteps: 14 },
    },
};

// 任务 → 用户告知过的城市（只查 MANUAL_HINTS，不做任何自动检索）
function locateTask(task) {
    for (const [key, hint] of Object.entries(MANUAL_HINTS)) {
        if (task.target === key || task.name === key || (task.name || '').includes(key) || (task.target || '').includes(key)) {
            return { key, ...hint };
        }
    }
    return null;
}

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function gotoGame(page, retries = 3) {
    for (let i = 1; i <= retries; i++) {
        try {
            await page.goto(LOGIN_URL, {
                waitUntil: 'domcontentloaded',
                timeout: 60000,
            });
            return;
        } catch (e) {
            console.log(`打开页面第${i}/${retries}次失败:`, (e.message || '').split('\n')[0]);
            await sleep(3000);
        }
    }
    throw new Error('打开游戏页失败(3次重试均超时)');
}

async function clickText(page, text, timeout = 5000) {
    const el = page.getByText(text, { exact: false }).first();
    if (await el.isVisible({ timeout }).catch(() => false)) {
        await el.click({ force: true }).catch(() => {});
        return true;
    }
    return false;
}

// 读页面文本：只取**可见**节点。
// textContent 会把 display:none 的节点也算进去，而游戏的 toast 弹过一次后 DOM 节点会永久留在页面里
// → 上一条任务留下的「任务已完成」会被反复读到（10-27 boss2 劫匪 0 杀收工、boss4 盐矿 2 杀收工的根因）。
// 这里保留 textContent 的「无分隔符拼接」特性（各进度正则依赖无空格），只跳过不可见子树。
async function getPageText(page) {
    return await page.evaluate(() => {
        const visible = (el) => {
            try {
                const cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden') return false;
                if (parseFloat(cs.opacity) === 0) return false;
            } catch (e) { return false; }
            return true;
        };
        const walk = (node) => {
            let out = '';
            for (const n of node.childNodes) {
                if (n.nodeType === 3) { out += n.nodeValue; continue; }
                if (n.nodeType !== 1) continue;
                if (!visible(n)) continue;
                out += walk(n);
            }
            return out;
        };
        return document.body ? walk(document.body) : '';
    }).catch(() => '');
}

async function clickExact(page, text, timeout = 3000) {
    try {
        await page.getByText(text, { exact: true }).first().click({ timeout, force: true });
        return true;
    } catch {
        return false;
    }
}

// evaluate精确点击叶子文本（按文本长度升序，短者优先=最内层），绕过遮罩
async function clickLeaf(page, text) {
    return await page.evaluate((t) => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 &&
                (s === t || s.includes(t));
        });
        if (!all.length) return false;
        all.sort((a, b) => a.textContent.trim().length - b.textContent.trim().length);
        const el = all[0];
        const opts = { bubbles: true, cancelable: true, view: window };
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, text);
}

// 点「进入游戏」：登录页/选角页这个按钮经常被 uni-toast 遮罩或自绘层挡住，
// Playwright 的 getByText().click() 会「点成功但没反应」——不是抛错，静默失效。
// 2026-11-25 实测：笑呵呵(coldwind1) 登录后停在选角页，连点 8 次「进入游戏」无效，
// 组队只到 4/5；同一时刻 farm.js 用的坐标点击能进。所以这里收成三层兜底：
// 坐标点击（取最后一个叶子节点中心，选角页按钮后渲染）→ 合成事件 → force。
// 返回命中的方式字符串，没找到按钮返回 null（调用方据此判断要不要重试）。
async function clickEnterGame(page) {
    const pos = await page.evaluate(() => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 && s === '进入游戏';
        });
        if (!all.length) return null;
        const r = all[all.length - 1].getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }).catch(() => null);
    if (pos) {
        await page.mouse.click(pos.x, pos.y).catch(() => { });
        return `坐标(${pos.x},${pos.y})`;
    }
    if (await clickLeaf(page, '进入游戏').catch(() => false)) return '合成事件';
    try {
        await page.getByText('进入游戏', { exact: false }).first().click({ force: true, timeout: 5000 });
        return 'force';
    } catch {
        return null;
    }
}

// 进主界面：所有脚本共用的一处（2026-11-25 统一）。
// 原来 arena/dungeon/kidd/fish/gongcheng 各自写 8~10 轮 clickText('进入游戏')，与组队 4/5
// 是同一个失效模式：按钮点了没反应、Playwright 却报成功；而且循环结束后的失败判定只认
// 「请输入账号密码 / 选择角色」，卡在「进入游戏」按钮页时判不出来 → 后面所有步骤都对着一个
// 没进游戏的页面操作，整趟白跑（还会把「失败」记成「跑过了」）。
// 判定只认「你看到 / 当前城市」；返回 true=已进主界面，false=用完轮数仍未进。
// opts: rounds 轮数 / pauseMs 每轮等待 / log 日志函数 / readText 读页面文本 / click 点按钮（后两个只为单测注入）
async function enterMain(page, opts = {}) {
    const rounds = opts.rounds || 10;
    // pauseMs 允许传 0（单测用），所以不能用 || 兜底
    const pause = opts.pauseMs === undefined || opts.pauseMs === null ? 4000 : opts.pauseMs;
    const log = opts.log || console.log;
    const readText = opts.readText || ((p) => getPageText(p));
    const click = opts.click || ((p) => clickEnterGame(p));
    let miss = 0;   // 连续「找不到按钮」的次数：页面根本没有这个按钮时早点收手，别白等 10 轮
    // ★ 12-12 修：只要**点到过一次**按钮，就说明确实在选角页、按钮是被点没的（页面进加载了），
    //   此时后续「没找到按钮」是加载中的正常现象，不能按「页面不在登录/选角流程」收手。
    //   实证：12-12 06:00 大号情侣，第 1 轮点到「进入游戏」(1207,172)，之后 3 轮找不到 →
    //   旧逻辑 3 轮(≈11s)就判死 → 登录失败、整对情侣跳过、玫瑰×9 没领。
    let hit = false;
    for (let i = 1; i <= rounds; i++) {
        let t = await readText(page);
        if (t.includes('你看到') || t.includes('当前城市')) return true;
        const how = await click(page);
        log(`[enterMain] 第 ${i}/${rounds} 轮点「进入游戏」（${how || '没找到按钮'}）`);
        if (how) hit = true;
        miss = how ? 0 : miss + 1;
        await sleep(pause);
        t = await readText(page);
        if (!(t.includes('你看到') || t.includes('当前城市')) &&
            (t.includes('选择角色') || t.includes('Lv.'))) {
            const how2 = await click(page);
            log(`[enterMain] 停在选角页，再点一次（${how2 || '没找到按钮'}）`);
            await sleep(pause);
            t = await readText(page);
        }
        if (t.includes('你看到') || t.includes('当前城市')) return true;
        if (miss >= 3 && !hit) {
            log('[enterMain] 连续 3 轮找不到「进入游戏」按钮，页面不在登录/选角流程，收手');
            return false;
        }
        if (miss >= 3 && hit) log(`[enterMain] 已点到过按钮、现在按钮不在（页面在加载）→ 继续等（${i}/${rounds}）`);
    }
    return false;
}

// 选海域标签：.region-bar 是横向滚动，最右「新大陆」默认被裁掉，找不到就横滚再找
// 返回 true=已切到该海域 / 'nomap'=该号没有这个海域的海图（点标签即弹「暂无地图，查看失败」）/ false=点不到
async function selectRegion(page, region) {
    const noMap = async () => (await getPageText(page)).includes('暂无地图');
    // 读 chip 位置 + 区域栏可视范围：chip 中心一旦超出可视区，坐标点击就会打偏
    const read = () => page.evaluate((r) => {
        const bar = document.querySelector('.region-bar');
        if (!bar) return null;
        const wrapEl = bar.querySelector('.scroll-view_H') || bar;
        const wb = wrapEl.getBoundingClientRect();
        for (const chip of bar.querySelectorAll('.region-chip')) {
            if ((chip.textContent || '').trim() !== r) continue;
            const b = chip.getBoundingClientRect();
            if (!b.width || !b.height) return null;
            const cx = b.x + b.width / 2;
            return {
                x: Math.round(cx), y: Math.round(b.y + b.height / 2),
                active: chip.classList.contains('active-region'),
                inView: cx > wb.left + 8 && cx < wb.right - 8,
                scrollLeft: cx < wb.left + 8 ? 'right' : (cx > wb.right - 8 ? 'left' : null),
                barX: Math.round(wb.x + wb.width * 0.6), barY: Math.round(wb.y + wb.height / 2),
            };
        }
        return null;
    }, region).catch(() => null);

    const barCenter = async () => await page.evaluate(() => {
        const b = document.querySelector('.region-bar');
        if (!b) return null;
        const w = b.querySelector('.scroll-view_H') || b;
        const r = w.getBoundingClientRect();
        return { x: Math.round(r.x + r.width * 0.6), y: Math.round(r.y + r.height / 2) };
    }).catch(() => null);

    for (let i = 0; i < 5; i++) {
        const p = await read();
        if (!p) {
            // chip 完全没有尺寸（被裁得很彻底）→ 直接往右滚找
            const c = await barCenter();
            if (c) { await page.mouse.move(c.x, c.y); await page.mouse.wheel(300, 0); }
            await sleep(700);
            continue;
        }
        if (p.active) return true;
        if (!p.inView) {
            // 中心点在可视区外：先滚到能点，再点（否则会点到隔壁 chip / 城市行上）
            await page.mouse.move(p.barX, p.barY);
            await page.mouse.wheel(p.scrollLeft === 'right' ? -200 : 200, 0);
            await sleep(800);
            continue;
        }
        await page.mouse.click(p.x, p.y);
        await sleep(1200);
        // 该号没有这个海域的海图：点标签就弹「暂无地图，查看失败」，区域也不会切
        if (await noMap()) return 'nomap';
        const after = await read();
        if (after && after.active) return true;
    }
    // DOM 兜底：合成事件点（uni-app 的 tap，绕过滚动区对坐标点击的拦截）
    const leafOk = await clickLeaf(page, region);
    await sleep(1000);
    if (await noMap()) return 'nomap';
    return leafOk;
}

async function closePopup(page) {
    await page.mouse.click(10, 10);
    await sleep(500);
    await page.keyboard.press('Escape');
    await sleep(1000);
}

// 任务详情弹窗（「前往XX」标题 + 任务介绍 + 任务要求 + 取消/寻路两个按钮）
// 它挂在自定义弹层上（不在 uni-page-head 里），backToMain 的 ✕ 和 Escape 都关不掉，
// 会整块盖住出航面板左侧的海域标签栏。
// 11-06 coldwind1 实证：三次「海域标签「非洲」没点到」→ 三次「未看到亚特兰蒂斯出航确认框」
// → 传送兜底「未检测到到达」→ 整项任务判「到不了城市」作废。
function taskDetailOpen(txt) {
    return txt.includes('任务介绍') && txt.includes('任务要求');
}

async function hasRegionBar(page) {
    return await page.evaluate(() => !!document.querySelector('.region-bar')).catch(() => false);
}

// 点「出航」把出航面板打开（打开成功的标志是出现 .region-bar）。
// ★ 2026-11-20 实证（冷0/冷1 从长安出发去马六甲，22 分钟内连续两号）：
//   `getByText('出航', {exact:false}).first()` 命中的不是真按钮，`click({force:true})` 返回成功
//   但面板根本没弹 → 三轮「出航面板没打开」→ 判「到不了马六甲」，整趟海盗王跑不了。
//   同一页面改用「叶子全等文本 + 坐标 mouse.click」一次就弹出 6 个海域 chip（probe-sail.js 实测）。
//   所以先坐标点叶子，再退回文本点击；返回 true 只表示「点过了」，开没开由上层 hasRegionBar 判。
async function clickSailBtn(page) {
    const readHit = () => page.evaluate(() => {
        const cands = [...document.querySelectorAll('body *')].filter((el) => {
            if (el.children.length) return false;
            if ((el.textContent || '').trim() !== '出航') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
        // ★ 2026-11-20 22:12 实证（冷0 三次全失败）：页面顶部公告/导航栏里也有一个「出航」叶子，
        //   它的面积比主视图（「你看到：传送 出航 钓鱼老人」那行）里的按钮更小 →
        //   旧逻辑「取面积最小」选中了 (55,16) 那个不可点的，点完 region-bar 始终 false。
        //   真实按钮在主视图，y 明显更靠下 → 先排除顶部 60px 区域，再取面积最小。
        const main = cands.filter((el) => el.getBoundingClientRect().y > 60);
        const pool = main.length ? main : cands;
        const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
        pool.sort((a, b) => area(a) - area(b));
        const r = pool[0].getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), total: cands.length, main: main.length };
    }).catch(() => null);

    let hit = await readHit();
    // 半渲染（文本里有「你看到：」，但 DOM 里主视图那行还没渲染出可点节点）→ 等，别急着点顶部那个假的
    for (let i = 0; i < 5 && (!hit || hit.main === 0); i++) {
        console.log(`  [出航] 主视图还没渲染出「出航」按钮，等 2.5s 重读（第 ${i + 1}/5 次）`);
        await sleep(2500);
        hit = await readHit();
    }
    // 一直半渲染 → reload 让 SPA 重画一次（会话在 localStorage，通常自动回主界面），再不行才放弃
    if (!hit || hit.main === 0) {
        console.log('  [出航] 页面仍只渲染了壳 → reload 重画');
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
        await sleep(4000);
        let t = await getPageText(page);
        if (!t.includes('当前城市') && !/你看到：/.test(t)) {
            console.log('  [出航] reload 后不在主界面，尝试重登');
            await relogin(page);
        }
        await sleep(1500);
        hit = await readHit();
    }
    if (hit) {
        await page.mouse.click(hit.x, hit.y).catch(() => { });
        await sleep(1800);
        const ok = await hasRegionBar(page);
        console.log(`  [出航] 坐标点 (${hit.x},${hit.y})（候选 ${hit.total} 个，主视图 ${hit.main} 个）→ region-bar=${ok}`);
        if (ok) return true;
    } else {
        console.log('  [出航] 页面上找不到「出航」叶子文本');
    }
    if (await clickText(page, '出航', 2000)) { await sleep(1500); return true; }
    return false;
}

async function closeTaskDetail(page) {
    for (let i = 0; i < 3; i++) {
        const t = await getPageText(page);
        if (!taskDetailOpen(t)) return true;
        if (i === 0) console.log('  任务详情弹窗挡着，先关掉再继续...');
        // 「取消」优先：合成事件先试（uni-app 的 tap），不行再按文本精确点
        let ok = await clickLeaf(page, '取消');
        if (!ok) ok = await clickExact(page, '取消', 1500);
        await sleep(1200);
        if (!taskDetailOpen(await getPageText(page))) return true;
        // 没有取消按钮的变体：点空白 + Escape
        await closePopup(page);
        await sleep(800);
    }
    const still = taskDetailOpen(await getPageText(page));
    if (still) console.log('  任务详情弹窗连点 3 轮仍未关掉，继续尝试（可能仍会失败）');
    return !still;
}

async function currentCity(page) {
    const m = (await getPageText(page)).match(/当前城市[：:]\s*([\u4e00-\u9fa5]{2,6})/);
    return m ? m[1] : null;
}

// 页面是否显示「当前城市：X」（冒号全半角都兼容）
function atCity(txt, dest) {
    return new RegExp(`当前城市[：:]\\s*${dest}`).test(txt);
}

// 出航到指定城市（照 farm.js pickConfirm：重开面板3轮，防弹窗吃掉面板点击）
// 出航失败原因：'nomap' = 该号没有该区域地图（游戏弹「暂无地图，查看失败」）
let SAIL_FAIL = '';
function sailFailReason() { return SAIL_FAIL; }

// 城市行坐标点击。★ 不能再用全文匹配：11-15 探针实证 coldwind2 亚特兰蒂斯，
// `getByText('亚特兰蒂斯').first()` 命中的是 <UNI-APP> 根节点（整页 textContent 都含这三个字），
// 点根节点 = 点空白，既不选城也不弹「出航确认」→ 3 轮空转 → 判「到不了城市」。
// 页头那句「前往亚特兰蒂斯岛可交」同样会抢先命中。
// 城市行的确定性特征 = 文本含目标名 **且** 带「海里」，取面积最小的那个（行本身，不是祖先容器）。
async function clickCityRow(page, dest) {
    const p = await page.evaluate((d) => {
        let best = null;
        for (const el of document.querySelectorAll('body *')) {
            const s = (el.textContent || '').trim();
            if (!s.includes(d) || !/海里/.test(s)) continue;
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            // 被滚动区裁到视口外的行点下去会打偏，留给外层滚动逻辑处理
            if (r.y < 0 || r.y > window.innerHeight - 5) continue;
            const area = r.width * r.height;
            if (best && best.area <= area) continue;
            best = { area, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        return best;
    }, dest).catch(() => null);
    if (!p) return false;
    await page.mouse.click(p.x, p.y);
    return true;
}

// 起航判定：航行中/剩余距离/停止自动航行 任一出现即算离港（只认「停止自动航行」会误判，见 fish.js）
async function waitSailing(page, sec) {
    for (let i = 0; i < sec; i++) {
        const t = await getPageText(page);
        if (t.includes('航行中') || t.includes('剩余距离') || t.includes('停止自动航行')) return true;
        await sleep(1000);
    }
    return false;
}

async function sailTo(page, dest) {
    SAIL_FAIL = '';
    await backToMain(page); // 任务页/弹窗残留会让出航面板打不开
    await closeTaskDetail(page); // 任务详情弹窗会盖住海域标签栏（11-06 cw1 实证）
    // 已在目标城市：出航列表不列当前城市，硬选必然失败
    const preSail = await getPageText(page);
    if (!preSail.includes('停止自动航行') && !preSail.includes('剩余距离') && preSail.includes(`当前城市：${dest}`)) {
        console.log(`已在${dest}，无需出航`);
        return true;
    }
    // 不在城内主界面（无「出航」）→ 点码头出口回城（点「城内地图」只弹目的地列表，人不动）
    if (!(await getPageText(page)).includes('出航')) {
        console.log('当前不在城内主界面，尝试回城（点码头出口）...');
        if (!(await backToCity(page))) console.log('回城未成功，继续尝试出航（大概率会失败）');
    }
    // 选海域：已知海域直接点；未知则逐海域轮询搜索城市（含出航确认检测）
    const region = CITY_REGION[dest];
    const regions = region ? [region] : ALL_REGIONS;
    let picked = false;
    for (let round = 1; round <= 3 && !picked; round++) {
        // 白屏时出航面板根本弹不出来（11-15 coldwind2 亚特兰蒂斯 3 轮全空，最后判「到不了城市」）
        await recoverBlank(page, '出航');
        // 重开出航面板
        await page.mouse.click(10, 10);
        await page.keyboard.press('Escape');
        await sleep(500);
        let step = await clickSailBtn(page);
        if (!step) {
            await clickText(page, '城内地图');
            await sleep(2000);
            await clickText(page, '码头');
            await sleep(3000);
            await clickSailBtn(page);
        }
        await sleep(2000);
        // 面板没打开（最常见原因：任务详情弹窗盖着）→ 关弹窗再开一次，
        // 别在面板不存在的情况下硬点海域标签（点了也是空的，还会连累传送兜底）
        if (!(await hasRegionBar(page))) {
            console.log(`第${round}轮：出航面板没打开，关弹窗后重开...`);
            await closeTaskDetail(page);
            await page.mouse.click(10, 10);
            await page.keyboard.press('Escape');
            await sleep(600);
            if (!(await clickSailBtn(page))) {
                await clickText(page, '城内地图');
                await sleep(2000);
                await clickText(page, '码头');
                await sleep(3000);
                await clickSailBtn(page);
            }
            await sleep(2000);
            if (!(await hasRegionBar(page))) console.log(`第${round}轮：出航面板仍打不开`);
        }
        let regionNoMap = false;
        for (const r of regions) {
            // 地区栏横向滚动，最右「新大陆」需横滚才露出来
            // nomap = 该号没这个海域的海图（点标签即弹「暂无地图，查看失败」）
            const rp = await selectRegion(page, r);
            if (rp === 'nomap') {
                console.log(`海域「${r}」无海图（点标签就提示暂无地图）`);
                if (regions.length === 1) { regionNoMap = true; break; }
                continue;   // 多海域轮询时跳过这个区，继续找
            }
            if (!rp) console.log(`海域标签「${r}」没点到`);
            await sleep(1000);
            for (let s = 0; s < 5; s++) {
                // 先按城市行坐标点（唯一能真正弹出「出航确认」的方式，见 clickCityRow 注释），点不到再用全文匹配兜底
                const ok = (await clickCityRow(page, dest))
                    || (round === 1 ? await clickText(page, dest, 2000) : await clickLeaf(page, dest));
                if (ok) {
                    // 高峰期确认框慢半拍，最多8秒轮询（farm.js 实证：单次1.5秒查询会误判）
                    for (let c = 0; c < 8; c++) {
                        await sleep(1000);
                        let t = await getPageText(page);
                        // 「暂无地图」和出航确认框会同时出现（实测），必须先判 nomap
                        if (t.includes('暂无地图')) {
                            console.log(`「暂无地图，查看失败」→ 该号没有${dest}的地图/海图，不再重试也不传送`);
                            SAIL_FAIL = 'nomap';
                            picked = false;
                            break;
                        }
                        if (t.includes('出航确认')) {
                            // 确认框先渲染、toast 后弹的情况：再复检一次
                            await sleep(800);
                            t = await getPageText(page);
                            if (t.includes('暂无地图')) {
                                console.log(`「暂无地图，查看失败」→ 该号没有${dest}的地图/海图，不再重试也不传送`);
                                SAIL_FAIL = 'nomap';
                                picked = false;
                                break;
                            }
                            picked = true;
                            break;
                        }
                    }
                    if (picked) break;
                }
                await page.mouse.wheel(0, 300);
                await sleep(1000);
            }
            if (picked) break;
            if (regions.length > 1) console.log(`${r}没找到${dest}，换下一个海域...`);
        }
        if (regionNoMap) {
            SAIL_FAIL = 'nomap';
            console.log(`「暂无地图，查看失败」→ 该号没有${region}海域的海图，${dest}到不了，不传送`);
            break;
        }
        if (!picked) console.log(`未看到${dest}出航确认框，重开面板重试(${round}/3)...`);
    }
    if (!picked) {
        if (SAIL_FAIL === 'nomap') return false;
        console.log(`未看到${dest}出航确认框，放弃出航（不盲点立即出发干等5分钟）`);
        await page.screenshot({ path: `daily-sail-fail.png` }).catch(() => {});
        return false;
    }
    await sleep(1000);
    await clickText(page, '立即出发');
    if (!(await waitSailing(page, 25))) {
        console.log('点立即出发后未见起航，重点一次再等...');
        await clickText(page, '立即出发');
        if (!(await waitSailing(page, 20))) {
            console.log('起航未确认(航行中/剩余距离都没出现)，放弃出航');
            await page.screenshot({ path: 'daily-sail-fail.png' }).catch(() => {});
            return false;
        }
    }
    await clickExact(page, '自动航行', 5000);
    console.log(`航行去${dest}中...`);
    for (let w = 0; w < 100; w++) {
        await sleep(3000);
        const txt = await getPageText(page);
        if (atCity(txt, dest)) {
            console.log(`到达${dest}`);
            return true;
        }
        if (txt.includes('遭遇海盗')) {
            console.log('遭遇海盗，选择避战...');
            await clickExact(page, '避战', 3000);
            await sleep(2000);
            const t2 = await getPageText(page);
            if (!t2.includes('停止自动航行')) {
                if (await clickExact(page, '自动航行', 3000)) console.log('恢复自动航行');
            }
            continue;
        }
        if (!txt.includes('停止自动航行') && await clickExact(page, '自动航行', 1500)) {
            console.log('自动航行(重新)启动');
        }
    }
    console.log(`航行未完成（约5分钟）`);
    return false;
}

// 传送兜底（照 dungeon.js，城市参数化）
async function teleportToDest(page, dest) {
    console.log('传送兜底: 重新登录游戏...');
    try {
        await gotoGame(page);
        await page.waitForTimeout(3000);
        const inputs = await page.$$('input');
        if (inputs.length >= 2) {
            await inputs[0].fill(ACCOUNT);
            await inputs[1].fill(PASSWORD);
            await clickLogin(page);
            await sleep(3000);
        }
        await closePopup(page);
        await sleep(1000);
        await clickText(page, '进入游戏');
        await sleep(3000);
        let ok = await clickText(page, '传送', 2000);
        if (!ok) {
            await clickText(page, '城内地图');
            await sleep(2000);
            await clickText(page, '码头');
            await sleep(3000);
            ok = await clickText(page, '传送');
        }
        if (!ok) {
            console.log('传送兜底: 找不到传送入口');
            return false;
        }
        await sleep(2000);
        // 海域选择：已知直接点；未知逐海域轮询（城市可点中即跳出）
        const region = CITY_REGION[dest];
        const regions = region ? [region] : ALL_REGIONS;
        let picked = false;
        for (const r of regions) {
            // 地区栏横向滚动，最右「新大陆」需横滚才露出来
            const rp = await selectRegion(page, r);
            if (rp === 'nomap') {
                console.log(`传送面板: 海域「${r}」无海图，跳过`);
                if (regions.length === 1) return false;   // 目标区都没图，传送也没用
                continue;
            }
            if (!rp) console.log(`海域标签「${r}」没点到`);
            await sleep(1000);
            for (let s = 0; s < 5; s++) {
                if (await clickText(page, dest, 2000)) {
                    picked = true;
                    break;
                }
                await page.mouse.wheel(0, 300);
                await sleep(1000);
            }
            if (picked) break;
        }
        if (!picked) console.log('传送兜底: 城市列表里没找到目标');
        await sleep(3000);
        let txt = await getPageText(page);
        if (!atCity(txt, dest)) {
            await clickText(page, '确定');
            await sleep(2000);
            await clickText(page, '确认');
            await sleep(2000);
            txt = await getPageText(page);
        }
        if (atCity(txt, dest)) {
            console.log(`传送兜底: 已到达${dest}`);
            return true;
        }
        console.log('传送兜底: 未检测到到达');
        return false;
    } catch (e) {
        console.log('传送兜底错误:', e.message);
        return false;
    }
}

// ---------- 每日任务专用 ----------

// 打开任务页并确保每日任务已展开（提交后该区会自动折叠，每次都重新检测）
// 任务页标志：有「活动任务/跑商任务」分节；展开验证：出现任务行（每日·X）
// 展开方式：真实坐标点击「每日任务 (0/10)▼」标题行（点标题或▼箭头均可，合成事件无效）
async function openDailyList(page) {
    for (let i = 0; i < 6; i++) {
        const txt = await getPageText(page);
        if (/每日[·・][\u4e00-\u9fa5]/.test(txt)) return txt; // 已展开
        const onTaskPage = txt.includes('活动任务') || txt.includes('跑商任务');
        if (!onTaskPage) {
            // 白屏变体（2026-11-16 coldwind2）：任务页只渲染出「任务」两个字，没有「活动任务/跑商任务」
            // 分节。旧代码在这里继续点 6 次「任务」，纯空转 46 秒后放弃 → 交给外层 reload 重试更快。
            const bare = txt.replace(/Please enable JavaScript to continue\./g, '').replace(/\s+/g, '');
            if (bare.includes('任务') && bare.length < 40) {
                console.log(`[每日任务] 任务页只剩标题没渲染（${bare}）→ 交回外层 reload 重试`);
                return txt;
            }
            if (!(await clickExact(page, '任务', 2000))) await clickLeaf(page, '任务');
            await sleep(2000);
            continue;
        }
        // 在任务页：定位「每日任务 (x/y)」标题行，真实鼠标点其中心展开
        const box = await page.evaluate(() => {
            const els = [...document.querySelectorAll('body *')].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 &&
                    /每日任务\s*[（(]\d+\/\d+[）)]/.test(el.textContent || '');
            });
            if (!els.length) return null;
            els.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
            const r = els[0].getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        if (box) {
            await page.mouse.click(box.x, box.y).catch(() => {});
        } else {
            await page.getByText('每日任务', { exact: false }).first().click({ force: true, timeout: 2000 }).catch(() => {});
        }
        await sleep(1800);
    }
    console.log('每日任务折叠区展开失败，页面:', (await getPageText(page)).substring(0, 120).replace(/\s+/g, ' '));
    return await getPageText(page);
}

// 点开某条每日任务的详情（按行号），解析进度段；返回 {rowNo,name,city,area,x,n,full} 或 null
async function readTaskDetail(page, rowNo, taskName) {
    for (let i = 0; i < 5; i++) {
        await clickRow(page, rowNo, taskName);
        await sleep(2000);
        if ((await getPageText(page)).includes('任务进度')) break;
        // 兜底：行号定位失败（如行10）时用真实点击名字文本
        await page.getByText(taskName, { exact: false }).first().click({ force: true, timeout: 2000 }).catch(() => {});
        await sleep(2000);
        if ((await getPageText(page)).includes('任务进度')) break;
        await clickLeaf(page, taskName);
        await sleep(2000);
    }
    await sleep(1200);
    const txt = await getPageText(page);
    const i = txt.indexOf('任务进度');
    const j = txt.indexOf('任务奖励', i);
    if (i < 0) {
        console.log(`[${taskName}] 详情里没有任务进度段`);
        await clickExact(page, '取消', 1500);
        return null;
    }
    const seg = txt.substring(i, j > i ? j : i + 200);
    // 「威尼斯·矿山」在详情里可能被渲染成「威尼斯 · 矿山」（点号两侧带空格/换行，textContent 原样带出）
    // —— 10-26 实测：盐矿详情写的就是「威尼斯 · 矿山」，原正则不容忍空格 → 整条被判「无地点」跳过。
    // 点号还可能是 ·(B7) ・(30FB) •(2022) ∙(2219)，统一吃进来。
    const LOC_RE = /([\u4e00-\u9fa5]{2,5})\s*[·・•∙]\s*([★☆]?[\u4e00-\u9fa5]{2,8})/; // 区域可能带★前缀（如★码头=特殊场景）
    let loc = seg.match(LOC_RE);
    const cnt = seg.match(/(\d+)\s*\/\s*(\d+)/);
    // 任务类型与目标：从「任务介绍」段解析（独立短句、不带地点，如“击杀山匪8只”“收集5份盐矿”）。
    // 不能用进度段解析——进度文本无空格（击杀山匪长安·望马坡0/8），数字锚定会把地名当怪名。
    let type = null, target = null;
    const ii = txt.indexOf('任务介绍');
    const intro = ii >= 0 ? txt.substring(ii, txt.indexOf('任务要求', ii) > 0 ? txt.indexOf('任务要求', ii) : ii + 120) : '';
    // 兜底：部分任务的地点只写在「任务介绍」（如「前往威尼斯·湿地附近探索，收集3个龟壳」）
    if (!loc) {
        const il = intro.match(LOC_RE);
        if (il) {
            loc = il;
            console.log(`[${taskName}] 进度段无地点，从任务介绍取: ${il[0]}`);
        }
    }
    const ik = intro.match(/击杀(?:\d+\s*[只个头匹]?\s*)?([\u4e00-\u9fa5]{2,6})/);
    const im = intro.match(/收集(?:\d+\s*[个份只张枚]?\s*)?([\u4e00-\u9fa5]{2,6})/);
    if (ik) { type = 'kill'; target = ik[1]; }
    else if (im) { type = 'mat'; target = im[1]; }
    else {
        // 兜底：介绍段解析失败 → 用任务行短名当目标（行名本身就是怪名/物品名）
        type = txt.includes('击杀') ? 'kill' : 'mat';
        target = taskName;
        console.log(`[${taskName}] 介绍段解析失败，兜底目标=${target} 类型=${type}`);
    }
    // 条件满足时详情按钮变为「提交」，以此判断完成（列表行进度不可信！
    // 实测寻路蜂列表显示「/」或「0/5」，详情却是 218/2 条件满足可直接提交）
    const satisfiable = txt.includes('条件满足');
    // 已提交的任务详情仍显示 5/5（条件满足）但提交按钮已消失（探针截图实证：
    // 列表右列变「已完成」）；用按钮元素存在性区分 已提交/可提交
    const hasSubmitBtn = await page.evaluate(() =>
        [...document.querySelectorAll('body *')].some(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && s === '提交' && r.width > 0 && r.height > 0;
        })
    );
    await clickExact(page, '取消', 1500);
    await sleep(500);
    if (!loc && !cnt && !satisfiable) {
        console.log(`[${taskName}] 进度段解析失败:`, seg.substring(0, 80).replace(/\s+/g, ' '));
        return null;
    }
    // loc 可能缺失（收集类进度段无「城市·野区」）：满条件也能提交，未满则无法导路只能跳过
    const x = cnt ? parseInt(cnt[1], 10) : 0;
    const n = cnt ? parseInt(cnt[2], 10) : Infinity;
    // 进度文本无空格（如“击杀山匪长安·望马坡0/8”），城市名会带上任务目标前缀，剥掉：
    // 1) 城市段完整包含目标名 → 取目标名之后；2) 前缀被截断（如“魔士兵雅典”）→ 剥掉与目标后缀重合的开头
    let city = loc ? loc[1] : null;
    if (city && target) {
        if (city.includes(target)) {
            city = city.substring(city.indexOf(target) + target.length);
        } else {
            for (let l = Math.min(target.length - 1, city.length - 1); l >= 1; l--) {
                if (city.startsWith(target.substring(target.length - l))) {
                    city = city.substring(l);
                    break;
                }
            }
        }
    }
    if (city) city = city.replace(/^(击杀|收集|讨伐|消灭|杀|前往|去|到)/, '');
    if (city && city.length < 2) city = null;
    // 城市名归一：解析串不在 CITY_REGION（如「前往威尼斯」）→ 找出其中包含的已知城市名
    if (city && !CITY_REGION[city]) {
        const hit = Object.keys(CITY_REGION).find(c => city.includes(c));
        if (hit) {
            console.log(`[${taskName}] 城市名「${city}」→ 归一为「${hit}」`);
            city = hit;
        }
    }
    const full = x >= n || satisfiable;
    return {
        rowNo, name: taskName,
        type, target,
        city,
        area: city ? loc[2].replace(/[★☆]/g, '').replace(/(附近探索|附近|一带|周边|探索|区域).*$/, '') : null,
        x, n,
        full,
        submitted: full && !hasSubmitBtn,
    };
}

// 按行号点任务行（同名任务可有多个实例！行号是唯一标识；真实坐标点击）
async function clickRow(page, rowNo, name) {
    const pos = await page.evaluate(({ no, nm }) => {
        const leaves = [...document.querySelectorAll('body *')].filter(el => {
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0;
        });
        const numLeaf = leaves.find(el => (el.textContent || '').trim() === `${no}.`);
        if (!numLeaf) return null;
        // 在行容器内找名字叶子（点它最稳）
        let p = numLeaf.parentElement, el = null;
        for (let i = 0; i < 5 && p && !el; i++) {
            el = [...p.querySelectorAll('*')].find(c => {
                const r = c.getBoundingClientRect();
                return c.children.length === 0 && r.width > 0 && r.height > 0 &&
                    (c.textContent || '').includes(`每日·${nm}`);
            }) || null;
            if (!el) p = p.parentElement;
        }
        const target = el || numLeaf;
        target.scrollIntoViewIfNeeded ? target.scrollIntoViewIfNeeded() : null;
        const r = target.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, { no: rowNo, nm: name });
    if (!pos) return false;
    await page.mouse.click(pos.x, pos.y).catch(() => {});
    return true;
}

// 从列表文本按行解析全部每日任务（行号唯一标识；同名可多实例）
// 行标签采信：已完成→跳过；可提交→直接进提交队列；进行中→开详情解析
// （列表行进度数字不可信——材料类显示bug，但状态标签可靠）
async function parseDailyTasks(page) {
    const txt = await openDailyList(page);
    const segs = txt.split(/(?<![0-9])(?=\d+\.\s*\(每日\))/).filter(s => /\(每日\)/.test(s));
    if (!segs.length) {
        console.log('未解析到每日任务列表，页面:', txt.substring(0, 150).replace(/\s+/g, ' '));
        return [];
    }
    const tasks = [];
    for (const seg of segs) {
        const m = seg.match(/^(\d+)\.\s*\(每日\)每日[·・]([\u4e00-\u9fa5]{2,8})/);
        if (!m) continue;
        const rowNo = m[1], name = m[2];
        const tag = (seg.match(/已完成|进行中|可提交/) || [])[0];
        if (tag === '已完成') {
            tasks.push({ rowNo, name, type: null, target: null, city: null, area: null, x: 0, n: Infinity, full: true, submitted: true });
            continue;
        }
        if (tag === '可提交') {
            tasks.push({ rowNo, name, type: null, target: null, city: null, area: null, x: 0, n: Infinity, full: true, submitted: false });
            continue;
        }
        const t = await readTaskDetail(page, rowNo, name);
        if (t) tasks.push(t);
    }
    return tasks;
}

// 野区“你看到”区块（到 当前城市 或 【聊天】 为止）
function wildSeg(txt) {
    const i = txt.indexOf('你看到：');
    if (i < 0) return '';
    let j = txt.indexOf('当前城市', i);
    const k = txt.indexOf('【聊天】', i);
    if (k > i && (j < 0 || k < j)) j = k;
    return txt.substring(i, j > i ? j : txt.length);
}

// 点击“你看到”之后的怪物链接（叶子全等匹配）
async function clickMonster(page, name) {
    return await page.evaluate((t) => {
        const leaves = [...document.querySelectorAll('body *')].filter(el => {
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0;
        });
        const seenIdx = leaves.findIndex(el => (el.textContent || '').includes('你看到'));
        const from = seenIdx >= 0 ? seenIdx + 1 : 0;
        const all = leaves.slice(from).filter(el => (el.textContent || '').trim() === t);
        if (!all.length) return false;
        const el = all.find(e => e.tagName === 'A') || all[0];
        const opts = { bubbles: true, cancelable: true, view: window };
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, name);
}

// 列出野区“你看到”区块的怪名（导路后可能不止一种怪；页面文本无空格，
// 必须截断在 当前城市/城内地图/聊天 之前，否则会把 UI 链接当怪点——点城内地图会直接跳页！）
async function listMonsters(page) {
    return await page.evaluate(() => {
        const leaves = [...document.querySelectorAll('body *')].filter(el => {
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0;
        });
        const seen = leaves.findIndex(el => (el.textContent || '').includes('你看到'));
        if (seen < 0) return [];
        const UI_WORDS = ['当前城市', '城内地图', '聊天', '地面掉落', '附近玩家'];
        const out = [];
        for (let i = seen + 1; i < leaves.length; i++) {
            const s = (leaves[i].textContent || '').trim();
            if (UI_WORDS.some(w => s.includes(w))) break;
            if (/^[\u4e00-\u9fa5]{2,6}$/.test(s) && !out.includes(s)) out.push(s);
        }
        return out;
    });
}

// 查看怪物掉落预览：点怪 → 查看 → 读“掉落预览”段 → 关闭
async function monsterDrops(page, name) {
    if (!(await clickMonster(page, name))) return null;
    await sleep(800);
    if (!(await clickExact(page, '查看', 2000))) {
        await closePopup(page);
        return null;
    }
    await sleep(800);
    const txt = await getPageText(page);
    const i = txt.indexOf('掉落预览');
    const drops = i >= 0 ? txt.substring(i + 4, i + 100) : '';
    // 查看信息页没有按钮，点空白区域关闭 → 回到怪物操作弹窗
    await page.mouse.click(15, 400).catch(() => {});
    await sleep(800);
    // 怪物操作弹窗（攻击/自动攻击/查看/撤退）→ 点撤退收尾
    if (!(await clickExact(page, '撤退', 2000))) {
        await closePopup(page);
    }
    await sleep(600);
    if ((await getPageText(page)).includes('掉落预览')) await closePopup(page);
    return drops;
}

// 与指定怪打一场：点怪 → 攻击到结算 → 关闭；返回结算文本（含掉落信息）或 null
// 血池为 0（用户 2026-11-15）：野区点怪后面板「体力：x/y -0 血池：0」，点攻击不掉血，
// 旧代码白点 12 刀后返回 null → 外层以为任务没怪。处理：撤退 → 首页「包裹」→「药水」→
// 体力宝（优先小体力宝）→ 关包裹 → 重新点怪接着打。
let BLOOD_DEAD = false;   // 药已用光/补药失败后不再反复开包裹

async function fightMonster(page, name) {
    if (!(await clickMonster(page, name))) return null;
    await sleep(500);
    let resultTxt = '';
    let heals = 0;
    let healAt = 0;   // 上次补药成功的时刻：补完点回怪的第一帧常是上一场的残影面板（血池仍显示 0），先等
    for (let a = 0; a < 12; a++) {
        const txt = await getPageText(page);
        if (txt.includes('关闭')) {
            // 结算弹窗：截取弹窗文本
            const i = txt.indexOf('你战胜了');
            const j = txt.lastIndexOf('关闭');
            resultTxt = i >= 0 ? txt.substring(Math.max(0, i - 20), j > i ? j + 10 : i + 200) : '';
            await page.locator('text=关闭').first().click({ force: true, timeout: 1000 }).catch(() => {});
            await sleep(500);
            return resultTxt || `战斗:${name}`;
        }
        if (txt.includes('攻击')) {
            // 血池 0 立刻补药，不许先试几刀（2026-11-15 用户纠正）：有些怪攻击力很高，
            // 等打满 3 刀人已经被砍死、副本直接判失败。血池 0 = 这一刀就不该出。
            // 只补 1 个：体力宝是「覆盖」不是「叠加」，补第二个不会让血池变多。
            if (drain.readBlood(txt) === 0) {
                // 补药后 1.8 秒内读到 0 先不当真：点回这只怪的第一帧多半还是上一场的面板残影。
                // 直接按「补过仍为 0」判死，会把刚补好的药白扔掉（攻城 11-28 就是这么整波空的）。
                if (healAt && Date.now() - healAt < 1800) { await sleep(300); continue; }
                if (!BLOOD_DEAD && heals < 1) {
                    const h = await drain.healBlood(page, { tag: `补血池·${name}`, inDungeon: false, log: console.log });
                    if (h.ok) {
                        heals++;
                        healAt = Date.now();
                        if (!(await clickMonster(page, name))) { console.log(`  [血池] ${name}: 补药后点不回这只怪`); break; }
                        await sleep(500);
                        continue;
                    }
                    // ★ 11-20 / 11-28 用户两次强调：补血失败也要先打怪，不许放弃。
                    //   补不上（没药 / 包裹页签读不到）→ 不再开包裹，按「没有体力宝」硬打到底。
                    BLOOD_DEAD = true;
                    console.log(`::warning::${name} 血池 0 且补不上药（${h.reason}）→ 按「没有体力宝」硬打这只`);
                } else if (!BLOOD_DEAD) {
                    BLOOD_DEAD = true;
                    console.log(`  [血池] ${name}: 补过 1 个仍为 0 → 按「没有体力宝」硬打这只`);
                }
                // 落到下面继续点「攻击」：硬打到底，不撤退、不换怪
            }
            await page.locator('text=攻击').first().click({ force: true, timeout: 500 }).catch(() => {});
            await sleep(300);
            continue;
        }
        await sleep(300);
    }
    await page.locator('text=关闭').first().click({ force: true, timeout: 500 }).catch(() => {});
    return null;
}

// 按任务类型选怪打一场：
// 杀怪任务 → 打与任务目标同名的怪（如 每日·地藏士兵 打 地藏士兵）
// 材料任务 → 逐怪点「查看」读掉落预览，只打掉目标材料的怪（如 铁矿石 打偷矿者、不打白虎王）
// 都不合适返回 null（外层负责刷新/走相邻房间）
async function pickAndFight(page, task) {
    const monsters = await listMonsters(page);
    if (!monsters.length) return null;
    if (task.type === 'kill' && task.target) {
        const hit = monsters.find(m => m === task.target || m.includes(task.target) || task.target.includes(m));
        if (!hit) return null;
        return await fightMonster(page, hit);
    }
    for (const m of monsters) {
        let drops = await monsterDrops(page, m);
        if (drops !== null && !drops.trim()) {
            // 点到了「查看」却没读出「掉落预览」段 = 页面还没渲染完，不等于这只怪不掉东西。
            // 10-30 boss1 铁矿石实证：同一只偷矿者连读两次结论相反（先「掉落含铁矿石」开打，
            // 第二次读失败就判「不掉」跳过），整层直接放弃 → 读空就再读一次再下结论。
            console.log(`  [选怪] ${m} 掉落预览没读出来，再读一次`);
            drops = await monsterDrops(page, m);
        }
        if (drops && drops.includes(task.target)) {
            console.log(`  [选怪] ${m} 掉落含「${task.target}」，开打`);
            return await fightMonster(page, m);
        }
        console.log(`  [选怪] ${m} 不掉「${task.target}」，跳过`);
    }
    return null;
}

// ── 用户告知的固定走法（MANUAL_HINTS.walk）────────────────────────────
// 读页面方位出口「北：矿山」→ [{dir, place, text, x, y}]
async function readDirExits(page) {
    return await page.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll('body *')) {
            if (el.children.length) continue;
            const s = (el.textContent || '').trim();
            const m = s.match(/^([东西南北])[：:]\s*(.{2,10})$/);
            if (!m) continue;
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            out.push({ dir: m[1], place: m[2].trim(), text: s, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
        }
        return out;
    }).catch(() => []);
}

// 只按 hint.walk.dir 一个方向走，直到看见 hint.monster。
// 不做任何出口筛选或分支判断 —— 路径是用户告知的，不是脚本推的。
async function walkByHint(page, hint, taskName) {
    const dir = hint.walk.dir;
    const maxSteps = hint.walk.maxSteps || 14;
    for (let s = 1; s <= maxSteps; s++) {
        const txt = await getPageText(page);
        const ms = txt.includes('你看到') ? await listMonsters(page) : [];
        if (ms.some(m => m.includes(hint.monster))) {
            console.log(`[${taskName}] 第${s}步见到${hint.monster}（${ms.join('/')}）`);
            return true;
        }
        const e = (await readDirExits(page)).find(x => x.dir === dir);
        if (!e) { console.log(`[${taskName}] 第${s}步没有「${dir}」出口，停`); break; }
        const okLeaf = await clickLeaf(page, e.text);
        await sleep(2500);
        let after = await getPageText(page);
        if (after === txt) {   // 合成事件点不动 → 补真实坐标点击（空层那一格就是这样）
            await page.mouse.click(e.x, e.y).catch(() => {});
            await sleep(2500);
            after = await getPageText(page);
        }
        if (after === txt) { console.log(`[${taskName}] 第${s}步「${e.text}」走不动，停`); break; }
        console.log(`[${taskName}] 第${s}步 → ${e.text}（${okLeaf ? '合成' : '坐标'}点击）`);
    }
    const t = await getPageText(page);
    if (!t.includes('你看到')) return false;
    return (await listMonsters(page)).some(m => m.includes(hint.monster));
}

// 走图 → 杀到满 → 提交。返回 'done' | 'full-但未提交成功' | 'fail'
async function runTaskByWalk(page, task, hint) {
    const name = task.name;
    console.log(`[${name}] 按你告知的走法执行：${hint.city} 一路「${hint.walk.dir}」找 ${hint.monster}`);
    await backToMain(page);
    if ((await currentCity(page)) !== hint.city) {
        if (!(await sailTo(page, hint.city))) { console.log(`[${name}] 到不了${hint.city}，跳过`); return 'fail'; }
    }
    if (!(await getPageText(page)).includes('你看到')) await backToMain(page);
    if (!(await walkByHint(page, hint, name))) {
        await page.screenshot({ path: `daily-walk-${name}.png` }).catch(() => {});
        return 'fail';
    }
    const cap = task.n === Infinity ? 24 : task.n * 8 + 8;
    let kills = 0;
    while (kills < cap) {
        // 用户告知的 walk 里已经指明了是哪只怪掉这个材料（hint.monster），直接按怪名打。
        // 不再读掉落预览验证 —— 10-30 boss1 铁矿石实证：同一只偷矿者第一次读「掉落含铁矿石」
        // 开打，第二次读失败就判「不掉」跳过，整层直接放弃（走图击杀 1 只、进度停在 0/3）。
        let r = await pickAndFight(page, { type: 'kill', target: hint.monster, name });
        if (!r) {
            // ★ 2026-12-18 cw2 实证：12 层杀到第 7 只后单次读成「这层没有偷矿者」就收工，停在 2/3 差 1 块；
            //   野区怪常驻可无限打（用户 10-26），刚关结算弹窗那一瞬怪列表还没渲染完 → 单次读空不能当没怪。
            //   等 2 秒再读，连续 3 次都没有才算真没有（含战斗本身返回 null 的情况）。
            for (let w = 1; w <= 3 && !r; w++) {
                await sleep(2000);
                r = await pickAndFight(page, { type: 'kill', target: hint.monster, name });
                if (r) console.log(`[${name}] 等 ${w * 2}s 后重新读到${hint.monster}`);
            }
            if (!r) { console.log(`[${name}] 连续等 3 次仍没有${hint.monster}，停`); break; }
        }
        kills++;
        if (kills % 4 === 0) {
            const lt = await openDailyList(page);
            const tag = (lt.match(new RegExp(`\\d+\\.\\s*[\\s\\S]{0,40}?${name}[\\s\\S]{0,60}?(已完成|可提交|进行中)`)) || [])[1];
            await backToMain(page);
            if (tag === '可提交' || tag === '已完成') { console.log(`[${name}] 列表已「${tag}」（${kills}杀）`); break; }
        }
    }
    console.log(`[${name}] 走图击杀 ${kills} 只`);
    await backToMain(page);
    await openDailyList(page);
    const fresh = await parseDailyTasks(page);
    const f = fresh.find(t => t.name === name);
    if (!f || (!f.full && !f.submitted)) { console.log(`[${name}] 走完仍未满，留到下轮`); return 'fail'; }
    if (f.submitted) { console.log(`[${name}] 已提交`); return 'done'; }
    const ok = await tryClaim(page, f);
    console.log(`[${name}] 提交${ok ? '成功' : '失败'}`);
    return ok ? 'done' : 'full-但未提交成功';
}

// 详情打不开 / 详情里刷不出「提交」按钮 时的统一恢复动作：关详情 → 回主界面 → 回城 → 重开任务列表。
// 根因（2026-11-18 cw1 实证）：人在野区时这两个面板状态都不对——任务详情点不开、
// 已满进度的任务也刷不出「提交」；脚本在野区里重试多少次都没用，回城后一次就过。
async function recoverByReturnToCity(page) {
    await clickExact(page, '取消', 1500).catch(() => { });
    await backToMain(page);
    const ok = await backToCity(page);
    console.log(`回城刷新: ${ok ? '已回城（页面出现「出航」）' : '未确认回到城内'}`);
    await sleep(1500);
    await openDailyList(page);
    return ok;
}

// 执行一条任务：导路 → 杀怪直到进度满（每杀1只查一次详情），带3倍保险上限
// 返回: 'done' | 'cap' | 'fail'
async function runTask(page, task) {
    // 你告知过固定走法的任务（铁矿石）：直接走图，不点寻路（游戏没给这条配目标地图，点了也弹提示白等）
    if (task.hint && task.hint.walk) return await runTaskByWalk(page, task, task.hint);
    const where = task.city ? `${task.city}·${task.area}` : '（无地点）';
    console.log(`[${task.name}] ${where} ${task.x}/${task.n}，点寻路...`);
    // 点任务行开详情（按行号，重试3次），确认出现「任务进度」再点寻路
    let opened = false;
    for (let r = 0; r < 5 && !opened; r++) {
        await clickRow(page, task.rowNo, task.name);
        await sleep(2000);
        opened = (await getPageText(page)).includes('任务进度');
    }
    if (!opened) {
        // ★ 2026-11-18 cw1 实证：人在野区（威尼斯·矿山、威尼斯·沙滩）时任务详情面板点不开，
        //   旧逻辑在这里直接判 fail 跳过 → 海贼 0/8、病鸡第二档 0/3 白丢一天。
        //   野区不是「做不了」，是「详情页打不开」：回城刷新后同一条任务一次就过。
        console.log(`[${task.name}] 点不开任务详情（多为人在野区）→ 回城刷新后重试`);
        await recoverByReturnToCity(page);
        for (let r = 0; r < 5 && !opened; r++) {
            await clickRow(page, task.rowNo, task.name);
            await sleep(2000);
            opened = (await getPageText(page)).includes('任务进度');
        }
        if (!opened) {
            console.log(`[${task.name}] 回城重试后仍点不开任务详情`);
            return 'fail';
        }
        console.log(`[${task.name}] 回城后详情已打开，继续寻路`);
    }
    // 寻路按钮在野区也能点（10-26 用户指出 + 真机复验：野区点寻路能正常弹提示/导航），
    // 所以「找不到寻路按钮」不是位置问题，而是详情页状态/坐标点击打偏 → 先合成事件再点，最后才回城兜底
    // 点寻路之前先记页面文本：clickExact 可能命中 display:none 的模板节点，报成功但没点中
    const beforeXunlu = await getPageText(page);
    if (!(await clickExact(page, '寻路', 3000))) {
        // 满进度的详情页只有「提交」没有「寻路」→ 以前在这白试四轮（坐标点击/合成事件/重开详情/回城），
        // 每条浪费 30-60 秒（10-27 实证 boss2 偷盐贼·铁皮人、boss4 流浪犬·鸦片贩子各 2 条）。
        // 先查列表行标签：已经可提交就直接提交，已经完成就直接算完成。
        const tag0 = await listRowTag(page, task.rowNo, task.name).catch(() => null);
        if (tag0 === '已完成') return 'done';
        if (tag0 === '可提交') {
            // 列表标「可提交」不等于详情真有提交按钮。11-17 大号山匪实证：
            // 列表写「可提交」、进度 0/8，进去后「寻路」和「提交」两个按钮都不存在，
            // 旧逻辑在这里直接判 full-但未提交成功，导致每日任务 9/10 白丢一条。
            // 只有确实存在「提交」按钮才按可提交处理；否则说明标签不可信，继续往下走完整寻路重试。
            const pos0 = await submitBtnPos(page);
            if (pos0) {
                console.log(`[${task.name}] 详情里没有寻路按钮，有提交按钮且列表状态「可提交」→ 直接提交`);
                const ok0 = await tryClaim(page, task);
                return ok0 ? 'done' : 'full-但未提交成功';
            }
            console.log(`[${task.name}] 列表标「可提交」但详情既无寻路也无提交按钮 → 标签不可信，继续尝试寻路`);
        }
        console.log(`[${task.name}] 坐标点击没点到寻路（列表状态「${tag0 || '?'}」），改用合成事件重试...`);
        let clicked = await clickLeaf(page, '寻路');
        if (!clicked) {
            await page.screenshot({ path: `daily-xunlu-${task.name}.png` }).catch(() => {});
            await clickExact(page, '取消', 1500);
            await backToMain(page);
            await openDailyList(page);
            for (let r = 0; r < 5; r++) {
                await clickRow(page, task.rowNo, task.name);
                await sleep(2000);
                if ((await getPageText(page)).includes('任务进度')) break;
            }
            clicked = (await clickExact(page, '寻路', 3000)) || (await clickLeaf(page, '寻路'));
            // 最后兜底：回城（出航/传送只在城内，回到城内页面最干净）
            if (!clicked) {
                console.log(`[${task.name}] 重开详情仍点不到寻路，回城再试一次`);
                await clickExact(page, '取消', 1500);
                await backToMain(page);
                await backToCity(page);
                await openDailyList(page);
                for (let r = 0; r < 5; r++) {
                    await clickRow(page, task.rowNo, task.name);
                    await sleep(2000);
                    if ((await getPageText(page)).includes('任务进度')) break;
                }
                clicked = (await clickExact(page, '寻路', 3000)) || (await clickLeaf(page, '寻路'));
            }
        }
        if (!clicked) {
            console.log(`[${task.name}] 找不到寻路按钮（已试坐标点击/合成事件/重开详情/回城）`);
            // 把详情里实际存在的按钮文案打出来：下次不用再猜按钮叫什么（11-17 山匪这类）
            const btns = await page.evaluate(() => [...document.querySelectorAll('body *')]
                .filter(el => el.children.length === 0 && (el.textContent || '').trim() &&
                    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
                .map(el => (el.textContent || '').trim()).slice(0, 40).join(' | ')).catch(() => '');
            console.log(`[${task.name}] 当前可见文案: ${String(btns).slice(0, 300)}`);
            await page.screenshot({ path: `daily-xunlu-fail-${task.name}.png` }).catch(() => {});
            await clickExact(page, '取消', 1500);
            return 'fail';
        }
        console.log(`[${task.name}] 寻路已触发`);
    }
    // 等自动走到野区：详情弹窗消失且页面有“你看到”
    // 城市不对会弹「只能寻路当前城市,请去再寻路吧」→ 点确定放弃该条（按城市聚合正常不会触发）
    let arrived = false;
    let xunluBefore = beforeXunlu;
    // 有界重试：15 秒没走到野区 → 关详情、重开列表、重新点行再点一次寻路（最多 2 轮，失败才多花 ~40 秒）。
    // 10-31 三例实证（泉州·玄火洞 地火兽、泉州·丹霞山 强悍劫匪、杭州·西湖 水怪）都是「新航行到该城的
    // 第一条任务」第一次点寻路没生效，之后直接判 fail；而同一账号重跑同样的城市同样的野区一次就过
    // （coldwind6 地火兽、coldwind 地魔刺客均如此）→ 重开详情再点一次是最有效的恢复动作。
    for (let attempt = 0; attempt < 2 && !arrived; attempt++) {
        if (attempt > 0) {
            console.log(`[${task.name}] 第一次导路 15 秒未到野区，重开详情再点一次寻路`);
            await clickExact(page, '取消', 1500);
            await backToMain(page);
            await openDailyList(page);
            let reop = false;
            for (let r = 0; r < 5 && !reop; r++) {
                await clickRow(page, task.rowNo, task.name);
                await sleep(2000);
                reop = (await getPageText(page)).includes('任务进度');
            }
            if (!reop) { console.log(`[${task.name}] 重开后点不开详情`); break; }
            xunluBefore = await getPageText(page);
            if (!(await clickExact(page, '寻路', 3000))) await clickLeaf(page, '寻路');
            await sleep(1200);
        }
        let poked = false;
        for (let w = 0; w < 15; w++) {
            await sleep(1000);
            const t = await getPageText(page);
            // 点寻路被游戏拦下（10-31 实证 3 例，全部是新航行到该城的第一个任务）。
            // 旧判据只认「页面一字未变」，可实际是弹了提示（页面变了）→ 补点永远不触发，白等 15 秒报
            // 「导路后未到达野区」。改成：认出拒绝文案就记原文 + 点掉；详情还开着就补一次合成事件点击。
            if (w >= 1 && !poked) {
                const why = t.match(/条件不足|无法自动寻路|无法寻路|不能寻路|请先[^\s，。！？]{1,24}/);
                const stillDetail = t.includes('任务进度');
                if (why || stillDetail) {
                    poked = true;
                    if (why) {
                        console.log(`[${task.name}] 寻路被拒：${why[0]}（页面${t === xunluBefore ? '未' : '已'}变化）`);
                        for (const wd of ['确定', '关闭']) { if (await clickExact(page, wd, 1200)) break; }
                        await sleep(800);
                    } else {
                        console.log(`[${task.name}] 点寻路后详情没关（页面${t === xunluBefore ? '未' : '已'}变化），补一次合成事件点击`);
                    }
                    await clickLeaf(page, '寻路');
                    await sleep(1500);
                    continue;
                }
            }
            if (t.includes('只能寻路当前城市')) {
                console.log(`[${task.name}] 导路被拒（不在${task.city}），点确定跳过`);
                await clickExact(page, '确定', 2000);
                await sleep(800);
                await clickExact(page, '取消', 1500);
                return 'fail';
            }
            // 「当前任务条件没有目标地图，无法自动寻路」= 人不在任务所属的那座城（用户确认 + 任务.txt：
            // 「每日任务每个城市都可以点开，但任务条件可能分散在不同城市」），不是"任务做不了"
            if (t.includes('没有目标地图')) {
                console.log(`[${task.name}] 「没有目标地图」→ 当前城市不是它的任务城市，换城市再寻路`);
                await clickExact(page, '确定', 2000);
                await sleep(800);
                await clickExact(page, '取消', 1500);
                // 不做任何自动走图/自动推断：查不到城市就如实返回 nomap 交给上层换城，全试完就记下来放着，
                // 等用户告知该去哪座城打哪只怪（用户 10-26 定）。
                return 'nomap';
            }
            // 到达野区判据：只看「你看到：」到「当前城市/【聊天】」之间那段（wildSeg，天然屏蔽聊天刷屏）。
            // 城里那段是「你看到：传送出航」，野区那段是「你看到：经验妖灵」之类 → 用「不含出航」区分。
            // 不能用「当前城市」或「【城内地图】」判断：野区页面同样有这两个（farm-m4 实证）。
            const seg = wildSeg(t);
            // 补充判据（2026-10-28 coldwind2「泉州·码头 神秘人」实证）：
            // 有些任务点在**城内落点**（码头），出航到达后人物本身就在那儿，页面仍是城内视图、带「传送/出航」，
            // 靠「seg 不含出航」永远判不到（白等 15 秒）。所以「你看到」段里直接出现任务名 = 已到达。
            const nameInView = !!task.name && seg.includes(task.name);
            if ((seg && !t.includes('任务进度') && !seg.includes('出航')) || nameInView) {
                arrived = true;
                break;
            }
        }
    }
    if (!arrived) {
        // 这条以前既无截图也无页面文本，10-29/10-31 两次复盘都拿不到证据（泉州两例至今说不清是
        // 弹窗挡住还是点空）。失败必须留下现场。
        const dump = (await getPageText(page)).replace(/\s+/g, ' ').slice(0, 300);
        console.log(`[${task.name}] 导路后未到达野区 | 页面文本: ${dump}`);
        await page.screenshot({ path: `daily-notarrive-${task.name}.png` }).catch(() => {});
        return 'fail';
    }
    console.log(`[${task.name}] 已到${task.area}`);

    // 保险上限：杀怪类 3倍+3；材料类掉率约10%（盐矿实测18杀掉2），给8倍+8
    const cap = task.type === 'mat' ? task.n * 8 + 8 : task.n * 3 + 3;
    let kills = 0;
    let hopNo = 0; // 本层找不到目标怪时换相邻房间的次数（怪常驻，不靠刷新）
    let blankRetry = 0; // 白屏自愈次数，防死循环
    while (kills < cap) {
        // 注意：这里**不再**用「页面出现任务已完成」直接收工。
        // toast 会滞留（且上一条任务的成功提示可能还在），是 10-27 boss2 劫匪 0 杀收工、
        // boss4 盐矿 2 杀收工的直接原因。完成与否只认「每杀一只查详情进度」和「列表行标签」。
        const result = await pickAndFight(page, task);
        if (!result) {
            // 白屏时点什么都点不到，换房 8 次纯属空转（11-15 coldwind2 神秘人就这样废掉，快照是加载壳）
            // → 先自愈，恢复后原地重打，不消耗换房次数
            if (blankRetry < 2 && await recoverBlank(page, task.name)) {
                blankRetry++;
                hopNo = 0;
                await sleep(1000);
                continue;
            }
            // 野区的怪是**固定常驻、可无限打**的（用户 10-26 纠正：不是随机刷新、不会消失；
            // 只有副本才是杀一只少一只）→ 站在原地反复点「刷新」没有意义（反而会让页面短暂空白，
            // 被误判成"无怪"）→ 直接换相邻房间找目标怪，同片野区的房间来回轮换，走 8 次还没有就放弃。
            const t = await getPageText(page);
            const all = [...t.matchAll(/([东西南北])：([\u4e00-\u9fa5]{2,8})/g)]
                .map(m => ({ dir: m[1], place: m[2] }));
            const same = all.filter(e => e.place === task.area);
            const cands = same.length ? same : all;
            if (cands.length && hopNo < 8) {
                const e = cands[hopNo % cands.length];
                hopNo++;
                console.log(`[${task.name}] 本层没有目标怪（第${hopNo}次换房），往${e.dir}：${e.place}`);
                if (!(await clickLeaf(page, `${e.dir}：${e.place}`))) {
                    await clickLeaf(page, e.place);
                }
                await sleep(2200);
                continue;
            }
            console.log(`[${task.name}] 换房${hopNo}次仍无目标怪，页面快照:`, t.substring(0, 260).replace(/\s+/g, ' '));
            await page.screenshot({ path: `daily-nowild-${task.name}.png` }).catch(() => {});
            break;
        }
        kills++;
        const dropped = result.includes('已自动拾取');
        console.log(`[${task.name}] 第${kills}杀${dropped ? '（有掉落）' : ''}`);
        // 每杀1只查进度（收集类必须查；击杀类通常此时 toast 已出）
        // 查进度会进任务页，查完必须回野区，否则后续杀怪全空转（第10轮实测教训）
        const t = await openDailyList(page);
        let prog = await readTaskDetail(page, task.rowNo, task.name);
        if (!prog) {
            // 进度读不出来时，用列表行标签兜一层（标签才是权威判据）
            const tagSeg = (t.split(/(?<![0-9])(?=\d+\.\s*\(每日\))/).find(s => s.includes(`每日·${task.name}`) || s.includes(`每日・${task.name}`)) || '');
            const tg = (tagSeg.match(/已完成|可提交|进行中/) || [])[0];
            if (tg === '可提交' || tg === '已完成') prog = { x: task.n, n: task.n, full: true, tag: tg };
        }
        await backToMain(page);
        await sleep(800);
        if (prog) {
            if (prog.full) {
                console.log(`[${task.name}] 进度 ${prog.x}/${prog.n} 满，击杀${kills}只`);
                // 提交结果按列表标签核对（toast 不可信），没交上要如实记进汇总
                const ok = await tryClaim(page, task);
                return ok ? 'done' : `full-但未提交成功(${prog.x}/${prog.n})`;
            }
            task.x = prog.x;
        } else {
            // 查不到进度时只能靠击杀数兜底，**不再看「任务已完成」字样**（toast 会滞留）
            if (kills >= task.n) {
                console.log(`[${task.name}] 详情不可读，击杀${kills}只 ≥ 需求${task.n}，按列表标签核对后提交`);
                const ok = await tryClaim(page, task);
                return ok ? 'done' : 'full-但未提交成功(详情不可读)';
            }
        }
    }
    console.log(`[${task.name}] 达到保险上限${cap}杀仍未完成（掉率过低或解析异常）`);
    return 'cap';
}

// 进度满后提交任务：详情里点「提交」→ toast「提交成功获得：...」
// 提交后每日任务区会自动折叠（下次操作前 openDailyList 会重新展开）
// 详情页「提交」按钮的真实坐标（元素级检测，页面文本里的「可提交」标签会假阳性）
async function submitBtnPos(page) {
    return await page.evaluate(() => {
        for (const el of document.querySelectorAll('body *')) {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            if (el.children.length === 0 && s === '提交' && r.width > 0 && r.height > 0) {
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
        }
        return null;
    }).catch(() => null);
}

// 读列表某行右列状态标签（已完成/可提交/进行中）—— 「提交到底成没成功」的唯一可靠判据
async function listRowTag(page, rowNo, name) {
    const txt = await openDailyList(page);
    const segs = txt.split(/(?<![0-9])(?=\d+\.\s*\(每日\))/).filter(s => /\(每日\)/.test(s));
    let byName = null;
    for (const seg of segs) {
        const m = seg.match(/^(\d+)\.\s*\(每日\)每日[·・]([\u4e00-\u9fa5]{2,8})/);
        if (!m) continue;
        const tag = (seg.match(/已完成|进行中|可提交/) || [null])[0];
        if (m[1] === rowNo && m[2] === name) return tag;
        if (m[2] === name && byName === null) byName = tag;   // 行号可能被滚动池改动，按名字兜底
    }
    return byName;
}

// 提交单个任务。成功判据 = 提交后列表行右列变「已完成」。
// 绝不能靠「提交成功获得：」toast 判断 —— 实测会读到上一个任务残留的 toast：
// 10-26 CI master：地魔卫士 16:28:05 提交成功 → 10 秒后鸦片贩子也「提交成功」，
// 但那个周期（开列表+点行+点提交+确认）最快也要 12 秒以上，且当天列表始终显示「可提交」。
async function tryClaim(page, task) {
    for (let att = 1; att <= 3; att++) {
        // 可能在野区/主页面（杀完怪回野区了），先开任务页再按行号点任务行
        await openDailyList(page);
        if (!(await clickRow(page, task.rowNo, task.name)) && !(await clickLeaf(page, task.name))) {
            console.log(`[${task.name}] 提交时点不开任务行`);
            return false;
        }
        await sleep(1400);
        const pos = await submitBtnPos(page);
        if (!pos) {
            const tag = await listRowTag(page, task.rowNo, task.name);
            console.log(`[${task.name}] 详情里没有提交按钮，列表状态: ${tag}`);
            if (tag === '已完成') return true;
            // ★ 2026-11-18 cw1 实证：人在野区时，列表标「可提交」但详情里刷不出「提交」按钮。
            //   旧逻辑在这里直接返回 false，记成「full-但未提交成功」→ 病鸡那条白丢。
            //   回城刷新后重开详情，按钮就出来了，不需要放弃这条任务。
            if (att === 1) {
                console.log(`[${task.name}] 列表「${tag}」但详情无提交按钮（多为人在野区）→ 回城刷新后重新提交`);
                await recoverByReturnToCity(page);
                continue;
            }
            return tag === '已完成';
        }
        await clickLeaf(page, '提交'); // 实测提交按钮真机点击无响应，只吃合成事件（探针实证）
        await sleep(1200);
        if (await submitBtnPos(page)) {
            // 合成事件没生效 → 真实坐标再点一次
            await page.mouse.click(pos.x, pos.y);
            await sleep(1400);
        }
        // 确认框（「确定」两法都试）
        for (let c = 0; c < 3; c++) {
            const t = await getPageText(page);
            if (!t.includes('确定')) break;
            await clickLeaf(page, '确定');
            await sleep(700);
            await clickExact(page, '确定', 1200);
            await sleep(600);
        }
        // 关详情弹窗（取消只吃合成事件的概率高，两法都试）
        await clickLeaf(page, '取消');
        await clickExact(page, '取消', 1500);
        await clickExact(page, '关闭', 1500);
        await sleep(1200);
        const tag = await listRowTag(page, task.rowNo, task.name);
        if (tag === '已完成') {
            console.log(`[${task.name}] 提交成功（列表已变「已完成」）`);
            return true;
        }
        console.log(`[${task.name}] 提交后列表仍是「${tag}」（第${att}次尝试），重开详情重试...`);
    }
    console.log(`[${task.name}] 提交失败：连续3次列表都没变「已完成」，截图存证`);
    await page.screenshot({ path: `daily-claim-${task.rowNo}.png` }).catch(() => {});
    return false;
}

// ---------- 寻路蜂补给 ----------
// 导路每次消耗寻路蜂×1（[绑]寻路蜂 与 寻路蜂 两种都可用）；不足会直接导路失败。
// 开跑前查包裹-道具，总量<20 就进商城热卖买 50 个（快速购买档）。

// 读包裹-道具页里寻路蜂总数量（两种求和）
async function beeCount(page) {
    if (!(await clickText(page, '包裹', 3000))) {
        console.log('找不到包裹入口');
        return -1;
    }
    await sleep(1500);
    await clickExact(page, '道具', 2000); // 包裹内页签：装备/药水/道具/宝盒/材料...
    await sleep(1500);
    const txt = await getPageText(page);
    let total = 0, m;
    const re = /寻路蜂\s*\(1级\)\s*数量：(\d+)/g;
    while ((m = re.exec(txt)) !== null) total += parseInt(m[1], 10);
    // 退出包裹页
    if (!(await clickExact(page, '返回', 1500))) await closePopup(page);
    await sleep(800);
    return total;
}

// 商城热卖页买 50 个寻路蜂
// 退出商城回主界面（**所有**失败分支都必须调用）
// 2026-10-29 coldwind8 实证：buyBees 在「没找到确认购买按钮」处直接 return false，
// 商城页留在原地 → 随后 beeCount 找不到「包裹」入口 → parseDailyTasks 折叠区打不开
// → 「没有可解析的每日任务」整轮 68 秒退出。前置步骤自己开的页面必须自己关。
async function leaveMall(page) {
    await clickExact(page, '取消', 1200);           // 关商品详情/二次确认，没弹窗时无所谓
    await sleep(500);
    if (!(await clickExact(page, '返回', 1500))) await closePopup(page);
    await sleep(800);
    let t = await getPageText(page);
    if (t.includes('商城') || t.includes('立即购买') || t.includes('确认购买')) {
        await page.keyboard.press('Escape');
        await sleep(600);
        t = await getPageText(page);
    }
    console.log(t.includes('当前城市') || t.includes('你看到')
        ? '已退出商城'
        : '退出商城未确认，页面: ' + t.replace(/\s+/g, ' ').substring(0, 80));
}

async function buyBees(page) {
    console.log('寻路蜂不足20，商城购买50个...');
    if (!(await clickText(page, '商城', 3000))) {
        console.log('找不到商城入口');
        return false;
    }
    await sleep(2000);
    // 热卖网格里点寻路蜂卡片（叶子按文本短者优先，会命中最内层「寻路蜂」）
    if (!(await clickLeaf(page, '寻路蜂'))) {
        console.log('商城热卖里没找到寻路蜂卡片');
        await leaveMall(page);
        return false;
    }
    await sleep(1000);
    if (!(await clickExact(page, '立即购买', 3000))) {
        console.log('没找到立即购买按钮');
        await leaveMall(page);
        return false;
    }
    await sleep(1000);
    // 商品详情弹窗：快速购买档「50个」→「确认购买」
    if (!(await clickExact(page, '50个', 3000))) {
        console.log('快速购买没找到「50个」档位');
        await leaveMall(page);
        return false;
    }
    await sleep(500);
    if (!(await clickExact(page, '确认购买', 3000))) {
        console.log('没找到确认购买按钮');
        await leaveMall(page);
        return false;
    }
    await sleep(500);
    if (!(await clickExact(page, '确认购买', 3000))) {
        console.log('没找到确认购买按钮');
        await leaveMall(page);
        return false;
    }
    await sleep(1200);
    // 成功信号：页面中间短暂弹「购买成功」toast（无确认框）
    const ok = (await getPageText(page)).includes('购买成功');
    console.log(ok ? '购买成功（toast确认）' : '已点确认购买但未见「购买成功」toast，以包裹复核为准');
    // 退出商城回主页（成功路径同样要走，否则后面读包裹/任务页全塌）
    await leaveMall(page);
    await sleep(1000);
    return ok;
}

// 主流程准备步：确保寻路蜂 ≥20；买完复核一遍
async function ensureBee(page) {
    let n = await beeCount(page);
    console.log(`包裹寻路蜂数量: ${n < 0 ? '读取失败' : n}`);
    if (n >= 20) return true;
    if (n >= 0) await buyBees(page);
    const n2 = await beeCount(page);
    console.log(`复核寻路蜂数量: ${n2 < 0 ? '读取失败' : n2}${n2 >= 20 ? '（充足）' : '（仍不足，导路可能失败，人工检查）'}`);
    return n2 >= 20;
}

// 页面是否已在主界面（城内/野外）
async function onMainPage(page) {
    const t = await getPageText(page);
    return t.includes('当前城市') || /你看到：/.test(t);
}

// ---- 页面白屏自愈 ----------------------------------------------------------
// 2026-11-15 coldwind2 实证：同一次运行里「神秘人」换房 8 次全无目标怪（快照是
// `<strong>Please enable JavaScript to continue.</strong>`）、紧接着「火岩结晶」出航面板 3 轮打不开 →
// 传送兜底也「未检测到到达」→ 两项全废。两条症状同一个原因：**SPA 没渲染**，页面只剩加载壳。
// 之前所有兜底（换房 / 重开出航面板 / 点返回）都建立在「页面能用」这个前提上，白屏时全是空转。
// 所以专门加一层：认出白屏 → reload（会话在 localStorage，通常自动回主界面）→ 不回就重登。
let BLANK_TOTAL = 0;   // 总共 reload 过几次（防一个坏页面无线打转）
let BLANK_STREAK = 0;  // 连续救不回来的次数
const BLANK_MAX = Number(process.env.DAILY_BLANK_MAX || 15);

async function isBlankPage(page) {
    // 加载壳 / 极短正文都可能只是瞬时状态（uni-app 路由切换时 body 会短暂只剩壳）。
    // 11-15 补跑实证：一上来就 reload 会把 3 次额度在正常操作里烧光，真白屏时反而没救了。
    // 统一复采一次（间隔 2 秒），两次都是空壳才判白屏。
    const probe = async () => {
        const t = await getPageText(page);
        // ★ 必须先判锚点：`<strong>Please enable JavaScript...</strong>` 在**渲染正常**的页面里也常驻
        // （11-15 探针 dump 实证，主界面文本开头就有它）。先判它会把每个正常页面都当成白屏，
        // 补跑第一版就是这么把 3 次额度在正常操作里烧光的。
        if (t.includes('当前城市') || t.includes('你看到')) return 'ok';
        if (t.includes('Please enable JavaScript')) return 'blank';
        return t.replace(/\s+/g, '').length < 20 ? 'blank' : 'ok';
    };
    if (await probe() === 'ok') return false;
    await sleep(2000);
    return await probe() === 'blank';
}

// reload 后可能掉回登录页，补一遍登录（同 run() 里的流程，抽出来复用）
async function relogin(page) {
    for (let i = 1; i <= 3; i++) {
        const inputs = await page.$$('input');
        if (inputs.length >= 2) {
            await inputs[0].fill(ACCOUNT).catch(() => {});
            await inputs[1].fill(PASSWORD).catch(() => {});
            await clickLogin(page);
            await sleep(3000);
        }
        for (let k = 0; k < 6; k++) {
            await clickText(page, '进入游戏', 2000);
            await sleep(3000);
            const t = await getPageText(page);
            if (t.includes('当前城市') || t.includes('你看到')) {
                console.log('白屏恢复：重新登录成功');
                return true;
            }
        }
    }
    return false;
}

async function recoverBlank(page, where = '') {
    if (BLANK_TOTAL >= BLANK_MAX) return false;
    // 页面正常 = 上一轮白屏已经过去了 → 连续失败计数清零（额度看总量，不看单次）
    if (!(await isBlankPage(page))) { BLANK_STREAK = 0; return false; }
    if (BLANK_STREAK >= 3) return false;   // 连续 3 次救不回来就别再耗时间
    BLANK_TOTAL++;
    console.log(`[白屏恢复] ${where ? where + ' ' : ''}页面未渲染（只剩加载壳），reload 重试（累计 ${BLANK_TOTAL}/${BLANK_MAX}，连续失败 ${BLANK_STREAK}/3）`);
    for (let att = 1; att <= 2; att++) {
        try {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
        } catch (e) {
            console.log(`[白屏恢复] reload 第${att}次失败:`, (e.message || '').split('\n')[0]);
        }
        let backToLogin = false;
        for (let i = 0; i < 12; i++) {
            await sleep(2500);
            const t = await getPageText(page);
            if (t.includes('当前城市') || t.includes('你看到')) {
                console.log('[白屏恢复] 已恢复');
                BLANK_STREAK = 0;
                return true;
            }
            if (!t.includes('Please enable JavaScript') && t.includes('登录')) { backToLogin = true; break; }
        }
        if (backToLogin && await relogin(page)) {
            BLANK_STREAK = 0;
            return true;
        }
    }
    BLANK_STREAK++;
    console.log(`[白屏恢复] 2 次 reload 仍未恢复（连续失败 ${BLANK_STREAK}/3）`);
    return false;
}

// 硬复位到主界面：任何前置步骤（商城/任务页/副本/玩法弹窗）留下的页面都会让后面整条链塌掉。
// 2026-10-29 coldwind8 就是停在商城页里一直往下跑。这里逐轮尝试，失败就如实报错退出，
// 不再「假装没事继续跑」——那样只会产出一堆看不懂的假失败。
async function ensureMainPage(page, maxTry = 4) {
    // 白屏优先于一切：页面没渲染时点「返回」/Escape 都是打在空壳上，点 4 轮也不会好
    if (await recoverBlank(page, '复位')) return true;
    for (let i = 1; i <= maxTry; i++) {
        const t = await getPageText(page);
        if (t.includes('当前城市') || /你看到：/.test(t) || t.includes('你看到')) return true;

        // 人在副本里：先走统一恢复（能扫荡就扫荡、能领奖就领奖，没得领才退本）
        if (t.includes('副本条件') || (t.includes('退出副本') && t.includes('回到起点'))) {
            console.log('复位：人在副本里，先尝试把副本做完...');
            const r = await drain.recoverDungeon(page, { tag: '复位', screenshot: 'daily-dungeon-recover-fail.png' });
            if (!r.exited) console.log('复位：副本未能退出（', r.kind, '）');
            await sleep(2000);
            continue;
        }

        console.log(`复位：不在主界面（第${i}/${maxTry}次），当前页面: ${t.replace(/\s+/g, ' ').substring(0, 100)}`);
        // 商城/商品详情：先取消再返回
        if (t.includes('商城') || t.includes('立即购买') || t.includes('确认购买')) await leaveMall(page);
        else { await clickExact(page, '返回', 1500); await closePopup(page); }
        await page.keyboard.press('Escape');
        await sleep(1200);
    }
    return await onMainPage(page);
}

// 回到「城内主界面」（页面带「出航」「传送」链接的那一页）。
// 坑（2026-10-26 真机实证）：点「城内地图」只会弹出「选择目的地」列表，人不会移动！
//   正确做法是点页面自带的方位出口「南：★码头」；点完页面重新出现「出航」才算回城成功。
// 影响：10-26 CI 里 boss4 去泉州连续 3 次「海域标签东亚没点到」→ 走传送兜底，就是这里只做了半截。
async function backToCity(page, maxTry = 4) {
    for (let i = 0; i < maxTry; i++) {
        let t = await getPageText(page);
        if (t.includes('出航')) return true;
        // 目的地列表弹窗会吃掉坐标点击，先关掉
        if (t.includes('选择目的地')) {
            await page.mouse.click(10, 10);
            await page.keyboard.press('Escape');
            await sleep(800);
        }
        // 优先点带方位的码头出口（页面自带出口，点了真的会移动）
        const p = await page.evaluate(() => {
            const cands = [];
            for (const el of document.querySelectorAll('body *')) {
                if (el.children.length) continue;
                const s = (el.textContent || '').trim();
                const r = el.getBoundingClientRect();
                if (!r.width || !r.height || !s || s.length > 10) continue;
                if (!/码头/.test(s)) continue;
                cands.push({
                    s, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
                    directed: /^[东西南北][：:]/.test(s),
                });
            }
            cands.sort((a, b) => (b.directed ? 1 : 0) - (a.directed ? 1 : 0));
            return cands[0] || null;
        }).catch(() => null);
        if (p) {
            await page.mouse.click(p.x, p.y);
            await sleep(2500);
            t = await getPageText(page);
            if (t.includes('出航')) return true;
        }
        // 兜底：城内地图 → 目的地列表里的★码头（有概率生效，故放最后）
        if (await clickLeaf(page, '城内地图')) {
            await sleep(2000);
            await clickLeaf(page, '★码头');
            await sleep(2200);
            if ((await getPageText(page)).includes('出航')) return true;
        } else {
            await page.keyboard.press('Escape');
            await sleep(900);
        }
    }
    const ok = (await getPageText(page)).includes('出航');
    if (!ok) console.log('回城失败：多次尝试后仍无「出航」入口（后续出航大概率失败）');
    return ok;
}

// 关掉任务页等二级页面回主界面（二级页左上角是 uni-page-head 返回箭头图标，无文本；
// 探针实证：DIV.uni-page-head-hd > I.uni-btn-icon @ (5,7,27x27)。Escape/遮罩无效）
async function backToMain(page) {
    for (let i = 0; i < 5; i++) {
        if (await onMainPage(page)) return true;
        const box = await page.evaluate(() => {
            const el = document.querySelector('.uni-page-head .uni-btn-icon') ||
                       document.querySelector('.uni-page-head-hd');
            if (el) {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
            return null;
        });
        if (box) await page.mouse.click(box.x, box.y).catch(() => {});
        else await page.keyboard.press('Escape');
        await sleep(1200);
    }
    return await onMainPage(page);
}

// 自检：重开任务列表逐行核对状态标签与进度（完成后必须自检，防漏做/漏提交）
async function selfCheck(page) {
    await sleep(3000);   // 提交后列表状态有延迟刷新，先等一会儿再核对
    const txt = await openDailyList(page);
    const segs = txt.split(/(?<![0-9])(?=\d+\.\s*\(每日\))/).filter(s => /\(每日\)/.test(s));
    let done = 0, total = 0;
    const unfinished = [];
    console.log('==== 每日任务自检 ====');
    for (const seg of segs) {
        const m = seg.match(/^(\d+)\.\s*\(每日\)每日[·・]([\u4e00-\u9fa5]{2,8})/);
        if (!m) continue;
        total++;
        const cnt = seg.match(/(\d+\s*\/\s*\d+)/);
        let tag = (seg.match(/已完成|进行中|可提交/) || ['?'])[0];
        // 补救提交：仍显示「可提交」= 汇总阶段没交上（10-26 用户截图实证：master 鸦片贩子跑完仍是
        // 「可提交」9/10，之前误以为是「列表刷新滞后的自检误报」，实际是根本没提交成功）
        if (tag === '可提交') {
            console.log(`  [自检补救] ${m[1]}.${m[2]} 仍显示可提交，补提交一次...`);
            const claimed = await tryClaim(page, { rowNo: Number(m[1]), name: m[2] }).catch(() => false);
            if (claimed) {
                await sleep(2500);
                const t2 = await openDailyList(page);
                const seg2 = t2.split(/(?<![0-9])(?=\d+\.\s*\(每日\))/)
                    .find(s => s.startsWith(`${m[1]}.`) && s.includes(m[2]));
                if (seg2) tag = (seg2.match(/已完成|进行中|可提交/) || ['?'])[0];
            }
        }
        if (tag === '已完成') done++;
        else unfinished.push(`${m[1]}.${m[2]}(${cnt ? cnt[1].replace(/\s/g, '') : '/'} ${tag})`);
        console.log(`  ${m[1]}. ${m[2]} | ${cnt ? cnt[1].replace(/\s/g, '') : '/'} | ${tag}`);
    }
    console.log(`自检结果: ${done}/${total} 已完成${unfinished.length ? '，未完成: ' + unfinished.join('、') : '，全部完成 ✅'}`);
    return { done, total };
}

async function run() {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
        await gotoGame(page);
        await page.waitForTimeout(3000);

        for (let attempt = 0; attempt < 10; attempt++) {
            const inputs = await page.$$('input');
            if (inputs.length < 2) {
                let t = await getPageText(page);
                if (t.includes('进入游戏') || t.includes('你看到') || t.includes('当前城市')) {
                    console.log('无表单但已在游戏流程中（会话有效），跳过登录');
                    break;
                }
                console.log('找不到输入框，刷新页面...');
                await gotoGame(page);
                await page.waitForTimeout(3000);
                continue;
            }
            await inputs[0].fill(ACCOUNT);
            await inputs[1].fill(PASSWORD);
            await clickLogin(page);
            await sleep(3000);
            console.log(`登录尝试${attempt + 1}`);
            const pageText = await getPageText(page);
            if (pageText.includes('进入游戏') || pageText.includes('你看到') || pageText.includes('当前城市')) {
                console.log('登录成功');
                break;
            }
            await sleep(2000);
        }

        for (let i = 0; i < 10; i++) {
            await clickText(page, '进入游戏');
            await sleep(5000);
            const pageText = await getPageText(page);
            if (pageText.includes('你看到') || pageText.includes('当前城市')) {
                console.log('进入游戏成功');
                break;
            }
            await sleep(2000);
        }

        await sleep(5000);
        await page.keyboard.press('Escape');
        await sleep(2000);

        // 0. 寻路蜂补给（导路消耗品，<20 买50个；DRY 模式只查不买）
        const beeN = await beeCount(page);
        if (DRY) {
            console.log(`[DRY] 包裹寻路蜂数量: ${beeN < 0 ? '读取失败' : beeN}`);
        } else if (beeN < 20) {
            await ensureBee(page);
        } else {
            console.log(`寻路蜂充足: ${beeN}`);
        }

        // 0.5 硬复位到主界面：寻路蜂检查/购买可能把页面留在商城，
        // 后面 parseDailyTasks 要在主界面点「任务」入口，页面不对就必然失败（10-29 coldwind8）。
        if (!(await ensureMainPage(page))) {
            console.log('页面无法回到主界面，退出避免假失败');
            await page.screenshot({ path: 'daily-mainpage-fail.png' }).catch(() => {});
            await browser.close();
            return;
        }

        // 1. 解析每日任务
        // ★ 2026-11-16 coldwind2 事故：任务页只渲染出「任务」标题 → 解析为空 → 旧代码直接
        // 「没有可解析的每日任务，退出」，46 秒结束、exit=0、run 显示绿灯，等于整天任务白丢还没人知道。
        // 现在：解析为空 → reload 重试 3 轮；仍为空 → ::error:: + exitCode=1 让 run 变红。
        let tasks = [];
        for (let att = 1; att <= 3; att++) {
            tasks = await parseDailyTasks(page);
            if (tasks.length) break;
            console.log(`::warning::每日任务解析为空（第 ${att}/3 次，任务页可能没渲染）→ reload 重试`);
            await page.screenshot({ path: `daily-parse-empty-${att}.png` }).catch(() => {});
            try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }); } catch (e) { }
            await sleep(4000);
            if (!(await ensureMainPage(page))) { console.log(`[每日任务] 第 ${att} 次 reload 后没回到主界面，再等一轮`); await sleep(2000); }
        }
        if (!tasks.length) {
            console.log('::error::没有可解析的每日任务（任务页连续 3 次未渲染）→ 今天这号的任务没做，标红让 run 失败');
            await page.screenshot({ path: 'daily-parse-fail.png' }).catch(() => {});
            process.exitCode = 1;
            await browser.close();
            return;
        }
        // 关闭任务页回主界面再读当前城市（任务页上没有「当前城市」文本）
        await closePopup(page);
        await sleep(1000);
        const here = await currentCity(page);
        console.log('每日任务解析结果:');
        for (const t of tasks) {
            const prog = t.n === Infinity ? `${t.x}/?` : `${t.x}/${t.n}`;
            const tag = t.submitted ? '✓已提交' : t.full ? '✓可提交' : '□';
            console.log(`  ${tag} ${t.name} | ${t.city ? `${t.city}·${t.area}` : '（无地点）'} | ${prog}`);
        }

        // DRY 只读模式在此收尾：解析、计划、可提交清单都打印，绝不提交/杀怪/出航/购买
        if (DRY) {
            const willSubmit = tasks.filter(t => t.full && !t.submitted).map(t => t.name);
            console.log(`[DRY] 可提交清单: ${willSubmit.join('、') || '（无）'}`);
            console.log('DRY 模式：只解析不执行');
            await browser.close();
            return;
        }

        // 2-4. 提交与执行循环：提交后列表会滚出新任务实例，循环处理直到无新任务（最多3轮）
        // attempted 按 行号+名字 记录已尝试的进行中任务：cap 后不在本轮内反复死磕
        const attempted = new Set();
        const results = [];
        // 无地点任务 逐城试探记录：key = 行号+名字@城市，避免同一座城反复试
        const noCityTried = new Set();
        const unmatchedCities = new Map(); // 任务key -> [试过的城市]
        for (let round = 1; round <= 3; round++) {
            const curTasks = round === 1 ? tasks : await parseDailyTasks(page);
            if (!curTasks.length) break;
            if (round > 1) {
                console.log(`---- 第${round}轮（滚动池新实例）----`);
                for (const t of curTasks) {
                    const prog = t.n === Infinity ? `${t.x}/?` : `${t.x}/${t.n}`;
                    const tag = t.submitted ? '✓已提交' : t.full ? '✓可提交' : '□';
                    console.log(`  ${tag} ${t.rowNo}.${t.name} | ${t.city ? `${t.city}·${t.area}` : '（无地点）'} | ${prog}`);
                }
            }
            // 集中提交「可提交」态
            for (const t of curTasks.filter(t => t.full && !t.submitted)) {
                await openDailyList(page);
                const claimed = await tryClaim(page, t);
                // 前面 runTask 可能把这行判成 fail（如「找不到寻路按钮」），但这里提交成功就应改记为成功，
                // 否则汇总里留个 fail 误导排查
                const key = `${t.rowNo}.${t.name}`;
                const idx = results.findIndex(r => r.startsWith(key + ':'));
                if (claimed) {
                    if (idx >= 0) results[idx] = `${key}: 提交成功（收尾补交）`;
                    else results.push(`${key}: 提交成功（收尾补交）`);
                }
            }
            // 执行「进行中」且未尝试过的
            const pending = curTasks.filter(t => !t.full && !attempted.has(t.rowNo + t.name));
            if (!pending.length) break;
            // 无「城市·野区」信息的任务（铁矿石这类收集类）：详情文本里没有城市，但游戏是靠
            // 「你当前所在城市」决定能不能寻路的（用户：弹「没有目标地图」只说明不在任务所属城市）。
            // 只认用户口头告知过的城市（MANUAL_HINTS），没告知过的就在当前城试一次，仍不通就记下来放着。
            const noCity = pending.filter(t => !t.city);
            const hereNow = round === 1 ? here : await currentCity(page);
            const noCityCity = new Map(); // 任务key -> 用户告知的城市
            for (const t of noCity) {
                const prog = t.n === Infinity ? `${t.x}/?` : `${t.x}/${t.n}`;
                const hit = locateTask(t);
                if (hit) {
                    noCityCity.set(t.rowNo + t.name, hit.city);
                    t.hint = hit;   // 带 walk 的走图执行；不带的仍只是去该城再试一次寻路
                    console.log(`  [无地点] ${t.rowNo}.${t.name} ${prog}：你告知过「${hit.monster}掉落」→ ${hit.walk ? '按告知的走法走图' : '去' + hit.city + '再点寻路'}`);
                } else {
                    console.log(`  [无地点] ${t.rowNo}.${t.name} ${prog}：无「城市·野区」，也没告知过任务城市 → 只在当前城试一次寻路，不通就记着等你告知`);
                }
            }
            const routable = pending.filter(t => t.city);
            const cityOrder = [];
            // 表里定位到的城市优先（别再一座座试——出航烧铜贝、传送烧银币）
            for (const c of noCityCity.values()) {
                if (!cityOrder.includes(c)) cityOrder.push(c);
            }
            for (const t of routable) {
                if (!cityOrder.includes(t.city)) cityOrder.push(t.city);
            }
            cityOrder.sort((a, b) => (a === hereNow ? -1 : 0) - (b === hereNow ? -1 : 0));
            // 只有无地点任务时 cityOrder 为空 → 把当前城市排进去，好在本地试一次寻路
            if (noCity.length && hereNow && !cityOrder.includes(hereNow)) cityOrder.push(hereNow);
            if (cityOrder.length) {
                console.log(`第${round}轮执行计划（城市顺序）:`, cityOrder.join(' → '), `| 当前所在: ${hereNow}`);
            }
            // 逐城逐任务执行
            for (const city of cityOrder) {
                // 当前城市判断带重试：任务页/弹窗残留会吃掉「当前城市」文本，先关页再读
                let cur = await currentCity(page);
                if (cur !== city) {
                    await backToMain(page);
                    cur = await currentCity(page);
                }
                if (cur !== city) {
                    let ok = await sailTo(page, city);
                    if (!ok && sailFailReason() === 'nomap') {
                        console.log(`${city} 暂无地图（该号没有这张图），跳过该城任务，不传送`);
                    } else if (!ok) {
                        ok = await teleportToDest(page, city);
                    }
                    if (!ok || (await currentCity(page)) !== city) {
                        console.log(`到不了${city}，该城任务跳过`);
                        for (const t of routable.filter(t => t.city === city)) {
                            results.push(`${t.rowNo}.${t.name}: 到不了城市`);
                            attempted.add(t.rowNo + t.name);
                        }
                        // 无地点任务如果被告知的就是这座城，也要如实记账，别在汇总里静默消失
                        for (const t of noCity) {
                            if (noCityCity.get(`${t.rowNo}.${t.name}`) === city) {
                                results.push(`${t.rowNo}.${t.name}: 到不了城市(${city})，等你告知`);
                                attempted.add(t.rowNo + t.name);
                            }
                        }
                        continue;
                    }
                }
                for (const t of routable.filter(t => t.city === city)) {
                    // 只关掉二级页，不用回城 —— 寻路在野区照样能点（用户确认 + 真机复验）
                    await backToMain(page);
                    await openDailyList(page);
                    const r = await runTask(page, t);
                    if (r === 'nomap') {
                        // 已按城市聚合还弹这个 = 城市状态没对齐（航行中/页面残留），本轮不判死，留到下一轮
                        console.log(`${t.name}: ${city} 下仍提示没有目标地图，本轮跳过，下轮再看`);
                        results.push(`${t.rowNo}.${t.name}: 城市未对齐(${city})`);
                        continue;
                    }
                    results.push(`${t.rowNo}.${t.name}: ${r}`);
                    attempted.add(t.rowNo + t.name);
                }
                // 无地点任务：告知过城市 → 只在那座城试；没告知过 → 只在当前城试一次（不乱跑，省铜贝）
                for (const t of noCity) {
                    if (attempted.has(t.rowNo + t.name)) continue;
                    if ((await currentCity(page)) !== city) break;
                    // key 必须和 noCityCity / attempted 保持一致（都是 rowNo+name，不带点）：
                    // 原来这里写成 `${rowNo}.${name}`，导致 tellCity 永远取不到、attempted 判断也永远不命中，
                    // 收尾还会把已经完成的任务误报成「未完成·等你告知城市」（2026-10-28 铁矿石走图成功后才暴露）。
                    const tk = t.rowNo + t.name;
                    const tellCity = noCityCity.get(tk);
                    if (tellCity && tellCity !== city) continue;
                    // 没告知过城市的任务只在当前城试一次，不通就放着，不跨城空跑（出航烧铜贝）
                    if (!tellCity && [...noCityTried].some(k => k.startsWith(tk + '@'))) continue;
                    if (noCityTried.has(`${tk}@${city}`)) continue;
                    noCityTried.add(`${tk}@${city}`);
                    if (!unmatchedCities.has(tk)) unmatchedCities.set(tk, []);
                    unmatchedCities.get(tk).push(city);
                    await backToMain(page);
                    await openDailyList(page);
                    const r = await runTask(page, t);
                    if (r === 'nomap') {
                        console.log(`  ${t.name}: ${city} 不是它的任务城市（试过 ${unmatchedCities.get(tk).join('/')}），换下一城`);
                        continue;
                    }
                    results.push(`${t.rowNo}.${t.name}: ${r}(在${city}寻路)`);
                    attempted.add(t.rowNo + t.name);
                }
            }
        }
        // 无地点任务收尾：寻路全不通 → 如实记录放着，等用户告知去哪座城打哪只怪
        for (const [tk, cities] of unmatchedCities) {
            if (attempted.has(tk)) continue;
            console.log(`  ${tk}: 试过 ${cities.length} 座城均无目标地图（${cities.join('/')}），跳过——等你告知该去哪座城打哪只怪`);
            results.push(`${tk}: 未完成·寻路无目标地图（试过 ${cities.join('/')}），等你告知城市`);
        }

        console.log('==== 每日任务执行汇总 ====');
        for (const r of results) console.log(' ', r);
        // 自检：逐行核对任务列表状态（防漏做/漏提交）
        await selfCheck(page);
    } catch (e) {
        console.error('错误:', e.message);
        await page.screenshot({ path: 'daily-error.png' }).catch(() => {});
    } finally {
        await browser.close();
    }
}

// 独立运行（CI/命令行）走完整流程；被 probe require 时只取函数
if (require.main === module) run();

module.exports = {
    sleep, gotoGame, getPageText, clickText, clickLeaf, clickExact, clickEnterGame, enterMain,
    selectRegion, sailTo, sailFailReason, currentCity,
    teleportToDest,
    openDailyList, parseDailyTasks, clickRow, atCity, onMainPage, backToMain, backToCity,
    selfCheck, tryClaim, runTask, listRowTag, submitBtnPos,
    locateTask, MANUAL_HINTS,
    closeTaskDetail, taskDetailOpen, hasRegionBar,
    // 下面几个只为探针/手动补跑导出（daily.js 自身流程不依赖外部调用）
    readTaskDetail, listMonsters, monsterDrops, fightMonster, pickAndFight, wildSeg,
};

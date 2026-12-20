const { LOGIN_URL } = require('./game-url.js');
const { clickLogin } = require('./login-click.js');
const { chromium } = require('playwright');
// 扫荡/领奖弹窗处理 + 只读可见节点的页面文本
const drain = require('./dungeon-recover.js');
// 进游戏的强点击 + 进主界面判定（2026-11-25 统一到 daily.js，五个脚本共用一份）
const daily = require('./daily.js');
const { visibleText } = drain;
// 背包读数（领奖对账）与同账号互斥锁：与海盗王 / 奔月两份脚本共用同一份实现，
// 避免同一套逻辑各写一遍、修一处漏两处（11-19 三份实现已经分叉过一次）。
const { createBagReader, evTo } = require('./bag-read.js');
const acct = require('./acct-lock.js');

const ACCOUNT = process.env.GAME_ACCOUNT;
const PASSWORD = process.env.GAME_PASSWORD;
// 基德的宝藏 in 北海-阿姆斯特丹
const NAV_DEST = '阿姆斯特丹';
const NAV_REGION = '北海';
// DUNGEON_DRY=1 只导航到副本入口页，不真正进入副本（不消耗每日次数）
const DRY = process.env.DUNGEON_DRY === '1';
// DUNGEON_NO_CLAIM=1 打完不点领取奖励（留副本内供人工上号查验）
const NO_CLAIM = process.env.DUNGEON_NO_CLAIM === '1';

// 怪物（按图：仆从10500最弱、手下居中、狂兽18500最强）
const MONSTERS = ['基德仆从', '基德手下', '基德狂兽'];
// 入口链路（说明截图）：城内地图→北城门→点「基德的仆从」→点「基德的宝藏」→进入副本（每日剩余1次）
const ENTRY_NPC = '基德的仆从';
const ENTRY_LINK = '基德的宝藏';
const ENTRY_GATE = '北城门';
// 枢纽广场标志：三条支路入口同时在页面上
const HUB_MARKS = ['奴隶仓', '兽栏口', '暗仓口'];
// 从秘藏入口到枢纽的路径（防止走支路时往回拐）
const ENTRY_PATH = ['秘藏入口', '验货棚', '栈桥', '接驳厅', '枢纽广场'];
// 三条支路：西=死路弱怪，北=死路强怪，东=长廊直通宝库
const ARMS = [
    { dir: '西', label: '西线' },
    { dir: '东', label: '东线' },
    { dir: '北', label: '北线' },
];
// 全清基准：17 间 × 3 只 = 51（走廊9 + 西9 + 东27 + 北6，用户地图逐间核对过）。
// 只用于「数量对账」诊断与补扫判断，**绝不作为领奖门槛**（2026-11-15 用户明确要求：
// 副本限时 60 分钟，领奖是大头，宁可少杀也必须领到）。
const KIDD_EXPECT = 51;
// 剩余多少分钟才允许回扫补怪（跑一遍三线约 3~4 分钟 + 留给领奖）
const RESCAN_MIN_LEFT = 8;

// ★ 领奖到账判据（2026-11-19 用户明确：比「增量」，不是比固定数量）
//   基德不掉宝箱，只给藏宝图碎片 15 个（11-19 22:44 领奖 toast 原文：
//   `获得经验*1333332，铜币*50000，藏宝图碎片*15`，与副本详情页「通关奖励」一致）。
//   ① 主判据 = 领奖明细 toast 里 `藏宝图碎片×N`，N ≥ 15 即到账（一次给 15/16/20 都认，
//      **绝不写死「0→1」**）；
//   ② 补充 = 进本前读背包基线、领奖后读一次比增量（≥ 期望值即到账）。
//      ★ 藏宝图碎片**在包裹里读得到**（11-25 海盗王日志实证：
//        `[对账] 浴火之蝶 134→135(+1) / 藏宝图碎片 528→533(+5)`）。
//        11-19 那句「九个页签都没有碎片」是旧版读数（列表视图滚不动 → 只读到第一屏）的漏读，
//        并不是碎片真的不在包裹里 —— 不能拿它当借口跳过基德的对账，碎片 +15 就是这条的硬证据。
//   ③ 经验/铜贝读不到数量，只作 toast 文本证据，不参与数值对账。
const KIDD_REWARDS = { '藏宝图碎片': 15 };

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
    try {
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await sleep(500);
        if (await el.isVisible({ timeout: 2000 }).catch(() => false)) {
            await el.click({ force: true }).catch(() => {});
            return true;
        }
    } catch {
        // ignore
    }
    return false;
}

// 只拼可见节点。原实现 textContent('body') 不排除 display:none，
// 残留弹窗节点会一直留在 DOM 里 → 读出幽灵文案，把「没成」判成「成了」（2026-10-28 同源问题）。
async function getPageText(page) {
    // ★ 与另外两个副本脚本统一：page.evaluate 不受 setDefaultTimeout 约束，渲染进程一忙就无限等
    //   （11-19 22:25 卡死 4 分钟实证）→ 一律套硬超时，超时抛错由上层兜底，绝不再静默挂死。
    return await Promise.race([visibleText(page), evTo(12000)]);
}

async function remainMin(page) {
    const txt = await getPageText(page);
    const m = txt.match(/副本剩余时间[：:]\s*(\d+)\s*分钟/);
    return m ? parseInt(m[1], 10) : null;
}

async function jsClick(page, text, exclude = '') {
    return await page.evaluate(({ t, ex }) => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = el.textContent || '';
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && s.includes(t) && (!ex || !s.includes(ex)) &&
                r.width > 0 && r.height > 0;
        });
        if (!all.length) return false;
        all.sort((a, b) => a.textContent.trim().length - b.textContent.trim().length);
        const el = all.find(e => e.textContent.trim() === t) || all[0];
        const opts = { bubbles: true, cancelable: true, view: window };
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, { t: text, ex: exclude });
}

async function closePopup(page) {
    await page.mouse.click(10, 10);
    await sleep(500);
    await page.mouse.wheel(0, 300);
    await page.keyboard.press('Escape');
    await sleep(1000);
}

async function clickExact(page, text, timeout = 3000) {
    try {
        await page.getByText(text, { exact: true }).first().click({ timeout, force: true });
        return true;
    } catch {
        return false;
    }
}

async function sailFlow(page) {
    let step = await clickText(page, '出航', 2000);
    if (!step) {
        await clickText(page, '城内地图');
        await sleep(2000);
        await clickText(page, '码头');
        await sleep(3000);
        step = await clickText(page, '出航');
    }
    await sleep(2000);
    await clickExact(page, NAV_REGION);
    await sleep(1000);

    let picked = false;
    for (let s = 0; s < 5; s++) {
        if (await clickText(page, NAV_DEST, 2000)) {
            await sleep(1500);
            if ((await getPageText(page)).includes('出航确认')) {
                picked = true;
                break;
            }
        }
        await page.mouse.wheel(0, 300);
        await sleep(1000);
    }
    if (!picked) console.log('未看到出航确认框，继续尝试...');

    await sleep(1000);
    await clickText(page, '立即出发');
    await sleep(2000);
    await clickExact(page, '自动航行', 5000);
    console.log('航行中...');

    // 航行等待：80 → 120 轮 × 3 秒 = 6 分钟（2026-11-23）。
    // 威尼斯/马六甲 → 阿姆斯特丹是跨海域长航线，实测 2/5 个号 4 分钟内没走完，
    // 到点就转传送兜底、兜底再失败就整趟丢（冷6 那次）。基德副本本身有 60 分钟，
    // 多给 2 分钟航行远便宜于丢一趟。
    for (let w = 0; w < 120; w++) {
        await sleep(3000);
        const txt = await getPageText(page);
        if (txt.includes(`当前城市：${NAV_DEST}`)) {
            console.log(`到达${NAV_DEST}`);
            return true;
        }
        if (txt.includes('遭遇海盗')) {
            console.log('遭遇海盗，选择避战...');
            await page.screenshot({ path: 'sail-pirate.png' }).catch(() => {});
            await clickExact(page, '避战', 3000);
            await sleep(2000);
            const t2 = await getPageText(page);
            if (t2.includes('成功避战')) console.log('成功避战');
            if (!t2.includes('停止自动航行')) {
                if (await clickExact(page, '自动航行', 3000)) console.log('恢复自动航行');
            }
            continue;
        }
        if (!txt.includes('停止自动航行') && await clickExact(page, '自动航行', 1500)) {
            console.log('自动航行(重新)启动');
        }
    }
    console.log(`航行未完成（约 ${Math.round((120 * 3) / 60)} 分钟）`);
    return false;
}

async function teleportToDest(page) {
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
        } else {
            console.log('传送兜底: 会话有效，页面已自动进入游戏');
        }
        await closePopup(page);
        await sleep(1000);
        // 传送兜底也要进主界面：原来只点一次，点了没反应就接着点传送面板，兜底整条失效
        await daily.enterMain(page, { rounds: 4, pauseMs: 3000 });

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

        await clickExact(page, NAV_REGION);
        await sleep(1000);

        for (let s = 0; s < 5; s++) {
            if (await clickText(page, NAV_DEST, 2000)) break;
            await page.mouse.wheel(0, 300);
            await sleep(1000);
        }

        await sleep(3000);
        let txt = await getPageText(page);
        if (!txt.includes(`当前城市：${NAV_DEST}`)) {
            await clickText(page, '确定');
            await sleep(2000);
            await clickText(page, '确认');
            await sleep(2000);
            txt = await getPageText(page);
        }
        // ★ 到达判据改成轮询（2026-11-23 冷6 实证）：跨海域传送（地中海→北海）实测要 5~10 秒，
        //   原来只「等 3 秒查一次 + 点确定后再查一次」，慢了就判「未检测到到达」并整趟放弃。
        //   这里最多再等 20 秒，到了就立刻返回。
        if (txt.includes(`当前城市：${NAV_DEST}`)) {
            console.log(`传送兜底: 已到达${NAV_DEST}`);
            return true;
        }
        for (let w = 0; w < 20; w++) {
            await sleep(1000);
            txt = await getPageText(page);
            if (txt.includes(`当前城市：${NAV_DEST}`)) {
                console.log(`传送兜底: 已到达${NAV_DEST}（等 ${w + 1}s）`);
                return true;
            }
        }
        console.log('传送兜底: 未检测到到达');
        await page.screenshot({ path: 'teleport-fail.png' }).catch(() => {});
        return false;
    } catch (e) {
        console.log('传送兜底错误:', e.message);
        return false;
    }
}

// “你看到：”到“背包”之间的区块（怪物列表+地图出口都在其中）
function viewSeg(txt) {
    const i = txt.indexOf('你看到：');
    if (i < 0) return '';
    const j = txt.indexOf('背包', i);
    return txt.substring(i, j > i ? j : txt.length);
}

function monstersIn(seg) {
    const found = [];
    for (const m of MONSTERS) {
        if (seg.includes(m)) found.push(m);
    }
    return found;
}

// 点击“你看到：”里的怪物链接：只在“你看到”标签之后的叶子节点里按全等文本匹配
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

// 列出当前房间全部方向出口（如 {dir:'北', target:'狂兽栏'}）
async function allExits(page) {
    return await page.evaluate(() => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 &&
                /^[东西南北][：:]/.test(s) && s.length > 2;
        });
        return all.map(el => {
            const s = el.textContent.trim();
            return { dir: s[0], target: s.slice(1).replace(/[：:]/, '').trim() };
        });
    });
}

// 找指定方向出口按钮文本（null=该方向无出口）
async function exitLabel(page, dir) {
    return await page.evaluate((d) => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 &&
                (s.startsWith(d + '：') || s.startsWith(d + ':')) && s.length > 1;
        });
        if (!all.length) return null;
        return all[0].textContent.trim();
    }, dir);
}

async function clickExit(page, dir) {
    return await page.evaluate((d) => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 &&
                (s.startsWith(d + '：') || s.startsWith(d + ':')) && s.length > 1;
        });
        if (!all.length) return false;
        const el = all[0];
        const opts = { bubbles: true, cancelable: true, view: window };
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, dir);
}

async function atHub(page) {
    const txt = await getPageText(page);
    return HUB_MARKS.every(m => txt.includes(m));
}

// 打一只怪：选怪后反复出刀直到出现结算（一刀可能杀不死），最后关结算
// 血池为 0（用户 2026-11-15）：面板「体力：x/y -0 血池：0」时点攻击无效，会白点 12 刀后
// 记「未见结算」，怪留房间里 → 三线永远少怪。处理：撤退 → 背包 → 药水 → 体力宝（优先小的）→ 接着打。
let BLOOD_DEAD = false;   // 体力宝用光/补药失败后不再反复开背包
// 硬打模式（2026-11-20 用户要求）：体力宝真的用光时不开背包了，照常出刀，
// 人被打死就复活一次，复活后立刻停止走图去领奖——比「血池 0 就放弃这只、三线永远少怪」强。
let BLOOD_HARD = false;
let STOP_WALK = false;    // 复活成功/复活失败后置位：三线、走廊、房间循环都要立刻收手去领奖

// ★ 出刀上限（2026-11-23 用户提「基德狂兽可以一直打啊，为什么要跳过」后重定）
//   旧值 18 刀是 11-16 为「打不死的怪别拖住整趟副本」定的，但基德狂兽血最厚（18500），18 刀根本不够；
//   更要命的是「18 刀没结算 → 关面板 → 下一轮重新选怪」—— 重新选怪等于重开一场，
//   所以「连续 3 次打不死」其实是 3 段各自从头打的 18 刀，永远打不完，最后把这只怪整只跳过。
//   现在照另外两份副本（海盗王 110 刀 / 奔月 90 刀）的口径，一次就把刀数给够。
//   MAX_BLADES：单次进战斗最多出刀数（够一只厚血怪打完）；
//   MOB_MAX_MS ：单次战斗的墙上时钟兜底（读页面本身耗时就占 0.6s/刀，刀数只是粗算）；
//   STUCK_BLADES / STUCK_MS：同一只怪累计打多少刀 / 多久还没结算，才判定「真打不动」跳过它。
const MAX_BLADES = Number(process.env.KIDD_MAX_BLADES || 110);
const MOB_MAX_MS = Number(process.env.KIDD_MOB_MAX_MS || 180000);
const STUCK_BLADES = Number(process.env.KIDD_STUCK_BLADES || 400);
const STUCK_MS = Number(process.env.KIDD_STUCK_MS || 420000);

// 人物战死 → 点「复活」→ 确认。副本内只有 1 次复活机会，第二次死亡会提示「道具不足」。
// 与奔月 / 海盗王两份脚本同一套判据（那两份用 CDP 触摸确认，基德面板是普通 DOM，这里用文本点击）。
async function reviveOnce(page) {
    console.log('  [复活] 点「复活」');
    let ok = await clickLeaf(page, '复活');
    if (!ok) ok = await clickText(page, '复活', 3000);
    if (!ok) return { ok: false, why: 'no-revive-btn' };
    await sleep(2600);
    const t = await getPageText(page);
    if (!t.includes('确认复活')) return { ok: false, why: 'no-dialog' };
    if (!(await clickExact(page, '确定', 3000))) return { ok: false, why: 'no-ok' };
    await sleep(3200);
    const t2 = await getPageText(page);
    if (t2.includes('道具不足')) return { ok: false, why: 'no-item' };
    return { ok: true, why: '' };
}

// 返回 { res, blades, ms }：
//   res='win'       出现结算（打死了）
//   res='dead'      人物战死（交回上层复活）
//   res='alive'     刀数/时间用完仍未结算（怪还在，上层接着打）
//   res='nomonster' 点不到这只怪（交互失败，不能算「打不死」）
async function fightOne(page, name) {
    if (!(await clickMonster(page, name))) return { res: 'nomonster', blades: 0, ms: 0 };
    await sleep(300);
    const t0 = Date.now();
    let blades = 0;
    let heals = 0;
    // 上限 MAX_BLADES 刀 / MOB_MAX_MS 毫秒：普通怪 3~5 刀就结算，出结算立刻走「关闭」分支，多给的上限不会白点；
    // 厚血怪（基德狂兽 18500）一次就打到底，不再「18 刀就断、下一轮重新选怪从头打」。
    for (let a = 0; a < MAX_BLADES; a++) {
        if (Date.now() - t0 > MOB_MAX_MS) {
            console.log(`  [战斗] ${name}: 已打 ${blades} 刀 / ${Math.round((Date.now() - t0) / 1000)}s 仍未结算，交回上层接着打`);
            break;
        }
        const txt = await getPageText(page);
        if (txt.includes('复活')) {
            // 人被打死了：战斗面板会变成「复活」入口，这里立刻交回上层去复活+领奖，
            // 不再空点攻击（死亡状态下点攻击无效，白白耗完刀数）
            console.log(`  [战斗] ${name}: 人物战死`);
            return { res: 'dead', blades, ms: Date.now() - t0 };
        }
        if (txt.includes('关闭')) {
            await page.locator('text=关闭').first().click({ force: true, timeout: 500 }).catch(() => {});
            await sleep(300);
            console.log(`  [战斗] ${name}: ${blades}刀+结算`);
            return { res: 'win', blades, ms: Date.now() - t0 };
        }
        if (txt.includes('攻击')) {
            // 血池 0 的处置（2026-11-15 定策略，2026-11-20 两轮修正）：
            //   ① 还有体力宝 → 撤退补药再打；
            //   ② 补不成——不管是「药水页真没药」还是「背包打不开/没切到药水页」这类界面故障
            //      —— 一律当作没有药，转硬打继续出刀（用户 22:45：「就算没读到请假设就没有药水了」）；
            //   ③ 战死由上层 reviveOnce 复活一次，复活后立刻领奖。绝不提前放弃这只怪。
            if (drain.readBlood(txt) === 0) {
                const act = drain.bloodAction({
                    blood: 0, hardMode: BLOOD_HARD, healedOnce: BLOOD_DEAD || heals >= 1, healReason: '',
                });
                if (act === 'heal') {
                    const h = await drain.healBlood(page, { tag: `补血池·${name}`, inDungeon: true, log: console.log });
                    if (h.ok) {
                        heals++;
                        blades = 0;
                        if (!(await clickMonster(page, name))) { console.log(`  [血池] ${name}: 补药后点不回这只怪`); break; }
                        await sleep(500);
                        continue;
                    }
                    // 补不到 → 按「没有体力宝」硬打（原因只用于日志）
                    BLOOD_HARD = true;
                    BLOOD_DEAD = true;   // 本波不再逐只开背包
                    if (drain.bloodItemGone(h.reason)) {
                        console.log(`  [血池] ${name}: 体力宝已用光 → 转硬打模式（继续出刀，战死则复活一次领奖）`);
                    } else {
                        console.log(`::warning::${name} 补药失败（${h.reason}）→ 按「没有体力宝」硬打，不放弃这只`);
                    }
                }
                // act === 'fight'（硬打中）或 'hard'（刚转硬打）→ 往下照常点攻击
            }
            await page.locator('text=攻击').first().click({ force: true, timeout: 500 }).catch(() => {});
            blades++;
            await sleep(300);
            continue;
        }
        await sleep(300);
        const t2 = await getPageText(page);
        if (!t2.includes('攻击') && !t2.includes('关闭') && !t2.includes('复活')) break;
    }
    await page.locator('text=关闭').first().click({ force: true, timeout: 300 }).catch(() => {});
    const spent = Date.now() - t0;
    if (blades) console.log(`  [战斗] ${name}: ${blades}刀(未见结算，本次 ${Math.round(spent / 1000)}s)`);
    await sleep(200);
    return { res: 'alive', blades, ms: spent };
}

// evaluate精确点击页面上的链接文本（绕过遮罩）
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

// ==================== 背包读数（领奖对账用） ====================
// 实现统一在 ./bag-read.js（与海盗王、奔月两份脚本共用同一份，杜绝三处各修一遍又漏两处）。
const bag = createBagReader({ getPageText, log: console.log });
const readBagItems = bag.readBagItems;

// 打完一条线回枢纽：回到起点→秘藏入口→一路往北→枢纽广场
async function backToHub(page) {
    for (let i = 0; i < 8 && !(await atHub(page)); i++) {
        if (await exitLabel(page, '北')) {
            await clickExit(page, '北');
        } else if ((await getPageText(page)).includes('回到起点')) {
            await clickLeaf(page, '回到起点');
        } else {
            break;
        }
        await sleep(1500);
    }
    return await atHub(page);
}

// 从秘藏入口一路往北到枢纽广场，沿途清掉走廊每一间房的怪。
// 地图（用户确认）：秘藏入口**无怪**、枢纽广场**无怪**；验货棚/栈桥/接驳厅各 3 只基德仆从(10500) = 9 只。
// 之前只走路不清怪，等于白漏这 9 只。首次进本与续打都走这里（无怪的房间自动跳过）。
async function northToHubClearing(page) {
    let kills = 0;
    for (let i = 0; i < 8 && !(await atHub(page)); i++) {
        if (STOP_WALK) break;   // 走廊里战死→复活后停止往枢纽走
        const seg = viewSeg(await getPageText(page));
        const mobs = monstersIn(seg);
        if (mobs.length) {
            const k = await clearRoom(page, '走廊');
            if (k) {
                kills += k;
                console.log(`[走廊] 清怪 ${k} 只（${mobs.join('/')}）`);
            }
        }
        if (await exitLabel(page, '北')) {
            await clickExit(page, '北');
        } else if ((await getPageText(page)).includes('回到起点')) {
            await clickLeaf(page, '回到起点');
        } else {
            break;
        }
        await sleep(1500);
    }
    // 枢纽广场本身没有怪，到达后再确认一次
    if (await atHub(page)) {
        const seg = viewSeg(await getPageText(page));
        if (monstersIn(seg).length) {
            const k = await clearRoom(page, '枢纽广场');
            if (k) {
                kills += k;
                console.log(`[枢纽广场] 清怪 ${k} 只`);
            }
        }
    }
    return { ok: await atHub(page), kills };
}

// 清空当前房间的怪，返回击杀数
// ★ 不抛异常（2026-11-16 教训）：11-16 00:00 北线兽栏口一只「基德狂兽」连打 15 轮 ×12 刀都读不到结算，
//   旧代码在这里 `throw` → 一路冒泡出 run() → 后面的「对账 / 领取奖励」整段被跳过，
//   36 杀早已满足条件（基德手下:20）却没领奖，剩 58 分钟白白浪费。领奖是大头，绝对不能因为
//   「某一只怪打不死」就把整个副本的奖励丢掉。
// ★ 跳过条件（2026-11-23 改）：原来按「连续 3 次」计数，但每次只给 18 刀、中途还关面板重开，
//   等于 3 段从头打的 18 刀 —— 厚血怪永远打不完就被整只跳过（用户看到「18刀(未见结算)」）。
//   现在按「同一只怪累计刀数 / 累计时间」判：没到 STUCK_BLADES 刀、STUCK_MS 毫秒就继续打它，
//   到了才算是真打不动，跳过并告警。房间另有 40 次尝试与 ROOM_MAX_MS 兜底。
const ROOM_MAX_MS = Number(process.env.KIDD_ROOM_MAX_MS || 720000);

// 房间读不到怪时，允许连读几次空才认定这一间收工。
//   ★ 2026-11-26 用户问「为什么只有基德老在等渲染」→ 查下来不是渲染慢，是这里的收工判据：
//     每间房打完最后一只后，页面就是空的，但 clearRoom 没法知道「空了 = 清完了」，
//     只能靠「连续读空 N 次」来确认，于是每间房固定白等 (N-1)×2 秒。
//     11-22 那趟实测：36 次空读 = 17 间房 × 约 2 次（当时 1.5s×3 档），占整趟 275 秒的两成；
//     11-24/25 把上限从 3 提到 5、间隔 1.5→2 秒之后，每间房变成 4 次 × 2 秒 = 8 秒，翻了一倍多。
//   ★ 两种「读不到怪」必须分开，它们的可信度完全不同：
//     ① 刚进房就读不到（本房还没杀过怪，kills===0）→ 页面可能还没换/还没渲染出来，
//        10-29 东线就是首读 0 只当空房，只记 8 间 / 24 杀（总 48/51）→ 这里必须留足 5 次；
//     ② 本房已经杀过怪（kills>0）→ 怪不会复活，读到空就是清完了，只需排除最后一刀之后
//        结算面板收起、房间列表重绘的那一下抖动 → 2 次（即 2 秒）足够。
function emptyReadLimit(kills) {
    return kills > 0 ? 2 : 5;
}

async function clearRoom(page, tag) {
    let kills = 0;
    let emptyReads = 0;
    const roomT0 = Date.now();
    const mobSpent = new Map();      // 怪名 → { blades, ms } 累计打刀数与耗时
    const skip = new Set();          // 本轮直接跳过的怪名
    for (let attempt = 0; attempt < 40; attempt++) {
        if (STOP_WALK) return kills;
        if (Date.now() - roomT0 > ROOM_MAX_MS) {
            console.log(`::warning::[${tag}] 房间已耗 ${Math.round((Date.now() - roomT0) / 60000)} 分钟，先收手带走缺口`);
            break;
        }
        const txt = await getPageText(page);
        // 死亡兜底：页面挂着「复活」时读不到「你看到」区块，旧代码会空转 15 次才放弃这一间。
        // 这里先认出来 → 复活一次 → 停止走图去领奖（复活后副本不再渲染「领取奖励」的话就真领不到了）。
        if (txt.includes('复活')) {
            console.log(`[${tag}] 页面挂着「复活」→ 人物已战死，先复活`);
            const rv = await reviveOnce(page);
            STOP_WALK = true;
            if (rv.ok) console.log('  ✔ 复活成功 → 停止走图，立刻去领奖');
            else console.log(`::error::复活失败（${rv.why}）→ 停止走图；` + (rv.why === 'no-item' ? '本副本已复活过一次，二次死亡领不到奖励' : ''));
            return kills;
        }
        const seg = viewSeg(txt);
        if (!seg) {
            // ★ 2026-11-20 冷6 实证（20:56）：补药时打开的包裹浮层如果没关掉，会整页盖住副本视图，
            //   页面文本只剩「包裹 装备 药水 道具…」，「你看到」区块彻底消失 →
            //   每一间都读不到怪，15 次尝试全空转，整趟副本作废（今天冷6 就是这么废的）。
            //   兜底：认出包裹浮层就先关掉再重读，不把「读不到」当成「房间没怪」。
            if (bag.bagStillOpen(txt)) {
                console.log(`[${tag}] 页面被包裹浮层盖住 → 先关包裹再读`);
                await bag.closeBag(page);
                continue;
            }
            console.log(`[${tag}] 找不到“你看到”区块，页面:`, txt.substring(0, 120));
            await sleep(1000);
            continue;
        }
        const mobs = monstersIn(seg).filter((m) => !skip.has(m));
        if (!mobs.length) {
            // 「真空房间」和「怪还没渲染出来」必须分开。
            // 2026-10-29 实证：东线「西库尽头」进房后第一次读就是 0 只怪，旧代码 `return kills`
            // 立刻当空房 → 东线只记 8 间 / 24 杀（总 48/51）；同代码 10-28 同一间读到 3 只。
            // 上限不再写死 5：刚进房 5 次（防上面那种漏读），本房已杀过怪 2 次（清完后的确认，见 emptyReadLimit）。
            emptyReads++;
            const limit = emptyReadLimit(kills);
            if (emptyReads >= limit) return kills;
            console.log(`[${tag}] 房间没读到怪，等渲染（第${emptyReads}/${limit}次）...`);
            await sleep(2000);
            continue;
        }
        emptyReads = 0;
        const before = seg.split(mobs[0]).length - 1;
        const fr = await fightOne(page, mobs[0]);
        if (fr.res === 'dead') {
            const rv = await reviveOnce(page);
            STOP_WALK = true;
            if (rv.ok) console.log('  ✔ 复活成功 → 停止走图，立刻去领奖');
            else console.log(`::error::复活失败（${rv.why}）→ 停止走图；` + (rv.why === 'no-item' ? '本副本已复活过一次，二次死亡领不到奖励' : ''));
            return kills;
        }
        if (fr.res === 'nomonster') {
            // 点不到怪不是因为「打不死」，而是面板/浮层没就绪：不要计进 stuck，重读一次页面再来
            console.log(`[${tag}] 「${mobs[0]}」点不到（可能有浮层），重读页面重试`);
            await sleep(1200);
            continue;
        }
        const after = viewSeg(await getPageText(page));
        const nowCount = after.split(mobs[0]).length - 1;
        const got = Math.max(0, before - nowCount);
        kills += got;
        if (got === 0) {
            const s = mobSpent.get(mobs[0]) || { blades: 0, ms: 0 };
            s.blades += fr.blades;
            s.ms += fr.ms;
            mobSpent.set(mobs[0], s);
            const sec = Math.round(s.ms / 1000);
            if (s.blades >= STUCK_BLADES || s.ms >= STUCK_MS) {
                skip.add(mobs[0]);
                console.log(`::warning::[${tag}] 「${mobs[0]}」累计 ${s.blades} 刀 / ${sec}s 仍无结算 → 本轮跳过它，继续清其它怪`);
                await page.screenshot({ path: `dungeon-stuck-${tag}.png` }).catch(() => {});
            } else {
                console.log(`  [战斗] 「${mobs[0]}」还没倒下（累计 ${s.blades} 刀 / ${sec}s），继续打`);
            }
        } else {
            mobSpent.delete(mobs[0]);
        }
    }
    await page.screenshot({ path: `dungeon-room-stuck-${tag}.png` }).catch(() => {});
    console.log(`::warning::[${tag}] 房间 40 次尝试用完（跳过 ${skip.size ? [...skip].join('/') : '无'}）→ 带回缺口继续，不中断副本`);
    return kills;
}

// 跑一条支路：从枢纽进本线，沿途清怪直到走到尽头（没有未访问的出口），再回枢纽。
// 返回 { code, kills, rooms, back }
//   code: 'ok' | 'notHub'(不在枢纽) | 'noTime'(剩余不足5分钟) | 'noExit'(枢纽无该方向出口)
// 抽成函数是为了「数量对账」时能原地把三线再跑一遍补怪（2026-11-15）。
async function runArm(page, arm, tagPrefix = '') {
    const tag = `${tagPrefix}${arm.label}`;
    if (!(await atHub(page))) return { code: 'notHub', kills: 0, rooms: 0, back: false };
    const left = await remainMin(page);
    if (left !== null && left < 5) return { code: 'noTime', kills: 0, rooms: 0, back: false, left };
    const started = await exitLabel(page, arm.dir);
    if (!started) return { code: 'noExit', kills: 0, rooms: 0, back: false };
    console.log(`[${tag}] 进入，出口: ${started}`);

    // visited 只记已实际走过的房间；入口线5房+本线第一房预置，防止往回拐
    // （首跑教训：第一房没预置导致在囚道选中「东：奴隶仓」走回头路，漏了奴隶仓深处）
    const firstRoom = started.slice(1).replace(/[：:]/, '').trim();
    const visited = new Set([...ENTRY_PATH, firstRoom]);
    await clickExit(page, arm.dir);
    await sleep(1500);

    let armKills = 0;
    let rooms = 0;
    for (rooms = 0; rooms < 30; rooms++) {
        if (STOP_WALK) break;   // 死亡→复活后不再往下走，交回 run() 去领奖
        const seg = viewSeg(await getPageText(page));
        const present = monstersIn(seg);
        const roomKills = await clearRoom(page, tag);
        armKills += roomKills;
        if (present.length) {
            console.log(`[${tag}] 第${rooms + 1}间: ${present.join('/')} ×${roomKills}`);
        }
        const exits = await allExits(page);
        const next = exits.find(e => !visited.has(e.target));
        if (!next) {
            console.log(`[${tag}] 到达尽头（${rooms + 1}间，击杀${armKills}）`);
            break;
        }
        visited.add(next.target);
        console.log(`[${tag}] 第${rooms + 1}间 → ${next.dir}：${next.target}`);
        await clickExit(page, next.dir);
        await sleep(1500);
    }
    if (rooms >= 30) console.log(`[${tag}] 房间数达到上限30，强制返回`);

    // 回枢纽：尽头处「回到起点」→秘藏入口→一路往北
    const back = await backToHub(page);
    if (back) {
        console.log(`[${tag}] 已回到枢纽广场，本线${armKills}杀，剩余${await remainMin(page)}分钟`);
    } else {
        console.log(`[${tag}] 返回枢纽失败`);
        await page.screenshot({ path: `kidd-back-fail-${tag}.png` }).catch(() => {});
    }
    return { code: 'ok', kills: armKills, rooms: rooms + 1, back };
}

// 扫荡：进入副本后页头「回到起点」左侧若有「扫荡」，一键扫完（按钮逻辑同炼器窟）
// 返回 { ok, why, popupStuck }：ok=true 扫荡已生效（系统保证三线全清）；
//   弹窗关不掉只算 popupStuck，绝不倒推扫荡失败去白跑手动清怪。
async function trySweep(page) {
    let t0 = await getPageText(page);
    let waited = 0;
    // 11-25：等渲染的重读统一 2 秒 × 5 次（原来 1.5 秒 × 4 次）
    for (let i = 0; i < 5 && !t0.includes('扫荡'); i++) {
        await sleep(2000);
        waited += 2;
        t0 = await getPageText(page);
    }
    if (t0.includes('扫荡') && waited > 0) console.log(`等待${waited}秒后扫荡入口出现`);
    if (!t0.includes('扫荡')) {
        const i = t0.indexOf('副本条件');
        const seg = i >= 0 ? t0.slice(i, i + 100).replace(/\s+/g, ' ') : '(页面无副本条件行)';
        console.log(`未见扫荡入口，走手动清怪流程 | ${seg} | 回到起点=${t0.includes('回到起点')} 退出副本=${t0.includes('退出副本')} 领取奖励=${t0.includes('领取奖励')} 文本长=${t0.length}`);
        await page.screenshot({ path: 'kidd-no-sweep.png' }).catch(() => {});
        return { ok: false, why: 'no-entry' };
    }
    console.log('发现扫荡入口，点击扫荡...');
    let ok = await clickLeaf(page, '扫荡');
    if (!ok) ok = await jsClick(page, '扫荡');
    if (!ok) {
        console.log('扫荡入口点击失败');
        return { ok: false, why: 'click-failed' };
    }
    let txt = '';
    for (let w = 0; w < 8; w++) {
        await sleep(1000);
        txt = await getPageText(page);
        if (txt.includes('扫荡收获') || txt.includes('扫荡成功')) break;
    }
    if (!txt.includes('扫荡收获') && !txt.includes('扫荡成功')) {
        console.log('未出现扫荡结果，页面:', txt.substring(0, 150).replace(/\s+/g, ' '));
        return { ok: false, why: 'no-result' };
    }
    // 走到这里 = 扫荡已生效。「扫荡收获」弹窗只有一个「知道了」，它盖住「领取奖励」，
    // 点完必须回头验证它真的关了；关不掉只是 UI 问题（领奖前会再补关），不倒推扫荡失败。
    if (!(await drain.closeSweepPopup(page, { log: console.log }))) {
        console.log('「扫荡收获」弹窗关不掉 → 扫荡本身已成功（怪已全清），领奖前会再关一次，不走刷怪');
        await page.screenshot({ path: 'kidd-sweep-popup-stuck.png' }).catch(() => {});
        return { ok: true, popupStuck: true };
    }
    console.log('已关闭「扫荡收获」，可以领奖了');
    await sleep(1500);
    console.log('扫荡成功（剩余', await remainMin(page), '分钟），跳过手动清怪');
    return { ok: true, popupStuck: false };
}

async function run() {
    // 参数闸门：缺账号/密码直接说清楚，别让它表现成「登录失败」再去猜
    if (!ACCOUNT || !PASSWORD) {
        console.log('::error::缺少 GAME_ACCOUNT / GAME_PASSWORD（基德在北海-阿姆斯特丹，需要先登录对应账号）');
        process.exit(1);
    }
    // 同账号互斥：这个号正被别的脚本（任务流程/海盗王/奔月/探针）跑着就不登，
    // 两个会话同时在线会互相顶号下线。
    acct.guard(ACCOUNT, { tag: 'kidd.js' });
    let bagBefore = null;          // 领奖对账基线（进本前背包数量），null = 没读到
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
                const newInputs = await page.$$('input');
                if (newInputs.length < 2) {
                    t = await getPageText(page);
                    if (t.includes('进入游戏') || t.includes('你看到') || t.includes('当前城市')) {
                        console.log('无表单但已在游戏流程中（会话有效），跳过登录');
                        break;
                    }
                    console.log('刷新后仍找不到输入框，重试...');
                    await sleep(2000);
                    continue;
                }
                await newInputs[0].fill(ACCOUNT);
                await newInputs[1].fill(PASSWORD);
            } else {
                await inputs[0].fill(ACCOUNT);
                await inputs[1].fill(PASSWORD);
            }
            await clickLogin(page);
            await sleep(3000);
            console.log(`登录尝试${attempt + 1}`);

            let pageText = await getPageText(page);
            if (pageText.includes('进入游戏') || pageText.includes('你看到') || pageText.includes('当前城市')) {
                console.log('登录成功');
                break;
            }
            console.log('登录未成功，重试...');
            await sleep(2000);
        }

        // 进游戏统一走 daily.enterMain：强点击（坐标→合成事件→force）+ 判定只认「你看到/当前城市」。
        // 原来这 10 轮都是 clickText('进入游戏')，点了没反应也算点过，卡在选角页时判不出来，
        // 后面所有步骤都对着一个没进游戏的页面操作，整趟白跑还被记成「跑过了」。
        const entered = await daily.enterMain(page, { rounds: 10, pauseMs: 5000 });
        if (entered) console.log('进入游戏成功');
        else console.log('进入游戏失败：10 轮强点击仍未到主界面');

        await sleep(5000);
        await page.keyboard.press('Escape');
        await sleep(2000);

        let pageText = await getPageText(page);
        if (!entered || pageText.includes('请输入账号密码') || pageText.includes('选择角色')) {
            console.log('ERROR: 未进入游戏主界面，退出');
            console.log('::error::登录失败：未进入游戏主界面，基德宝藏已跳过');
            await page.screenshot({ path: 'login-fail.png' }).catch(() => {});
            await browser.close();
            return;
        }

        // 上次中断后续打：登录后若已身处副本，跳过出航与进入流程
        // 必须确认是基德宝藏（含基德怪名），否则可能把人困在其他副本里乱打
        const insideDungeon = pageText.includes('副本条件') && pageText.includes('回到起点');
        const inKidd = insideDungeon && MONSTERS.some(m => pageText.includes(m));
        if (insideDungeon && !inKidd) {
            console.log('当前身处其他副本（非基德宝藏），跳过不处理，页面:', pageText.substring(0, 120).replace(/\s+/g, ' '));
            await browser.close();
            return;
        }
        const inDungeon = inKidd;
        if (inDungeon) {
            console.log('已在副本内（续打），跳过出航/进入流程');
        } else if (pageText.includes(`当前城市：${NAV_DEST}`)) {
            console.log(`已在${NAV_DEST}`);
        } else {
            console.log(`不在${NAV_DEST}，导航中...`);
            const arrived = await sailFlow(page);
            if (!arrived) {
                console.log('出航未完成，改用传送兜底...');
                await page.screenshot({ path: 'nav-fail.png' }).catch(() => {});
                // ★ 传送兜底给两次机会（2026-11-23 冷6 实证）：它第一次失败后只打印
                //   「未检测到到达」就整趟放弃，而同 run 的下一个步骤（炼器窟）紧接着用另一种导航
                //   一次就到了伦敦 —— 说明游戏本身是好的，是这一步的判据太紧。失败再试一次成本
                //   只有十几秒，比丢掉整趟基德（51 杀 + 领奖）便宜得多。
                if (!(await teleportToDest(page))) {
                    console.log('传送兜底第 1 次未成，再试一次...');
                    await teleportToDest(page);
                }
            }
            await sleep(2000);
            pageText = await getPageText(page);
            if (!pageText.includes(`当前城市：${NAV_DEST}`)) {
                console.log(`未到达${NAV_DEST}，退出`);
                await page.screenshot({ path: 'kidd-nav-fail.png' }).catch(() => {});
                await browser.close();
                return;
            }
        }

        // ★ 领奖基线（11-19）：进本前在城里读一次背包，领奖后比**增量**。
        //   续打（登录时已在副本里）读不到基线 → 只打印一行说明，降级用 toast 判据，不会误判。
        if (!inDungeon && !NO_CLAIM) {
            bagBefore = await readBagItems(page, Object.keys(KIDD_REWARDS));
            const names0 = Object.keys(KIDD_REWARDS);
            console.log('[基线] ' + names0.map((n) => `${n}=${bagBefore[n] === null ? '缺失(0)' : bagBefore[n]}`).join(' / '));
            if (names0.every((n) => bagBefore[n] === null)) {
                console.log('[基线] 包裹里读不到该条目（数量为 0 时包裹不显示）→ 领奖后按增量核对');
            }
        } else if (inDungeon) {
            console.log('[基线] 续打（已在副本内），读不到背包基线 → 本次只用领奖明细/次数判据');
        }

        if (!inDungeon) {
        // 入口链路：城内地图→北城门→基德的仆从→基德的宝藏（说明截图给定）
        console.log('导航到北城门...');
        let onEntryPage = false;
        for (let i = 0; i < 8; i++) {
            pageText = await getPageText(page);
            if (bag.bagStillOpen(pageText)) {
                // ★ 12-20 大号实证：包裹浮层没关掉盖在页面上时，下面每轮点「城内地图/北城门」都点不到，
                //   8 轮空转后整趟基德作废。认出浮层先关掉再继续导航。
                console.log('页面被包裹浮层盖住 → 先关包裹再导航');
                await bag.closeBag(page);
                continue;
            }
            if (pageText.includes('进入副本') && pageText.includes(ENTRY_LINK)) {
                onEntryPage = true;
                break;
            }
            if (viewSeg(pageText).includes(ENTRY_NPC)) {
                // 在北城门了，点仆从NPC
                await clickLeaf(page, ENTRY_NPC);
                await sleep(2000);
                // 出现「可进入基德的宝藏」后点链接
                pageText = await getPageText(page);
                if (pageText.includes(ENTRY_LINK)) {
                    await clickExact(page, ENTRY_LINK, 3000) || await clickLeaf(page, ENTRY_LINK);
                    await sleep(2000);
                }
                continue;
            }
            // 不在北城门：城内地图传送过去
            await jsClick(page, '城内地图');
            await sleep(2000);
            await clickLeaf(page, ENTRY_GATE) || await clickExact(page, ENTRY_GATE, 3000);
            await sleep(2500);
        }
        pageText = await getPageText(page);
        await page.screenshot({ path: 'kidd-entry.png' }).catch(() => {});

        if (!onEntryPage && !(pageText.includes('进入副本') && pageText.includes('基德'))) {
            console.log('未到达基德宝藏入口页，页面文本:', pageText.substring(0, 300));
            await browser.close();
            return;
        }

        // 每天自动刷新 1 次机会：入口页「剩余1次」= 今天还能打，「次数为 0」= 已经用掉
        const remain = drain.remainTimes(pageText);
        console.log(`入口页次数：${remain === null ? '未显示剩余次数' : remain}`);
        if (remain === 0) {
            console.log('今日副本次数已用尽');
            await browser.close();
            return;
        }

        if (DRY) {
            console.log('DRY 模式：已到达基德宝藏入口页，不进入副本');
            await browser.close();
            return;
        }

        // 进入副本 → 确定，轮询最多75秒等房间标志，最多5轮
        console.log('进入副本...');
        let entered = false;
        for (let round = 1; round <= 5 && !entered; round++) {
            if (round > 1) console.log(`第${round}轮重新点击进入副本...`);
            await clickText(page, '进入副本', 3000);
            await sleep(2000);
            await clickExact(page, '确定');
            for (let w = 0; w < 15; w++) {
                await sleep(1000);
                pageText = await getPageText(page);
                if (pageText.includes('副本条件') || pageText.includes('回到起点')) {
                    entered = true;
                    break;
                }
            }
        }
        if (!entered) {
            console.log('未进入副本，页面文本:', pageText.substring(0, 300));
            await page.screenshot({ path: 'kidd-enter-fail.png' }).catch(() => {});
            await browser.close();
            return;
        }
        console.log('已进入副本');
        }

        let totalKills = 0;
        let corridorKills = 0;
        const armResults = [];

        // 扫荡优先：进本后页头（「回到起点」左侧）有「扫荡」就一键完成
        const sw = NO_CLAIM ? { ok: false, why: 'no-claim' } : await trySweep(page);
        const swept = sw.ok;
        if (!swept && !NO_CLAIM) console.log(`扫荡未成功（${sw.why || 'unknown'}）→ 走手动清怪`);
        if (swept) {
            if (sw.popupStuck) {
                const closed2 = await drain.closeSweepPopup(page, { log: console.log });
                console.log(closed2 ? '补关「扫荡收获」成功，可以直接领奖' : '补关仍失败，领奖可能被弹窗挡住');
            }
            armResults.push('扫荡');
        } else {
        // 回到枢纽广场：不在枢纽就先一路往北（沿途把走廊 3 间的基德仆从清掉）
        if (!(await atHub(page))) {
            const r = await northToHubClearing(page);
            corridorKills = r.kills;
            if (!r.ok) {
                console.log('未能到达枢纽广场，退出');
                await page.screenshot({ path: 'kidd-hub-fail.png' }).catch(() => {});
                await browser.close();
                return;
            }
        }
        if (corridorKills) armResults.push(`走廊: ${corridorKills}杀`);
        console.log('到达枢纽广场，剩余', await remainMin(page), '分钟');

        // 三线遍历全程兜住异常（2026-11-16）：任何一线出问题都只告警，不中断后续对账与领奖。
        try {
            for (const arm of ARMS) {
                if (STOP_WALK) { console.log('人物战死并已复活 → 停止走图，直接去领奖'); break; }
                const r = await runArm(page, arm);
                if (r.code === 'notHub') {
                    console.log('不在枢纽广场，中止');
                    break;
                }
                if (r.code === 'noTime') {
                    console.log(`剩余${r.left}分钟，不足5分钟，不再开新线`);
                    break;
                }
                if (r.code === 'noExit') {
                    console.log(`[${arm.label}] 枢纽处无${arm.dir}向出口，跳过`);
                    armResults.push(`${arm.label}: 无入口`);
                    continue;
                }
                totalKills += r.kills;
                armResults.push(`${arm.label}: ${r.kills}杀/${r.rooms}间`);
                console.log(`[${arm.label}] 已回到枢纽广场，累计${totalKills}杀，剩余${await remainMin(page)}分钟`);
                if (!r.back) {
                    console.log(`[${arm.label}] 返回枢纽失败，中止`);
                    break;
                }
            }
        } catch (e) {
            console.log(`::warning::三线遍历异常（${e.message}）→ 不中断，继续对账与领奖`);
            armResults.push(`异常: ${e.message}`);
            await page.screenshot({ path: 'kidd-arm-error.png' }).catch(() => {});
        }

        // ---- 数量对账（★ 只做诊断与补怪，绝不阻断领奖）----
        // 用户要求（2026-11-15）：副本限时 60 分钟，领奖是大头，宁可少杀也必须领到。
        // 所以这里的策略是：时间够就回扫一遍补怪；时间不够就带着缺口直接领奖，只打 ::warning::。
        let totalAll = corridorKills + totalKills;
        if (!swept && !NO_CLAIM && totalAll < KIDD_EXPECT) {
            const left = await remainMin(page);
            const gap = KIDD_EXPECT - totalAll;
            const canRescan = left === null || left >= RESCAN_MIN_LEFT;
            if (canRescan) {
                console.log(`⚠ 对账 ${totalAll}/${KIDD_EXPECT}，差 ${gap} 只 → 回扫一遍补怪（剩余${left}分钟）`);
                let recov = 0;
                try {
                    for (const arm of ARMS) {
                        const r = await runArm(page, arm, '补扫·');
                        if (r.code !== 'ok') { console.log(`[补扫] 中止（${r.code}）`); break; }
                        recov += r.kills;
                        if (!r.back) break;
                    }
                } catch (e) {
                    console.log(`::warning::回扫异常（${e.message}）→ 不阻断领奖，带着已有击杀数去领奖`);
                }
                if (recov) {
                    totalKills += recov;
                    armResults.push(`补扫: ${recov}杀`);
                    console.log(`回扫补回 ${recov} 只，累计 ${corridorKills + totalKills}/${KIDD_EXPECT}`);
                } else {
                    console.log('回扫一圈没补到怪（怪可能确实没刷出来）');
                }
                totalAll = corridorKills + totalKills;
            } else {
                console.log(`⚠ 对账 ${totalAll}/${KIDD_EXPECT}，差 ${gap} 只，剩余仅${left}分钟（<${RESCAN_MIN_LEFT}）→ 不回扫，直接领奖`);
            }
        }
        if (swept) console.log('已扫荡，跳过数量对账');
        else if (totalAll >= KIDD_EXPECT) console.log(`✔ 对账 ${totalAll}/${KIDD_EXPECT} 全清`);
        else console.log(`::warning::基德对账 ${totalAll}/${KIDD_EXPECT}，缺 ${KIDD_EXPECT - totalAll} 只（不阻断，照常领奖）`);

        console.log('各线结果:', armResults.join(' | '),
            `| 总击杀: ${corridorKills + totalKills}（走廊${corridorKills} + 三线${totalKills}）`,
            '| 剩余', await remainMin(page), '分钟');
        }

        const armsOk = armResults.filter(r => r.includes('杀/')).length;
        const allArmsDone = swept || (armsOk === 3);

        // 领取奖励（★ 领奖优先：不设「三线全走完」门槛）
        // 2026-11-16 用户追问「领奖优先，就算没有全部杀完也该领奖，为什么没领」——
        // 这里原来写的是 `allArmsDone && 页面有领取奖励`，等于「少杀一条线就不领」，
        // 跟用户的要求正好相反。现在只认一件事：页面上有没有「领取奖励」这个入口。
        // 杀多少只、走完几条线，只作为日志证据，绝不作为领奖条件。
        pageText = await getPageText(page);
        if (!allArmsDone && !NO_CLAIM) console.log(`::warning::三线只完成 ${armsOk}/3 → 按「领奖优先」照常领奖`);
        let toastConfirmed = false;      // 领奖明细里已看到本副本奖励项（硬证据）
        if (NO_CLAIM) {
            const ci = pageText.indexOf('副本条件');
            const cj = pageText.indexOf('回到起点', ci);
            console.log('NO_CLAIM 模式：不领奖、不退出，留副本内待人工查验');
            console.log('条件行:', ci >= 0 ? pageText.substring(ci, cj > ci ? cj : ci + 120) : '(未见)');
            await page.screenshot({ path: 'kidd-no-claim.png' }).catch(() => {});
        } else if (pageText.includes('领取奖励')) {
            // ★ 领奖明细 toast 只活 1~2 秒，**必须在点「领取奖励」之前就挂轮询**（11-19 实证：
            //   点完 sleep(1500) 再去读，toast 早消失了 → 只能拿「次数已用尽」这种弱证据）。
            const toastP = drain.readRewardToast(page, 9000).catch(() => '');
            // 领奖循环：一层层关弹窗，直到「领取奖励」消失或已离开副本页。
            // 只点一次「确定」在弹窗叠层时会半途而废（炼器窟 boss(0) 实证）。
            let got = false;
            for (let round = 1; round <= 5; round++) {
                pageText = await getPageText(page);
                if (!pageText.includes('副本条件')) { got = true; break; }
                if (!pageText.includes('领取奖励')) { got = true; break; }
                console.log(`领取奖励（第 ${round} 轮）...`);
                if (!(await drain.clickByText(page, '领取奖励'))) {
                    console.log('「领取奖励」点不到');
                    break;
                }
                await sleep(2000);
                // 点「确定」的同时抓奖励明细（toast 是点完确定才弹、只活一两秒，见 dungeon-recover.js）
                await drain.dismissPopups(page, { log: console.log });
                await sleep(2000);
            }
            const toast = (await toastP) || '';
            if (toast) {
                console.log('领奖明细：' + toast);
                // ★ 明细原文就是最硬的证据（11-19 22:44 实测原文：
                //   `获得经验*1333332，铜币*50000，藏宝图碎片*15`）——直接按「物品名 ×数量」解析，
                //   数量 ≥ 期望值即到账；一次给 15 / 16 / 20 都认，不写死「0→1」。
                const gotItems = {};
                for (const n of Object.keys(KIDD_REWARDS)) {
                    const m = toast.replace(/\s+/g, '').match(new RegExp(n + '[×*x](\\d+)'));
                    if (m) gotItems[n] = Number(m[1]);
                }
                const hit = Object.keys(gotItems).filter((n) => gotItems[n] >= KIDD_REWARDS[n]);
                if (hit.length) {
                    toastConfirmed = true;
                    console.log('✔ 领奖到账（明细原文）: ' + hit.map((n) => `${n}×${gotItems[n]}（需 ${KIDD_REWARDS[n]}）`).join('，'));
                } else if (Object.keys(gotItems).length) {
                    console.log('::warning::明细里数量不足: ' + Object.keys(gotItems).map((n) => `${n}×${gotItems[n]}（需 ${KIDD_REWARDS[n]}）`).join('，'));
                } else {
                    console.log('（明细里没有本副本奖励项，可能只结算了经验/铜币）');
                }
            }
            pageText = await getPageText(page);
            if (got && !pageText.includes('副本条件')) {
                // 领完退回入口页，再点副本就显示「次数为 0」= 今天这一次确实用掉了
                const ev = drain.claimEvidenceIn(pageText);
                if (ev === 'used') console.log('奖励已领取，已退回副本入口页（次数已显示 0）');
                else if (ev === 'available') console.log('奖励已领取，已退回副本入口页 —— 但次数还在，领奖可能没结算掉');
                else console.log('奖励已领取，已退出副本');
            } else if (!pageText.includes('领取奖励')) {
                console.log('奖励已领取（领取奖励入口已消失），仍在副本页');
            } else {
                console.log('领奖失败：「领取奖励」仍在，页面:', pageText.substring(0, 300).replace(/\s+/g, ' '));
                await page.screenshot({ path: 'kidd-claim-fail.png' }).catch(() => {});
            }
        } else {
            console.log('::warning::未看到领取奖励入口 → 领不到（页面/条件未满足），页面:', pageText.substring(0, 300));
            await page.screenshot({ path: 'kidd-claim-fail.png' }).catch(() => {});
        }

        // ★ 背包差值对账（补充证据，11-19 用户指定）：开打前基线 vs 领奖后，只看**增量**。
        //   基线的 0 / 1 / 7 都无所谓；一次给 15 / 16 / 20 都算到账，**不写死「0→1」**。
        //   ★ 藏宝图碎片在包裹「材料」页里读得到（11-25 海盗王日志实证 528→533(+5)），
        //     所以基德这一条是真能对上的，不是摆设。11-19 那次 dump 读不到是旧版读数只看到了第一屏。
        if (bagBefore && !NO_CLAIM) {
            // ★ 11-25 修：必须先回城市主视图。包裹按钮只在主视图上有，领完奖人停在「基德的宝藏」
            //   入口页时读包裹会全返回 null（null 当 0 算）→ 拿基线的 528 去减 0 = 负数，
            //   打成「背包增量不足」的假告警。
            if (await drain.backToCityView(page, { txt: getPageText, log: console.log })) {
                const need = KIDD_REWARDS;
                const names = Object.keys(need);
                const after = await readBagItems(page, names);
                const show = (v) => (v === null || v === undefined ? '缺失(0)' : v);
                const num = (v) => (v === null || v === undefined ? 0 : v);   // 背包里没有该条目 = 数量 0
                const delta = {};
                for (const n of names) delta[n] = num(after[n]) - num(bagBefore[n]);
                console.log('[对账] ' + names.map((n) => `${n} ${show(bagBefore[n])}→${show(after[n])}(${delta[n] >= 0 ? '+' : ''}${delta[n]})`).join(' / '));
                const hit = names.filter((n) => delta[n] >= need[n]);
                // 两次都没读到（包裹没打开 / 数量真的是 0）→ 才算「无法对账」
                const seen = names.filter((n) => bagBefore[n] !== null || after[n] !== null);
                if (hit.length) {
                    console.log('✔ 领奖到账（背包增量）: ' + hit.map((n) => `${n} +${delta[n]}（需 +${need[n]}）`).join('，'));
                } else if (!seen.length) {
                    console.log('（基线、回读都没读到「藏宝图碎片」→ 本次无法用背包对账，以明细原文为准）');
                } else if (toastConfirmed) {
                    // 明细原文已是硬证据时，增量没体现只作说明，不推翻结论（碎片可能刚被合成藏宝图用掉）
                    console.log('（明细原文已确认到账，但背包没见 +' + need[names[0]] + '—— 可能碎片已被合成/使用，以明细为准）');
                } else {
                    console.log('::warning::背包增量不足（' + names.map((n) => `${n} +${delta[n]}`).join('，')
                        + '，需 ' + names.map((n) => `${n} +${need[n]}`).join('，') + '）');
                }
            }
        }

    } catch (e) {
        console.error('错误:', e.message);
        // ★ 异常兜底领奖（2026-11-16）：走到这里说明前面某步异常退出了，但人很可能还在副本里、
        // 条件也已经满足（11-16 就是 36 杀 > 基德手下:20 却没领）。领奖是大头 →
        // 异常路径也要尽力领一次，绝不把奖励丢掉。这里只做「页面有入口就点」，不猜任何条件。
        if (!NO_CLAIM) {
            try {
                let t = await getPageText(page);
                if (t.includes('领取奖励')) {
                    console.log('异常兜底：页面仍有「领取奖励」→ 尽力领一次');
                    for (let round = 1; round <= 5; round++) {
                        t = await getPageText(page);
                        if (!t.includes('领取奖励')) break;
                        if (!(await drain.clickByText(page, '领取奖励'))) { console.log('异常兜底：「领取奖励」点不到'); break; }
                        await sleep(2000);
                        await drain.dismissPopups(page, { log: console.log });
                        await sleep(2000);
                    }
                    t = await getPageText(page);
                    console.log(t.includes('领取奖励') ? '::warning::兜底领奖后「领取奖励」仍在' : '异常兜底领奖完成（入口已消失或已退出副本）');
                } else {
                    console.log('异常兜底：页面没有「领取奖励」入口（可能已领过或不在副本页）');
                }
            } catch (e2) {
                console.log('::warning::异常兜底领奖也没走通：' + e2.message);
            }
        }
        await page.screenshot({ path: 'kidd-error.png' }).catch(() => {});
    } finally {
        await browser.close();
    }
}

run();

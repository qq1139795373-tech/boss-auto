// 奔月秘境 · 小号批量（进本 → DFS 全图清怪 → 领奖）
//
// 用法：
//   ACCOUNTS="coldwind0,coldwind1,coldwind2,coldwind8" GAME_PASSWORD=*** node bymj-batch.js
//   MAX_SEC=3300   硬兜底秒数（从进程启动算）。**正常不由它决定**：走图的主判据是
//                  页面上的「副本剩余时间」，剩 6 分钟才停手领奖；走完全图则自然结束。
//                  3300 只在 timeLeft 读不到时防止无限走图（2026-11-21 用户：
//                  「自动任务没有必要省时间，打完副本拿材料才是正道」）。
//   CLAIM=0        不领奖（默认领）
//
// 铁律：
//   1) 本地手跑时大号别和用户同时在线（抢会话会顶掉用户）。CI 每个 runner 独立会话，
//      tasks.js 逐号传 ACCOUNTS，大号也跑（11-22 实测 783~1025s，会打 boss 月神）。
//   2) 领奖优先：时间不够、补药失败、回退失败，都停止走图并立刻领奖，
//      绝不因为「没清干净」而放弃奖励（用户 11-15 明确：领奖是大头）。
//   3) 不点「退出副本」，不点「重置副本」「奖励兑换」。
//   4) ★ 3 条止损判据（2026-12-10 coldwind8 白跑 51 分钟的教训，实现在 ./bymj-guard.js）：
//      · 剩余时间按**进本读数建的绝对截止**计时（页面读数会冻结在同一个数，不能只信它）；
//      · 同一只怪连打 20 刀页面文本零变化 = 客户端无响应 → 停手换怪，连续 2 间都清不动 → 整趟止损；
//      · 没有「领取奖励」不是一句 no-button：条件剩余数没清到 0 时副本**根本不渲染**这个按钮，
//        如实报 conds-not-met 并列出还差哪几种，不再把它当「界面异常」含糊过去。
const { chromium } = require('playwright');
const { clickLogin } = require('../login-click.js');
const daily = require('../daily.js');
const drain = require('../dungeon-recover.js');
// 背包读数与账号锁：与 kidd.js / hdwang-batch.js 共用同一份实现（11-19 统一）
const { createBagReader, evTo } = require('../bag-read.js');
const acct = require('../acct-lock.js');
// 止损判据（剩余时间冻结 / 怪打不结算 / 条件未清）都在这个小模块里，纯函数可单测
const guard = require('./bymj-guard.js');

const { LOGIN_URL: URL } = require('../game-url.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 页面文本也套硬超时：page.evaluate 不受 setDefaultTimeout 约束，超时会整趟静默挂死（11-19 22:25 实证）
const txt = (page) => Promise.race([daily.getPageText(page), evTo(12000)]);

const ACCOUNTS = (process.env.ACCOUNTS || '').split(',').map((s) => s.trim()).filter(Boolean);
// ★ 密码统一走 account-pass（11-22）：本脚本一份 PASSWORD 服务整串 ACCOUNTS，
//   而大号 coldwind 与小号 coldwindN 密码不同 → 混类列表直接报错，绝不拿错密码去登。
const pass = require('../account-pass.js');
// ★ 缺参数必须以非 0 退出（11-22 随入库一起改）：原来只 console.log 一句再 return，
//   tasks.js 会把它当成功（exit=0），日志里「没有 ACCOUNTS」淹没在几百行里，等于整步静默空转。
if (!ACCOUNTS.length) { console.log('::error::没有 ACCOUNTS'); process.exit(2); }
try { pass.assertSameClass(ACCOUNTS); }
catch (e) { console.log('::error::' + e.message); process.exit(2); }
const PASSWORD = pass.resolveOrExit(ACCOUNTS[0]).password;
const MAX_SEC = Number(process.env.MAX_SEC || 3300);
// ★ 奔月秘境通关奖励（11-19 22:58 逐副本点详情页实抓，表在 hdwang-local/hdwang-batch.js:36）：
//   奔月副本箱 ×1 / 浴火之蝶 ×1 / 藏宝图碎片 ×10。三者任一数量达标即算到账。
//   箱子是主证据（回城后读背包比 +1），明细原文是第二证据 —— 两条独立，缺一条不影响另一条。
const BYMJ_REWARDS = { '奔月副本箱': 1, '浴火之蝶': 1, '藏宝图碎片': 10 };
const CLAIM = process.env.CLAIM !== '0';
const TEAM_NAME = process.env.BYMJ_TEAM || '一起战斗吧！';

// 只认完整怪物名（结尾锚定，避免把房间名 月影池 / 月神祭坛 当怪）
const MON_RE = /^(月岩巨人|宫守卫|玉兔精|月宫守卫|玉鳞兽|星河渔夫|鹊桥喜鹊|桂木灵卫|星衍术士|影月|月龙|月神侍女|月神)(\((?:boss|BOSS)\))?$/;
const isMon = (t) => MON_RE.test(t);
// ★ 2026-11-17 用户明确的两条副本机制：
//   ① 副本内只有 1 次复活机会；
//   ② 复活之后再次死亡 = 副本直接失败，页面只剩「退出」、不再渲染「领取奖励」→ 这趟白打。
// 小号血池上限扛不住「月神(boss)」的单刀（冷0/冷2/冷8 三个号死在完全同一点：33 间/78 杀，
// 月神祭坛清掉 4 个侍女后打 boss，血池归零→补 1 个小体力宝→回战斗→下一刀就死→复活→再死→失败）。
// 而「月神」不在 5 项条件里（条件是 桂木灵卫/月神侍女/月龙/星衍术士/影月），跳过它不影响 5/5 的达成。
// ★ 但要认清代价（用户 2026-11-17 补充）：月神**有几率掉落重要道具**，副本之所以设置得难打就是因为它。
//   所以「跳过」不是最优解，是小号的止损解：不跳 = 大概率死 = 整趟作废（连条件奖都没）；跳 = 稳拿条件奖、放弃那份掉落。
//   大号战力高，正常打，不跳。以后小号战力够了，用 BYMJ_FIGHT_BOSS=1 一键放开，不用改代码。
const isBossMon = (t) => /^月神\s*([(（]\s*boss\s*[)）])?$/i.test(t);
const skipBoss = () => process.env.BYMJ_FIGHT_BOSS === '1' ? false : /^coldwind\d+$/i.test(ACC);

const ROOM_SUF = ['月道', '鹊桥', '星河渡口', '玉兔菜园', '桂木桥', '月影池', '月神祭坛', '副本入口', '菜园'];
const CONDS = ['桂木灵卫', '月神侍女', '月龙', '星衍术士', '影月'];
const OPP = { 东: '西', 西: '东', 南: '北', 北: '南' };
const DXY = { 东: [1, 0], 西: [-1, 0], 南: [0, 1], 北: [0, -1] };

let ACC = '';
let T0 = Date.now();
const el = () => Math.round((Date.now() - T0) / 1000);
const log = (...a) => console.log(`[${ACC}][${el()}s]`, ...a);

function conds(t) {
    const o = {};
    for (const c of CONDS) {
        const m = t.match(new RegExp(c + '\\s*[:：]\\s*(\\d+)'));
        o[c] = m ? Number(m[1]) : null;
    }
    return o;
}
const condStr = (o) => CONDS.map((c) => `${c}:${o[c] === null ? '?' : o[c]}`).join(' ');
const allZero = (o) => CONDS.every((c) => o[c] === 0);
function timeLeft(t) {
    const m = t.match(/副本剩余时间\s*[：:]\s*(\d+)\s*分钟/);
    return m ? Number(m[1]) : null;
}

async function gotoGame(page, n = 3) {
    for (let i = 1; i <= n; i++) {
        try { await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 }); return; } catch (e) { await sleep(3000); }
    }
    throw new Error('打开失败');
}
// ★ page.evaluate 不受 setDefaultTimeout 约束，渲染进程一忙就无限等（11-19 22:25 卡死 4 分钟实证）
//   → 所有 evaluate 都套 Promise.race 硬超时，超时由上层 catch 兜住转去领奖，而不是整趟静默挂死。
async function leaves(page) {
    return Promise.race([page.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll('body *')) {
            if (el.children.length) continue;
            const s = (el.textContent || '').trim();
            if (!s || s.length > 34) continue;
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            out.push({ t: s, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), a: r.width * r.height });
        }
        return out;
    }), evTo(12000)]);
}
async function clickLeaf(page, s, exact = true) {
    const l = (await leaves(page)).filter((x) => (exact ? x.t === s : x.t.includes(s))).sort((a, b) => a.a - b.a)[0];
    if (!l) return false;
    await page.mouse.click(l.x, l.y);
    return true;
}
// mouse 点不动就用 DOM click 兜底（uni-app 的部分按钮只吃合成事件）
async function jsClick(page, s, exact = true) {
    return Promise.race([page.evaluate(({ s, exact }) => {
        const hit = Array.from(document.querySelectorAll('body *')).filter((el) => {
            if (el.children.length) return false;
            const t = (el.textContent || '').trim();
            if (exact ? t !== s : !t.includes(s)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        }).sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
        })[0];
        if (!hit) return false;
        hit.click();
        return true;
    }, { s, exact }), evTo(10000)]).catch(() => false);
}
async function clickHard(page, s, exact = true) {
    const before = await txt(page);
    if (await clickLeaf(page, s, exact)) {
        await sleep(2400);
        if ((await txt(page)) !== before) return true;
    }
    const r = await jsClick(page, s, exact);
    if (r) await sleep(2600);
    return r;
}
function roomName(ls) {
    const c = ls.filter((l) => !l.t.includes('：') && !l.t.includes(':') && ROOM_SUF.some((s) => l.t === s));
    return c.length ? c[0].t : '?';
}

// ★ 2026-12-22 00:00 两处实证（cw2 / cw8 奔月双双没跑成）：
//   ① cw2：点登录后页面正在跳转，page.$$('input') 抛「Execution context was destroyed」
//      → 旧代码没 catch，异常直接冒到 runAccount 整趟判 exception；其实等页面稳定再登就行。
//   ② cw8：登录成功、点「进入游戏」(1207,172) 后按钮消失、连续 7 轮 60s 始终没到主界面
//      → 旧代码只走一次 enterMain 就判登录失败；5 分钟后镇妖塔同账号重登，点同一个坐标 5s 就进去了。
//      → 改成 enterMain 失败后重开页面再试（会话在 localStorage，reload 不会丢），最多 3 次。
async function login(page, account) {
    const MAX_MAIN = 3;
    let mainTry = 0;
    const tryEnterMain = async (rounds, pauseMs) => {
        if (mainTry >= MAX_MAIN) return false;
        mainTry++;
        const ok = await daily.enterMain(page, { rounds, pauseMs, log: (m) => log(m) }).catch(() => false);
        if (ok) return true;
        const pt = (await txt(page).catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
        log(`点「进入游戏」后 ${rounds} 轮仍未进主界面（第 ${mainTry}/${MAX_MAIN} 次），当前页面: ${pt || '(空)'}`);
        return false;
    };
    const reopen = async () => {
        log('重开页面再试（会话在 localStorage，reload 后应停在选角页/主界面）');
        await gotoGame(page).catch(() => {});
        await sleep(3000);
    };
    for (let a = 1; a <= 10; a++) {
        try {
            const ins = await page.$$('input');
            if (ins.length < 2) {
                const t = await txt(page);
                // ★ 2026-11-25 实证（CI 补跑冷号）：这里原来把「进入游戏」也当登录成功，
                //   人明明停在**选角页**就 return true，没点进主界面。后果是紧接着的背包基线
                //   （bag-read 要求页面有「当前城市」）连挂 5 次、每次都 0.7s 秒回，
                //   基线丢了 → 领奖对账没有比较值 → 这游戏又不弹「领奖明细」→ 必然「到账未证实」。
                //   所以「进入游戏」只能算**已登录**，必须再走 daily.enterMain 点进主界面。
                if (t.includes('你看到') || t.includes('当前城市')) return true;
                if (t.includes('进入游戏')) {
                    log('已登录但停在选角页 → 点「进入游戏」进主界面');
                    if (await tryEnterMain(6, 3500)) return true;
                    if (mainTry >= MAX_MAIN) return false;
                    await reopen(); continue;
                }
                await gotoGame(page); await sleep(3000); continue;
            }
            await ins[0].fill(account); await ins[1].fill(PASSWORD);
            await clickLogin(page);
            await sleep(3000);
            const t = await txt(page);
            if (t.includes('进入游戏') || t.includes('你看到') || t.includes('当前城市')) {
                log('登录成功');
                // 进游戏统一走 daily.enterMain：原来 8 轮 clickText 后无条件 return true，
                // 没进游戏也算登录成功，奔月整趟对着空页面点房间。
                if (await tryEnterMain(8, 4000)) return true;
                if (mainTry >= MAX_MAIN) return false;
                await reopen(); continue;
            }
            log(`登录重试 ${a}`);
        } catch (e) {
            // 页面正在跳转/元素被替换时 fill/click/page.$$ 都可能抛错：等稳定后重来，不整趟判死
            log(`登录第 ${a} 次异常（${String((e && e.message) || e).split('\n')[0]}）→ 等页面稳定后重试`);
            await sleep(3000);
        }
    }
    return false;
}

async function fight(page, name) {
    if (!(await clickLeaf(page, name, true))) {
        if (!(await jsClick(page, name, true))) return false;
    }
    await sleep(1400);
    // 有的怪（月龙这类）点一次不开面板：先看是否有确认框，再补一次 JS 点击
    let t0 = await txt(page);
    if (!t0.includes('攻击') && !t0.includes('关闭')) {
        for (const w of ['确定', '确认', '挑战']) {
            if (t0.includes(w) && (await clickHard(page, w, true).catch(() => false))) { log(`  ${name}: 点了「${w}」`); await sleep(1400); break; }
        }
        t0 = await txt(page);
    }
    if (!t0.includes('攻击') && !t0.includes('关闭')) {
        await jsClick(page, name, true);
        await sleep(1400);
    }
    let hits = 0;
    let heals = 0;
    // ★ 2026-12-10 coldwind8 实证：客户端失联时战斗面板一直挂着「攻击」，点 90 刀页面纹丝不动，
    //   每只白烧 27 秒 ×3 次 ×20 多间。所以按「页面文本零变化」判无响应，20 刀就停手（~6 秒）。
    let lastT = '';
    let streak = 0;
    for (let a = 0; a < 90; a++) {
        const t = await txt(page);
        if (t.includes('关闭')) { await clickLeaf(page, '关闭', true); await sleep(350); return true; }
        if (t.includes('攻击')) {
            streak = guard.nextStreak(lastT, t, streak);
            lastT = t;
            if (streak >= guard.FROZEN_HITS) {
                log(`  ⚠ ${name} 连打 ${streak + 1} 刀页面文本零变化（客户端无响应）→ 停手，换下一只`);
                await clickLeaf(page, '关闭', true).catch(() => {});
                await sleep(600);
                return 'frozen';
            }
            // ★ 血池 0 必须立刻补药，不许「先试几刀」（用户 2026-11-15 纠正）：
            //   有的怪攻击力很高，等打几刀人就被砍死 —— 2026-11-16 coldwind0 就是血池 0 还硬打，
            //   人物死亡后页面只渲染「复活」，副本条件 5/5 全 0 却**没有「领取奖励」**，
            //   223 杀白打、奖励领不到。死亡 = 副本失败，比浪费一个体力宝严重得多。
            // 血池 0 的处理（2026-11-20 用户要求 + 冷0 实证 + 22:45 二次修正）：
            //   ① 还有体力宝 → 撤退补药再打（最优，血池回来就能正常出刀）；
            //   ② 补不成——不管是「体力宝真用光」还是「包裹打不开/没切到药水页」这类界面故障
            //      —— 一律当作没有药，转「硬打模式」：不再逐只开背包，继续出刀，
            //      人被打死由 clearRoom / dfs 复活一次，复活后立刻去领奖。
            //      用户原话「没有体力宝的情况下可以杀到死，复活一次领取奖励」「就算没读到请假设就没有药水了」。
            if (drain.readBlood(t) === 0) {
                const act = drain.bloodAction({
                    blood: 0, hardMode: HARD_FIGHT, healedOnce: heals >= 1, healReason: '',
                });
                if (act === 'heal') {
                    heals++;
                    log(`  [血池] ${name}: 血池 0，撤退补药...`);
                    const h = await drain.healBlood(page, { tag: `补血池·${name}`, inDungeon: true, log: (m) => log('  ' + m) });
                    if (h.ok) {
                        if (!(await clickLeaf(page, name, true))) { log(`  ⚠ ${name} 补药后点不回这只怪`); return false; }
                        await sleep(700);
                        continue;
                    }
                    HARD_FIGHT = true;
                    if (drain.bloodItemGone(h.reason)) {
                        log('  ⚔ 体力宝已用光 → 转硬打模式（继续出刀，战死则复活一次领奖）');
                    } else {
                        log(`  ::warning::${name} 补药失败（${h.reason}）→ 按「没有体力宝」硬打，不放弃这只`);
                    }
                }
            }
            await clickLeaf(page, '攻击', true); hits++; await sleep(280); continue;
        }
        await sleep(450);
        const t2 = await txt(page);
        if (!t2.includes('攻击') && !t2.includes('关闭')) {
            await sleep(900);
            const t3 = await txt(page);
            if (!t3.includes('攻击') && !t3.includes('关闭')) break;
        }
    }
    log(`  ⚠ ${name} 未出结算（${hits} 刀）`);
    await clickLeaf(page, '关闭', true).catch(() => {});
    return false;
}

async function clearRoom(page, tag) {
    let failSame = 0, lastName = '';
    const skip = new Set();   // 本间已判「打不出结算」的怪：换上另一只试，不再跟同一只死磕
    for (let k = 0; k < 20; k++) {
        const ls = await leaves(page);
        // ★ 死亡即处理（用户 2026-11-17：副本内只有 1 次复活机会，复活后再死 = 副本失败只剩「退出」）。
        //   dfs 只在**进入新房间**时查「复活」，人死在当前房间时要空转十几轮「回不去（位置漂移）」
        //   才被发现（冷2/冷8 实测 21 秒），这期间页面一直挂着死亡状态。这里每轮先查，死立刻复活并停图。
        if (ls.some((l) => l.t === '复活')) {
            log('  ✖ 人物死亡 → 立刻复活（复活机会只有 1 次，不再打任何怪）');
            const rv = await tryRevive(page);
            if (rv.ok) { log('  ✔ 复活成功，停止清怪，去领奖'); st.reason = 'revived'; }
            else {
                log(`  ::error::复活失败（${rv.why}）→ 本趟作废；` +
                    (rv.why === 'no-item' ? '复活机会已用掉，二次死亡领不到奖励' : ''));
                st.reason = 'dead';
            }
            stopAll = true;
            return false;
        }
        // ★ 打击优先级（用户 2026-11-17）：「月神侍女」是 5 项条件之一，和「月神(boss)」同一个房间。
        //   必须先清侍女再碰 boss：先打 boss 会把血池耗在非条件目标上，侍女没打完 → 条件不满 → 奖励缩水。
        //   排序固定为 条件怪(0) → 其他普通怪(1) → boss(2)，boss 永远最后，不依赖页面渲染顺序。
        //   注意 月神侍女 必须先于 boss 命中 CONDS，否则会被误判成 boss（isBossMon 用整名锚定，不会串）。
        const pri = (t) => (CONDS.some((c) => t.startsWith(c)) ? 0 : (isBossMon(t) ? 2 : 1));
        let mons = ls.filter((l) => isMon(l.t)).sort((a, b) => (pri(a.t) - pri(b.t)) || (a.a - b.a));
        if (skip.size) mons = mons.filter((m) => !skip.has(m.t));
        if (skipBoss()) {
            const bosses = mons.filter((m) => isBossMon(m.t));
            if (bosses.length) {
                log(`  [${tag}] 跳过副本 boss ${bosses.map((m) => m.t).join(',')}（小号扛不住；不在条件里，但**它的掉落也一并放弃**）`);
                mons = mons.filter((m) => !isBossMon(m.t));
            }
        }
        if (!mons.length) {
            if (!skip.size) { st.noResp = 0; return true; }
            // 本间所有怪都打不出结算 = 这一间没能清干净。连续两间这样 → 判客户端失联，止损
            st.noResp = (st.noResp || 0) + 1;
            log(`  ⚠ 本间 ${skip.size} 种怪全打不出结算（连续第 ${st.noResp} 间）`);
            if (st.noResp >= guard.FROZEN_STOP) {
                log(`::warn::连续 ${st.noResp} 间怪都打不出结算（客户端无响应）→ 停止走图，不在空页面上逐间空转`);
                st.reason = 'no-response';
                stopAll = true;
                return false;
            }
            return false;
        }
        log(`  [${tag}] 剩 ${mons.length}: ${mons.map((m) => m.t).join(',')}`);
        const target = mons[0].t;
        const r = await fight(page, target);
        if (r === 'frozen') {
            // 无响应时不重试同一只（重试只是再烧 6 秒），换另一只
            skip.add(target);
            log(`  ⚠ ${target} 无响应 → 换这只之外的怪试`);
            await sleep(400);
            continue;
        }
        const ok = r === true;
        // ★ 击杀只认「真清掉这只」：旧写法失败也 st.kills++，于是「90 刀未出结算 → 重打一次成功」
        //   被算成 2 只（11-22 cw1 的 [1,13] 玉鳞兽、cw6 的 [4,10] 各多计 1），
        //   汇总里才出现 119/120 交替的假差异 —— 120 不是多杀一只，是同一只被数了两遍。
        if (ok) { st.kills++; st.noResp = 0; failSame = 0; }
        else {
            failSame = lastName === target ? failSame + 1 : 1;
            lastName = target;
            if (failSame >= 3) { log(`  ⚠ ${target} 连续 ${failSame} 次打不开，跳过这只`); return false; }
        }
        await sleep(400);
    }
    return false;
}
async function exits(page) {
    const ls = await leaves(page);
    return ls.filter((l) => /^(东|南|西|北)：/.test(l.t)).map((l) => l.t);
}
async function move(page, dir) {
    const ls = await leaves(page);
    const p = ls.filter((l) => new RegExp('^' + dir + '：').test(l.t)).sort((a, b) => a.a - b.a)[0];
    if (!p) return false;
    await page.mouse.click(p.x, p.y);
    await sleep(3000);
    return true;
}

// 硬打模式：体力宝真的用光时不再逐只开背包，继续出刀（战死由复活逻辑处理后去领奖）
let HARD_FIGHT = false;
let st = { rooms: 0, kills: 0, healFail: 0, reason: '', noResp: 0, deadline: null, tlLast: null, tlSince: 0, tlWarned: false };
let stopAll = false;

async function dfs(page, x, y, depth) {
    if (stopAll || st.needRestart) return;
    st.visited.add(`${x},${y}`);
    const ls = await leaves(page);
    const nm = roomName(ls);
    let t = await txt(page);
    const tl = timeLeft(t);
    log(`(${x},${y}) ${nm} | 深${depth} | ${condStr(conds(t))} | 剩${tl}分`);
    // ★ 2026-12-10 coldwind8：剩余时间读数会**冻结**（同一趟里 42 分卡了 38 分钟真时间）。
    //   所以进本第一次读到就在那一刻把「剩 6 分」换算成绝对时刻，之后按它计时；
    //   显示长期不降只告警一次，别每间刷屏。
    if (tl !== null && st.deadline === null) {
        st.deadline = guard.deadlineFrom(tl);
        log(`[计时] 进本剩 ${tl} 分 → 剩 ${guard.STOP_MIN_LEFT} 分停手（按绝对时刻计，显示冻结也不影响）`);
    }
    if (tl !== null) {
        if (tl !== st.tlLast) { st.tlLast = tl; st.tlSince = Date.now(); }
        else if (!st.tlWarned && Date.now() - st.tlSince > 180000) {
            st.tlWarned = true;
            log(`::warning::剩余时间读数停在 ${tl} 分已超 3 分钟（显示疑似冻结）→ 改按进本时建立的绝对截止计时`);
        }
    }
    if ((Date.now() - T0) / 1000 > MAX_SEC) { log('::warn::硬兜底到点（正常应先由副本剩 6 分钟触发），停止走图'); st.reason = 'timeout'; stopAll = true; return; }
    if (st.deadline !== null && Date.now() >= st.deadline) { log(`::warn::到绝对截止时刻（进本 ${st.tlLast} 分 − ${guard.STOP_MIN_LEFT} 分 = 该领奖了），停止走图`); st.reason = 'dungeon-deadline'; stopAll = true; return; }
    if (tl !== null && tl <= guard.STOP_MIN_LEFT) { log(`::warn::副本剩 ${tl} 分钟，停止走图`); st.reason = 'dungeon-time'; stopAll = true; return; }
    if (st.healFail >= 3) { log('::warn::连续补药失败 3 次，停止走图'); st.reason = 'no-blood'; stopAll = true; return; }
    // 死亡处理（用户 2026-11-16 明确）：页面有「复活」= 已经死了。
    //   ★ 副本里只能复活一次，再次死亡就复活不了（会提示「道具不足」）。
    //   ★ 死了就复活 → 直接领奖，不管怪清没清干净（领奖是大头）。
    //   ★ 死亡状态下副本不渲染「领取奖励」，不复活就一个奖励都拿不到（2026-11-16 coldwind0 实证）。
    if (ls.some((l) => l.t === '复活')) {
        const rv = await tryRevive(page);
        if (rv.ok) {
            log('✔ 复活成功 → 停止走图，立刻去领奖（不再清怪）');
            st.reason = 'revived';
        } else {
            log(`::error::复活失败（${rv.why}）→ 停止走图；` +
                (rv.why === 'no-item' ? '本副本已复活过一次，二次死亡无法复活，今天的奖励领不到了' : ''));
            st.reason = 'dead';
        }
        stopAll = true;
        return;
    }
    if (depth > 80) { log('::warn::深度超 80，停止'); st.reason = 'depth'; stopAll = true; return; }

    st.rooms++;
    if (!(await clearRoom(page, `${x},${y}`))) log('  ⚠ 本间没清干净，继续走');
    if (stopAll) return;   // 死亡/复活后 clearRoom 已置 stopAll，别再读出口白打一行日志
    const ex = await exits(page);
    log(`  出口: ${ex.join(' / ') || '(无)'}`);

    for (const e of ex) {
        if (stopAll || st.needRestart) return;
        const dir = e[0];
        const [dx, dy] = DXY[dir];
        const nx = x + dx, ny = y + dy;
        if (st.visited.has(`${nx},${ny}`)) continue;
        if (!(await move(page, dir))) {
            log(`  ⚠ 点不动 ${dir}`);
            st.moveFail = guard.moveFailStep(st.moveFail, false);
            // ★ 2026-12-13 cw1：只剩「点不动 + 回不去」两种失败、连到无路时，DFS 会安静收工，
            //   剩余 53 分钟也直接放弃。连续 8 次说明页面位置已不可信 → 回起点重扫（不在此处继续递归）。
            if (st.moveFail >= guard.MOVE_FAIL_RESTART) {
                log(`::warning::移动层连续失败 ${st.moveFail} 次（点不动/回不去）→ 判页面位置失效，回起点重扫`);
                st.reason = 'move-stuck';
                st.needRestart = true;
                return;
            }
            continue;
        }
        st.moveFail = guard.moveFailStep(st.moveFail, true);
        st.backFail = 0;
        await dfs(page, nx, ny, depth + 1);
        if (stopAll || st.needRestart) return;
        let back = await move(page, OPP[dir]);
        if (!back) { await sleep(1200); back = await move(page, OPP[dir]); }
        if (!back) {
            // 回退失败不终止整趟：继续从这个房间探索，宁可坐标偏移也要把新房间走一遍
            log(`  ⚠ 回不去 ${OPP[dir]}（位置漂移），继续探索`);
            st.backFail = (st.backFail || 0) + 1;
            st.moveFail = guard.moveFailStep(st.moveFail, false);
            // ★ 2026-11-23 冷0 实证：这个计数原来只加不清、阈值只有 4，一次连续漂移就让整趟收工
            //   （44 间 / 94 杀 vs 其它号 57 间 / 119 杀，而且当时还剩 51 分钟）。
            //   现在是「连续」语义：① 任何一次成功移动（进入或回退）都清零；
            //   ② 阈值 4 → 8；③ 触发时只放弃**当前这条分支**，累计 3 条分支漂移才整趟收工。
            //   ★ 12-13 起 moveFail（点不动 + 回不去）先到 8 就回起点重扫，这条分支收工只剩
            //     「重扫额度已用完 / 重扫失败」时才会真正成为终点。
            if (st.moveFail >= guard.MOVE_FAIL_RESTART) {
                log(`::warning::移动层连续失败 ${st.moveFail} 次（点不动/回不去）→ 判页面位置失效，回起点重扫`);
                st.reason = 'move-stuck';
                st.needRestart = true;
                return;
            }
            if (st.backFail >= 8) {
                st.drift = (st.drift || 0) + 1;
                log(`  ⚠ 连续回退失败 ${st.backFail} 次（漂移分支 ${st.drift}/3）→ 放弃这条分支，保留其它出口`);
                st.backFail = 0;
                if (st.drift >= 3) { log('  ⚠ 3 条分支都漂移，收工'); st.reason = 'stuck'; stopAll = true; }
                return;
            }
        } else {
            st.backFail = 0;
            st.moveFail = guard.moveFailStep(st.moveFail, true);
        }
    }
}

// 让页面重新回到「副本内」视图：
//   reload（uni-app 会话在 localStorage，通常直接回到副本内）→ 不在就按页面状态重登 → 再不在就重新进本。
// 副本进本状态是服务端持久的（memory 铁律：不能乱退本），所以这条路不消耗每日次数。
async function backToDungeonView(page) {
    const inDungeon = (t) => !!(t && t.includes('副本条件') && t.includes('回到起点'));
    let t = await txt(page).catch(() => '');
    if (inDungeon(t)) return true;
    log('[重扫] 页面不在副本视图 → reload 重载');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(6000);
    t = await txt(page).catch(() => '');
    if (inDungeon(t)) return true;
    if (t.includes('进入游戏')) {
        await daily.enterMain(page, { rounds: 6, pauseMs: 3500, log: (m) => log('[重扫] ' + m) }).catch(() => false);
        await sleep(2500);
    } else if (!t.includes('当前城市')) {
        if (!(await login(page, ACC))) { log('::warning::[重扫] reload 后登录失败'); return false; }
        await sleep(2500);
    }
    t = await txt(page).catch(() => '');
    if (inDungeon(t)) return true;
    if (!(await enterDungeon(page))) { log('::warning::[重扫] 重新进本失败'); return false; }
    return inDungeon(await txt(page).catch(() => ''));
}

// 走图没走完（移动层连续失败 / 走完但条件没清）→ 回起点重扫一次。
// 这两类失败几乎都在**位置感知**（坐标漂移、页面冻结），回到起点把位置重建，累积的 visited 清空重来。
async function maybeRescan(page) {
    const t0 = await txt(page).catch(() => '');
    const why = st.needRestart ? 'restart' : 'finish';
    if (!guard.needRescan({
        why, reason: st.reason, allCondZero: allZero(conds(t0)),
        rescanned: st.rescanned, minutesLeft: timeLeft(t0),
    })) return false;
    st.rescanned = true;
    log(`[重扫] 触发（${why === 'restart' ? '移动层连续失败' : `走图收尾 reason=${st.reason || '正常走完'}`}，` +
        `条件 ${condStr(conds(t0))}）→ 回起点重新走图`);
    if (!(await backToDungeonView(page))) { log('::warning::[重扫] 恢复不到副本视图，按当前状态收工'); return false; }
    if (!(await clickLeaf(page, '回到起点', true)) && !(await jsClick(page, '回到起点', true))) {
        log('::warning::[重扫] 找不到「回到起点」');
        return false;
    }
    await sleep(3000);
    // 「回到起点」可能带确认框：这时页面上「回到起点」没了、只剩「确定」
    const tp = await txt(page).catch(() => '');
    if (!tp.includes('回到起点') && tp.includes('确定')) {
        await clickLeaf(page, '确定', true).catch(() => {});
        await sleep(2500);
    }
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(1200);
    const t = await txt(page).catch(() => '');
    if (!t.includes('副本条件')) { log('::warning::[重扫] 回起点后不在副本视图'); return false; }
    log(`[重扫] 已回到起点 | ${condStr(conds(t))} | 剩${timeLeft(t)}分`);
    st.visited.clear();
    st.firstRooms = st.rooms;
    st.rooms = 0; st.moveFail = 0; st.backFail = 0; st.drift = 0; st.needRestart = false;
    await dfs(page, 0, 0, 0);
    return true;
}

// 扫荡（12-17 公告：奔月副本新增扫荡）：进本后页头有「扫荡」→ 一键清完 → 直接去领奖；
//   没有入口 / 点击失败 / 没出结果 → 返回 false，调用方照旧走 DFS 全图手动清怪。
//   判据同炼器窟/基德：页面出现「扫荡收获/扫荡成功」= 扫荡已生效，弹窗关不掉也不能当失败。
async function trySweep(page) {
    let t = await txt(page);
    for (let i = 0; i < 5 && !t.includes('扫荡'); i++) {
        await sleep(2000);
        t = await txt(page);
    }
    if (!t.includes('扫荡')) { log('未见扫荡入口 → 走 DFS 手动清怪'); return false; }
    log('发现扫荡入口，点击扫荡...');
    let ok = await clickLeaf(page, '扫荡', true);
    if (!ok) ok = await jsClick(page, '扫荡', true);
    if (!ok) { log('扫荡入口点击失败 → 走 DFS 手动清怪'); return false; }
    let tt = '';
    for (let w = 0; w < 8; w++) {
        await sleep(1000);
        tt = await txt(page);
        if (tt.includes('扫荡收获') || tt.includes('扫荡成功')) break;
    }
    if (!tt.includes('扫荡收获') && !tt.includes('扫荡成功')) {
        log('扫荡没出结果（' + tt.replace(/\s+/g, ' ').slice(0, 120) + '）→ 走 DFS 手动清怪');
        return false;
    }
    const closed = await drain.closeSweepPopup(page, { log });
    if (!closed) log('::warning::「扫荡收获」弹窗关不掉 → 扫荡本身已成功，领奖前再补关');
    log('扫荡成功，跳过 DFS 走图');
    return true;
}

// 进本：长安 → 广场 → 嫦娥仙子 → 奔月秘境 → 建队（如需）→ 进入副本
async function enterDungeon(page) {    let t = await txt(page);
    if (t.includes('副本条件') && t.includes('回到起点')) {
        log('已在副本内（续跑）；本趟没有进本前背包基线，领奖只认「领奖明细」/「今日已完成」');
        return true;
    }

    if (!t.includes('当前城市：长安')) {
        log('不在长安，出航…');
        log('sailTo: ' + (await daily.sailTo(page, '长安').catch((e) => 'err ' + e.message)));
        await sleep(2500); await page.keyboard.press('Escape').catch(() => {}); await sleep(1000);
        t = await txt(page);
        if (!t.includes('当前城市：长安')) { log('::error::到不了长安'); return false; }
    }
    if (!t.includes('嫦娥仙子')) {
        log('城内地图 → 广场');
        await clickLeaf(page, '城内地图', false); await sleep(2600);
        if (!(await clickLeaf(page, '广场', true))) { log('::error::城内地图里找不到广场'); return false; }
        await sleep(3200);
    }
    await clickLeaf(page, '嫦娥仙子', false); await sleep(2600);
    if (!(await clickLeaf(page, '奔月秘境', true))) { log('::error::嫦娥仙子旁没有奔月秘境地标'); return false; }
    await sleep(4200);

    t = await txt(page);
    if (t.includes('今日已完成')) { log('今日已完成（次数已用）'); st.reason = 'already-done'; return false; }
    // 队伍目标不一致：普通队伍打不了副本 → 查看队伍 → 退出(队员)/解散(队长) → 回入口 → 创建队伍
    // ★ 2026-12-18 cw2 实证：点完「退出」后入口页仍显示「队伍目标不一致 / 队长选择进入副本」→ 退队没生效，
    //   旧代码照样直接点「进入副本」白等 40s 判 enter-fail。现在每轮退队后按页面状态确认（guard.teamState）：
    //   仍是 mismatch 就重走入口再退（最多 guard.TEAM_LEAVE_TRIES 次），仍不行立刻报 team-stuck 不再盲等。
    for (let tryNo = 1; tryNo <= guard.TEAM_LEAVE_TRIES && guard.teamState(t) === 'mismatch'; tryNo++) {
        log(`队伍目标不一致 → 查看队伍（第${tryNo}/${guard.TEAM_LEAVE_TRIES}次）`);
        if (!(await clickHard(page, '查看队伍', true))) { st.reason = 'no-teamview'; return false; }
        let tt = await txt(page);
        log('队伍面板: ' + tt.replace(/\s+/g, ' ').slice(0, 160));
        // ★ 11-25 修：面板刚弹出时整块还是「加载中」，既没有「退出」也没有「解散」，
        //   原来在这里直接判 error 退出（冷8 今天 72s 就这么废掉了当天那次奔月）。
        //   现在等它加载完再判：最多再读 5 次，每次 2 秒（用户 11-25：这种等待重读一律 2s×5）。
        // ★ 12-23 cw1 实证：面板打开后有时只渲染出「队伍」标题（既无「加载中」也无「队伍列表」），
        //   旧代码把它当“不是加载态”立刻 break → 判 no-leave-btn 整趟作废。
        //   现在只要还没出现「退出/解散」就一直 2s×5 重读，不再按「加载中/队伍列表」提前退出等待。
        for (let w = 0; w < 5 && !tt.includes('退出') && !tt.includes('解散'); w++) {
            log(`队伍面板还没有退出/解散按钮，等一下（${w + 1}/5）`);
            await sleep(2000);
            tt = await txt(page);
            log('队伍面板: ' + tt.replace(/\s+/g, ' ').slice(0, 160));
        }
        let left = false;
        if (tt.includes('退出')) {
            log('是队员 → 退出');
            await clickHard(page, '退出', true); await sleep(1800);
            for (const w of ['确定', '确认']) { if (await clickHard(page, w, true).catch(() => false)) { log('退出确认'); break; } }
            left = true;
        } else if (tt.includes('解散')) {
            log('是队长 → 解散');
            await clickHard(page, '解散', true); await sleep(1800);
            for (const w of ['确定', '确认']) { if (await clickHard(page, w, true).catch(() => false)) { log('解散确认'); break; } }
            left = true;
        }
        if (!left) { log('::error::队伍面板既没有退出也没有解散'); st.reason = 'no-leave-btn'; return false; }
        await sleep(2000);
        // 关掉队伍面板回游戏
        await page.mouse.click(19, 20).catch(() => {});
        await sleep(2200);
        t = await txt(page);
        // 退队后还在 mismatch（退队没生效）或不在奔月入口 → 重走 嫦娥仙子 → 奔月秘境 刷新入口状态
        if (guard.teamState(t) === 'mismatch' || !t.includes('奔月秘境')) {
            log(`退队后${guard.teamState(t) === 'mismatch' ? '仍显示队伍目标不一致' : '不在奔月入口'} → 重走奔月入口`);
            if (!t.includes('嫦娥仙子')) {
                if (await clickHard(page, '城内地图', false)) await sleep(2600);
                if (await clickHard(page, '广场', true)) await sleep(3200);
            }
            await clickHard(page, '嫦娥仙子', false); await sleep(2600);
            await clickHard(page, '奔月秘境', true); await sleep(4200);
            t = await txt(page);
        }
        log('退队后入口页: ' + t.replace(/\s+/g, ' ').slice(0, 200));
    }
    if (guard.teamState(t) === 'mismatch') {
        log(`::error::退队 ${guard.TEAM_LEAVE_TRIES} 次后仍是队伍目标不一致，放弃本趟`);
        st.reason = 'team-stuck';
        return false;
    }
    if (guard.teamState(t) === 'need-create') {
        log('创建队伍');
        await clickHard(page, '创建队伍', false); await sleep(2600);
        const inputs = await page.$$('input');
        if (inputs.length) { await inputs[0].fill(TEAM_NAME).catch(() => {}); await sleep(500); }
        await clickHard(page, '确定', true);
        await sleep(3200);
        t = await txt(page);
    }

    log('点「进入副本」');
    await clickHard(page, '进入副本', false);
    await sleep(2600);
    for (const w of ['确定', '确认']) { if (await clickLeaf(page, w, true).catch(() => false)) { log('点了 ' + w); await sleep(2200); break; } }
    for (let i = 0; i < 20; i++) {
        await sleep(2000);
        const t3 = await txt(page);
        if (t3.includes('副本条件') && t3.includes('回到起点')) { log(`已进本（约 ${(i + 1) * 2}s）`); return true; }
    }
    log('::error::进本失败');
    log((await txt(page)).replace(/\s+/g, ' ').slice(0, 400));
    st.reason = 'enter-fail';
    return false;
}

// 点「确认复活么？」弹窗里的按钮。
// 实测（2026-11-16 coldwind0）：mouse.click / locator.click / elementHandle.click 全都没反应，
// 只有 dispatch touchstart+touchend（再补 pointer/mouse 序列）才真正触发这个 uni 弹窗。
// 通用触摸版按钮点击：不限弹窗标题。2026-11-17 冷6 实证——领奖确认框
// 「领取奖励后默认退出副本，是否领取奖励？」的「确定」只认触摸序列，
// clickLeaf 的合成鼠标事件返回 true 但弹窗纹丝不动（tapDialogOk 写死了「确认复活」，够不着）。
async function tapOkByTouch(page, word = '确定') {
    return Promise.race([page.evaluate((w) => {
        const cands = [...document.querySelectorAll('body *')].filter((el) => {
            if (el.children.length) return false;
            if ((el.textContent || '').trim() !== w) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
        if (!cands.length) return false;
        const t = cands[cands.length - 1];   // 后渲染的弹窗在最上层
        const r = t.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const mk = (type) => new TouchEvent(type, {
            bubbles: true, cancelable: true,
            touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: t, clientX: cx, clientY: cy })],
            targetTouches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: t, clientX: cx, clientY: cy })],
            changedTouches: [new Touch({ identifier: 1, target: t, clientX: cx, clientY: cy })],
        });
        for (const type of ['touchstart', 'touchend']) { try { t.dispatchEvent(mk(type)); } catch (e) { } }
        const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            t.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, word), evTo(10000)]).catch(() => false);
}

async function tapDialogOk(page, word = '确定') {
    return page.evaluate((word) => {
        const all = Array.from(document.querySelectorAll('body *'));
        const hit = all.filter((el) => (el.textContent || '').includes('确认复活'));
        if (!hit.length) return false;
        let box = hit[0];
        for (const el of hit) if (el.getBoundingClientRect().height < box.getBoundingClientRect().height) box = el;
        const t = Array.from(box.querySelectorAll('*')).find((el) => (el.textContent || '').trim() === word);
        if (!t) return false;
        const r = t.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const mk = (type) => new TouchEvent(type, {
            bubbles: true, cancelable: true,
            touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: t, clientX: cx, clientY: cy })],
            targetTouches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: t, clientX: cx, clientY: cy })],
            changedTouches: [new Touch({ identifier: 1, target: t, clientX: cx, clientY: cy })],
        });
        for (const type of ['touchstart', 'touchend']) { try { t.dispatchEvent(mk(type)); } catch (e) { } }
        const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            t.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, word).catch(() => false);
}

// 死亡复活（用户 2026-11-16 明确）：
//   ★ 副本里能复活一次，第二次死亡复活会提示「道具不足」，那就真的救不回来了。
//   ★ 所以一看到「复活」就马上复活，复活后立刻领奖，不管怪清没清干净。
// 返回 {ok, why}
async function tryRevive(page) {
    const l0 = (await leaves(page)).filter((l) => l.t === '复活').sort((a, b) => a.a - b.a)[0];
    if (!l0) return { ok: false, why: 'not-dead' };
    log('  [复活] 点「复活」');
    await page.mouse.click(l0.x, l0.y);
    await sleep(2600);
    let t = await txt(page);
    if (!t.includes('确认复活')) {
        log('  [复活] 没弹确认框，页面: ' + t.replace(/\s+/g, ' ').slice(0, 160));
        return { ok: false, why: 'no-dialog' };
    }
    log('  [复活] 弹「确认复活么？」→ 点「确定」');
    await tapDialogOk(page, '确定');
    await sleep(3200);
    t = await txt(page);
    if (t.includes('道具不足')) return { ok: false, why: 'no-item' };
    let ls = await leaves(page);
    if (!ls.some((l) => l.t === '复活')) return { ok: true, why: '' };
    log('  [复活] 弹窗还在 → 再点一次「确定」');
    await tapDialogOk(page, '确定');
    await sleep(3000);
    t = await txt(page);
    if (t.includes('道具不足')) return { ok: false, why: 'no-item' };
    ls = await leaves(page);
    return ls.some((l) => l.t === '复活') ? { ok: false, why: 'still-dead' } : { ok: true, why: '' };
}

// 背包读数统一在 ../bag-read.js（与基德 / 海盗王同一份）：
//   · 网格视图 + CDP 触摸滑动 + 两种数量格式 —— 旧实现用 mouse.wheel 滚不动，只读到第一屏，
//     箱数会假读成 0（11-19 已验证 wheel 对包裹列表完全无效）；
//   · 返回里带 opened 标记，用来区分「包裹没打开=读失败（null）」和「打开了但没这条=真的 0 个」。
const bag = createBagReader({ getPageText: txt, log: (...a) => log(...a) });

// 读背包「宝箱」页里「奔月副本箱」的数量（只能在主界面做）。读失败返回 null，绝不抛异常。
async function readBymjBox(page) {
    const r = await bag.readBagItemsVerbose(page, ['奔月副本箱']);
    if (!r.opened) return null;                        // 包裹都没打开 → 读失败
    const v = r.items['奔月副本箱'];
    return v === null || v === undefined ? 0 : v;       // 打开着但没这条 → 真有 0 个
}

// 领奖（领奖优先：条件没全 0 也点，奖励按已达成条件结算）
async function claim(page) {
    let t = await txt(page);
    const ls = await leaves(page);
    const hasBtn = ls.some((l) => l.t === '领取奖励');
    if (!hasBtn) {
        // 2026-11-16 实证：人物死亡时页面只有「复活/回到起点/退出副本」，**绝不渲染「领取奖励」**。
        // 这是「条件全 0 却领不到奖」的唯一原因，必须写进日志，别再当成「页面没入口」糊过去。
        const dead = ls.some((l) => l.t === '复活');
        const c = conds(t);
        // ★ 2026-12-10 分清两种「没按钮」：条件没清完时副本根本不渲染这个按钮（cw8 1/1/0/1/1 → 无按钮；
        //   cw1、11-17 cw6 条件全 0 → 有按钮），这才是「白跑」的真实原因，不是界面异常。
        const blk = guard.claimBlock(c, dead, CONDS);
        if (blk.reason === 'dead') {
            log('::error::人物处于死亡状态（页面有「复活」）→ 副本不渲染「领取奖励」，奖励领不到；' +
                '根因是血池 0 时没有立刻补药、被怪打死');
            return { ok: false, reason: 'dead' };
        }
        if (blk.reason === 'conds-not-met') {
            log(`⚠ 页面上没有「领取奖励」：5 项条件还差 ${blk.left.map((k) => `${k}×${c[k] === null ? '?' : c[k]}`).join('、')}` +
                '（条件剩余数没清到 0 时副本不渲染该按钮，本趟拿不到条件奖）');
            return { ok: false, reason: 'conds-not-met', left: blk.left };
        }
        log('⚠ 页面上没有「领取奖励」，但条件已清完、人也活着 → 真·界面异常（客户端可能失联）');
        return { ok: false, reason: 'no-button' };
    }
    log(`点「领取奖励」（当前条件 ${condStr(conds(t))}）`);
    // ★ 2026-11-25：明细 toast 只活 1~2 秒，**必须在点「领取奖励」之前把轮询挂上**。
    //   11-17 那句「这个副本根本不弹领奖明细」是读数时机问题：旧代码点完之后才去页面文本里
    //   match（现在的兜底那行），toast 早消失了。hdwang 表里奔月的奖励是
    //   「奔月副本箱 ×1 / 浴火之蝶 ×1 / 藏宝图碎片 ×10」，明细本来是弹的。
    const toastP = drain.readRewardToast(page, 9000).catch(() => '');
    await clickLeaf(page, '领取奖励', true);
    await sleep(2500);
    let clicked = '';
    for (const w of ['确定', '确认', '知道了']) {
        if (await clickLeaf(page, w, true).catch(() => false)) { clicked = w; break; }
    }
    if (clicked) { log('点了 ' + clicked); await sleep(2500); }
    // 弹窗还在（冷6 的典型形态）→ 用触摸序列重点一次
    if (/是否领[取奖]|确认领|是否退出/.test(await txt(page))) {
        log('⚠ 确认框仍在 → 改用触摸序列点「确定」');
        await tapOkByTouch(page, '确定');
        await sleep(2800);
        if (/是否领[取奖]|确认领|是否退出/.test(await txt(page))) {
            log('⚠ 触摸也没关掉 → 再点一次');
            await tapOkByTouch(page, '确定');
            await sleep(2800);
        }
    }
    t = await txt(page);
    const toastRaw = (await toastP) || '';
    const toast = (toastRaw || (t.match(/领奖明细[^]{0,300}/) || [''])[0]).replace(/\s+/g, ' ').slice(0, 300);
    if (toast) log('领奖明细: ' + toast);
    // ★ 明细原文判据（2026-11-25，与基德/炼器窟/附魔秘境/海盗王同一口径）：
    //   按「物品名 ×数量」解析，任一到账物数量 ≥ 期望值即算到账，不写死「0→1」。
    const toastItems = {};
    if (toast) {
        const flatToast = toast.replace(/\s+/g, '');
        for (const n of Object.keys(BYMJ_REWARDS)) {
            const m = flatToast.match(new RegExp(n + '[×*x](\\d+)'));
            if (m) toastItems[n] = Number(m[1]);
        }
    }
    const hitItems = Object.keys(toastItems).filter((n) => toastItems[n] >= BYMJ_REWARDS[n]);
    if (hitItems.length) log('✔ 领奖到账（明细原文）: ' + hitItems.map((n) => `${n}×${toastItems[n]}（需 ${BYMJ_REWARDS[n]}）`).join('，'));
    await sleep(2500);
    t = await txt(page);
    // 领奖成功的真实形态（2026-11-16 coldwind1/2 实证）：点完「领取奖励 → 确定」后，
    // 人直接被传出副本、回到长安城内（页面出现「当前城市：」且不再有「副本条件」）。
    // 所以不能再只认「今日已完成」——那个字只在入口页显示，副本内领奖后根本看不到。
    const backToTown = !t.includes('副本条件') && t.includes('当前城市：');
    // ★ 到账只认硬证据：toast「领奖明细」，或入口/页面明确写「今日已完成」。
    //   「点完确定就被传出副本回城」只是现象，条件不足被踢出副本也会这样，
    //   不能当成功判据（2026-11-16 四个号全靠这条已导致一次误报）。
    let done = t.includes('今日已完成') || hitItems.length > 0;
    let why = hitItems.length ? `明细原文 ${hitItems.map((n) => `${n}×${toastItems[n]}`).join('、')}`
        : (done ? '页面显示「今日已完成」' : '');
    // ★ 硬证据（2026-11-17 coldwind1 实证，2026-11-25 修正）：11-17 记的是「领奖后根本不弹领奖明细」，
    //   实际是**读数太晚**——旧代码点完「确定」才去页面文本里 match，toast 早消失了。现在点领奖之前
    //   就挂了 readRewardToast 轮询，明细能抓到。冷1 那天点确定被传回长安、无 toast，但背包箱子是 2 个
    //   （11-16 + 当天各 1）→ 确实到账。所以两条证据并行：明细原文，或回城后箱数比进本前多。
    // ★ 2026-11-25 第二次修：这一段原来挂在 `!done` 上，明细一确认就整段跳过 → 日志里永远没有
    //   `[对账]` 行、汇总只剩 `奔月箱:8->?`。现在只要回城就读一次：明细已确认时箱数没增加
    //   只作说明（箱子可能已被开启/用掉），不推翻结论；明细没确认时才按硬证据判。
    if (backToTown) {
        const after = await readBymjBox(page);
        const hasBase = st.boxBefore !== null && st.boxBefore !== undefined;
        if (after !== null) {
            st.boxAfter = after;
            if (!hasBase) {
                // ★ 2026-11-25：基线丢了也别放弃读数——至少把回城后的实际箱数记下来，
                //   人肉一看就知道该不该补，比一句「读不到」有用。但没有基线就证不了 +1，
                //   仍按未证实处理（不冒充成功）。
                log(`[对账] 没有进本前基线，回城后背包「奔月副本箱」= ${after} 个（无法做 +1 对比）`);
            } else {
                log(`[对账] 背包「奔月副本箱」${st.boxBefore} → ${after}`);
                if (after > st.boxBefore) { done = true; why = `背包箱数 ${st.boxBefore}→${after}`; }
                else if (done) log('（明细原文已确认到账，箱数没增加 → 箱子可能已被开启/用掉，不推翻结论）');
                else log('::warning::箱数没有增加 → 这次领奖可能没到账（或箱子被用掉了一个）');
            }
        } else if (done) {
            log('[对账] 明细已确认到账，但回城后背包读数失败（本次没有箱数佐证）');
        } else {
            log('[对账] 背包读数失败，退回只看 toast');
        }
    }
    if (done) log(`✔ 已领奖（${why}）`);
    else if (backToTown) log('::warning::点了确定、人被传出副本回城，但**没有「领奖明细」也读不到背包箱数**→ 到账未证实（也可能是条件不足被踢出）');
    else log('⚠ 点完了，但没看到结算证据（既没回城也没「今日已完成」）');
    if (!done) log('页面: ' + t.replace(/\s+/g, ' ').slice(0, 400));
    return { ok: done, reason: done ? '' : (backToTown ? 'unverified' : 'no-done-marker'), toast, box: st.boxAfter };
}

async function runAccount(account) {
    ACC = account;
    T0 = Date.now();
    st = {
        rooms: 0, kills: 0, healFail: 0, reason: '', visited: new Set(), claimed: null, boxBefore: null, boxAfter: null, swept: false,
        noResp: 0, deadline: null, tlLast: null, tlSince: 0, tlWarned: false,
        moveFail: 0, needRestart: false, rescanned: false,
    };
    stopAll = false;
    // 同账号互斥：这个号正被别的脚本跑着（任务流程 / 基德 / 海盗王 / 探针）就不登，
    // 两个会话同时在线会互相顶号，两边都白跑（11-19 两个批量脚本抢号也是这么互相拖死的）。
    const lock = acct.acquire(account, { tag: 'bymj-batch.js' });
    if (!lock.ok) {
        log(`::warning::${account} 正被${acct.describe(lock.st)}占用 → 跳过（不登录）`);
        return { rooms: 0, kills: 0, reason: 'locked', claimed: null, boxBefore: null, boxAfter: null };
    }
    log('==== 开始 ====');
    const browser = await chromium.launch({ headless: true });
    const page = await (await browser.newContext()).newPage();
    try {
        await gotoGame(page); await sleep(3000);
        if (!(await login(page, account))) { st.reason = 'login-fail'; log('::error::登录失败'); return st; }
        await sleep(3000);
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(1200);

        // 进本前在主界面记背包「奔月副本箱」基线（领奖后用它做硬对账，见 claim）
        // ★ 2026-11-23：冷6 / 冷2 都在这里读到「读取失败」——当时页面正好是一层加载壳
        //   （紧接着就是「回城失败」「白屏恢复 reload」）。基线丢了，后面领奖只能靠 toast，
        //   toast 一错过就变成「到账未证实」。所以读失败要等页面就绪后重试，别一次定生死。
        for (let r = 1; r <= 5; r++) {
            st.boxBefore = await readBymjBox(page);
            if (st.boxBefore !== null) break;
            if (r < 5) {
                // ★ 2026-11-25：光按 Escape 救不回来——人停在选角页时 Escape 什么也不做，
                //   5 次重试全在同一个空页面上打转。先确认「是否在主界面」，不在就先点进游戏。
                const pt = await txt(page).catch(() => '');
                const atMain = pt.includes('当前城市');
                log(`[基线] 背包读取失败（第${r}/5次）${atMain ? '' : '，页面不在主界面'}，重试...`);
                if (!atMain) {
                    const ok = await daily.enterMain(page, { rounds: 3, pauseMs: 2500, log: (m) => log('[基线] ' + m) }).catch(() => false);
                    log(`[基线] 进主界面${ok ? '成功' : '失败'}`);
                    if (!ok) { await page.keyboard.press('Escape').catch(() => {}); }
                    await sleep(1200);
                } else {
                    await sleep(2500);
                    await page.keyboard.press('Escape').catch(() => {});
                    await sleep(800);
                }
            }
        }
        log(`[基线] 背包「奔月副本箱」= ${st.boxBefore === null ? '读取失败（重试 5 次仍失败）' : st.boxBefore + ' 个'}`);
        if (st.boxBefore === null) {
            // ★ 2026-11-25：读不到时必须把当时的页面留下来，否则事后只能猜。
            //   已知两种形态：① 登录后停在选角页/被弹窗挡着（没有「当前城市」）；
            //   ② 登录时人还在上一趟没退出的副本里（有「副本条件」，本来就开不了包裹）。
            const pt = (await txt(page).catch(() => '')).replace(/\s+/g, ' ');
            log(`::warning::[基线] 读不到背包 → 本趟没有对账基准，领奖只能认「领奖明细」；页面: ${pt.slice(0, 180)}`);
        }
        await sleep(1000);

        if (!(await enterDungeon(page))) return st;
        await sleep(1200);

        // 扫荡优先（12-17 公告：奔月新增扫荡）：有入口扫完直接去领奖；没有就照旧 DFS 全图
        st.swept = await trySweep(page);
        if (!st.swept) {
            await dfs(page, 0, 0, 0);
        } else {
            // 弹窗若还残留，领奖前再补关一次，别让它盖住「领取奖励」
            if (!(await drain.closeSweepPopup(page, { log }))) log('::warning::领奖前补关「扫荡收获」仍失败');
        }
        // ★ 2026-12-13 cw1：走图收尾不等于该领奖——移动层失联或条件没清完时先回起点重扫一次
        //   （只重扫一次；死亡/到点/时间不够不重扫，见 guard.needRescan）
        await maybeRescan(page);

        let t = await txt(page);
        log(`==== 走图结束：房间 ${st.rooms} 间${st.firstRooms ? `（重扫前 ${st.firstRooms} 间）` : ''} / 击杀 ${st.kills} 只 / 用时 ${el()}s / 剩 ${timeLeft(t)} 分 ====`);
        st.condsEnd = condStr(conds(t));
        log(`条件 ${st.condsEnd}`);
        await page.screenshot({ path: `bymj-batch-${account}.png`, fullPage: true }).catch(() => {});

        if (CLAIM) st.claimed = await claim(page);
        else log('CLAIM=0，不领奖');
        return st;
    } catch (e) {
        log('异常: ' + e.message);
        st.reason = 'exception';
        return st;
    } finally {
        await browser.close().catch(() => {});
        acct.release(account);          // 本号跑完立刻放锁，下一个号不受影响
    }
}

async function main() {
    if (!ACCOUNTS.length) { console.log('::error::没有 ACCOUNTS'); return; }
    const out = [];
    for (const a of ACCOUNTS) {
        const r = await runAccount(a);
        out.push({ acc: a, rooms: r.rooms, kills: r.kills, swept: r.swept, reason: r.reason || '-', claim: r.claimed ? (r.claimed.ok ? 'ok' : r.claimed.reason) : 'no', box: `${r.boxBefore === null ? '?' : r.boxBefore}->${r.boxAfter === null || r.boxAfter === undefined ? '?' : r.boxAfter}`, conds: r.condsEnd || '-' });
        await sleep(3000);
    }
    console.log('\n===== 汇总 =====');
    for (const o of out) console.log(`${o.acc}\t方式:${o.swept ? '扫荡' : '手动'}\t房间${o.rooms}\t击杀${o.kills}\t流程:${o.reason}\t条件:${o.conds}\t领奖:${o.claim}\t奔月箱:${o.box}`);
}
main();

const { LOGIN_URL } = require('./game-url.js');
const { chromium } = require('playwright');
// 只读可见节点的页面文本（避免 display:none 残留节点造成的幽灵文案）
const { visibleText } = require('./dungeon-recover.js');

const ACCOUNT = process.env.GAME_ACCOUNT;
const PASSWORD = process.env.GAME_PASSWORD;

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function gotoGame(page, retries = 3) {
    // runner到游戏服务器慢时，等load事件会30s超时；domcontentloaded不等全量资源，失败重试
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
    return await visibleText(page);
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

async function clickExact(page, text, timeout = 3000) {
    try {
        await page.getByText(text, { exact: true }).first().click({ timeout, force: true });
        return true;
    } catch {
        return false;
    }
}

async function clickLeaf(page, text, exactOnly = true) {
    return await page.evaluate(({ t, ex }) => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            if (el.children.length !== 0 || r.width <= 0 || r.height <= 0) return false;
            return ex ? s === t : s.includes(t);
        });
        if (!all.length) return false;
        all.sort((a, b) => a.textContent.trim().length - b.textContent.trim().length);
        const el = all[0];
        const opts = { bubbles: true, cancelable: true, view: window };
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
    }, { t: text, ex: exactOnly });
}

// 点登录按钮：登录页常驻的 uni-toast 遮罩（div.uni-mask, duration 极大）会拦住
// Playwright 的 actionability 检查。旧代码直接 getByText('登录').first().click()
// 在这里被拦满 30 秒后抛错 → 整个任务跳到 catch 静默成功退出
// （2026-11-10 coldwind1 18:00 事故：没收获没播种没浇水没刷订单，run 却是绿的）。
// 改为「叶子节点真实坐标鼠标点击 → 合成事件 → force click(5s)」三级降级，绝不长时间阻塞。
async function clickLoginButton(page) {
    const pos = await page.evaluate(() => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 && s === '登录';
        });
        if (!all.length) return null;
        const r = all[0].getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }).catch(() => null);
    if (pos) {
        await page.mouse.click(pos.x, pos.y).catch(() => {});
        return `坐标(${pos.x},${pos.y})`;
    }
    if (await clickLeaf(page, '登录', true).catch(() => false)) return '合成事件';
    try {
        await page.getByText('登录', { exact: false }).first().click({ force: true, timeout: 5000 });
        return 'force';
    } catch {
        return null;
    }
}

// 点「进入游戏」：与 clickLoginButton 同一个坑 —— getByText('进入游戏',{exact:false}).first()
// 可能命中包着按钮的外层容器，点击落在容器中心而不是按钮上，于是每轮都「点了但没反应」。
// 2026-11-17 coldwind2 18:00 波实证：登录成功后进入游戏连试 10 轮、每轮 37.5 秒全部空转，
// 370 秒后放弃，同一账号 1 分钟后 mail.js 却能进 —— 不是账号问题，是点击没落到按钮上。
// 改为「叶子节点真实坐标 → 合成事件 → force click」三级降级。
async function clickEnterGame(page) {
    const pos = await page.evaluate(() => {
        const all = [...document.querySelectorAll('body *')].filter(el => {
            const s = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && r.width > 0 && r.height > 0 && s === '进入游戏';
        });
        if (!all.length) return null;
        // 选角页的按钮通常后渲染，取最后一个叶子节点
        const r = all[all.length - 1].getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }).catch(() => null);
    if (pos) {
        await page.mouse.click(pos.x, pos.y).catch(() => {});
        return `坐标(${pos.x},${pos.y})`;
    }
    if (await clickLeaf(page, '进入游戏', true).catch(() => false)) return '合成事件';
    try {
        await page.getByText('进入游戏', { exact: false }).first().click({ force: true, timeout: 5000 });
        return 'force';
    } catch {
        return null;
    }
}

// 判断是否已经进到游戏里（主界面/城内地图都能读到这些词）
async function inGameText(page) {
    const t = await getPageText(page);
    return t.includes('进入游戏') || t.includes('你看到') || t.includes('当前城市');
}

async function closePopup(page) {
    await page.mouse.click(10, 10);
    await sleep(500);
    await page.keyboard.press('Escape');
    await sleep(1000);
}

async function grabToast(page, keys, timeout = 3500) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const t = await getPageText(page);
        for (const k of keys) {
            const i = t.indexOf(k);
            if (i >= 0) {
                return t.substring(i, Math.min(t.length, i + 60)).replace(/\s+/g, ' ').trim();
            }
        }
        await sleep(350);
    }
    return null;
}

// 山寨农场地块区「已渲染」判定：顶部看到「一键收获」只说明页面框架出来了。
// 2026-12-16 18:00 cw8 实证：开箱后重进农场，openShanzhai 见到「一键收获」就返回，
// 1ms 后找叶子「播种」得到 none，7 块空地漏种；13 秒后页面才出现「空地(空地) 播种…」。
// 地块区至少出现一处（空地 / 生长 / 可收 / 成熟）才算可操作；顶部统计「播种 0/10」不算。
function farmReady(text) {
    const s = String(text || '');
    if (!s.includes('一键收获')) return false;
    return /空地|生长|可收|成熟/.test(s);
}

// 等地块区渲染：最多 8 次 × 1.5 秒（约 12 秒），与进本/开箱「等渲染」口径一致
async function waitFarmReady(page, tries = 8, gap = 1500) {
    let t = '';
    for (let i = 1; i <= tries; i++) {
        t = await getPageText(page);
        if (farmReady(t)) {
            if (i > 1) console.log(`[山寨] 农场地块等 ${((i - 1) * gap / 1000).toFixed(1)}s 才渲染出来`);
            return true;
        }
        await sleep(gap);
    }
    console.log('[山寨] 农场地块未渲染:', (t || '').substring(0, 100).replace(/\s+/g, ' '));
    return false;
}

async function openShanzhai(page) {
    for (let i = 0; i < 8; i++) {
        let t = await getPageText(page);
        if (t.includes('一键收获')) return await waitFarmReady(page);
        let ok = await clickLeaf(page, '山寨');
        if (!ok) ok = await clickText(page, '山寨', 3000);
        if (!ok) {
            await page.mouse.wheel(0, 600);
            await sleep(800);
            ok = await clickLeaf(page, '山寨');
            if (!ok) ok = await clickText(page, '山寨', 2000);
        }
        await sleep(2000);
        t = await getPageText(page);
        if (t.includes('一键收获')) return await waitFarmReady(page);
    }
    console.log('打开山寨失败:', (await getPageText(page)).substring(0, 200));
    await page.screenshot({ path: 'shanzhai-open-fail.png' }).catch(() => {});
    return false;
}

async function doHarvest(page) {
    let ok = await clickLeaf(page, '一键收获');
    if (!ok) ok = await clickText(page, '一键收获', 3000);
    if (!ok) await jsClick(page, '一键收获');
    const toast = await grabToast(page, ['一键收获完成', '没有可收获的作物']);
    console.log(`[收获] ${toast || '未捕获提示'}`);
    await sleep(1500);
    return toast;
}

async function clickSowButton(page) {
    // 12-16 cw8：地块区未渲染时 evaluate 一次就返回 none → 整步播种判死。
    // 改成轮询等按钮出现（最多 8 次 × 1.5 秒），出现即点，只点一次。
    for (let i = 1; i <= 8; i++) {
        const r = await page.evaluate(() => {
            const cands = [...document.querySelectorAll('body *')].filter(el => {
                const s = (el.textContent || '').trim();
                const r = el.getBoundingClientRect();
                return el.children.length === 0 && s === '播种' && r.width > 0 && r.height > 0;
            });
            if (!cands.length) return 'none';
            let el = cands.find(e => {
                let p = e.parentElement;
                for (let d = 0; d < 5 && p; d++, p = p.parentElement) {
                    if ((p.textContent || '').includes('空地')) return true;
                }
                return false;
            });
            if (!el) el = cands[cands.length - 1];
            const opts = { bubbles: true, cancelable: true, view: window };
            for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
                el.dispatchEvent(new MouseEvent(type, opts));
            }
            return 'clicked';
        });
        if (r === 'clicked') {
            if (i > 1) console.log(`[播种] 播种按钮等 ${((i - 1) * 1.5).toFixed(1)}s 才出现`);
            return 'clicked';
        }
        await sleep(1500);
    }
    return 'none';
}

async function countEmptyPlots(page) {
    // 读不到地块区时返回 -1（未就绪/不在农场页），不能当成「0 块空地」静默跳过
    for (let i = 1; i <= 4; i++) {
        const t = await getPageText(page);
        if (farmReady(t)) {
            return await page.evaluate(() => {
                const cands = [...document.querySelectorAll('body *')].filter(el => {
                    const s = (el.textContent || '').trim();
                    const r = el.getBoundingClientRect();
                    return el.children.length === 0 && s === '播种' && r.width > 0 && r.height > 0;
                });
                let n = 0;
                for (const el of cands) {
                    let p = el.parentElement;
                    for (let d = 0; d < 5 && p; d++, p = p.parentElement) {
                        if ((p.textContent || '').includes('空地')) { n++; break; }
                    }
                }
                return n;
            });
        }
        if (!t.includes('一键收获')) return -1;
        await sleep(1000);
    }
    return -1;
}

async function openSeedDialog(page) {
    const sow = await clickSowButton(page);
    if (sow !== 'clicked') {
        console.log(`[播种] 找不到播种按钮(${sow})`);
        await page.screenshot({ path: 'shanzhai-sow-btn-missing.png' }).catch(() => {});
        return false;
    }
    const start = Date.now();
    while (Date.now() - start < 4000) {
        if ((await getPageText(page)).includes('选择种子')) return true;
        await sleep(300);
    }
    console.log('[播种] 未弹出选择种子对话框');
    await page.screenshot({ path: 'shanzhai-seed-dialog-fail.png' }).catch(() => {});
    return false;
}

async function closeSeedDialog(page) {
    for (let i = 0; i < 3; i++) {
        if (!(await getPageText(page)).includes('选择种子')) return true;
        await clickLeaf(page, '×', false);
        await sleep(400);
        if (!(await getPageText(page)).includes('选择种子')) return true;
        await jsClick(page, '×');
        await sleep(400);
        if (!(await getPageText(page)).includes('选择种子')) return true;
        await page.keyboard.press('Escape');
        await sleep(600);
    }
    return !(await getPageText(page)).includes('选择种子');
}

async function findDurianRow(page) {
    const probe = async () => await page.evaluate(() => {
        const el = [...document.querySelectorAll('body *')].find(e =>
            e.children.length === 0 && (e.textContent || '').includes('榴莲种子'));
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        return true;
    });
    let found = await probe();
    for (let i = 0; i < 5 && !found; i++) {
        await page.mouse.move(640, 360).catch(() => {});
        await page.mouse.wheel(0, 300);
        await sleep(500);
        found = await probe();
    }
    if (!found) return null;
    await sleep(400);
    return await page.evaluate(() => {
        const name = [...document.querySelectorAll('body *')].find(e =>
            e.children.length === 0 && (e.textContent || '').includes('榴莲种子'));
        if (!name) return null;
        let row = name;
        for (let d = 0; d < 6 && row; d++, row = row.parentElement) {
            const hasKey = [...row.querySelectorAll('*')].some(e =>
                e.children.length === 0 && (e.textContent || '').trim() === '一键');
            if (hasKey) return (row.textContent || '');
        }
        return null;
    });
}

async function clickDurianOneKey(page) {
    const clicked = await page.evaluate(() => {
        const name = [...document.querySelectorAll('body *')].find(e =>
            e.children.length === 0 && (e.textContent || '').includes('榴莲种子'));
        if (!name) return 'noseed';
        let row = name;
        for (let d = 0; d < 6 && row; d++, row = row.parentElement) {
            const leaves = [...row.querySelectorAll('*')].filter(e =>
                e.children.length === 0 && (e.textContent || '').trim() === '一键');
            if (leaves.length && (row.textContent || '').includes('榴莲种子')) {
                const el = leaves[0];
                for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
                    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                }
                return 'ok';
            }
        }
        return 'nobtn';
    });
    if (clicked !== 'ok') {
        console.log(`[播种] 点击榴莲一键失败(${clicked})`);
        await page.screenshot({ path: 'shanzhai-seed-click-fail.png' }).catch(() => {});
        return false;
    }
    return true;
}

async function plantAll(page) {
    let empties = await countEmptyPlots(page);
    if (empties < 0) {
        console.log('[播种] 不在山寨农场页，跳过');
        return false;
    }
    if (empties === 0) {
        console.log('[播种] 无空地，跳过');
        return true;
    }
    let stalls = 0;
    // 开箱失败不再一次就整步报废：12-13 coldwind0 就是「开箱没读到包裹」直接 break，
    // 空地 7 块全空、浇水与订单一并崩。允许重试一次，第 2 次仍失败才停。
    let boxFails = 0;
    // 种子选择框打不开同样不一次判死（12-16 cw8：开箱回农场后页面未渲染完就判 none）：
    // 清掉可能半开的弹窗、回农场再等一轮，第 2 次仍失败才停。
    let dialogFails = 0;
    const dialogFail = async () => {
        if (++dialogFails >= 2) {
            console.log('[播种] 连续 2 轮打不开种子选择框，停止');
            return 'stop';
        }
        console.log(`[播种] 种子选择框未弹出（第 ${dialogFails} 次），回农场重试`);
        await closeSeedDialog(page);
        if (!(await openShanzhai(page))) return 'stop';
        return 'retry';
    };
    for (let round = 1; round <= 12 && empties > 0; round++) {
        const prev = empties;
        if (boxFails > 0) {
            // 上一轮开箱失败已把页面带离农场，先回去再继续
            if (!(await openShanzhai(page))) break;
            await sleep(1200);
        }
        if (!(await openSeedDialog(page))) {
            if ((await dialogFail()) === 'stop') break;
            continue;
        }
        dialogFails = 0;
        const rowText = await findDurianRow(page);
        if (!rowText) {
            console.log(`[播种] 第${round}轮: 无榴莲种子(空地${empties})，开顶级种子箱×${empties}`);
            await closeSeedDialog(page);
            if (!(await useTopSeedBoxes(page, empties))) {
                if (++boxFails >= 2) { console.log('[播种] 连续 2 轮开箱失败，停止'); break; }
                console.log(`[播种] 第${round}轮 开箱失败（第 ${boxFails} 次），回农场重试`);
                continue;
            }
            boxFails = 0;
            if (!(await openSeedDialog(page))) {
                if ((await dialogFail()) === 'stop') break;
                continue;
            }
            dialogFails = 0;
        } else {
            const m = rowText.match(/×\s*(\d+)/);
            const count = m ? parseInt(m[1], 10) : null;
            const need = count === null ? 0 : Math.max(0, empties - count);
            if (need > 0) {
                console.log(`[播种] 第${round}轮: 空地${empties} 榴莲×${count}，开顶级种子箱×${need}`);
                await closeSeedDialog(page);
                if (!(await useTopSeedBoxes(page, need))) {
                    if (++boxFails >= 2) { console.log('[播种] 连续 2 轮开箱失败，停止'); break; }
                    console.log(`[播种] 第${round}轮 开箱失败（第 ${boxFails} 次），回农场重试`);
                    continue;
                }
                boxFails = 0;
                if (!(await openSeedDialog(page))) {
                    if ((await dialogFail()) === 'stop') break;
                    continue;
                }
                dialogFails = 0;
            }
        }
        const ok = await clickDurianOneKey(page);
        await closeSeedDialog(page);
        await sleep(1500);
        let after = await countEmptyPlots(page);
        if (after < 0) {
            if (!(await openShanzhai(page))) break;
            after = await countEmptyPlots(page);
        }
        console.log(`[播种] 第${round}轮 一键=${ok}，空地 ${prev}→${after}`);
        empties = after < 0 ? prev : after;
        if (empties > 0) {
            if (empties < prev) {
                stalls = 0;
            } else {
                stalls++;
                if (stalls >= 2) {
                    console.log('[播种] 连续2轮无进展，停止');
                    break;
                }
            }
        }
    }
    if (empties > 0) {
        console.log(`::error::山寨农场: 播种后仍有${empties}块空地未种上榴莲`);
        await page.screenshot({ path: 'shanzhai-not-full.png' }).catch(() => {});
        return false;
    }
    console.log('[播种] 全部空地已种上榴莲');
    return true;
}

// 读地块「生长 X时Y分」的剩余分钟（取最小值）。
// 兼容「1天0时」这种跨天写法：榴莲基础 24h 未浇水时可能直接显示天。
// 读不到（已成熟显示「可收 剩N」/ 页面没渲染）返回 null。
async function readGrowMinutes(page) {
    for (let i = 1; i <= 5; i++) {
        const t = await getPageText(page);
        const re = /生长\s*(?:(\d+)\s*天)?\s*(\d+)\s*时\s*(?:(\d+)\s*分)?/g;
        const mins = [];
        let m;
        while ((m = re.exec(t)) !== null) {
            mins.push((+(m[1] || 0)) * 1440 + (+m[2]) * 60 + (+(m[3] || 0)));
        }
        if (mins.length) return Math.min(...mins);
        await sleep(2000);
    }
    return null;
}

function fmtMin(min) {
    if (min === null || min === undefined) return '未知';
    const d = Math.floor(min / 1440);
    const h = Math.floor((min % 1440) / 60);
    const mi = min % 60;
    return (d ? `${d}天` : '') + `${h}时${mi}分`;
}

async function doWater(page) {
    // ★ 浇水会把榴莲成熟时间从 24h 压到约 21h35m（实测缩短 2h25m）。
    // 这一步没浇上的话，次日 18:00 会差几分钟收不到 → 收菜顺延一天，
    // 所以浇完必须回读地块剩余时间，确认真的缩短了，不行就再浇一次。
    // 参照：2026-11-04 实测 cw0，播种 19:59 + 浇水，20:22 显示「生长 21时12分」。
    let toast = null;
    for (let round = 1; round <= 2; round++) {
        const before = await readGrowMinutes(page);
        let ok = await clickLeaf(page, '一键浇水');
        if (!ok) ok = await clickText(page, '一键浇水', 3000);
        if (!ok) ok = await jsClick(page, '一键浇水');
        console.log(`[浇水] 第${round}轮 点击=${ok}`);
        toast = await grabToast(page, ['一键浇水完成', '浇水成功', '没有可浇水', '请先播种', '暂无可浇水']);
        console.log(`[浇水] 第${round}轮 ${toast || '未捕获提示'}`);
        if (!toast) {
            await page.screenshot({ path: 'shanzhai-water-fail.png' }).catch(() => {});
            const t = await getPageText(page);
            const i = t.indexOf('浇');
            if (i >= 0) console.log('[浇水] 页面含浇字上下文:', t.substring(Math.max(0, i - 30), i + 50).replace(/\s+/g, ' '));
        }
        await sleep(1500);

        // 本来就没东西可浇（今天已浇过 / 没播种）→ 不用校验，也不算失败
        if (toast && /没有可浇水|暂无可浇水|请先播种/.test(toast)) {
            console.log('[浇水] 提示无需浇水，跳过校验');
            break;
        }

        const after = await readGrowMinutes(page);
        if (before === null || after === null) {
            console.log(`[浇水] 校验跳过（读不到生长时间 before=${fmtMin(before)} after=${fmtMin(after)}，多半已成熟）`);
            break;
        }
        // 自然流逝也会让数字变小，所以只有缩短幅度接近「浇水收益」才算生效
        const shrunk = before - after;
        if (shrunk >= 60) {
            console.log(`[浇水] 校验通过: ${fmtMin(before)} → ${fmtMin(after)}，缩短 ${fmtMin(Math.max(shrunk, 0))}`);
            break;
        }
        console.log(`[浇水] 校验未通过: ${fmtMin(before)} → ${fmtMin(after)}（只少 ${shrunk} 分，浇水应缩短约 2时25分）`);
        if (round < 2) {
            console.log('[浇水] 重试一次');
        } else {
            // 用 warning 而不是 error：这是「可能顺延一天」，不该把整个 job 判失败
            console.log('::warning::山寨农场: 浇水未生效（地块剩余时间未缩短），明天收菜可能顺延一天');
            await page.screenshot({ path: 'shanzhai-water-noeffect.png' }).catch(() => {});
        }
    }
    return toast;
}

function extractOrderState(t) {
    const today = (t.match(/今日\s*\d+\s*\/\s*\d+\s*单/) || [''])[0];
    const times = (t.match(/订单时间[:：]\s*\d{4}-\d{2}-\d{2}\s*\d{2}:\d{2}/g) || []).join('|');
    return `${today}#${times}`;
}

async function scanOrders(page) {
    return await page.evaluate(() => {
        const badges = [...document.querySelectorAll('body *')].filter(e =>
            e.children.length === 0 && /^(可提交|已满足|满足)$/.test((e.textContent || '').trim()));
        const cards = [];
        for (const b of badges) {
            let card = b;
            for (let d = 0; d < 8 && card; d++, card = card.parentElement) {
                const txt = card.textContent || '';
                if (txt.includes('提交订单') && !txt.includes('未满足')) { cards.push(card); break; }
            }
        }
        if (!cards.length) return badges.length ? 'blocked' : 'none';
        const subs = [...cards[0].querySelectorAll('*')].filter(e =>
            e.children.length === 0 && (e.textContent || '').trim() === '提交订单');
        if (!subs.length) return 'blocked';
        const el = subs[subs.length - 1];
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
        return 'clicked';
    });
}

async function refreshAllOrders(page) {
    const before = extractOrderState(await getPageText(page));
    const c = await page.evaluate(() => {
        const els = [...document.querySelectorAll('body *')].filter(e =>
            e.children.length === 0 && (e.textContent || '').trim() === '刷新全部');
        if (!els.length) return 'nobtn';
        const el = els[els.length - 1];
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
        return 'ok';
    });
    if (c !== 'ok') {
        console.log('[订单] 无刷新全部按钮(可能今日已用过)');
        return false;
    }
    let triedConfirm = false;
    const start = Date.now();
    while (Date.now() - start < 5000) {
        const t = await getPageText(page);
        if (t.includes('刷新成功') || extractOrderState(t) !== before) {
            console.log('[订单] 刷新全部成功');
            await sleep(800);
            return true;
        }
        if (!triedConfirm && t.includes('确定') && t.includes('取消')) {
            triedConfirm = true;
            await jsClick(page, '确定');
        }
        await sleep(300);
    }
    console.log('[订单] 刷新全部未见成功提示');
    await page.screenshot({ path: 'shanzhai-order-refresh-fail.png' }).catch(() => {});
    return false;
}

async function doOrders(page) {
    try {
        await jsClick(page, '订单');
        await sleep(1200);
        let t = await getPageText(page);
        if (!t.includes('果实订单') && !t.includes('提交订单')) {
            await clickExact(page, '订单', 2000);
            await sleep(1200);
            t = await getPageText(page);
        }
        if (!t.includes('果实订单') && !t.includes('提交订单')) {
            console.log('[订单] 打开订单页失败');
            await page.screenshot({ path: 'shanzhai-order-open-fail.png' }).catch(() => {});
            return '打开失败';
        }
        await sleep(800);
        let submitted = 0;
        let refreshed = false;
        let refreshFail = false;
        let stuck = false;
        let capEnd = false;
        let strikes = 0;
        for (let round = 0; round < 12; round++) {
            const beforeT = await getPageText(page);
            const before = extractOrderState(beforeT);
            const scan = await scanOrders(page);
            if (scan === 'clicked') {
                let changed = false;
                let triedConfirm = false;
                const start = Date.now();
                while (Date.now() - start < 4500) {
                    const ct = await getPageText(page);
                    if ((ct.includes('提交成功') && !beforeT.includes('提交成功')) ||
                        extractOrderState(ct) !== before) { changed = true; break; }
                    if (!triedConfirm && ct.includes('确定') && ct.includes('取消')) {
                        triedConfirm = true;
                        await jsClick(page, '确定');
                    }
                    await sleep(400);
                }
                if (changed) {
                    submitted++;
                    strikes = 0;
                    console.log(`[订单] 提交成功(今日第${submitted}单)`);
                    continue;
                }
                strikes++;
                console.log(`[订单] 提交后状态未变(${strikes}/2)`);
                if (strikes >= 2) {
                    const cm = (await getPageText(page)).match(/今日\s*(\d+)\s*\/\s*(\d+)\s*单/);
                    if (cm && parseInt(cm[1], 10) >= parseInt(cm[2], 10) && parseInt(cm[2], 10) > 0) {
                        console.log(`[订单] 已达今日${cm[2]}单上限`);
                        capEnd = true;
                    } else {
                        console.log('[订单] 提交卡住');
                        await page.screenshot({ path: 'shanzhai-order-stuck.png' }).catch(() => {});
                        stuck = true;
                    }
                    break;
                }
                continue;
            }
            if (scan === 'blocked') {
                strikes++;
                console.log(`[订单] 有满足但点不到提交(${strikes}/2)`);
                if (strikes >= 2) {
                    await page.screenshot({ path: 'shanzhai-order-stuck.png' }).catch(() => {});
                    stuck = true;
                    break;
                }
                continue;
            }
            if (refreshed) break;
            if (await refreshAllOrders(page)) {
                refreshed = true;
                continue;
            }
            refreshFail = true;
            break;
        }
        await jsClick(page, '种植');
        await sleep(1000);
        if (!(await getPageText(page)).includes('一键收获')) {
            await clickExact(page, '种植', 2000);
            await sleep(1000);
            if (!(await getPageText(page)).includes('一键收获')) console.log('[订单] 返回种植页失败(退出时兜底)');
        }
        let summary = submitted > 0 ? `提交${submitted}单` : (refreshed ? '刷新后无可提交' : '无可提交');
        if (capEnd) summary += '(上限)';
        if (refreshFail) summary += '(刷新失败)';
        if (stuck) summary = '卡住(见截图)';
        console.log(`[订单] 完成: ${summary}`);
        return summary;
    } catch (e) {
        console.log('[订单] 异常:', e.message);
        await page.screenshot({ path: 'shanzhai-order-error.png' }).catch(() => {});
        return '异常';
    }
}

async function exitShanzhai(page) {
    for (let i = 0; i < 4; i++) {
        let t = await getPageText(page);
        if (!t.includes('一键收获') && (t.includes('当前城市') || t.includes('你看到'))) {
            return true;
        }
        await page.goBack().catch(() => {});
        await sleep(2000);
        t = await getPageText(page);
        if (!t.includes('一键收获') && (t.includes('当前城市') || t.includes('你看到'))) {
            return true;
        }
        if (t.includes('请输入账号密码')) {
            console.log('goBack退过头了，回到登录页');
            return false;
        }
        await page.evaluate(() => {
            const c = document.querySelector('.van-nav-bar__arrow, .van-icon-arrow-left, [class*="back"]');
            if (c) c.click();
        });
        await sleep(2000);
    }
    return false;
}

async function bagOrHome(page) {
    const t = await getPageText(page);
    if (t.includes('负重') || t.includes('种子箱')) return true;
    return 'home';
}

async function closeRewardPopup(page) {
    let seen = false;
    const start = Date.now();
    while (Date.now() - start < 4000) {
        if ((await getPageText(page)).includes('奖励获取')) { seen = true; break; }
        await sleep(300);
    }
    if (!seen) return true;
    for (let i = 0; i < 6; i++) {
        if (!(await getPageText(page)).includes('奖励获取')) return bagOrHome(page);
        const pos = await page.evaluate(() => {
            const leaf = [...document.querySelectorAll('body *')].find(e =>
                e.children.length === 0 && (e.textContent || '').trim() === '奖励获取');
            if (leaf) {
                let box = leaf;
                for (let d = 0; d < 5 && box; d++, box = box.parentElement) {
                    const r = box.getBoundingClientRect();
                    if (r.width > 200 && r.height > 150 && r.width <= window.innerWidth) {
                        const cx = Math.round(r.left + r.width / 2);
                        if (r.top > 80) return { x: cx, y: Math.round(r.top / 2) };
                        if (r.bottom < window.innerHeight - 60) return { x: cx, y: Math.round((r.bottom + window.innerHeight) / 2) };
                        break;
                    }
                }
            }
            return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight * 0.9) };
        });
        await page.mouse.click(pos.x, pos.y);
        await sleep(800);
    }
    if (!(await getPageText(page)).includes('奖励获取')) return bagOrHome(page);
    await page.evaluate(() => {
        const c = document.querySelector('.van-nav-bar__arrow, .van-icon-arrow-left, [class*="back"]');
        if (c) c.click();
    });
    await sleep(1500);
    if ((await getPageText(page)).includes('奖励获取')) {
        await page.goBack().catch(() => {});
        await sleep(2000);
    }
    if ((await getPageText(page)).includes('奖励获取')) {
        console.log('[开箱] 奖励弹窗点不掉');
        await page.screenshot({ path: 'shanzhai-box-reward-stuck.png' }).catch(() => {});
        return false;
    }
    console.log('[开箱] 弹窗遮罩点不掉，已用返回箭头回首页兜底');
    return 'home';
}

async function clickBoxUse(page) {
    const clicked = await page.evaluate(() => {
        const name = [...document.querySelectorAll('body *')].find(e =>
            e.children.length === 0 && (e.textContent || '').includes('顶级种子箱'));
        if (!name) return 'nobox';
        let row = name;
        for (let d = 0; d < 6 && row; d++, row = row.parentElement) {
            const leaves = [...row.querySelectorAll('*')].filter(e =>
                e.children.length === 0 && (e.textContent || '').trim() === '使用');
            if (leaves.length && (row.textContent || '').includes('顶级种子箱')) {
                const el = leaves[0];
                for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
                    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                }
                return 'ok';
            }
        }
        return 'nouse';
    });
    if (clicked !== 'ok') {
        console.log(`[开箱] 点击顶级种子箱「使用」失败(${clicked})`);
        await page.screenshot({ path: 'shanzhai-box-useclick-fail.png' }).catch(() => {});
        return null;
    }
    const start = Date.now();
    while (Date.now() - start < 6000) {
        const t = await getPageText(page);
        if (t.includes('自定义数量')) return 'qty';
        if (t.includes('奖励获取') || t.includes('使用成功')) return 'instant';
        await sleep(300);
    }
    console.log('[开箱] 点使用后未见数量框或奖励弹窗');
    await page.screenshot({ path: 'shanzhai-box-dialog-fail.png' }).catch(() => {});
    return null;
}

async function fillBoxQty(page, m) {
    let fillOk = false;
    const inputs = await page.$$('input');
    for (const inp of inputs) {
        try {
            if (!(await inp.isVisible().catch(() => false))) continue;
            const v = await inp.inputValue().catch(() => '');
            if (v !== '' && !/^\d{1,4}$/.test(v)) continue;
            await inp.fill(String(m)).catch(() => {});
            fillOk = (await inp.inputValue().catch(() => '')) === String(m);
            if (!fillOk) {
                await inp.click({ force: true }).catch(() => {});
                await page.keyboard.press('Control+a');
                await page.keyboard.type(String(m));
                fillOk = (await inp.inputValue().catch(() => '')) === String(m);
            }
            break;
        } catch { /* ignore */ }
    }
    if (!fillOk) {
        console.log(`[开箱] 自定义数量未填成${m}`);
        await page.screenshot({ path: 'shanzhai-box-fill-fail.png' }).catch(() => {});
        return false;
    }
    const useOk = await page.evaluate(() => {
        const marker = [...document.querySelectorAll('body *')].find(e =>
            e.children.length === 0 && (e.textContent || '').includes('自定义数量'));
        if (!marker) return 'nomarker';
        let box = marker;
        for (let d = 0; d < 5 && box; d++, box = box.parentElement) {
            const leaves = [...box.querySelectorAll('*')].filter(e =>
                e.children.length === 0 && (e.textContent || '').trim() === '使用');
            if (leaves.length) {
                const el = leaves[leaves.length - 1];
                for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
                    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                }
                return 'ok';
            }
        }
        return 'nouse';
    });
    if (useOk !== 'ok') {
        console.log(`[开箱] 点击数量框「使用」失败(${useOk})`);
        await page.screenshot({ path: 'shanzhai-box-confirm-fail.png' }).catch(() => {});
        return false;
    }
    const start = Date.now();
    while (Date.now() - start < 5000) {
        if (!(await getPageText(page)).includes('自定义数量')) return true;
        await sleep(400);
    }
    console.log('[开箱] 确认后数量框未关闭');
    await page.screenshot({ path: 'shanzhai-box-stuck.png' }).catch(() => {});
    await page.keyboard.press('Escape');
    await sleep(800);
    return !(await getPageText(page)).includes('自定义数量');
}

// 包裹页「已渲染」判定：只读到标题「包裹」两个字不算打开。
// 2026-12-13 18:00 coldwind0 实证：点「包裹」后固定等 1.5 秒读一次文本，只拿到标题
// `… 包裹 `，被判「未打开」→ 播种 0/7 → 浇水/订单连锁失败，整步 609 秒；而紧随其后
// 那行日志却完整打印了包裹内容（装备/药水/道具/宝箱/材料…白の银月弯刀…），
// 证明包裹其实打开了、只是渲染没跟上。
const BAG_TABS = ['装备', '药水', '道具', '宝箱', '材料', '宝石', '附魔卡', '宠物', '其他'];
function bagReady(text) {
    const s = String(text || '');
    if (s.includes('负重') || s.includes('详情')) return true;
    return BAG_TABS.filter((k) => s.includes(k)).length >= 2;
}

// 等包裹页渲染完成：每次 2 秒、最多 5 次（与项目统一的「等渲染」口径一致）；
// 第 2 次仍未就绪就再点一次「包裹」（第一次点击可能落在页面切换的空档里）。
async function waitBagOpen(page) {
    let t = '';
    for (let i = 1; i <= 5; i++) {
        await sleep(2000);
        t = await getPageText(page);
        if (bagReady(t)) {
            if (i > 1) console.log(`[开箱] 包裹等 ${i * 2}s 才渲染出来`);
            return { ok: true, text: t };
        }
        if (i === 2) await jsClick(page, '包裹');
    }
    return { ok: false, text: t };
}

async function openBoxBag(page) {
    if (!(await exitShanzhai(page))) {
        console.log('[开箱] 离开山寨失败');
        await page.screenshot({ path: 'shanzhai-box-exit-fail.png' }).catch(() => {});
        return false;
    }
    const ok = await clickText(page, '包裹', 3000);
    if (!ok) await jsClick(page, '包裹');
    const bag = await waitBagOpen(page);
    let t = bag.text;
    if (!bag.ok) {
        console.log('[开箱] 未打开包裹:', t.substring(0, 100));
        await page.screenshot({ path: 'shanzhai-box-bag-fail.png' }).catch(() => {});
        return false;
    }
    await jsClick(page, '宝箱');
    await sleep(800);
    t = await getPageText(page);
    if (!t.includes('种子箱') && !t.includes('龙泉水') && !t.includes('强化材料')) {
        await clickText(page, '宝箱', 2000);
        await sleep(800);
    }
    let loadedAll = false;
    for (let i = 0; i < 25; i++) {
        t = await getPageText(page);
        if (t.includes('顶级种子箱')) return true;
        if (t.includes('已加载全部数据')) { loadedAll = true; break; }
        await page.mouse.move(400, 500).catch(() => {});
        await page.mouse.wheel(0, 700).catch(() => {});
        await sleep(400);
    }
    console.log(`[开箱] 宝箱里没有顶级种子箱(${loadedAll ? '已滚到底' : '未滚到底'})`);
    await page.screenshot({ path: 'shanzhai-box-missing.png' }).catch(() => {});
    await exitShanzhai(page).catch(() => {});
    return false;
}

async function useTopSeedBoxes(page, n) {
    if (!(await openBoxBag(page))) return false;
    const rowText = await page.evaluate(() => {
        const name = [...document.querySelectorAll('body *')].find(e =>
            e.children.length === 0 && (e.textContent || '').includes('顶级种子箱'));
        if (!name) return '';
        let row = name;
        for (let d = 0; d < 6 && row; d++, row = row.parentElement) {
            if ([...row.querySelectorAll('*')].some(e =>
                e.children.length === 0 && (e.textContent || '').trim() === '使用')) return (row.textContent || '');
        }
        return '';
    });
    const om = rowText.match(/数量[:：]\s*(\d+)/);
    const owned = om ? parseInt(om[1], 10) : null;
    if (owned !== null && owned < n) {
        console.log(`[开箱] 顶级种子箱只有${owned}个(需${n})，先开${owned}个`);
        n = owned;
    }
    if (n <= 0) {
        console.log('[开箱] 顶级种子箱数量为0');
        await page.screenshot({ path: 'shanzhai-box-missing.png' }).catch(() => {});
        await exitShanzhai(page).catch(() => {});
        return false;
    }
    let mode = await clickBoxUse(page);
    if (!mode) {
        await exitShanzhai(page).catch(() => {});
        return false;
    }
    let remain = n;
    if (mode === 'qty') {
        if (!(await fillBoxQty(page, remain))) {
            await exitShanzhai(page).catch(() => {});
            return false;
        }
        remain = 0;
    } else {
        remain = n - 1;
    }
    while (remain > 0) {
        const closed = await closeRewardPopup(page);
        if (closed === false) {
            await exitShanzhai(page).catch(() => {});
            return false;
        }
        if (closed === 'home' && !(await openBoxBag(page))) {
            return false;
        }
        mode = await clickBoxUse(page);
        if (!mode) {
            await exitShanzhai(page).catch(() => {});
            return false;
        }
        if (mode === 'qty') {
            if (!(await fillBoxQty(page, remain))) {
                await exitShanzhai(page).catch(() => {});
                return false;
            }
            remain = 0;
        } else {
            remain--;
        }
    }
    let openedOk = false;
    const oStart = Date.now();
    while (Date.now() - oStart < 4000) {
        if ((await getPageText(page)).includes('奖励获取')) { openedOk = true; break; }
        await sleep(300);
    }
    console.log(`[开箱] 顶级种子箱×${n}已使用${openedOk ? '(奖励弹窗已出现)' : '(未见奖励提示)'}`);
    await sleep(500);
    if (!(await exitShanzhai(page))) {
        console.log('[开箱] 退回首页失败');
        await page.screenshot({ path: 'shanzhai-box-close-fail.png' }).catch(() => {});
        return false;
    }
    if (!(await openShanzhai(page))) {
        console.log('[开箱] 重新打开山寨失败');
        await page.screenshot({ path: 'shanzhai-box-reopen-fail.png' }).catch(() => {});
        return false;
    }
    console.log('[开箱] 已回到山寨农场');
    return true;
}

async function run() {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
        await gotoGame(page);
        await page.waitForTimeout(3000);

        // 每轮先看是不是已经进了游戏（会话有效 / 上一轮点击其实已生效），再填表提交。
        // 点击一律走 clickLoginButton，避免 uni-mask 拦截时白等 30 秒抛错。
        let loggedIn = false;
        for (let attempt = 0; attempt < 10; attempt++) {
            if (await inGameText(page)) {
                console.log('已在游戏流程中（会话有效），跳过登录');
                loggedIn = true;
                break;
            }
            let inputs = await page.$$('input');
            if (inputs.length < 2) {
                console.log('找不到输入框，刷新页面...');
                await gotoGame(page);
                await page.waitForTimeout(3000);
                if (await inGameText(page)) {
                    console.log('刷新后已在游戏流程中，跳过登录');
                    loggedIn = true;
                    break;
                }
                inputs = await page.$$('input');
                if (inputs.length < 2) {
                    console.log('刷新后仍找不到输入框，重试...');
                    await sleep(2000);
                    continue;
                }
            }
            await inputs[0].fill(ACCOUNT);
            await inputs[1].fill(PASSWORD);

            const how = await clickLoginButton(page);
            await sleep(3000);
            console.log(`登录尝试${attempt + 1}`, how ? `(点击方式:${how})` : '(没点到登录按钮)');

            let pageText = await getPageText(page);
            if (pageText.includes('进入游戏') || pageText.includes('你看到') || pageText.includes('当前城市')) {
                console.log('登录成功');
                loggedIn = true;
                break;
            }
            // toast 已弹「登录成功」但主界面还没渲染出来：再等一会儿，别急着重复点
            if (pageText.includes('登录成功')) {
                console.log('toast 提示登录成功，等待主界面渲染...');
                for (let w = 0; w < 8; w++) {
                    await sleep(1500);
                    pageText = await getPageText(page);
                    if (pageText.includes('进入游戏') || pageText.includes('你看到') || pageText.includes('当前城市')) break;
                }
                if (pageText.includes('进入游戏') || pageText.includes('你看到') || pageText.includes('当前城市')) {
                    console.log('登录成功');
                    loggedIn = true;
                    break;
                }
            }
            console.log('登录未成功，重试...');
            await sleep(2000);
        }
        if (!loggedIn) {
            console.log('ERROR: 10 轮登录均未进入游戏');
            console.log('::error::登录失败：未进入游戏主界面，山寨农场已跳过');
            await page.screenshot({ path: 'login-fail.png' }).catch(() => {});
            process.exitCode = 1;
            return;
        }

        // 进入游戏：最多 3 轮，每轮内最多 3 次点击；一轮全失败就刷新页面重走登录。
        // 原来是在同一个页面状态里死磕 10 轮 —— 状态卡住时刷新才有用（11-17 coldwind2 实证）。
        let entered = false;
        for (let round = 0; round < 3 && !entered; round++) {
            if (round > 0) {
                await page.screenshot({ path: `login-stuck-round${round}.png` }).catch(() => {});
                const btns = await page.evaluate(() => [...document.querySelectorAll('body *')]
                    .filter(el => el.children.length === 0 && (el.textContent || '').trim() &&
                        el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
                    .map(el => (el.textContent || '').trim()).slice(0, 40).join(' | ')).catch(() => '');
                console.log(`第${round}轮未进入游戏，页面可见文案: ${String(btns).slice(0, 400)}`);
                console.log(`重新打开页面并重走登录（第${round + 1}轮）...`);
                await gotoGame(page);
                await page.waitForTimeout(3000);
                for (let a = 0; a < 3; a++) {
                    const inputs = await page.$$('input');
                    if (inputs.length >= 2) {
                        await inputs[0].fill(ACCOUNT);
                        await inputs[1].fill(PASSWORD);
                        await clickLoginButton(page);
                        await sleep(4000);
                    }
                    const t2 = await getPageText(page);
                    if (t2.includes('进入游戏') || t2.includes('你看到') || t2.includes('当前城市')) break;
                }
            }
            for (let i = 0; i < 3; i++) {
                const how = await clickEnterGame(page);
                if (!how) console.log('没点到「进入游戏」按钮');
                await sleep(5000);
                let pageText = await getPageText(page);
                if (pageText.includes('选择角色') || pageText.includes('Lv.')) {
                    console.log(`在选角界面，点击进入游戏选角色...${how ? `(点击方式:${how})` : ''}`);
                    await sleep(1200);
                    await clickEnterGame(page);
                    await sleep(5000);
                    pageText = await getPageText(page);
                }
                if (pageText.includes('你看到') || pageText.includes('当前城市')) {
                    console.log('进入游戏成功');
                    entered = true;
                    break;
                }
                console.log('进入游戏未成功，重试...');
                await sleep(2000);
            }
        }

        await sleep(5000);
        await page.keyboard.press('Escape');
        await sleep(2000);

        // 真正进到主界面才算成功：登录页/选角页都不会出现「你看到 / 当前城市」
        if (!(await inGameText(page))) {
            console.log('ERROR: 未进入游戏主界面，退出');
            console.log('::error::登录失败：未进入游戏主界面，山寨农场已跳过');
            await page.screenshot({ path: 'login-fail.png' }).catch(() => {});
            process.exitCode = 1;
            return;
        }

        if (!(await openShanzhai(page))) {
            console.log('ERROR: 打不开山寨农场页面');
            console.log('::error::山寨农场页面打开失败，本次未执行');
            await page.screenshot({ path: 'shanzhai-open-fail.png' }).catch(() => {});
            process.exitCode = 1;
            return;
        }
        console.log('进入山寨农场');

        const harvest = await doHarvest(page);
        const planted = await plantAll(page);
        if (!(await getPageText(page)).includes('一键收获')) {
            if (!(await openShanzhai(page))) console.log('[浇水] 未能回到山寨农场页');
        }
        const water = await doWater(page);
        const orders = await doOrders(page);

        await page.screenshot({ path: 'shanzhai-done.png' }).catch(() => {});

        if (await exitShanzhai(page)) {
            console.log('已退出山寨回到主页面');
        } else {
            console.log('退出山寨未确认回到主页面');
            await page.screenshot({ path: 'shanzhai-exit-fail.png' }).catch(() => {});
        }

        console.log(`山寨农场完成: 收获[${harvest || '无提示'}] | 播种[${planted ? '全部种满' : '未完成(见error)'}] | 浇水[${water || '无提示'}] | 订单[${orders}]`);

    } catch (e) {
        console.error('错误:', e.message);
        await page.screenshot({ path: 'shanzhai-error.png' }).catch(() => {});
        // 抛出异常也必须让退出码非 0：11-10 coldwind1 就是异常被吞掉，run 显示成功
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
}

// 直接运行才走主流程；被 require 时只导出函数供单测使用
if (require.main === module) {
    run();
} else {
    module.exports = { doWater, readGrowMinutes, fmtMin, bagReady, farmReady };
}

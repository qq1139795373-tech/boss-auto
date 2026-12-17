// 山寨农场「地块区渲染完成」判据单测（2026-12-16 18:00 cw8 播种 0/7 的复盘）
//
// 实测事故链：开箱后重进农场 → openShanzhai 只认「一键收获」就返回 → 1ms 后
// clickSowButton 找叶子「播种」得到 none → 7 块空地漏种；13 秒后页面才出现
// 「空地(空地) 播种空地(空地) 播种…」。属于「页面未渲染完就判定」，必须等渲染 + 失败可重试。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { farmReady } = require('./shanzhai.js');

let pass = 0, fail = 0;
const ok = (m, cond) => { if (cond) { console.log('  ✓ ' + m); pass++; } else { console.log('  ✗ ' + m); fail++; } };
const t = (m, fn) => { try { fn(); ok(m, true); } catch (e) { ok(m + ' → ' + e.message, false); } };

// 12-16 cw8 开箱重进农场瞬间能读到的文本（框架+顶部统计已出，地块区未渲染）
const HEADER_ONLY = '好友农场 48/80级 经验 383/1536 播种 0/10 帮浇 0/3 一键浇水 一键收获';
// 同一轮稍后（10:06:06 浇水日志）真实读到的文本
const REAL_EMPTY = '好友农场 48/80级 经验 383/1536 播种 0/10 帮浇 0/3 一键浇水 一键收获 空地(空地) 播种 空地(空地) 播种 空地(空地) 播种 空地(空地) 播种 空地(空地) 播种 空地(空地) 播种 空地(空地) 播种';
// 已种满的形态（生长 / 成熟）
const REAL_GROW = '好友农场 50/80级 经验 100/2000 播种 8/10 帮浇 0/3 一键浇水 一键收获 榴莲种子 生长 21时35分 榴莲种子 生长 21时35分';
const REAL_RIPE = '好友农场 50/80级 一键浇水 一键收获 榴莲 可收 剩12分';
const HOME = '纵横四海 更新公告 更多刷新 任务 商城 邮件 你看到 当前城市：威尼斯 背包';

console.log('[1] 只有框架/顶部统计不算地块区就绪（cw8 那次必须被拒）');
t('仅一键收获+播种 0/10 → false', () => assert.strictEqual(farmReady(HEADER_ONLY), false));
t('只有一键收获 → false', () => assert.strictEqual(farmReady('一键浇水 一键收获'), false));
t('主城页 → false', () => assert.strictEqual(farmReady(HOME), false));
t('空文本 → false', () => assert.strictEqual(farmReady(''), false));
t('undefined → false', () => assert.strictEqual(farmReady(undefined), false));
t('只有「生长」没有「一键收获」→ false（不在农场页）', () => assert.strictEqual(farmReady('榴莲种子 生长 21时35分'), false));

console.log('\n[2] 地块区真的渲染出来才算就绪');
t('空地(空地)+播种 → true', () => assert.strictEqual(farmReady(REAL_EMPTY), true));
t('生长 X时Y分 → true', () => assert.strictEqual(farmReady(REAL_GROW), true));
t('可收 → true', () => assert.strictEqual(farmReady(REAL_RIPE), true));
t('成熟 → true', () => assert.strictEqual(farmReady('一键收获 榴莲 成熟'), true));

console.log('\n[3] 源码审计：不许再回到「不等渲染、单次拍死」写法');
const SRC = fs.readFileSync(path.join(__dirname, 'shanzhai.js'), 'utf8').replace(/\r\n/g, '\n');
function audit(src) {
    const out = [];
    const openFn = (src.match(/async function openShanzhai\(page\)[\s\S]*?\r?\n\}/) || [''])[0];
    if (!/function farmReady\(/.test(src)) out.push('没有 farmReady 纯函数');
    if (!/async function waitFarmReady\(/.test(src)) out.push('没有 waitFarmReady 轮询');
    if (!openFn) out.push('找不到 openShanzhai');
    else {
        if (!/return await waitFarmReady\(page\)/.test(openFn)) out.push('openShanzhai 见到一键收获就直接返回，没等地块区');
        if (/if \(t\.includes\('一键收获'\)\) return true;/.test(openFn)) out.push('openShanzhai 还留着「只认一键收获就 return true」的老写法');
    }
    const countFn = (src.match(/async function countEmptyPlots\(page\)[\s\S]*?\r?\n\}/) || [''])[0];
    if (!/farmReady\(t\)/.test(countFn)) out.push('countEmptyPlots 只认一键收获，未渲染会静默算成 0 块空地');
    const sowFn = (src.match(/async function clickSowButton\(page\)[\s\S]*?\r?\n\}/) || [''])[0];
    if (!/for \(let i = 1; i <= 8; i\+\+\)/.test(sowFn) || !/await sleep\(1500\)/.test(sowFn)) {
        out.push('clickSowButton 是单次 evaluate 拍死，没轮询等按钮出现');
    }
    const seedFn = (src.match(/async function openSeedDialog\(page\)[\s\S]*?\r?\n\}/) || [''])[0];
    if (!/shanzhai-sow-btn-missing\.png/.test(seedFn)) out.push('openSeedDialog 找不到按钮时没截图留证');
    if (!/dialogFails/.test(src) || !/dialogFail\(\)/.test(src)) out.push('plantAll 种子选择框打不开没有重试');
    if (/if \(!\(await openSeedDialog\(page\)\)\) break;/.test(src)) out.push('plantAll 还留着「对话框打不开一次就 break」');
    return out;
}
{
    const probs = audit(SRC);
    if (!probs.length) ok('判据与接线齐全', true);
    else probs.forEach((p) => ok('审计: ' + p, false));
}
{
    // 证伪①：openShanzhai 退回「见到一键收获就 return true」→ 必须被扫出
    const broken = SRC.replace(/if \(t\.includes\('一键收获'\)\) return await waitFarmReady\(page\);/g, "if (t.includes('一键收获')) return true;");
    ok('证伪：openShanzhai 不等地块区会被查出', audit(broken).some((s) => s.includes('直接返回') || s.includes('老写法')));
}
{
    // 证伪②：clickSowButton 退回单次 evaluate → 必须被扫出
    const broken = SRC.replace('for (let i = 1; i <= 8; i++) {\n        const r = await page.evaluate', '{\n        const r = await page.evaluate');
    ok('证伪：播种按钮退回单次判定会被查出', audit(broken).some((s) => s.includes('单次 evaluate')));
}
{
    // 证伪③：countEmptyPlots 退回只认一键收获 → 必须被扫出
    const broken = SRC.replace(/if \(farmReady\(t\)\) \{\n            return await page\.evaluate/, "if (t.includes('一键收获')) {\n            return await page.evaluate");
    ok('证伪：空地计数不等渲染会被查出', audit(broken).some((s) => s.includes('静默算成 0')));
}
{
    // 证伪④：plantAll 退回一次 break → 必须被扫出
    const broken = SRC.replace(/if \(!\(await openSeedDialog\(page\)\)\) \{\n            if \(\(await dialogFail\(\)\) === 'stop'\) break;\n            continue;\n        \}/, 'if (!(await openSeedDialog(page))) break;');
    ok('证伪：对话框失败退回一次 break 会被查出', audit(broken).some((s) => s.includes('一次就 break')));
}

console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exitCode = 1;

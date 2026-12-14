// 山寨农场「开箱前打开包裹」判据单测（2026-12-13 cw0 播种 0/7 的复盘）
//
// 实测事故链：点「包裹」→ 固定 sleep(1500) 读一次文本 → 只读到标题「包裹」两字
// → 判「未打开包裹」→ 播种直接 break → 空地 7 块全空、浇水与订单一并失败（整步 609s）。
// 而紧随其后的日志完整打印出包裹内容（装备/药水/道具/宝箱/材料…白の银月弯刀…），
// 说明页早就开了，只是渲染没跟上——所以判定必须是「等渲染」，不能单次拍死。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { bagReady } = require('./shanzhai.js');

let pass = 0, fail = 0;
const ok = (m, cond) => { if (cond) { console.log('  ✓ ' + m); pass++; } else { console.log('  ✗ ' + m); fail++; } };
const t = (m, fn) => { try { fn(); ok(m, true); } catch (e) { ok(m + ' → ' + e.message, false); } };

// cw0 12-13 18:00 实际读到的文本（只有标题）
const CW0_FAIL = '<strong>Please enable JavaScript to continue.</strong> 包裹 ';
// 同一时刻稍后读到的真实包裹页（日志里「打开山寨失败:」那行打出来的）
const BAG_REAL = '<strong>Please enable JavaScript to continue.</strong> 包裹 装备 药水 道具 宝箱 材料 宝石 附魔卡 宠物 其他 全部 武器 副武 头盔 盔甲 护腿 鞋子 首饰 [绑]白の银月弯刀(30级) 已装备 详情';

console.log('[1] 只有标题不算打开（cw0 那次必须被拒）');
t('cw0 实测文本 → false', () => assert.strictEqual(bagReady(CW0_FAIL), false));
t('空文本 → false', () => assert.strictEqual(bagReady(''), false));
t('undefined → false', () => assert.strictEqual(bagReady(undefined), false));
t('主城页（背包/邮件/商城，无标签行）→ false', () => {
    assert.strictEqual(bagReady('纵横四海 更新公告 更多刷新 任务 商城 邮件 附近玩家 你看到 当前城市：威尼斯 背包'), false);
});

console.log('\n[2] 真渲染出来才算打开');
t('完整包裹页 → true', () => assert.strictEqual(bagReady(BAG_REAL), true));
t('只含「负重」（老判据）→ true', () => assert.strictEqual(bagReady('重量 负重 12/50'), true));
t('只含「详情」→ true', () => assert.strictEqual(bagReady('白の银月弯刀 详情'), true));
t('只命中 1 个标签词 → false（防误判）', () => assert.strictEqual(bagReady('宝箱 关闭'), false));
t('命中 2 个标签词 → true', () => assert.strictEqual(bagReady('道具 宝箱'), true));

console.log('\n[3] 源码审计：不许再回到「单次判定」写法');
const SRC = fs.readFileSync(path.join(__dirname, 'shanzhai.js'), 'utf8');
function audit(src) {
    const out = [];
    if (!/function bagReady\(/.test(src)) out.push('没有 bagReady 纯函数');
    if (!/async function waitBagOpen\(/.test(src)) out.push('没有 waitBagOpen 轮询');
    // openBoxBag 里必须是「先等、再判」，且不能再有 sleep(1500) + 单次判定
    const box = (src.match(/async function openBoxBag\(page\)[\s\S]*?\r?\n\}/) || [''])[0];
    if (!/await waitBagOpen\(page\)/.test(box)) out.push('openBoxBag 没走 waitBagOpen');
    if (/await sleep\(1500\);[\s\S]{0,120}includes\('负重'\)/.test(box)) {
        out.push('openBoxBag 还留着「等 1.5 秒读一次就判」的老写法');
    }
    // 播种：开箱失败不许一次 break
    if (!/boxFails/.test(src)) out.push('plantAll 没有开箱失败重试计数');
    if (!/if \(\+\+boxFails >= 2\)/.test(src)) out.push('开箱失败没有「第 2 次才停」的判据');
    return out;
}
{
    const probs = audit(SRC);
    if (!probs.length) ok('判据与接线齐全', true);
    else probs.forEach((p) => ok('审计: ' + p, false));
}
{
    // 证伪①：openBoxBag 不走轮询（退回单次判定）→ 必须被扫出
    const broken = SRC.replace(
        'const bag = await waitBagOpen(page);',
        "await sleep(1500);\n    const bag = { ok: true, text: await getPageText(page) };\n    if (!bag.text.includes('负重')) {"
    );
    ok('证伪：改回单次判定会被查出', audit(broken).some((s) => s.includes('老写法')));
}
{
    // 证伪②：删掉 boxFails 重试 → 必须被扫出
    const broken2 = SRC.replace(/let boxFails = 0;/g, '').replace(/if \(\+\+boxFails >= 2\)/g, 'if (false)').replace(/boxFails = 0;/g, '');
    ok('证伪：删掉开箱重试会被查出', audit(broken2).some((s) => s.includes('重试计数') || s.includes('第 2 次才停')));
}

console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exitCode = 1;

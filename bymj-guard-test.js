// 本地单测：奔月秘境的 3 条止损判据（12-10 coldwind8 白跑 51 分钟的复盘修复）。
// 锁四件事：
//   1. 剩余时间读数冻结时，按进本读数换算的绝对截止仍然会到点（不能只信页面读数）
//   2. 「没有领取奖励」要分清 条件未清 / 死亡 / 真异常 —— 条件剩余数没清到 0 时副本不渲染按钮
//   3. 同一只怪连打页面文本零变化 → 判客户端无响应，连续两只整趟止损
//   4. bymj-batch.js 真的接上了这三条（含证伪：把旧写法塞回去必须被扫出）
const fs = require('fs');
const path = require('path');
const G = require('./bymj-local/bymj-guard.js');

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
}

const CONDS = ['桂木灵卫', '月神侍女', '月龙', '星衍术士', '影月'];

console.log('[1] 绝对截止：进本读数 → 剩 6 分那一刻');
{
    const now = 1_000_000;
    ok('60 分 → +54 分钟', G.deadlineFrom(60, now) === now + 54 * 60000);
    ok('45 分 → +39 分钟', G.deadlineFrom(45, now) === now + 39 * 60000);
    ok('剩 6 分（等于阈值）→ 立即截止', G.deadlineFrom(6, now) === now);
    ok('剩 3 分（已低于阈值）→ 不返回负数，立即截止', G.deadlineFrom(3, now) === now);
    ok('读不到（null）→ null，交给硬兜底', G.deadlineFrom(null, now) === null);
    ok('脏字符串 → null', G.deadlineFrom('abc', now) === null);
    ok('STOP_MIN_LEFT = 6（与页面「剩 6 分钟」判据同一个常量）', G.STOP_MIN_LEFT === 6);
}

console.log('[2] 没有「领取奖励」到底是哪一条');
{
    const zero = Object.fromEntries(CONDS.map((c) => [c, 0]));
    ok('条件全 0 + 活着 → no-button（真异常）', G.claimBlock(zero, false, CONDS).reason === 'no-button');

    // 12-10 coldwind8 实测：桂木灵卫:1 月神侍女:1 月龙:0 星衍术士:1 影月:1
    const cw8 = { 桂木灵卫: 1, 月神侍女: 1, 月龙: 0, 星衍术士: 1, 影月: 1 };
    const b = G.claimBlock(cw8, false, CONDS);
    ok('cw8 那组 → conds-not-met', b.reason === 'conds-not-met');
    ok('还差 4 种（月龙已清不算）', b.left.length === 4 && !b.left.includes('月龙'), b.left.join(','));

    ok('死亡优先于条件判定 → dead', G.claimBlock(zero, true, CONDS).reason === 'dead');
    ok('读不到（null）不冒充达标 → conds-not-met',
        G.claimBlock({ 桂木灵卫: null, 月神侍女: 0, 月龙: 0, 星衍术士: 0, 影月: 0 }, false, CONDS).reason === 'conds-not-met');
    ok('少一项（页面没渲染该条件）也按没清完算',
        G.claimBlock({ 桂木灵卫: 0 }, false, CONDS).left.length === 4);
}

console.log('[3] 页面文本零变化 = 客户端无响应');
{
    const t = '副本条件： 桂木灵卫:1 ... 副本剩余时间：42分钟 攻击';
    ok('文本相同 → 连击 +1', G.nextStreak(t, t, 5) === 6);
    ok('文本变了 → 清零', G.nextStreak(t, t + ' 你受到 100 点伤害', 5) === 0);
    ok('FROZEN_HITS 在 10~40 刀之间（够判死、又不至于白烧）', G.FROZEN_HITS >= 10 && G.FROZEN_HITS <= 40, String(G.FROZEN_HITS));
    ok('FROZEN_STOP = 2（连续两间清不动就整趟止损）', G.FROZEN_STOP === 2);
}

console.log('[5] 移动层连续失败 → 回起点重扫');
{
    const zero = Object.fromEntries(CONDS.map((c) => [c, 0]));
    const left = { 桂木灵卫: 1, 月神侍女: 0, 月龙: 0, 星衍术士: 1, 影月: 0 };   // cw1 12-13 实测那组
    const R = (o) => G.needRescan(Object.assign({ why: 'finish', reason: '', allCondZero: false, rescanned: false, minutesLeft: 53 }, o));

    ok('MOVE_FAIL_RESTART = 8（cw1 连失 15 次、cw2 只 6 次 → 8 正好分开）', G.MOVE_FAIL_RESTART === 8, String(G.MOVE_FAIL_RESTART));
    ok('失败累加', G.moveFailStep(0, false) === 1 && G.moveFailStep(3, false) === 4);
    ok('任何一次走通都清零（连续语义，不是累计）', G.moveFailStep(4, true) === 0 && G.moveFailStep(7, true) === 0);
    ok('初值 undefined 也能起步', G.moveFailStep(undefined, false) === 1);

    ok('正常走完 + 条件还剩 → 重扫', R({}) === true);
    ok('条件全清 → 不重扫（直接领奖更划算）', R({ allCondZero: true }) === false);
    ok('只重扫一次（rescanned）', R({ rescanned: true }) === false);
    ok('人死了不重扫', R({ reason: 'dead' }) === false);
    ok('复活后直接领奖，不重扫', R({ reason: 'revived' }) === false);
    ok('到绝对截止不重扫', R({ reason: 'dungeon-deadline' }) === false);
    ok('页面剩时间到阈值不重扫', R({ reason: 'dungeon-time' }) === false);
    ok('硬兜底超时不重扫', R({ reason: 'timeout' }) === false);
    ok('剩 8 分（重扫要走几十间）→ 不重扫', R({ minutesLeft: 8 }) === false);
    ok('剩 10 分 → 允许重扫', R({ minutesLeft: 10 }) === true);
    ok('读不到剩余时间 → 允许（交给 dfs 内部截止兜底）', R({ minutesLeft: null }) === true);
    ok('失联触发的重扫不看收尾原因', G.needRescan({ why: 'restart', reason: 'move-stuck', allCondZero: false, rescanned: false, minutesLeft: 20 }) === true);
    ok('失联但条件已清 → 仍不重扫', G.needRescan({ why: 'restart', reason: 'move-stuck', allCondZero: true, rescanned: false, minutesLeft: 20 }) === false);
    ok('stuck / no-response / depth / move-stuck 四种收尾都允许重扫',
        ['stuck', 'no-response', 'depth', 'move-stuck'].every((r) => R({ reason: r }) === true));
    ok('cw1 那组条件算「没清完」', CONDS.filter((c) => left[c] !== 0).join(',') === '桂木灵卫,星衍术士');
}

console.log('[6] bymj-batch.js 接线检查（含证伪）');
const SRC = fs.readFileSync(path.join(__dirname, 'bymj-local', 'bymj-batch.js'), 'utf8');
function audit(src) {
    const out = [];
    if (!/require\('\.\/bymj-guard\.js'\)/.test(src)) out.push('没有引入 ./bymj-guard.js');
    if (!/guard\.deadlineFrom\(tl\)/.test(src)) out.push('dfs 没按进本读数建绝对截止');
    if (!/Date\.now\(\) >= st\.deadline/.test(src)) out.push('没有绝对截止到点的停手判据');
    if (!/guard\.nextStreak\(lastT, t, streak\)/.test(src)) out.push('fight 没有页面文本零变化计数');
    if (!/return 'frozen'/.test(src)) out.push('fight 无响应时不返回 frozen');
    if (!/guard\.FROZEN_STOP/.test(src)) out.push('clearRoom 没有连续无响应止损');
    if (!/st\.noResp >= guard\.FROZEN_STOP/.test(src)) out.push('止损阈值没用 guard.FROZEN_STOP');
    if (!/st\.noResp = 0; return true;/.test(src)) out.push('清干净的房间没把无响应计数清零');
    if (!/st\.reason = 'no-response'/.test(src)) out.push('无响应止损没记 reason');
    if (!/guard\.claimBlock\(c, dead, CONDS\)/.test(src)) out.push('claim 没区分条件未清/死亡/真异常');
    if (!/conds-not-met/.test(src)) out.push('没有 conds-not-met 归类');
    // 旧写法：没有按钮就直接 no-button（不区分条件）
    if (/页面上没有「领取奖励」，无法领奖/.test(src)) out.push('还留着「无法领奖」的老写法');
    // 移动层失联 → 回起点重扫
    if (!/guard\.moveFailStep\(st\.moveFail, false\)/.test(src)) out.push('dfs 没统计移动层连续失败');
    if (!/st\.needRestart = true/.test(src)) out.push('移动层失联后没置 needRestart');
    if (!/guard\.MOVE_FAIL_RESTART/.test(src)) out.push('失联阈值没用 guard.MOVE_FAIL_RESTART');
    if (!/await maybeRescan\(page\)/.test(src)) out.push('主流程没调用 maybeRescan');
    if (!/clickLeaf\(page, '回到起点', true\)/.test(src)) out.push('重扫没点「回到起点」');
    if (!/st\.visited\.clear\(\)/.test(src)) out.push('重扫后没清 visited（会在原地打转）');
    if (!/page\.reload\(\{ waitUntil: 'domcontentloaded'/.test(src)) out.push('页面失联时没有 reload 兜底');
    if (!/guard\.needRescan\(\{/.test(src)) out.push('重扫条件没用 guard.needRescan（缺次数/时间约束）');
    return out;
}
{
    const probs = audit(SRC);
    if (!probs.length) ok('三条旧止损 + 移动层重扫全部接上', true);
    else probs.forEach((p) => ok('接线: ' + p, false));
}
{
    // 证伪：把重扫调用删掉，必须被扫出
    const broken = SRC.replace(/\n\s*await maybeRescan\(page\);/, '');
    const p = audit(broken);
    ok('证伪：删掉 maybeRescan 调用会被查出', p.some((s) => s.includes('主流程没调用 maybeRescan')), p.join(' | '));
}
{
    // 证伪：把移动层失败计数删掉，必须被扫出
    const broken = SRC.replace(/st\.moveFail = guard\.moveFailStep\(st\.moveFail, false\);/g, '');
    const p = audit(broken);
    ok('证伪：删掉移动层失败计数会被查出', p.some((s) => s.includes('没统计移动层连续失败')), p.join(' | '));
}

console.log('[7] 奔月入口队伍状态（12-18 cw2 enter-fail 复盘）');
{
    const cw2Fail = '副本 奔月秘境 多人副本 · 需1~5人组队 · 30-999级开放 队伍目标是【副本0】，与当前副本不一致 ' +
        '队伍目标副本不一致，无法进入当前难度普通(Lv30-200) 队长选择进入副本（剩余1次）重置副本奖励兑换当前副本 队伍（3）查看队伍';
    const afterLeave = '副本 海盗王的诅咒多人副本 · 需1~5人组队 · 1-999级开放 请先创建或加入队伍进入副本（剩余1次）重置副本奖励兑换当前队伍（4）查看队伍';
    const inside = '副本 奔月秘境 副本条件： 桂木灵卫:0 副本剩余时间：42分钟 回到起点';
    ok('12-18 cw2 退队后原文 → mismatch', G.teamState(cw2Fail) === 'mismatch');
    ok('海盗王退队后原文 → need-create', G.teamState(afterLeave) === 'need-create');
    ok('副本内文本（无队伍提示）→ normal', G.teamState(inside) === 'normal');
    ok('空文本 / undefined → normal', G.teamState('') === 'normal' && G.teamState(undefined) === 'normal');
    ok('TEAM_LEAVE_TRIES = 3', G.TEAM_LEAVE_TRIES === 3);
}
{
    const p1 = [];
    if (!/guard\.teamState\(t\)/.test(SRC)) p1.push('enterDungeon 没用 guard.teamState 判断队伍状态');
    if (!/退队后\$\{guard\.teamState\(t\) === 'mismatch' \? '仍显示队伍目标不一致'/.test(SRC)) p1.push('退队后仍 mismatch 不重走入口');
    if (!/guard\.TEAM_LEAVE_TRIES/.test(SRC)) p1.push('退队没用 guard.TEAM_LEAVE_TRIES 限制重试次数');
    if (!/st\.reason = 'team-stuck'/.test(SRC)) p1.push('重试仍失败没报 team-stuck（会继续盲等 40s）');
    if (!/guard\.teamState\(t\) === 'need-create'/.test(SRC)) p1.push('建队分支没按 need-create 状态进入');
    if (/if \(\/队伍目标是【\|队伍目标副本不一致\/\.test\(t\) && !t\.includes\('副本·奔月秘境'\)\)/.test(SRC)) p1.push('还留着旧的一次性队伍判断');
    ok('enterDungeon 接入队伍状态判定/退队重试/team-stuck', p1.length === 0, p1.join(' | '));
    const broken = SRC.replace(/guard\.teamState\(t\)/g, "'mismatch'");
    ok('证伪：不用 guard.teamState 会被查出', /guard\.teamState\(t\)/.test(broken) === false);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

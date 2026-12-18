// 奔月秘境的止损判据（纯函数，无 IO；单测 bymj-guard-test.js）
//
// 起因（2026-12-10 coldwind8 实证）：客户端失联后页面文本完全不再更新——
// 剩余时间卡在同一个数、每间都是同样两只「玉鳞兽」且点 90 刀不结算、连出口都一样，
// 而 DFS 照样按「点成功=进了新房间」一路走下去：92 间 / 51 分钟全空转，
// 最后条件 1/5、页面也没有「领取奖励」，整趟白跑。三件事一起修：
//   ① 剩余时间冻结 → 进本时按首页读数建绝对截止，不再依赖后续读数；
//   ② 怪连打不结算 → 判客户端无响应，连续两只就整趟止损，不再逐间空转；
//   ③ 没「领取奖励」→ 分清是条件没清完还是真异常，别再一句 no-button 糊过去。

const STOP_MIN_LEFT = 6;   // 副本剩余 ≤6 分钟停手领奖（用户 11-21：主判据是页面剩余时间）
const FROZEN_HITS = 20;    // 同一只怪连打多少刀页面文本零变化 → 判「客户端无响应」
const FROZEN_STOP = 2;     // 连续多少间「怪全打不出结算」→ 整趟止损（两间 ≈ 两组怪）

// ★ 2026-12-13 coldwind1 实证：移动层也会失联——(1,5) 房里「点不动 东/西」+「回不去 西（位置漂移）」，
//   连续 15 次失败后 DFS 判无路可走，剩 53 分钟就收工，条件还差 2 项 → 领奖按钮不渲染 → 条件奖全丢。
//   同一波 coldwind2 也有 6 次连续漂移，但它之后走通了（说明单次/少量漂移可自愈，连续到「无路」才是死局）。
//   → 连续失败到 8 次 = 页面位置已不可信 → 回起点重扫一次（副本状态服务端持久，重扫不消耗次数）。
const MOVE_FAIL_RESTART = 8;
// 可以「回起点重扫」的收尾原因：正常走完 / 分支全漂移 / 深度超限 / 客户端无响应。
// 死亡、到点、复活这些不重扫（人死了或时间不够，重扫只会更亏）。
const RESCAN_REASONS = ['', 'stuck', 'depth', 'no-response', 'move-stuck'];

// 进本读数 → 绝对截止时刻（剩 6 分钟那一刻）。
// 显示冻结时后续读数全部失真，但「60 分 → 剩 6 分」这段物理时间是恒定的，按它计时最稳。
function deadlineFrom(tl, now = Date.now()) {
    const n = Number(tl);
    if (tl === null || tl === undefined || !Number.isFinite(n)) return null;
    return now + Math.max(0, n - STOP_MIN_LEFT) * 60000;
}

// 页面没有「领取奖励」时，到底卡在哪一条。
// 实测（12-10 cw8 条件 1/1/0/1/1 → 无按钮；11-17 cw6 与 12-10 cw1 条件全 0 → 有按钮）：
//   条件剩余数还有 >0 的项时，副本压根不渲染这个按钮；全 0 且人活着才有。
//   读不到（null）**不冒充达标**，按没清完算。
function claimBlock(condObj, dead, conds) {
    if (dead) return { reason: 'dead', left: [] };
    const list = (conds || []).filter((c) => !condObj || condObj[c] !== 0);
    return list.length ? { reason: 'conds-not-met', left: list } : { reason: 'no-button', left: [] };
}

// 页面文本零变化的连击计数（fight 每刀喂一次）
function nextStreak(prevText, text, streak) {
    return prevText === text ? streak + 1 : 0;
}

// 移动层连续失败计数（点不动 + 回不去都算）：任何一次成功移动清零
function moveFailStep(prev, ok) {
    return ok ? 0 : (prev || 0) + 1;
}

// 奔月入口页的队伍状态（12-18 cw2 进本失败复盘）：
//   'mismatch'   「队伍目标是【…】/队伍目标不一致，无法进入」= 还在目标不对的队伍里
//   'need-create' 「请先创建或加入队伍」= 已离开队伍，该建自己的队
//   'normal'      其它
// 12-18 cw2：查看队伍 → 点「退出」后入口页仍是 mismatch（退队没生效），旧代码直接点进入副本白等 40s；
// 同一条脚本 32 秒后打海盗王，同样步骤退队后显示 need-create → 建队即进。所以必须按页面状态确认。
const TEAM_LEAVE_TRIES = 3;
function teamState(text) {
    const t = text || '';
    if (/队伍目标是【|队伍目标副本不一致|队伍目标不一致/.test(t)) return 'mismatch';
    if (t.includes('请先创建或加入队伍')) return 'need-create';
    return 'normal';
}

// 走图/失联之后要不要「回起点重扫一次」。
//   why='restart' = DFS 内部已判移动层失联（此时不看收尾原因，直接重扫）；
//   why='finish'  = 走图自然收尾，只有「条件没清完 + 收尾原因允许」才重扫。
// 三条硬约束：只重扫一次（rescanned）；条件已全清不重扫（直接领奖更划算）；
// 剩余时间不够不重扫（留余量，重扫本身要走几十间）。
function needRescan({ why, reason, allCondZero, rescanned, minutesLeft }) {
    if (rescanned) return false;
    if (allCondZero) return false;
    if (why !== 'restart' && !RESCAN_REASONS.includes(reason || '')) return false;
    if (minutesLeft !== null && minutesLeft !== undefined && minutesLeft <= STOP_MIN_LEFT + 3) return false;
    return true;
}

module.exports = {
    STOP_MIN_LEFT, FROZEN_HITS, FROZEN_STOP, MOVE_FAIL_RESTART, RESCAN_REASONS, TEAM_LEAVE_TRIES,
    deadlineFrom, claimBlock, nextStreak, moveFailStep, needRescan, teamState,
};

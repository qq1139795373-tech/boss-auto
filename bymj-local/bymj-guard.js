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

module.exports = { STOP_MIN_LEFT, FROZEN_HITS, FROZEN_STOP, deadlineFrom, claimBlock, nextStreak };

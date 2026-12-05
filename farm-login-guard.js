// 农场刷怪循环：「页面已掉回登录页」判定 + 掉线处置决策（纯函数，无副作用，供 farm.js 与单测共用）
//
// 为什么需要它（2026-12-04）：
//   12-04 的 06:00 波与 11:30 波，所有号在北京 11:31–12:37 反复掉回登录页，
//   每次只能靠 farm.js 的「连续 10 分钟无击杀」兜底自愈，单号每天白扔 20–30 分钟。
//   根因是原来唯一的登录页判据要求文本含「请输入密码」：
//     pageText.includes('请输入账号密码') || (pageText.includes('已保存账号') && pageText.includes('请输入密码'))
//   而实测掉线时页面文本是
//     「账号 密码 已保存账号（最多5个，点击填入，点×删除」
//   —— 前端记住了账号、只提示「点击填入」，**不含**「请输入密码」，于是整条判定落空。
//
// 为什么不能简单放宽「被接管」判据：
//   那条分支的语义是「有人正在占这个号」，动作是阶梯等待 / 派发窗口内让位退场，
//   用到真掉线上就变成「每次掉线等 35 分钟才试一次」，反而更慢。
//   两类页面必须区分：要求输密码 = 有人占号（不能顶），只提示点击填入 = 自己掉了（应该立刻重登）。
//
// isOfflineLoginPage 优先级（顺序不能换）：
//   1. 有「经验妖灵」→ 正常刷怪页，不做任何处理（调用方也靠这条避免每轮都数输入框）
//   2. 含「请输入账号密码」/「请输入密码」→ 交给「账号被接管」分支，这里一律返回 false
//   3. 否则只要有两个输入框，或出现「已保存账号 / 点击填入」→ 判为掉线，立即重登
function isOfflineLoginPage({ text, inputCount } = {}) {
    const t = text || '';
    if (t.includes('经验妖灵')) return false;         // 正常刷怪页
    if (t.includes('请输入账号密码')) return false;   // 真登录页要求输密码 → 归「被接管」分支
    if (t.includes('请输入密码')) return false;       // 同上：被占用时页面要求输密码，不能去顶人
    return (inputCount || 0) >= 2 || t.includes('已保存账号') || t.includes('点击填入');
}

// ── 掉线后怎么处置（2026-12-05）─────────────────────────────────────────────
// 问题：机器人这边看不到「谁把我踢下线」——服务端只允许单会话，用户在玩 / 另一趟 CI 在跑 /
//   网络断开，三种原因在页面上留下的痕迹是一样的（都只剩一个登录页）。
//   所以判据只能反过来用「被踢之后多久又掉」这类后果来反推，不能直接读「谁在操作」。
//
// 三条动作，优先级从上到下：
//   1. handover   派发窗口内 + 已跑满 handoverMin 分钟 → 下一趟马上要来收这个号，当场让位退场。
//                 12-05 事故：00:00 波 06:00 掉线后立即重登，把刚起跑的 06:00 波顶回去 →
//                 master 情侣副本 06:19 读到登录页 exit 1；06:00 波跑到 11:30 同理 →
//                 11:30 波 boss job 差 7 秒没登上，白丢 10 次挑战。
//   2. wait-owner 重登后 resumeMs 内又掉 → 另一端在持续占这个号（用户手动玩是分钟级，
//                 另一趟 CI 是秒级，两种都归「等」，动作可统一）。
//                 不直接退场：用户 11-23 说过「我玩半小时就下线」，扔整趟 5~6 小时太重。
//   3. relogin    其余（首次掉线，或上次重登后已稳定刷了很久）→ 立即重登。
//
// msSinceRelogin 传 0 表示「本次运行还没重登过」，一律走 relogin。
const HANDOVER_MIN = 280;
const OFFLINE_RESUME_MS = 90 * 1000;

function offlineAction({
    minsSinceStart = 0,
    msSinceRelogin = 0,
    nearDispatch = false,
    handoverMin = HANDOVER_MIN,
    resumeMs = OFFLINE_RESUME_MS,
} = {}) {
    if (nearDispatch && minsSinceStart >= handoverMin) return 'handover';
    if (msSinceRelogin > 0 && msSinceRelogin < resumeMs) return 'wait-owner';
    return 'relogin';
}

module.exports = { isOfflineLoginPage, offlineAction, HANDOVER_MIN, OFFLINE_RESUME_MS };

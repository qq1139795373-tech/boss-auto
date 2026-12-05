// farm 刷怪循环「掉回登录页立即重登」单测（12-04）
//
// 事故：12-04 的 06:00 波与 11:30 波，所有号在北京 11:31–12:37 反复掉回登录页，
//   页面文本恒为「账号 密码 已保存账号（最多5个，点击填入，点×删除」。
//   原判据要求文本含「请输入密码」，实测文本不含 → 判定落空，
//   只能等「连续 10 分钟无击杀」兜底，单号每天中午白扔 20–30 分钟。
// 修法：判据抽到 farm-login-guard.js，循环里识别到「登录页但没要求输密码」就立即 relogin + 回沙滩；
//   重登后 90 秒内又掉 = 另一端在占号 → 阶梯等待 35 分钟 × 2 轮（不扔整趟）；
//   派发窗口内且已跑满 280 分钟 → 掉线即让位（12-05：跨分支同号互顶）。
//
// 本测试 = 判据行为用例 + 源码守卫，防止以后被改回「只认请输入密码」。
const fs = require('fs');
const path = require('path');
const { isOfflineLoginPage, offlineAction } = require('./farm-login-guard.js');

let pass = 0, fail = 0;
const ok = (c, m, extra = '') => {
    if (c) { pass++; console.log('  ✓ ' + m); }
    else { fail++; console.log('  ✗ ' + m + (extra ? '  ← ' + extra : '')); }
};

const src = fs.readFileSync(path.join(__dirname, 'farm.js'), 'utf8');

// ---------- [1] 判据行为：实证文本必须判成「掉线」 ----------
console.log('[1] 判据行为');
// 12-04 日志里卡住时原样抓到的可见文本
const LOGIN_TEXT = '账号 密码已保存账号（最多5个，点击填入，点×删除';
ok(isOfflineLoginPage({ text: LOGIN_TEXT, inputCount: 2 }) === true, '实测掉线文本 + 两个输入框 → 掉线');
ok(isOfflineLoginPage({ text: LOGIN_TEXT, inputCount: 0 }) === true, '实测掉线文本（输入框没数到）→ 仍判掉线（靠「已保存账号」）');
ok(isOfflineLoginPage({ text: '请输入账号或点击填入已保存的账号', inputCount: 1 }) === true, '只有「点击填入」也算掉线');

// ---------- [1b] 掉线处置决策：边界枚举（12-05，纯函数，不依赖运行时时序） ----------
// 为什么要有这一段：机器人看不到「谁把我踢下线」，只能靠「被踢之后多久又掉」反推。
// 阈值取错会走两个反向的坑——太宽 = 反复把用户顶下线；太严 = 把真掉线当被占，白等 35 分钟。
console.log('[1b] 掉线处置决策 offlineAction');
ok(offlineAction({ minsSinceStart: 5, msSinceRelogin: 0, nearDispatch: false }) === 'relogin',
    '首次掉线 → 立即重登');
ok(offlineAction({ minsSinceStart: 5, msSinceRelogin: 200000, nearDispatch: false }) === 'relogin',
    '上次重登后已稳定刷 200 秒 → 仍按真掉线立即重登（真掉线实测间隔约 20 分钟）');
ok(offlineAction({ minsSinceStart: 5, msSinceRelogin: 89000, nearDispatch: false }) === 'wait-owner',
    '重登后 89 秒又掉 → 判另一端在占号，走等待');
ok(offlineAction({ minsSinceStart: 5, msSinceRelogin: 90000, nearDispatch: false }) === 'relogin',
    '边界 90 秒整 → 不算「又掉」，立即重登');
ok(offlineAction({ minsSinceStart: 279, msSinceRelogin: 0, nearDispatch: true }) === 'relogin',
    '跑 279 分钟未满 280 → 派发窗口内也先重登（还没到收号时刻）');
ok(offlineAction({ minsSinceStart: 280, msSinceRelogin: 0, nearDispatch: true }) === 'handover',
    '跑满 280 分钟 + 派发窗口 → 当场让位退场');
ok(offlineAction({ minsSinceStart: 350, msSinceRelogin: 0, nearDispatch: false }) === 'relogin',
    '窗口外跑再久也不让位（真掉线照旧重登）');
ok(offlineAction({ minsSinceStart: 350, msSinceRelogin: 30000, nearDispatch: true }) === 'handover',
    '让位优先于等待（窗口内要收号，不能等 35 分钟）');
ok(offlineAction({}) === 'relogin', '空参数不抛异常、默认走重登');
ok(offlineAction({ minsSinceStart: 300, msSinceRelogin: 0, nearDispatch: true, handoverMin: 320 }) === 'relogin',
    '阈值可被 env 覆盖（FARM_HANDOVER_MIN）');

// ---------- [2] 不能误伤：要求输密码 = 有人占号，必须交给「被接管」分支 ----------
console.log('[2] 不误伤被占用/正常页面');
ok(isOfflineLoginPage({ text: '已保存账号 请输入密码', inputCount: 2 }) === false, '「已保存账号+请输入密码」（被占用）→ false');
ok(isOfflineLoginPage({ text: '请输入账号密码', inputCount: 2 }) === false, '「请输入账号密码」→ false');
ok(isOfflineLoginPage({ text: '当前城市：广州 经验妖灵 攻击 关闭', inputCount: 2 }) === false, '正常刷怪页（有输入框也）→ false');
ok(isOfflineLoginPage({ text: '当前城市：广州 经验妖灵', inputCount: 0 }) === false, '正常沙滩 → false');
// 半加载页（11-30 山寨农场那种）没有登录特征，不能判成掉线，否则会白重登
ok(isOfflineLoginPage({ text: 'Please enable JavaScript to continue.', inputCount: 0 }) === false, '半加载页 → false（交 10 分钟兜底）');
ok(isOfflineLoginPage({ text: '', inputCount: 0 }) === false, '空文本 → false');
ok(isOfflineLoginPage() === false, '无参数调用不抛异常、返回 false');
ok(isOfflineLoginPage({ text: null, inputCount: null }) === false, 'null 入参安全');

// ---------- [3] 源码守卫：改动真的落在刷怪循环里，顺序与退避都在 ----------
console.log('[3] 源码守卫');
ok(src.includes("require('./farm-login-guard.js')"), 'farm.js 已引入判据模块');

const iOccupy = src.indexOf("pageText.includes('请输入账号密码') || (pageText.includes('已保存账号')");
const iOfflineCall = src.indexOf('isOfflineLoginPage({ text: pageText, inputCount })');
ok(iOccupy > 0 && iOfflineCall > 0 && iOccupy < iOfflineCall,
    '「账号被接管」分支在前、掉线自愈在后（顺序反了会把被占用的号顶掉）', `occupy=${iOccupy} offline=${iOfflineCall}`);

// 前置条件：只在没有经验妖灵时才去数输入框（否则每轮刷怪都要多查一次 DOM）
const iGuard = src.lastIndexOf("if (!pageText.includes('经验妖灵')) {", iOfflineCall);
ok(iGuard > 0 && iOfflineCall - iGuard < 200, '数 input 之前先判「没有经验妖灵」，正常刷怪不多开销');

ok(src.includes('掉线重登失败，60 秒后重试') && src.includes('await sleep(60000)'),
    '重登失败退避 60 秒（否则每轮 150ms 就重登一次，会打爆页面）');
ok(src.includes('let lastReloginAt = 0'), '有 lastReloginAt 记录重登时刻');
ok(/OFFLINE_RESUME_MS = envNum\('FARM_OFFLINE_RESUME_SEC', 90\) \* 1000/.test(src),
    '重登后 90 秒内再掉判为「另一端在占号」（真掉线实测间隔约 20 分钟）');
ok(/offlineAction\(\{[\s\S]{0,300}?msSinceRelogin: lastReloginAt \? nowMs - lastReloginAt : 0/.test(src),
    '处置决策走纯函数 offlineAction，且「首次重登」传 0');
ok(!src.includes('nowMs - lastReloginAt < 180000'), '旧的「3 分钟直接退场」已移除（会把用户玩半小时判成互抢，扔整趟）');
ok(/另一端在占这个号[\s\S]{0,1800}?for \(let i = 1; i <= USER_OCCUPY_TRIES; i\+\+\)/.test(src),
    '被占号时走阶梯等待（复用 USER_OCCUPY_*），不当场退场');
ok(/占号等待第 \$\{i\}\/\$\{USER_OCCUPY_TRIES\} 轮：尝试重登/.test(src), '每轮等待都有日志与重登尝试');
ok(/if \(isNearDispatch\(Date\.now\(\)\)\) \{ gaveUpByWindow = true; break; \}/.test(src),
    '等待期间进入派发窗口 → 让位（不把下一趟的号顶掉）');
ok(/对方连续占号 \$\{USER_OCCUPY_TRIES \* USER_OCCUPY_WAIT_MIN\} 分钟仍在线，主动退场/.test(src),
    '两轮都还在才退场，且日志写明等满 70 分钟');
ok(/HANDOVER_MIN = envNum\('FARM_HANDOVER_MIN', 280\)/.test(src), '有 280 分钟交接阈值（可用 FARM_HANDOVER_MIN 覆盖）');
ok(/act === 'handover'/.test(src) && /act === 'wait-owner'/.test(src), '掉线分支真按 offlineAction 的三档动作执行（让位 / 等对方 / 重登）');
ok(/farm-offline-relogin\.png/.test(src), '掉线时留登录页截图（本地排查用）');
ok(/掉线页面原文\(距上次击杀 \$\{Math\.round\(\(nowMs - lastCountAt\) \/ 1000\)\} 秒\)/.test(src),
    '掉线时把页面原文打进日志（CI 不上传截图，只有日志能事后判断有没有「已在其他设备登录」）');
ok(src.includes('if (!pageText.includes(\'经验妖灵\')) await recoverToBeach();') ||
   src.includes("if (!pageText.includes('经验妖灵')) await recoverToBeach();"),
    '重登后不在打怪点就回广州沙滩');
ok(/lastReloginAt = nowMs;[\s\S]{0,1200}?lastCountAt = Date\.now\(\);/.test(src),
    '重登分支里重置 lastCountAt（不清零会立刻又触发 10 分钟兜底）');

// 10 分钟兜底必须保留：半加载页/其他未知状态还得靠它
ok(/Date\.now\(\) - lastCountAt >= 600000/.test(src), '10 分钟无击杀兜底仍在（不被新分支替代）');

// ---------- 汇总 ----------
console.log('');
console.log(`结果：${pass} 项通过，${fail} 项失败`);
process.exit(fail ? 1 : 0);

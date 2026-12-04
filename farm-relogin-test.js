// farm 刷怪循环「掉回登录页立即重登」单测（12-04）
//
// 事故：12-04 的 06:00 波与 11:30 波，所有号在北京 11:31–12:37 反复掉回登录页，
//   页面文本恒为「账号 密码 已保存账号（最多5个，点击填入，点×删除」。
//   原判据要求文本含「请输入密码」，实测文本不含 → 判定落空，
//   只能等「连续 10 分钟无击杀」兜底，单号每天中午白扔 20–30 分钟。
// 修法：判据抽到 farm-login-guard.js，循环里识别到「登录页但没要求输密码」就立即 relogin + 回沙滩；
//   3 分钟内二次掉线判为被占号，让位退场（11-23 定的「窗口内不抢号」）。
//
// 本测试 = 判据行为用例 + 源码守卫，防止以后被改回「只认请输入密码」。
const fs = require('fs');
const path = require('path');
const { isOfflineLoginPage } = require('./farm-login-guard.js');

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
ok(src.includes('nowMs - lastReloginAt < 180000'), '3 分钟内二次掉线判为被占号');
ok(/3 分钟内第二次掉回登录页[\s\S]{0,400}?break;/.test(src), '被占号时让位退场（break）');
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

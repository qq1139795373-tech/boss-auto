// 本地单测：攻城选怪槽位（12-06 起两分支都跑，大号 + 5 小号共 6 个号同城荷姆兹）。
// 锁三件事：
//   1. 6 个号槽位互不相同 —— 旧 SLOTS=5 时大号与 coldwind0 都落槽 0，同城必抢
//   2. slotStart 在实测 topCount（6~31 只）下把 6 个号的起点错开
//   3. topCount 少于 6 只时不崩，退化成「先到先得」，不会出现负数或越界
const GC = './gongcheng.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
}

function loadWith(env = {}) {
    for (const k of ['GAME_ACCOUNT', 'GC_SLOT', 'GC_STAGGER']) delete process.env[k];
    Object.assign(process.env, env);
    delete require.cache[require.resolve(GC)];
    return require(GC);
}

const ACCTS = ['coldwind', 'coldwind0', 'coldwind1', 'coldwind2', 'coldwind6', 'coldwind8'];

console.log('[1] 六个号槽位互不相同');
{
    const slots = ACCTS.map(a => loadWith({ GAME_ACCOUNT: a }).ACCT_SLOT);
    ok('SLOTS = 6', loadWith({ GAME_ACCOUNT: 'coldwind' }).SLOTS === 6);
    ok(`槽位 = ${slots.join('/')}`, new Set(slots).size === slots.length, slots.join('/'));
    ok('小号 0/1/2/6/8 → 0/1/2/3/4（既有行为不变）',
        JSON.stringify(ACCTS.slice(1).map(a => loadWith({ GAME_ACCOUNT: a }).ACCT_SLOT))
        === JSON.stringify([0, 1, 2, 3, 4]));
    ok('大号 coldwind → 5（不与任何小号同槽）',
        loadWith({ GAME_ACCOUNT: 'coldwind' }).ACCT_SLOT === 5);
}

console.log('[2] slotStart：实测 topCount 下六号起点互不相同');
{
    const { slotStart } = loadWith({ GAME_ACCOUNT: 'coldwind' });
    for (const topCount of [6, 10, 15, 30, 31]) {
        const starts = [0, 1, 2, 3, 4, 5].map(s => slotStart(s, 6, topCount));
        ok(`topCount=${topCount} 起点 ${starts.join(',')} 无重复`,
            new Set(starts).size === 6, starts.join(','));
    }
}

console.log('[3] topCount 少于 6 只时退化但不崩');
{
    const { slotStart } = loadWith({ GAME_ACCOUNT: 'coldwind' });
    const starts = [0, 1, 2, 3, 4, 5].map(s => slotStart(s, 6, 4));
    ok('topCount=4 → 起点都在 0..3', starts.every(v => v >= 0 && v < 4), starts.join(','));
    ok('topCount=1 → 全部 0', [0, 5].every(s => slotStart(s, 6, 1) === 0));
    ok('topCount=0 → 0（不返回 NaN / 负数）', slotStart(5, 6, 0) === 0);
}

console.log('[4] 环境变量覆盖与表外账号');
{
    ok('GC_SLOT=3 强制 → 3', loadWith({ GAME_ACCOUNT: 'coldwind', GC_SLOT: '3' }).ACCT_SLOT === 3);
    ok('GC_SLOT=9 取模 → 3', loadWith({ GAME_ACCOUNT: 'coldwind', GC_SLOT: '9' }).ACCT_SLOT === 3);
    ok('GC_STAGGER=0 → 全 0', loadWith({ GAME_ACCOUNT: 'coldwind8', GC_STAGGER: '0' }).ACCT_SLOT === 0);
    const alt = loadWith({ GAME_ACCOUNT: 'coldwind9' }).ACCT_SLOT;
    ok(`表外账号 coldwind9 退回尾号规则 → ${alt}（0..5 内）`, alt >= 0 && alt < 6);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

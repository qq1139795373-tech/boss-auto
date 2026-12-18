// 每日任务·告知走法（铁矿石）的离线检查：单次读空不能当「这层没怪」直接收工。
// 起因 2026-12-18 cw2：威尼斯一路北到 12 层偷矿者房，走图击杀 7 只后单次 pickAndFight 返回 null
// 就打印「这层没有偷矿者，停」，停在 2/3 差 1 块；野区怪常驻可无限打（用户 10-26），属于刚关结算
// 弹窗时怪列表还没渲染出来。现在等 2 秒重读，连续 3 次都没有才算真没有。
// 跑法：node daily-walk-test.js（不登录、不开浏览器）
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
    if (cond) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
}

const SRC = fs.readFileSync(path.join(__dirname, 'daily.js'), 'utf8');

function walkBody(src) {
    const m = src.match(/async function runTaskByWalk[\s\S]*?\n}/);
    return m ? m[0] : '';
}

function audit(src) {
    const out = [];
    const body = walkBody(src);
    if (!body) { out.push('找不到 runTaskByWalk'); return out; }
    if (!/let r = await pickAndFight\(page, \{ type: 'kill', target: hint\.monster, name \}\)/.test(body)) {
        out.push('走图杀怪没接 pickAndFight 返回值');
    }
    if (!/for \(let w = 1; w <= \d+ && !r; w\+\+\)[\s\S]{0,160}await sleep\(2000\);[\s\S]{0,200}r = await pickAndFight\(/.test(body)) {
        out.push('读空后没有等待渲染再读（单次读空就当没怪）');
    }
    if (/if \(!r\) \{ console\.log\(`\[\$\{name\}\] 这层没有\$\{hint\.monster\}，停`\); break; \}/.test(body)) {
        out.push('仍保留旧的「单次读空立即停」写法');
    }
    return out;
}

console.log('[1] daily.js runTaskByWalk 走图杀怪读空重试');
{
    const probs = audit(SRC);
    ok('读空后等渲染重读，连续 3 次才算真没怪', probs.length === 0, probs.join(' | '));
    const body = walkBody(SRC);
    ok('最多重读 3 次', /w <= 3/.test(body));
    ok('每次等 2 秒', /await sleep\(2000\);/.test(body));
    ok('重读成功后继续击杀（kills++ 在重读之后）', body.indexOf('kills++') > body.indexOf('重新读到'));
    ok('旧的「这层没有偷矿者，停」只在重读 3 次后出现',
        (body.match(/这层没有\$\{hint\.monster\}，停/g) || []).length === 0 &&
        /连续等 3 次仍没有\$\{hint\.monster\}，停/.test(body));
}
console.log('[2] 证伪：退回旧写法必须被查出');
{
    const old = SRC.replace(
        /let r = await pickAndFight\(page, \{ type: 'kill', target: hint\.monster, name \}\)[\s\S]*?kills\+\+;/,
        "const r = await pickAndFight(page, { type: 'kill', target: hint.monster, name });\n        if (!r) { console.log(`[${name}] 这层没有${hint.monster}，停`); break; }\n        kills++;"
    );
    const p = audit(old);
    ok('单次读空立即停会被查出', p.some((s) => s.includes('读空后没有等待渲染再读')), p.join(' | '));
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

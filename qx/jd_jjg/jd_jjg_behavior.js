/**
 * 京东家居馆 - 风控行为上报模板抓取（Quantumult X [rewrite_local] script-request-body 用）
 *
 * 作用:
 *   京东页面 SDK 会在 App 内 WebView 上报 cactus.jd.com/behavior_report，
 *   body 形如 data=<明文 JSON 整体 XOR 0x05 再 URL encode>。
 *   本脚本把 data 解码成明文 JSON，存入持久化键 jd_jjg_behavior_v1，
 *   供 jd_jjg_task.js 生成带最新时间戳的行为上报，避免模板里的 JS Token 过期。
 *
 * 使用:
 *   1. 重写面板导入本片段（或手动添加下面这行 rewrite），开启 MITM 的 cactus.jd.com
 *   2. 手机京东 App 打开「京东家居馆」活动页，随便浏览一个商品页几秒
 *   3. QX 日志出现「behavior 模板已更新」即可；可单条禁用本规则
 *
 * 说明:
 *   - 只有抓到新模板才会覆盖旧模板；结构校验失败不会写入
 *   - 模板含设备指纹/JS Token，切勿公开分享
 */

const KEY = "jd_jjg_behavior_v1";

function xor5Decode(s) {
    let out = "";
    for (let i = 0; i < s.length; i++) out += String.fromCharCode(s.charCodeAt(i) ^ 5);
    return out;
}

function main() {
    try {
        const url = ($request && $request.url) || "";
        if (url.indexOf("cactus.jd.com/behavior_report") < 0) { $done({}); return; }

        let body = ($request && $request.body) || "";
        if (!body) { $done({}); return; }

        const m = body.match(/(?:^|&)data=([^&]*)/);
        if (!m) { $done({}); return; }

        let v = m[1];
        try { v = decodeURIComponent(v); } catch (e) { }
        const plain = xor5Decode(v);

        let obj = null;
        try { obj = JSON.parse(plain); } catch (e) { }
        if (!obj || typeof obj !== "object" || !obj.eid || !obj.jsToken) {
            console.log("[jd_jjg_behavior] 不是有效模板，忽略");
            $done({});
            return;
        }

        const old = $prefs.valueForKey(KEY) || "";
        if (old === plain) { $done({}); return; }
        $prefs.setValueForKey(plain, KEY);
        console.log("[jd_jjg_behavior] behavior 模板已更新 eid=" + String(obj.eid).slice(0, 12) + "... initTs=" + obj.initTs);
        $notify("京东家居馆", "风控模板已更新✅", "后续浏览任务会用最新指纹上报");
        $done({});
    } catch (e) {
        console.log("[jd_jjg_behavior] 异常: " + e);
        $done({});
    }
}

main();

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
 *   1. 重写面板导入本片段，开启 MITM 的 cactus.jd.com
 *   2. 手机京东 App 打开「京东家居馆」活动页，浏览几秒
 *   3. QX 日志出现「behavior 模板已更新」即可（不弹通知，避免打扰）
 *
 * 说明:
 *   - 只处理 Referer 属于家居馆活动页（activity id / jiajuguan）的上报，
 *     京东首页等其它页面的 behavior_report 一律忽略
 *   - 只有抓到新模板才会覆盖旧模板；结构校验失败不会写入
 *   - 模板含设备指纹/JS Token，切勿公开分享
 */

const KEY = "jd_jjg_behavior_v1";
const ACTIVITY_ID = "4SitPQagKibGQK1HX7J83sroHj5x";

function xor5Decode(s) {
    let out = "";
    for (let i = 0; i < s.length; i++) out += String.fromCharCode(s.charCodeAt(i) ^ 5);
    return out;
}

function headerVal(headers, name) {
    if (!headers) return "";
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === name.toLowerCase()) {
            const v = headers[keys[i]];
            return Array.isArray(v) ? v.join("; ") : String(v);
        }
    }
    return "";
}

// 只认家居馆活动页：Referer 里带活动 id 或 jiajuguan
function isJjgPage(headers) {
    const ref = headerVal(headers, "referer");
    return ref.indexOf(ACTIVITY_ID) >= 0 || ref.indexOf("jiajuguan") >= 0;
}

function main() {
    try {
        const url = ($request && $request.url) || "";
        if (url.indexOf("cactus.jd.com/behavior_report") < 0) { $done({}); return; }
        // 首页/其它活动也会发 behavior_report，这里只抓家居馆，避免一打开 App 就触发
        if (!isJjgPage($request && $request.headers)) { $done({}); return; }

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
        $done({});
    } catch (e) {
        console.log("[jd_jjg_behavior] 异常: " + e);
        $done({});
    }
}

main();

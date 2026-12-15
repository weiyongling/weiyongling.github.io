/**
 * 京东京豆任务 - 参数抓取（Quantumult X [rewrite_local] script-request-body）
 *
 * 作用: 在京东 App / H5 打开「京豆任务」页时，拦截真实的
 *   checkInTaskList / checkInTaskDo / findBeanSceneNew 请求，
 *   把 Cookie、User-Agent、Referer、x-api-eid-token、uuid、openudid、
 *   x_app_key、screen、area、body 等参数保存到持久化键 jd_checkin_cfg_v1。
 *   之后定时任务 jd_bean_checkin.js 直接复用这些参数做任务，不需要逆向 h5st。
 *
 * 用法:
 *   1. 重写引用导入 jd_jjg.snippet（含本规则），开启 MITM api.m.jd.com
 *   2. 手机京东 App 打开京豆任务页（能加载出任务列表即可）
 *   3. QX 日志出现 [jd_checkin_capture] 已保存 ... 即可
 *   4. 定时任务 jd_bean_checkin.js 按需手动跑/cron
 *
 * 不修改请求/响应，只读取参数。
 */

const KEY = "jd_checkin_cfg_v1";
const NOTIFY_ON_FIRST = true;
const WANT_HEADERS = ["cookie", "user-agent", "referer", "origin", "content-type",
    "x-referer-page", "x-rp-client", "accept", "accept-language"];

function pickHeader(headers, name) {
    if (!headers) return "";
    const target = name.toLowerCase();
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === target) return headers[keys[i]];
    }
    return "";
}

function parseForm(body) {
    const out = {};
    if (!body) return out;
    String(body).split("&").forEach(p => {
        if (!p) return;
        const i = p.indexOf("=");
        let k = i >= 0 ? p.slice(0, i) : p;
        let v = i >= 0 ? p.slice(i + 1) : "";
        try { k = decodeURIComponent(k.replace(/\+/g, " ")); } catch (e) { }
        try { v = decodeURIComponent(v.replace(/\+/g, " ")); } catch (e) { }
        out[k] = v;
    });
    return out;
}

function cookieVal(cookie, name) {
    if (!cookie) return "";
    const m = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : "";
}

(function main() {
    if (typeof $request === "undefined" || !$request || !$request.url) {
        $done({});
        return;
    }
    const url = String($request.url);
    if (url.indexOf("api.m.jd.com") < 0) {
        $done({});
        return;
    }
    const fields = parseForm($request.body || "");
    let fn = fields.functionId || "";
    if (!fn) {
        const m = url.match(/[?&]functionId=([^&]+)/);
        if (m) { try { fn = decodeURIComponent(m[1]); } catch (e) { fn = m[1]; } }
    }
    if (["checkInTaskList", "checkInTaskDo", "findBeanSceneNew"].indexOf(fn) < 0) {
        $done({});
        return;
    }

    let cfg = {};
    try { cfg = JSON.parse($prefs.valueForKey(KEY) || "{}") || {}; } catch (e) { cfg = {}; }

    const headers = {};
    WANT_HEADERS.forEach(h => {
        const v = pickHeader($request.headers, h);
        if (v) headers[h] = v;
    });
    if (headers.cookie) {
        const pin = cookieVal(headers.cookie, "pin") || cookieVal(headers.cookie, "pt_pin");
        if (pin) cfg.pin = pin;
    }
    if (Object.keys(headers).length) cfg.headers = headers;

    if (fn === "checkInTaskList") {
        cfg.list_fields = fields;
        cfg.list_url = url;
        cfg.list_at = Date.now();
    } else if (fn === "checkInTaskDo") {
        cfg.do_fields = fields;
        cfg.do_url = url;
        cfg.do_at = Date.now();
    } else if (fn === "findBeanSceneNew") {
        // 仅作补充参考；任务脚本用不到
        cfg.bean_fields = fields;
        cfg.bean_url = url;
    }
    cfg.updatedAt = Date.now();
    cfg.fn = fn;

    const hadList = !!(cfg.list_fields && cfg.list_fields.body);
    $prefs.setValueForKey(JSON.stringify(cfg), KEY);
    console.log("[jd_checkin_capture] 已保存 " + fn + " pin=" + (cfg.pin || "-") +
        " body=" + (fields.body ? fields.body.length : 0) + "B cookie=" + (headers.cookie ? "有" : "无"));

    if (NOTIFY_ON_FIRST && fn === "checkInTaskList" && !hadList) {
        $notify("京东京豆任务参数", "已抓取参数 ✅", "pin=" + (cfg.pin || "-") + "，定时任务可运行 jd_bean_checkin.js");
    }
    $done({});
})();

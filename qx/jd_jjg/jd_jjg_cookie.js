/**
 * 京东家居馆 - cookie 自动抓取（Quantumult X [rewrite_local] script-request-header 用）
 *
 * 原理: 拦截手机京东 App 访问家居馆活动时发出的 jjg_ 系列请求（api.m.jd.com），
 *       从请求头取出完整 Cookie（含 pt_key/pt_pin/wskey 等），并从 URL 收集
 *       area/openudid/ep/screen 等设备参数，存入持久化键 jd_jjg_cookie_v1。
 *
 * 使用: ①重写引用导入片段或手动添加 rewrite 规则并开启 MITM(api.m.jd.com)
 *       ②手机打开 京东 App → 进入「京东家居馆」活动页面（任务列表加载出来即可）
 *       ③收到「cookie 获取成功✅」通知后，可单条禁用本重写规则
 * cookie 失效时 jd_jjg_task.js 会通知你重新开启该规则抓一次。
 * 注意: 本脚本写的是登录凭证，切勿把持久化内容公开分享。
 *
 * 2026-11 修订:
 *   - 保存 wskey（任务脚本据此做 pt_key 无感续期）
 *   - 同时支持 api.m.jd.com 与 im-x.jd.com；im-x 请求常带 wskey，可能没有 pt_key，
 *     这种“半份 cookie”会合并进已存记录，不会覆盖 pt_key
 *   - 保存 screen，供风控会话使用
 *   - 仅在 pt_key / wskey 变化时通知，避免每次请求都弹通知
 *
 * 2026-12 修订:
 *   - 只抓家居馆活动请求（URL 带 appid=home-marketing），并且 Referer/Origin 来自首页的直接忽略
 *   - 默认不弹通知（NOTIFY=false），避免打开 App 就被提示；需要确认时改成 true
 */

const KEY = "jd_jjg_cookie_v1";
const HOSTS = ["api.m.jd.com", "im-x.jd.com", "im-x.m.jd.com"];
// 抓取成功是否弹通知；嫌打扰就保持 false，需要确认时改成 true
const NOTIFY = false;

// 只有进入家居馆活动（appid=home-marketing / functionId=jjg_*）才抓 cookie，
// 避免一打开 App 就拦截所有 api.m.jd.com 请求。
function isJjgRequest(url) {
    if (url.indexOf("api.m.jd.com") >= 0) {
        // appid=home-marketing 是家居馆活动页专用的 appid，比 functionId 前缀更严格
        return url.indexOf("appid=home-marketing") >= 0;
    }
    return true; // im-x 仅用于补 wskey，URL 里没有活动标识
}

function pick(headers, name) {
    return headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()];
}

function cookieVal(cookie, name) {
    if (!cookie) return "";
    const m = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : "";
}

function replaceCookie(cookie, name, value) {
    const re = new RegExp("(^|;\\s*)" + name + "=[^;]*");
    if (re.test(cookie)) return cookie.replace(re, (m, p1) => p1 + name + "=" + value);
    return String(cookie || "").replace(/;\s*$/, "") + "; " + name + "=" + value + ";";
}

function parseQuery(url) {
    const qs = url.split("?")[1] || "";
    const q = {};
    qs.split("&").forEach(p => {
        const i = p.indexOf("=");
        if (i > 0) {
            try { q[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1)); } catch (e) { }
        }
    });
    return q;
}

function sameBase(oldCap, base) {
    if (!oldCap.cookie) return false;
    const fields = ["cookie", "area", "openudid", "osVersion", "d_model", "d_brand", "screen", "clientVersion", "wskey"];
    for (let i = 0; i < fields.length; i++) {
        if (String(oldCap[fields[i]] || "") !== String(base[fields[i]] || "")) return false;
    }
    return true;
}

// 从首页/其它非活动页发起的请求不抓，避免一打开 App 就触发
function fromHomePage(headers) {
    let ref = "";
    try { ref = String(pick(headers, "Referer") || "") + " " + String(pick(headers, "Origin") || ""); } catch (e) { }
    const r = ref.toLowerCase();
    return r.indexOf("home.m.jd.com") >= 0 || r.indexOf("//m.jd.com") >= 0;
}

function main() {
    try {
        if (typeof $request === "undefined" || !$request || !$request.url) { $done(); return; }
        const url = $request.url;
        if (!HOSTS.some(h => url.indexOf(h) >= 0)) { $done(); return; }
        const headers = $request.headers || {};
        if (!isJjgRequest(url)) { $done(); return; }
        if (fromHomePage(headers)) { $done(); return; }

        const rawCookie = pick(headers, "Cookie") || "";
        const ptKey = cookieVal(rawCookie, "pt_key");
        const ptPin = cookieVal(rawCookie, "pt_pin");
        const wskey = cookieVal(rawCookie, "wskey");
        if (!ptKey && !wskey) { $done(); return; }

        const q = parseQuery(url);
        let oldCap = {};
        try { oldCap = JSON.parse($prefs.valueForKey(KEY) || "{}") || {}; } catch (e) { oldCap = {}; }

        const dev = {
            area: q.area || oldCap.area || "",
            openudid: q.openudid || oldCap.openudid || "",
            osVersion: q.osVersion || oldCap.osVersion || "",
            d_model: q.d_model || oldCap.d_model || "",
            d_brand: q.d_brand || oldCap.d_brand || "",
            screen: q.screen || oldCap.screen || "390*844",
            clientVersion: q.clientVersion || oldCap.clientVersion || "16.1.50"
        };

        const oldKey = cookieVal(oldCap.cookie || "", "pt_key");
        // 任务脚本刚用 wskey 续期过时，避免被 App 里仍在飞行的旧 pt_key 覆盖
        if (ptKey && oldKey && ptKey !== oldKey &&
            oldCap.refreshed_at && (Date.now() - oldCap.refreshed_at < 5 * 60 * 1000)) {
            console.log("[jd_jjg_cookie] 刚续期过，忽略旧 pt_key 覆盖");
            $done();
            return;
        }

        // 情况一：完整登录 cookie（同时有 pt_key + pt_pin）
        if (ptKey && ptPin) {
            const effectiveWskey = wskey || oldCap.wskey || "";
            let newCookie = rawCookie;
            if (!wskey && effectiveWskey) newCookie = replaceCookie(newCookie, "wskey", effectiveWskey);

            const base = Object.assign({ cookie: newCookie }, dev, { wskey: effectiveWskey });
            if (sameBase(oldCap, base)) { $done(); return; }

            const capture = Object.assign({}, base, {
                refreshed_at: oldCap.refreshed_at || 0,
                captured_at: new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
                captured_at_ts: Date.now()
            });
            $prefs.setValueForKey(JSON.stringify(capture), KEY);

            if (NOTIFY && ptKey !== oldKey) {
                $notify("京东家居馆", "cookie 获取成功✅",
                    "已保存登录态" + (effectiveWskey ? "（含 wskey，可自动续期）" : ""));
            } else if (NOTIFY && !oldCap.wskey && effectiveWskey) {
                $notify("京东家居馆", "wskey 获取成功✅", "已开启 pt_key 无感续期");
            }
            console.log("[jd_jjg_cookie] 已保存完整 cookie(长度 " + newCookie.length + ") area=" + capture.area +
                " wskey=" + (effectiveWskey ? "yes" : "no"));
            $done();
            return;
        }

        // 情况二：im-x 等请求只带 wskey（可能还有 pt_pin），合并进已存 cookie
        if (wskey) {
            const pin = ptPin || cookieVal(oldCap.cookie || "", "pt_pin");
            let newCookie = oldCap.cookie || "";
            if (newCookie) {
                newCookie = replaceCookie(newCookie, "wskey", wskey);
            } else if (pin) {
                newCookie = "pt_pin=" + pin + "; wskey=" + wskey + ";";
            } else {
                $done();
                return;
            }

            const base = Object.assign({ cookie: newCookie }, dev, { wskey: wskey });
            if (sameBase(oldCap, base)) { $done(); return; }

            const capture = Object.assign({}, base, {
                refreshed_at: oldCap.refreshed_at || 0,
                captured_at: new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
                captured_at_ts: Date.now()
            });
            $prefs.setValueForKey(JSON.stringify(capture), KEY);

            if (NOTIFY && !oldCap.wskey) {
                $notify("京东家居馆", "wskey 获取成功✅", "已开启 pt_key 无感续期");
            }
            console.log("[jd_jjg_cookie] 已合并 wskey(长度 " + wskey.length + ") pin=" + (pin ? "yes" : "no"));
            $done();
            return;
        }

        $done();
    } catch (e) {
        console.log("[jd_jjg_cookie] 异常: " + e);
        $done();
    }
}

main();

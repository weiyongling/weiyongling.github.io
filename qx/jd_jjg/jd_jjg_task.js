/**
 * 京东家居馆 - 每日自动做任务领积分（Quantumult X [task_local] 定时任务脚本）
 *
 * 已验证的接口逻辑（与本机逆向脚本 100% 一致，均**无需 h5st 签名**，cookie 鉴权即可）:
 *   jjg_mainPage                查积分/主页        body {"activityId":"4"}
 *   jjg_queryInteractiveInfoV3  查任务列表        body {"activityId":"4","isDistinguishReceivedNewUserAward":false,"reqSource":1}
 *   jjg_doInteractiveAssignment 做任务            body 见 doTask()
 *     - 领取浏览: type=4(BROWSE), actionType=1, 需 ext:{jumpUrl} + 顶层 jumpUrl
 *     - 完成浏览: type=4, actionType=0
 *     - 签到:     type=13(SIGN_IN), actionType=0, itemId 取 ext.sign.itemId
 *   类型规则: 邀请(2)/下单(6)/兑换(30) 一律跳过
 *
 * 2026-11 修订（本次）:
 *   1. RISK 指纹不再写死：优先从 cookie / 持久化 jd_jjg_risk_v1 读取，缺失才用兜底值；
 *      会话内 sid/temp/ll/时间戳等每次随机，降低固定指纹被风控的概率。
 *   2. 增加单次运行总时长预算 + 浏览轮数上限，避免任务跑太久被 QX 截断。
 *   3. btoaUrl 改为完整 UTF-8 base64，非 ASCII 跳转链不再算错。
 *   4. 登录失效改用 islogin 接口 + 业务错误码判定，区分“真失效”和“接口/风控失败”。
 *   5. 新增 wskey -> pt_key 无感续期（genToken + appjmp），续期成功自动改写本地 cookie。
 *   6. 多账号：从持久化 jd_jjg_accounts_url 指向的 Mac 同步服务拉取；失败用本地缓存；
 *      每轮最多处理 3 个账号，游标轮转，避免单次任务超时。
 *   7. 每个账号独立 info/风控/刷新，刷新后的 pt_key 和抓到的 wskey 会 POST 回 Mac 服务。
 *
 * 前置:
 *   - 单账号: 用 jd_jjg_cookie.js 重写抓一次 cookie（键 jd_jjg_cookie_v1）
 *   - 多账号: Mac 运行 jd_mobile_login.js 扫码，再运行 jd_accounts_server.js，
 *            并在 QX 运行一次服务打印的 setup.js 任务
 * 配置: [task_local] 建议一天跑多于一次（幂等，已完成的任务自动跳过）
 */

const KEY = "jd_jjg_cookie_v1";
const RISK_KEY = "jd_jjg_risk_v1";
const ACCOUNTS_URL_KEY = "jd_jjg_accounts_url";       // 由 Mac 同步服务写入
const ACCOUNTS_TOKEN_KEY = "jd_jjg_accounts_token";   // 由 Mac 同步服务写入
const ACCOUNTS_CACHE_KEY = "jd_jjg_accounts_v1";      // QX 本地账号缓存（含刷新后的 pt_key）
const MULTI_CAPTURE_KEY = "jd_jjg_cookies_by_pin_v1"; // 重写脚本按 pin 保存的抓包
const CURSOR_KEY = "jd_jjg_account_cursor";           // 多账号轮转游标
const ACTIVITY_ID = "4";
const PROJ_DOTASK = "8HoEASbP7wrRmmLitaDHK1LJEWf";
const PROJ_SIGN = "2e6bqfSg5RhoFXpJC7NmLS6yojHb";

// ---- 运行预算（防 QX 单任务超时）----
const START_TS = Date.now();
const MAX_RUNTIME_MS = 8 * 60 * 1000;   // 单次总时长上限 8 分钟
const MAX_BROWSE_ROUNDS = 12;           // 单账号最多完成 12 轮浏览
const MAX_ACCOUNTS_PER_RUN = 3;         // 单次最多处理 3 个账号，剩余下轮继续
const SESSION_GAP_MS = 600;             // 风控会话各请求间隔
const REFRESH_INTERVAL_MS = 12 * 3600 * 1000; // wskey 续期最小间隔 12h

const UA = "jdapp;iPhone;16.1.83;;;M/5.0;appBuild/171204;jdSupportDarkMode/0;lang/zh_CN;ctype/0;site/CN;ccy/CNY;elder/0;ef/1;Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1;";
const UA_ANDROID = "jdapp;android;11.1.4;;;appBuild/98176;ef/1;Mozilla/5.0 (Linux; Android 12; M2102K1C Build/SKQ1.220303.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/97.0.4692.98 Mobile Safari/537.36";
const UA_WEB = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = ms => new Promise(r => setTimeout(r, ms + Math.floor(Math.random() * 600)));
const enc = s => encodeURIComponent(s);
const randHex = n => { let s = ""; for (let i = 0; i < n; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)]; return s; };
const randStr = n => { const t = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"; let s = ""; for (let i = 0; i < n; i++) s += t[Math.floor(Math.random() * t.length)]; return s; };
function budgetOk() { return (Date.now() - START_TS) < (MAX_RUNTIME_MS - 15000); }

let prefsHandle = {}; // cookie 数据
let RISK = null;      // 本次运行使用的风控指纹

// ---------------- 通用工具 ----------------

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

// 从 Set-Cookie / Location / 响应体里提取 cookie 值
function extractFrom(blob, name) {
    if (!blob) return "";
    const m = String(blob).match(new RegExp("(?:^|[?&;,]\\s*)" + name + "=([^&;\\s]+)"));
    return m ? m[1] : "";
}

// QX 默认 10s 超时，这里再包一层，避免请求悬挂拖垮整个任务
function fetchWithTimeout(opts, ms) {
    return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: "", timeout: true }); }
        }, ms);
        $task.fetch(opts).then(r => {
            if (!settled) { settled = true; clearTimeout(timer); resolve(r || {}); }
        }, e => {
            if (!settled) { settled = true; clearTimeout(timer); resolve({ statusCode: 0, headers: {}, body: String((e && e.error) || e), error: true }); }
        });
    });
}

function screenInfo() {
    const m = String(prefsHandle.screen || "390*844").split("*");
    const w = parseInt(m[0], 10) || 390;
    const h = parseInt(m[1], 10) || 844;
    return { w: w, h: h, out: w + "," + h };
}

// ---------------- base64 / MD5 / genToken 签名（wskey 续期用）----------------

function utf8Bytes(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c < 0x80) out.push(c);
        else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 63)); }
        else if (c >= 0xd800 && c <= 0xdbff) {
            const c2 = str.charCodeAt(++i);
            const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        } else {
            out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        }
    }
    return out;
}

function b64bytes(bytes) {
    const T = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const b1 = bytes[i], b2 = bytes[i + 1], b3 = bytes[i + 2];
        out += T[b1 >> 2];
        out += T[((b1 & 3) << 4) | (b2 === undefined ? 0 : b2 >> 4)];
        out += b2 === undefined ? "=" : T[((b2 & 15) << 2) | (b3 === undefined ? 0 : b3 >> 6)];
        out += b3 === undefined ? "=" : T[b3 & 63];
    }
    return out;
}

// 京东 ep 参数用的“打乱字母表”base64
function jdBase64(str) {
    const s1 = "KLMNOPQRSTABCDEFGHIJUVWXYZabcdopqrstuvwxefghijklmnyz0123456789+/";
    const s2 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    return b64bytes(utf8Bytes(str)).split("").map(c => {
        const i = s1.indexOf(c);
        return i >= 0 ? s2[i] : c;
    }).join("");
}

function md5hex(input) {
    const bytes = utf8Bytes(input);
    const data = bytes.slice();
    data.push(0x80);
    while ((data.length % 64) !== 56) data.push(0);
    const bitLen = bytes.length * 8;
    for (let i = 0; i < 8; i++) data.push(Math.floor(bitLen / Math.pow(2, 8 * i)) & 0xff);

    const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
               5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
               4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
               6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    const K = [];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let off = 0; off < data.length; off += 64) {
        const M = [];
        for (let i = 0; i < 16; i++) {
            M[i] = data[off + i * 4] | (data[off + i * 4 + 1] << 8) | (data[off + i * 4 + 2] << 16) | (data[off + i * 4 + 3] << 24);
        }
        let A = a0, B = b0, C = c0, D = d0;
        for (let i = 0; i < 64; i++) {
            let F, g;
            if (i < 16) { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
            else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
            else { F = C ^ (B | ~D); g = (7 * i) % 16; }
            F = (F + A + K[i] + M[g]) | 0;
            A = D; D = C; C = B;
            B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) | 0;
        }
        a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    return [a0, b0, c0, d0].map(n => {
        let s = "";
        for (let i = 0; i < 4; i++) s += ("0" + ((n >>> (8 * i)) & 0xff).toString(16)).slice(-2);
        return s;
    }).join("");
}

function signCore(parStr) {
    const par = utf8Bytes(parStr);
    const arr = [0x37, 0x92, 0x44, 0x68, 0xA5, 0x3D, 0xCC, 0x7F, 0xBB, 0xF, 0xD9, 0x88, 0xEE, 0x9A, 0xE9, 0x5A];
    const key2 = "80306f4370b39fd5630ad0529f77adb6";
    const out = [];
    for (let i = 0; i < par.length; i++) {
        let r0 = par[i];
        let r2 = arr[i & 0xf];
        r0 = r2 ^ r0; r0 = r0 ^ key2.charCodeAt(i & 7); r0 = r0 + r2;
        r2 = r2 ^ r0; r2 = r2 ^ key2.charCodeAt(i & 7);
        out.push(r2 & 0xff);
    }
    return out;
}

function genTokenSign(functionId, body, uuid, client, clientVersion, st, sv) {
    const all = "functionId=" + functionId + "&body=" + body + "&uuid=" + uuid +
        "&client=" + client + "&clientVersion=" + clientVersion + "&st=" + st + "&sv=" + sv;
    return md5hex(b64bytes(signCore(all)));
}

function genTokenParams() {
    // 参数取自社区 2024 版 genToken 算法；JD 若改版需同步更新 ep/eid/UA/clientVersion
    const suid = randHex(32);
    const buid = jdBase64(suid);
    const st = Date.now();
    const sv = ["102", "111", "120"][Math.floor(Math.random() * 3)];
    const ep = JSON.stringify({
        hdid: "JM9F1ywUPwflvMIpYPok0tt5k9kW4ArJEU3lfLhxBqw=",
        ts: st, ridx: -1,
        cipher: {
            area: "CV8yEJUzXzU0CNG0XzK=", d_model: "JWunCVVidRTr", wifiBssid: "dW5hbw93bq==",
            osVersion: "CJS=", d_brand: "WQvrb21f", screen: "CJuyCMenCNq=",
            uuid: buid, aid: buid, openudid: buid
        },
        ciphertype: 5, version: "1.2.0", appname: "com.jingdong.app.mall"
    }).replace(/\s/g, "");
    const body = '{"to":"https%3a%2f%2fplogin.m.jd.com%2fjd-mlogin%2fstatic%2fhtml%2fappjmp_blank.html"}';
    return {
        functionId: "genToken", clientVersion: "11.1.4", build: "98176", client: "android",
        partner: "google", oaid: suid, sdkVersion: "31", lang: "zh_CN", harmonyOs: "0",
        networkType: "UNKNOWN", uemps: "0-2", ext: '{"prstate": "0", "pvcStu": "1"}',
        eid: "eidAcef08121fds9MoeSDdMRQ1aUTyb1TyPr2zKHk5Asiauw+K/WvS1Ben1cH6N0UnBd7lNM50XEa2kfCcA2wwThkxZc1MuCNtfU/oAMGBqadgres4BU",
        ef: "1", ep: ep, st: st, sv: sv,
        sign: genTokenSign("genToken", body, suid, "android", "11.1.4", st, sv)
    };
}

// ---------------- wskey -> pt_key 无感续期 ----------------

function urlQuery(params) {
    return Object.keys(params).map(k => enc(k) + "=" + enc(String(params[k]))).join("&");
}

async function refreshByWskey() {
    const wskey = cookieVal(prefsHandle.cookie, "wskey");
    if (!wskey) return { ok: false, reason: "cookie 中无 wskey" };
    const pin = cookieVal(prefsHandle.cookie, "pt_pin");

    const params = genTokenParams();
    const bodyStr = '{"to":"https%3a%2f%2fplogin.m.jd.com%2fjd-mlogin%2fstatic%2fhtml%2fappjmp_blank.html"}';
    let ck = "";
    if (pin) ck += "pin=" + pin + ";";
    ck += "wskey=" + wskey + ";";

    const r1 = await fetchWithTimeout({
        url: "https://api.m.jd.com/client.action?" + urlQuery(params),
        method: "POST",
        headers: {
            cookie: ck,
            "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
            charset: "UTF-8",
            "accept-encoding": "br,gzip,deflate",
            "user-agent": UA_ANDROID
        },
        body: "body=" + enc(bodyStr) + "&"
    }, 20000);

    let tokenKey = "";
    try {
        const j = JSON.parse(r1.body);
        tokenKey = j.tokenKey || (j.data && j.data.tokenKey) || "";
    } catch (e) { }
    if (!tokenKey || tokenKey === "xxx") {
        return { ok: false, reason: "genToken 未返回 tokenKey" };
    }

    const r2 = await fetchWithTimeout({
        url: "https://un.m.jd.com/cgi-bin/app/appjmp?tokenKey=" + enc(tokenKey) +
            "&to=" + enc("https://plogin.m.jd.com/jd-mlogin/static/html/appjmp_blank.html"),
        method: "GET",
        headers: {
            "user-agent": UA_ANDROID,
            "x-requested-with": "com.jingdong.app.mall"
        },
        opts: { redirection: false }
    }, 20000);

    const blob = [headerVal(r2.headers, "set-cookie"), headerVal(r2.headers, "location"), r2.body || ""].join(";");
    const newKey = extractFrom(blob, "pt_key");
    const newPin = extractFrom(blob, "pt_pin") || pin;
    const newWskey = extractFrom(blob, "wskey");
    if (!newKey || newKey.indexOf("fake") >= 0) {
        return { ok: false, reason: "appjmp 未拿到新 pt_key（可能被风控）" };
    }

    prefsHandle.cookie = replaceCookie(prefsHandle.cookie, "pt_key", newKey);
    if (newPin) prefsHandle.cookie = replaceCookie(prefsHandle.cookie, "pt_pin", newPin);
    if (newWskey) prefsHandle.cookie = replaceCookie(prefsHandle.cookie, "wskey", newWskey);
    prefsHandle.refreshed_at = Date.now();
    prefsHandle.cookie_len = prefsHandle.cookie.length;
    $prefs.setValueForKey(JSON.stringify(prefsHandle), KEY);
    return { ok: true };
}

async function maybeRefreshCookie(force) {
    const wskey = cookieVal(prefsHandle.cookie, "wskey");
    if (!wskey) {
        console.log("[jd_jjg] cookie 无 wskey，跳过无感续期");
        return { ok: false, reason: "no wskey" };
    }
    const last = Number(prefsHandle.refreshed_at || 0);
    if (!force && (Date.now() - last) < REFRESH_INTERVAL_MS) {
        return { ok: true, skipped: true };
    }
    const r = await refreshByWskey();
    if (r.ok) {
        console.log("[jd_jjg] " + (prefsHandle.pin || "") + " wskey 续期成功，已更新本地 pt_key");
        $notify("京东家居馆 · " + (prefsHandle.pin || ""), "cookie 已无感续期 ✅", "pt_key 已自动刷新，无需重新抓包");
    } else {
        console.log("[jd_jjg] " + (prefsHandle.pin || "") + " wskey 续期失败: " + r.reason);
    }
    return r;
}

// ---------------- 风控指纹 ----------------

const RISK_DEFAULT = {
    jdkey: "930d0f473b31918d8ab170225433e30537341b1b",
    shshshfpb: "BApXW2fp978RAJUi8Jvyh1nv32iG-BVQmBiYpMXk59xJ1PdZfQozsgzLFlgr1GbdUYV3X-KjnsaxmcLg87_gPs9ojM1q0ryJ6woQ",
    jmafinger: "JD0211d47dH8G5BfIiPT1794968476666071JBZ6wvm2Z-e2YEgZBJ7Apl4SjBeM_4tjgZ7Tl8LlOpP4Dpqs3cArhw18ZunmCi-d4rUpfE0vl0rfm34AKL2TDvFngDxwRITeRMM24nzT8XhSmBOTLAPRSy-ddJRUhum0g4d7dv~BApXW6sh978RDZaMftXzfJT9D2AeZkoI5FHV1HDRX9xJ1PdZfQozsgzLFlgr1GbdUYV3X-KjnsaxmcLg87_gPs9ojM1q0rzVwCN4",
    shshshfpa: "3fd3e6ac-d4bb-4f62-c93e-b35605c3e5fc-1764683656"
};

function loadRisk(cookie) {
    const r = {
        jdkey: RISK_DEFAULT.jdkey,
        shshshfpb: RISK_DEFAULT.shshshfpb,
        jmafinger: RISK_DEFAULT.jmafinger,
        shshshfpa: RISK_DEFAULT.shshshfpa
    };
    // 允许通过持久化 jd_jjg_risk_v1 覆盖（可在 QX 里手动写入最新抓包值）
    try {
        const saved = JSON.parse($prefs.valueForKey(RISK_KEY) || "{}");
        for (const k in r) if (saved[k]) r[k] = String(saved[k]);
    } catch (e) { }
    // 再从当前 cookie 里取；cookie 里的设备指纹是最新的
    const fromCookie = {
        jdkey: cookieVal(cookie, "jdkey"),
        shshshfpb: cookieVal(cookie, "shshshfpb"),
        jmafinger: cookieVal(cookie, "jmafinger"),
        shshshfpa: cookieVal(cookie, "shshshfpa")
    };
    for (const k in fromCookie) if (fromCookie[k]) r[k] = fromCookie[k];
    return r;
}

// ---------------- 业务接口 ----------------

function buildForm(functionId, bodyStr, t) {
    const thor = isThorAccount();
    return "functionId=" + enc(functionId) +
        "&body=" + enc(bodyStr) +
        "&appid=home-marketing" +
        (thor ? "" : "&loginType=2") +
        "&area=" + enc(prefsHandle.area) +
        "&client=" + (thor ? "h5" : "apple") +
        "&osVersion=" + enc(prefsHandle.osVersion) +
        "&networkType=wifi&d_model=" + enc(prefsHandle.d_model) +
        "&d_brand=" + enc(prefsHandle.d_brand) +
        "&screen=" + enc(screenInfo().out) +
        "&openudid=" + enc(prefsHandle.openudid) +
        "&clientVersion=" + enc(prefsHandle.clientVersion) +
        "&t=" + t;
}

async function api(functionId, bodyObj) {
    const bodyStr = JSON.stringify(bodyObj);
    const t = Date.now();
    const form = buildForm(functionId, bodyStr, t);
    const thor = isThorAccount();
    const client = thor ? "h5" : "apple";
    const url = "https://api.m.jd.com/api?functionId=" + enc(functionId) + "&body=" + enc(bodyStr) +
        "&appid=home-marketing" + (thor ? "" : "&loginType=2") + "&area=" + enc(prefsHandle.area) +
        "&client=" + client + "&osVersion=" + enc(prefsHandle.osVersion) +
        "&networkType=wifi&d_model=" + enc(prefsHandle.d_model) +
        "&d_brand=" + enc(prefsHandle.d_brand) + "&screen=" + enc(screenInfo().out) +
        "&openudid=" + enc(prefsHandle.openudid) +
        "&clientVersion=" + enc(prefsHandle.clientVersion) + "&t=" + t;

    const resp = await fetchWithTimeout({
        url: url,
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Origin": "https://pro.m.jd.com",
            "Referer": "https://pro.m.jd.com/mall/active/4SitPQagKibGQK1HX7J83sroHj5x/index.html",
            "User-Agent": thor ? UA_WEB : UA,
            "Cookie": prefsHandle.cookie
        },
        body: form
    }, 25000);

    let j = null;
    try { j = JSON.parse(resp.body); } catch (e) { }
    return { status: resp.statusCode || 0, json: j, raw: resp.body || "", timeout: !!resp.timeout };
}

function riskPost(fn, appid, bodyObj) {
    const t = String(Date.now());
    const body = "appid=" + enc(appid) + "&functionId=" + enc(fn) + "&t=" + t +
        "&body=" + enc(JSON.stringify(bodyObj)) + "&client=h5&clientVersion=16.1.83";
    return fetchWithTimeout({
        url: "https://api.m.jd.com/",
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: "https://pro.m.jd.com", referer: "https://pro.m.jd.com/",
            "user-agent": isThorAccount() ? UA_WEB : UA, Cookie: prefsHandle.cookie
        },
        body: body
    }, 20000).then(r => ({
        status: r.statusCode || 0,
        body: r.body || "",
        sc: headerVal(r.headers, "set-cookie")
    }));
}

function openPage(url) {
    return fetchWithTimeout({
        url: url,
        method: "GET",
        headers: {
            "user-agent": isThorAccount() ? UA_WEB : UA,
            Cookie: prefsHandle.cookie,
            referer: "https://pro.m.jd.com/mall/active/4SitPQagKibGQK1HX7J83sroHj5x/index.html"
        }
    }, 20000);
}

// 建立风控会话（打开页面 + 三个风控请求）
async function establishSession(itemUrl) {
    try {
        await openPage(itemUrl);
        await sleep(SESSION_GAP_MS);

        await riskPost("getPageConfig", "risk_h5_info", {
            sessionId: randHex(32), businessId: "babel-core-disposal",
            pageUrl: itemUrl, platform: "h5", isJdApp: true
        });
        await sleep(SESSION_GAP_MS - 150);

        const tc = await riskPost("getTokenC", "risk_h5", {
            appname: "50888", jdkey: RISK.jdkey, whwswswws: RISK.shshshfpb,
            body: { platform: "1", version: "7.2.0", hs: randHex(4).toUpperCase(), assoId: "" }
        });
        await sleep(SESSION_GAP_MS - 150);

        const s = screenInfo();
        const now = Date.now();
        const inner = {
            sid: randHex(32), squence: "1", create_time: String(now), page_name: btoaUrl(itemUrl),
            page_param: "", pv_referer: "", outersize: s.out, isevalhook: false,
            browser_info: randHex(32), shshshfpa: RISK.shshshfpa, whwswswws: RISK.shshshfpb,
            ecflag: "e", jdkey: RISK.jdkey, isJdApp: true, jmafinger: RISK.jmafinger,
            cookie_pin: "", msdk_version: "7.2.0", wid: "", lan: "zh-CN",
            scrh: s.h, scrah: s.h, scrw: s.w, scaw: s.w, platf: "iPhone",
            pros: "20030107", temp: 30 + Math.floor(Math.random() * 10), ll: randStr(10),
            lm: 0, is_headless_browser: "0000", hdr: true, osv: "iOS|17.0",
            clog: String(now) + "~" + randHex(8)
        };
        await riskPost("wsgw_getinfo", "risk_h5", {
            appname: "jdwebm_pv", client: "h5", jdkey: RISK.jdkey, isJdApp: true,
            jmafinger: RISK.jmafinger, whwswswws: RISK.shshshfpb, businness: "", body: inner
        });
        await sleep(SESSION_GAP_MS);

        console.log("[jd_jjg] 风控会话已建立 tokenC=" + (tc.status === 200));
        return tc.status === 200;
    } catch (e) {
        console.log("[jd_jjg] 会话建立失败 " + e);
        return false;
    }
}

// 完整 UTF-8 base64（原实现只支持 ASCII）
function btoaUrl(u) {
    return b64bytes(utf8Bytes(String(u)));
}

// ---------------- 解析与任务 ----------------

function dig(obj, key) {
    if (!obj || typeof obj !== "object") return undefined;
    if (key in obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
    const wrappers = ["data", "result"];
    for (let i = 0; i < wrappers.length; i++) {
        if (obj[wrappers[i]] && typeof obj[wrappers[i]] === "object") {
            const r = dig(obj[wrappers[i]], key);
            if (r !== undefined) return r;
        }
    }
    return undefined;
}

function isLoginError(j) {
    if (!j || typeof j !== "object") return false;
    const code = Number(j.code !== undefined ? j.code : j.retcode);
    const msg = String(j.msg || j.message || j.errorMessage || "");
    if ([3, 1001, 1003, 1004].indexOf(code) >= 0) return true;
    return /未登录|请先登录|请登录|登录(已)?失效|not\s*login|login\s*(is\s*)?(invalid|expired)/i.test(msg);
}

async function checkIsLogin() {
    const r = await fetchWithTimeout({
        url: "https://plogin.m.jd.com/cgi-bin/ml/islogin",
        method: "GET",
        headers: {
            "user-agent": UA,
            Cookie: prefsHandle.cookie,
            referer: "https://h5.m.jd.com/"
        }
    }, 15000);
    try {
        const j = JSON.parse(r.body);
        if (j && j.islogin !== undefined) return Number(j.islogin) === 1;
    } catch (e) { }
    return null; // 无法判断
}

function doTask(id, typeVal, itemId, project, actionType, extra) {
    const body = {
        type: typeVal,
        encryptAssignId: id,
        itemId: String(itemId),
        actionType: actionType === undefined ? 0 : actionType,
        assignId: id,
        encryptProjectId: project,
        activityId: ACTIVITY_ID
    };
    if (extra) {
        for (const k in extra) body[k] = extra[k]; // 顺序略不同不影响 JSON 解析
    }
    return api("jjg_doInteractiveAssignment", body);
}

function describe(j) {
    if (!j) return "无响应";
    if (j.code === 0 || j.success) return "成功";
    return "code=" + j.code + " " + (j.msg || "");
}

async function queryState() {
    const [tasks, main] = await Promise.all([
        api("jjg_queryInteractiveInfoV3", { activityId: ACTIVITY_ID, isDistinguishReceivedNewUserAward: false, reqSource: 1 }),
        api("jjg_mainPage", { activityId: ACTIVITY_ID })
    ]);
    const list = [];
    const md = dig(tasks.json, "hdInteractiveInfoDtoMap") || {};
    for (const grp in md) {
        const arr = (md[grp] && md[grp].assignmentList) || [];
        for (const a of arr) list.push(a);
    }
    const score = dig(main.json, "availableScore");
    return {
        list: list,
        score: score,
        loginError: isLoginError(main.json) || isLoginError(tasks.json),
        mainMsg: (main.json && (main.json.msg || "")) || "",
        taskMsg: (tasks.json && (tasks.json.msg || "")) || "",
        taskOk: !!(tasks.json && (tasks.json.code === 0 || tasks.json.success))
    };
}

function rewardText(r) {
    let extra = "";
    const sr = (r.json && r.json.data && r.json.data.rewardsInfo && r.json.data.rewardsInfo.successRewards) || {};
    for (const k in sr) for (const x of sr[k]) {
        extra += " +" + x.quantity + (x.rewardName || "") + (x.rewardDesc ? "(" + x.rewardDesc.trim() + ")" : "");
    }
    return extra;
}

// ---------------- 多账号 ----------------

function accountPin(a) {
    if (!a) return "";
    return a.pin || a.pt_pin ||
        cookieVal(a.cookie || "", "pt_pin") ||
        cookieVal(a.cookie || "", "pin") ||
        a._pst || "";
}

function normalizeAccount(a) {
    const src = a || {};
    let cookie = src.cookie || "";
    if (!cookie && src.pt_key) {
        cookie = "pt_key=" + src.pt_key + "; pt_pin=" + (src.pt_pin || "") + ";";
    }
    const hasPtKey = !!cookieVal(cookie, "pt_key");
    const wskey = hasPtKey ? (src.wskey || cookieVal(cookie, "wskey")) : "";
    if (wskey && cookieVal(cookie, "wskey") !== wskey) {
        cookie = replaceCookie(cookie, "wskey", wskey);
    }
    const pin = accountPin(src) || cookieVal(cookie, "pt_pin") || cookieVal(cookie, "pin");
    return {
        pin: pin,
        cookie: cookie,
        thor: src.thor || cookieVal(cookie, "thor") || "",
        area: src.area || "1_72_2799_0",
        openudid: src.openudid || pin || "",
        osVersion: src.osVersion || "17.0",
        d_model: src.d_model || "iPhone15,2",
        d_brand: src.d_brand || "Apple",
        screen: src.screen || "390*844",
        clientVersion: src.clientVersion || "16.1.90",
        wskey: wskey,
        refreshed_at: Number(src.refreshed_at || 0),
        updated_at: Number(src.updated_at || 0)
    };
}

// thor 是 PC 扫码拿到的 Web 票据：不能带 loginType=2，否则接口报未登录
function isThorAccount() {
    return !cookieVal(prefsHandle.cookie, "pt_key") && !!cookieVal(prefsHandle.cookie, "thor");
}

function mergeAccount(remote, cached) {
    const out = Object.assign({}, remote);
    const fields = ["wskey", "area", "openudid", "osVersion", "d_model", "d_brand", "screen", "clientVersion", "pt_pin", "thor"];
    for (const k of fields) if (!out[k] && cached[k]) out[k] = cached[k];

    // 远端是最近一次扫码登录，缓存是最近一次 wskey 刷新：谁更新用谁
    const remoteTs = Number(remote.updated_at || 0);
    const cachedTs = Number(cached.refreshed_at || cached.updated_at || 0);
    if (cachedTs > remoteTs) {
        out.pt_key = cached.pt_key || out.pt_key;
        out.cookie = cached.cookie || out.cookie;
        out.refreshed_at = cached.refreshed_at || out.refreshed_at;
        out.updated_at = cached.updated_at || out.updated_at;
    }
    if (out.wskey) {
        out.cookie = out.cookie || "";
        if (cookieVal(out.cookie, "wskey") !== out.wskey) out.cookie = replaceCookie(out.cookie, "wskey", out.wskey);
    }
    return out;
}

function mergeLocalCaptures(accounts) {
    let map = {};
    try { map = JSON.parse($prefs.valueForKey(MULTI_CAPTURE_KEY) || "{}") || {}; } catch (e) { map = {}; }
    for (const a of accounts) {
        const pin = accountPin(a);
        const cap = map[pin];
        if (!pin || !cap) continue;

        if (cap.wskey) a.wskey = cap.wskey;
        for (const k of ["area", "openudid", "osVersion", "d_model", "d_brand", "screen", "clientVersion"]) {
            if (!a[k] && cap[k]) a[k] = cap[k];
        }

        const capKey = cookieVal(cap.cookie || "", "pt_key");
        const capTs = Number(cap.captured_at_ts || 0);
        const curTs = Number(a.refreshed_at || a.updated_at || 0);
        if (capKey && capTs > curTs) {
            a.pt_key = capKey;
            a.cookie = cap.cookie;
            a.refreshed_at = capTs;
        }
        if (a.wskey) {
            a.cookie = a.cookie || "";
            if (cookieVal(a.cookie, "wskey") !== a.wskey) a.cookie = replaceCookie(a.cookie, "wskey", a.wskey);
        }
    }
}

function finalizeAccounts(list) {
    const out = list.map(normalizeAccount);
    mergeLocalCaptures(out);
    $prefs.setValueForKey(JSON.stringify(out), ACCOUNTS_CACHE_KEY);
    return out;
}

async function loadAccounts() {
    let cached = [];
    try {
        const c = JSON.parse($prefs.valueForKey(ACCOUNTS_CACHE_KEY) || "[]");
        cached = Array.isArray(c) ? c : (c.accounts || []);
    } catch (e) { cached = []; }

    // 兼容旧版单账号
    if (!cached.length) {
        const raw = $prefs.valueForKey(KEY) || "";
        if (raw) {
            try {
                const a = JSON.parse(raw);
                a.pin = a.pin || cookieVal(a.cookie || "", "pt_pin");
                cached = [a];
            } catch (e) { }
        }
    }

    const url = $prefs.valueForKey(ACCOUNTS_URL_KEY) || "";
    const token = $prefs.valueForKey(ACCOUNTS_TOKEN_KEY) || "";
    if (!url) {
        return { accounts: finalizeAccounts(cached), source: cached.length ? "cache" : "none" };
    }

    const full = url + (url.indexOf("?") >= 0 ? "&" : "?") + "token=" + enc(token);
    const r = await fetchWithTimeout({
        url: full, method: "GET", headers: { "user-agent": UA }
    }, 15000);

    let remote = null;
    try {
        const j = JSON.parse(r.body);
        remote = Array.isArray(j) ? j : (j.accounts || []);
    } catch (e) { remote = null; }

    if (!remote || !remote.length) {
        return {
            accounts: finalizeAccounts(cached),
            source: cached.length ? "cache" : "none",
            error: "远端无数据"
        };
    }

    const byPin = {};
    for (const a of remote) {
        const p = accountPin(a);
        if (p) byPin[p] = a;
    }
    for (const a of cached) {
        const p = accountPin(a);
        if (!p) continue;
        byPin[p] = byPin[p] ? mergeAccount(byPin[p], a) : a;
    }
    const merged = Object.keys(byPin).map(k => byPin[k]);
    return { accounts: finalizeAccounts(merged), source: "remote" };
}

function saveAccount(account) {
    let cached = [];
    try {
        const c = JSON.parse($prefs.valueForKey(ACCOUNTS_CACHE_KEY) || "[]");
        cached = Array.isArray(c) ? c : (c.accounts || []);
    } catch (e) { cached = []; }
    const pin = accountPin(account);
    if (!pin) return;
    let found = false;
    for (let i = 0; i < cached.length; i++) {
        if (accountPin(cached[i]) === pin) { cached[i] = account; found = true; break; }
    }
    if (!found) cached.push(account);
    $prefs.setValueForKey(JSON.stringify(cached), ACCOUNTS_CACHE_KEY);
}

async function reportAccount(account) {
    const url = $prefs.valueForKey(ACCOUNTS_URL_KEY) || "";
    if (!url) return;
    const token = $prefs.valueForKey(ACCOUNTS_TOKEN_KEY) || "";
    const base = url.replace(/\/accounts\.json.*$/, "").replace(/\/+$/, "");
    const reportUrl = base + "/report?token=" + enc(token);
    const payload = Object.assign({}, account, { reported_at: Date.now() });
    const r = await fetchWithTimeout({
        url: reportUrl,
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": UA },
        body: JSON.stringify(payload)
    }, 15000);
    console.log("[jd_jjg] report " + (account.pin || "") + " status=" + (r.statusCode || 0));
}

function syncAccountFromPrefs(account) {
    account.cookie = prefsHandle.cookie;
    account.pt_key = cookieVal(prefsHandle.cookie, "pt_key");
    account.pt_pin = cookieVal(prefsHandle.cookie, "pt_pin");
    account.thor = cookieVal(prefsHandle.cookie, "thor") || account.thor || "";
    account.wskey = cookieVal(prefsHandle.cookie, "wskey") || prefsHandle.wskey || account.wskey || "";
    account.refreshed_at = Number(prefsHandle.refreshed_at || account.refreshed_at || 0);
    account.area = prefsHandle.area || account.area;
    account.openudid = prefsHandle.openudid || account.openudid;
    account.osVersion = prefsHandle.osVersion || account.osVersion;
    account.d_model = prefsHandle.d_model || account.d_model;
    account.d_brand = prefsHandle.d_brand || account.d_brand;
    account.screen = prefsHandle.screen || account.screen;
    account.clientVersion = prefsHandle.clientVersion || account.clientVersion;
    if (account.refreshed_at > 0) account.updated_at = account.refreshed_at;
}

// ---------------- 单账号执行 ----------------

async function runAccount(account) {
    prefsHandle = normalizeAccount(account);
    const pin = prefsHandle.pin || "未知账号";
    const taskLines = [];

    if (!prefsHandle.cookie ||
        (!cookieVal(prefsHandle.cookie, "pt_key") && !cookieVal(prefsHandle.cookie, "thor"))) {
        $notify("京东家居馆❗️ · " + pin, "cookie 缺失", "请重新扫码登录或等待同步");
        return { ok: false, pin: pin, lines: taskLines };
    }

    RISK = loadRisk(prefsHandle.cookie);

    // 0) 先尝试无感续期（有 wskey 时，每 12h 最多一次）
    await maybeRefreshCookie(false);
    syncAccountFromPrefs(account);

    // 1) 查询；失败时用 islogin 判定真假失效（thor 走 Web 票据，不适用 islogin）
    let s0 = await queryState();
    let loginBad = s0.loginError || s0.score === undefined;
    if (loginBad) {
        if (isThorAccount()) {
            s0 = await queryState();
            loginBad = s0.loginError || s0.score === undefined;
        } else {
            const isLogin = await checkIsLogin();
            if (isLogin === true) {
                s0 = await queryState();
                loginBad = s0.loginError || s0.score === undefined;
            } else if (isLogin === false) {
                const rr = await maybeRefreshCookie(true);
                if (rr.ok) {
                    s0 = await queryState();
                    loginBad = s0.loginError || s0.score === undefined;
                }
            }
        }
    }

    if (!s0.list || !s0.list.length) {
        if (loginBad) {
            $notify("京东家居馆❗️ · " + pin, "cookie 已失效",
                "islogin 判定未登录；请重新扫码或打开京东 App 抓一次" +
                (s0.mainMsg ? "\n" + s0.mainMsg : ""));
        } else {
            $notify("京东家居馆❗️ · " + pin, "查询任务失败",
                "登录态正常，可能是接口变动/风控拦截，稍后重试" +
                (s0.taskMsg ? "\n" + s0.taskMsg : ""));
        }
        syncAccountFromPrefs(account);
        return { ok: false, pin: pin, lines: taskLines, loginBad: loginBad };
    }

    console.log("[jd_jjg] " + pin + " 积分=" + s0.score + " 任务数=" + s0.list.length);

    const SKIP = { 2: "邀请助力", 6: "下单任务", 30: "实物兑换" };
    let browseCount = 0;

    for (const t of s0.list) {
        if (t.completionFlag) continue;
        if (!budgetOk()) {
            taskLines.push("⏱️ 总时长接近上限，提前结束");
            break;
        }

        const id = t.encryptAssignmentId;

        if (SKIP[t.assignmentType]) {
            taskLines.push("⏭️[" + t.assignmentName + "]" + SKIP[t.assignmentType] + "跳过");
            continue;
        }

        // 签到 (assignmentType=5, 请求 type=13)
        if (t.assignmentType === 5) {
            await sleep(2500);
            const idFromExt = (t.ext && t.ext.sign && t.ext.sign.itemId) || "1";
            const r = await doTask(id, 13, idFromExt, PROJ_SIGN, 0);
            taskLines.push("[签到] " + describe(r.json) + rewardText(r));
            await sleep(1500);
            continue;
        }

        // 首页访问/自定义类任务 (assignmentType=0, 请求 type=11=CUSTOMIZE)
        if (t.assignmentType === 0) {
            const r0 = await doTask(id, 11, "", PROJ_DOTASK, 0);
            taskLines.push("首页访问[" + t.assignmentName + "] " + describe(r0.json));
            await sleep(1500);
            continue;
        }

        // 关注店铺/频道任务 (assignmentType=3, 请求 type=1=FOLLOW)
        if (t.assignmentType === 3) {
            const fl = (t.ext && (t.ext.followShop || t.ext.followChannel)) || [];
            const itemId = (fl[0] && fl[0].itemId) || "";
            await sleep(2000);
            const rf = await doTask(id, 1, itemId, PROJ_DOTASK, 0);
            taskLines.push("关注[" + t.assignmentName + "] " + describe(rf.json));
            await sleep(1500);
            continue;
        }

        // 浏览任务 (assignmentType=1, shoppingActivity)
        if (t.assignmentType === 1 && t.ext && t.ext.extraType === "shoppingActivity") {
            const items = (t.ext.shoppingActivity || []);
            const waitMs = ((t.ext.waitDuration || 10) + 1.5) * 1000;
            let done = t.completionCnt || 0;
            let stop = false;

            for (let round = done; round < (t.assignmentTimesLimit || 1) && !stop; round++) {
                if (!budgetOk()) { taskLines.push("⏱️ 浏览任务超时提前结束"); break; }
                if (browseCount >= MAX_BROWSE_ROUNDS) { taskLines.push("⏱️ 浏览轮数达上限，剩余任务下轮再做"); break; }
                if (!items.length) break;
                browseCount++;

                const it = items[round % items.length];
                const jump = it.url || "";

                // 0) 建立风控会话（新玩法必需）
                await establishSession(jump);

                // 1) 领取（actionType=1，需要 ext:{jumpUrl} + 顶层 jumpUrl）
                const r1 = await doTask(id, 4, it.itemId, PROJ_DOTASK, 1, { ext: { jumpUrl: jump }, jumpUrl: jump });
                const j1 = r1.json || {};
                if (j1.code === 103 || (j1.msg || "").indexOf("已完成") >= 0) {
                    taskLines.push("[" + t.assignmentName + "] 已完成✅");
                    stop = true;
                    break;
                }

                await sleep(waitMs);

                // 2) 完成（actionType=0）
                const r2 = await doTask(id, 4, it.itemId, PROJ_DOTASK, 0);
                const j2 = r2.json || {};
                if (j2.code === 0) done++;
                taskLines.push("浏览[" + (it.title || t.assignmentName) + "] " + describe(j2));
                if (j2.code === 107 || j2.code === 100001) { stop = true; break; }
                await sleep(2000 + Math.floor(Math.random() * 1200));
            }
            continue;
        }

        taskLines.push("?[" + t.assignmentName + "] 未知类型" + t.assignmentType + "，跳过");
    }

    const s1 = await queryState();
    const doneCount = (s1.list || []).filter(x => x.completionFlag).length;
    const diff = (typeof s0.score === "number" && typeof s1.score === "number") ? s1.score - s0.score : 0;
    const scoreText = (typeof s0.score === "number" ? s0.score : "?") + " → " + (typeof s1.score === "number" ? s1.score : "?");
    const summary = taskLines.slice(0, 4).join("\n");
    console.log("[jd_jjg] " + pin + " 结果: " + taskLines.join(" | "));
    $notify("京东家居馆 · " + pin + (diff > 0 ? " +" + diff + "积分 🎉" : ""),
        "积分 " + scoreText + "  已完成 " + doneCount + " 项",
        summary.length ? summary : "本轮无可做任务");

    syncAccountFromPrefs(account);
    return { ok: true, pin: pin, s0: s0, s1: s1, lines: taskLines, doneCount: doneCount, diff: diff };
}

// ---------------- 主流程 ----------------

async function main() {
    const loaded = await loadAccounts();
    const accounts = loaded.accounts || [];

    if (!accounts.length) {
        $notify("京东家居馆❗️", "没有可用账号",
            loaded.error ? "同步服务不可用且本地无缓存" :
            "请先在 Mac 扫码登录，或配置 jd_jjg_accounts_url");
        $done();
        return;
    }

    console.log("[jd_jjg] 账号来源=" + loaded.source + " 数量=" + accounts.length +
        (loaded.error ? " 错误=" + loaded.error : ""));

    const total = accounts.length;
    let cursor = Number($prefs.valueForKey(CURSOR_KEY) || 0) % total;
    let processed = 0;

    for (let i = 0; i < total; i++) {
        if (!budgetOk()) { console.log("[jd_jjg] 时间预算用尽，停止本轮"); break; }
        if (processed >= MAX_ACCOUNTS_PER_RUN) break;

        const idx = (cursor + i) % total;
        const a = accounts[idx];
        console.log("[jd_jjg] 开始账号 " + (a.pin || idx) + " (" + (processed + 1) + "/" + Math.min(total, MAX_ACCOUNTS_PER_RUN) + ")");

        await runAccount(a);
        processed++;

        saveAccount(a);
        await reportAccount(a);
        await sleep(3000 + Math.floor(Math.random() * 2000));
    }

    if (processed > 0) {
        $prefs.setValueForKey(String((cursor + processed) % total), CURSOR_KEY);
    }
    if (processed < total) {
        $notify("京东家居馆", "本轮完成 " + processed + "/" + total + " 个账号",
            "剩余账号下轮自动继续（每轮最多 " + MAX_ACCOUNTS_PER_RUN + " 个）");
    }
    $done();
}

main().catch(e => {
    console.log("[jd_jjg] 异常: " + (e && e.message));
    $notify("京东家居馆❗️", "脚本异常", String(e && e.message));
    $done();
});

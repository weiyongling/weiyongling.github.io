/**
 * 京东京豆每日签到（Quantumult X [task_local] 定时任务脚本）
 *
 * 读取 jd_jjg_cookie_v1（jd_jjg_cookie.js 抓到的登录 cookie），调用:
 *   POST https://api.m.jd.com/client.action
 *   functionId=signBeanAct&body={"rnVersion":"3.1"}&appid=ld&client=wh5&t=<ms>
 *
 * 返回说明:
 *   - 成功: data.dailyAward / data.continuityAward 里有 beanCount
 *   - S109 / DG-9999: 风控或"签到人数较多"，多数是海外 IP 或缺少 h5st
 *   - code=3: cookie 失效
 *   - 跳转至拼图: 需要图形验证
 *
 * 重要: 京东签到会拦截海外 IP。QX 走日本/海外节点时基本必现 S109，
 *       请先把 jd.com 相关流量切到 DIRECT 或国内节点再跑本脚本。
 *
 * 配置:
 *   [task_local]
 *   5 0 * * * https://raw.githubusercontent.com/weiyongling/weiyongling.github.io/main/qx/jd_jjg/jd_bean_sign.js, tag=京东京豆签到, enabled=true
 */

const KEY = "jd_jjg_cookie_v1";
const ENDPOINT = "https://api.m.jd.com/client.action";
const UA = "jdapp;iPhone;16.2.50;;;M/5.0;appBuild/172000;jdSupportDarkMode/0;lang/zh_CN;ctype/0;site/CN;ccy/CNY;elder/0;ef/1;Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1;";

const enc = s => encodeURIComponent(s);

function fetchWithTimeout(opts, ms) {
    return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: "", timeout: true }); } }, ms);
        $task.fetch(opts).then(r => { if (!settled) { settled = true; clearTimeout(timer); resolve(r || {}); } },
            e => { if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: String((e && e.error) || e), error: true }); } });
    });
}

async function isLogin(cookie) {
    const r = await fetchWithTimeout({
        url: "https://plogin.m.jd.com/cgi-bin/ml/islogin",
        method: "GET",
        headers: { "User-Agent": UA, "Cookie": cookie, "Referer": "https://h5.m.jd.com/" }
    }, 15000);
    try {
        const j = JSON.parse(r.body);
        return String(j.islogin) === "1";
    } catch (e) {
        return null;
    }
}

async function signBean(cookie) {
    const t = Date.now();
    const body = "functionId=signBeanAct"
        + "&body=" + enc(JSON.stringify({ rnVersion: "3.1" }))
        + "&appid=ld&client=wh5&clientVersion=16.2.50&networkType=wifi"
        + "&osVersion=27.2.0&d_brand=iPhone&d_model=iPhone14,2"
        + "&loginType=2&t=" + t;
    const r = await fetchWithTimeout({
        url: ENDPOINT,
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": UA,
            "Cookie": cookie,
            "Referer": "https://bean.m.jd.com/bean/signIndex.action"
        },
        body: body
    }, 20000);
    let j = null;
    try { j = JSON.parse(r.body); } catch (e) { }
    return { status: r.statusCode, raw: r.body || "", json: j };
}

function parseResult(res) {
    if (res.timeout) return { ok: false, text: "请求超时" };
    if (!res.json) return { ok: false, text: "非 JSON: " + String(res.raw).slice(0, 120) };
    const j = res.json;
    if (String(j.code) === "3") return { ok: false, text: "cookie 已失效，请重新抓取" };
    if (j.errorCode === "S109") return { ok: false, text: "S109 风控/人数较多（多数是海外 IP 或缺少 h5st）" };
    if (j.errorCode === "DG-9999") return { ok: false, text: "DG-9999 系统异常（风控/接口变动）" };
    if (/跳转至拼图/.test(res.raw)) return { ok: false, text: "需要拼图验证" };

    const d = j.data || {};
    const award = d.dailyAward || d.continuityAward;
    if (award && award.beanAward) {
        const n = award.beanAward.beanCount;
        return { ok: true, text: "签到成功 +" + n + "京豆" };
    }
    if (String(j.code) === "0" && !j.errorCode) return { ok: true, text: "已签到 / 无新增京豆" };
    return { ok: false, text: "未知: " + String(res.raw).slice(0, 160) };
}

async function main() {
    let prefs = null;
    try { prefs = JSON.parse($prefs.valueForKey(KEY) || "{}"); } catch (e) { prefs = null; }
    if (!prefs || !prefs.cookie || (prefs.cookie.indexOf("pt_key=") < 0 && prefs.cookie.indexOf("wskey=") < 0)) {
        $notify("京东京豆签到❗️", "未获取到 cookie", "先开启 jd_jjg_cookie 进一次家居馆抓取");
        $done();
        return;
    }
    const cookie = prefs.cookie;

    const login = await isLogin(cookie);
    if (login === false) {
        $notify("京东京豆签到❗️", "cookie 已失效", "重新抓一次 cookie");
        $done();
        return;
    }
    if (login === null) console.log("[jd_bean_sign] islogin 无法判断，继续尝试签到");

    const res = await signBean(cookie);
    const r = parseResult(res);
    console.log("[jd_bean_sign] " + r.text + " | raw=" + String(res.raw).slice(0, 300));

    if (r.ok) {
        $notify("京东京豆签到🎉", r.text, "账号 " + (prefs.cookie.match(/pt_pin=([^;]+)/) || [])[1] || "");
    } else {
        $notify("京东京豆签到", r.text, "若为 S109，请把 JD 流量切到 DIRECT/国内节点后重试");
    }
    $done();
}

main().catch(e => {
    console.log("[jd_bean_sign] 异常: " + (e && e.message));
    $done();
});

/**
 * 京东家居馆 - 积分兑换自动抢（Quantumult X [task_local] 定时任务脚本）
 *
 * 兑换商品来自任务列表 jjg_queryInteractiveInfoV3 的 assignmentType=30 (CREDITS)，
 * 例如「兑小圆满擦手巾」「兑家居地板拖」；兑换接口:
 *   jjg_doInteractiveAssignment  type=5 (VIRTUAL_EXCHANGE)
 *   body {activityId:"4", type:5, encryptAssignId:<id>, itemId:<id>, assignId:<id>}
 *
 * 注意: jjg_unionQueryProjectRewards 是「奖励明细」，不是兑换商品，别用。
 *
 * 用法:
 *   1. 确保 jd_jjg_cookie.js 已抓到 cookie（键 jd_jjg_cookie_v1）
 *   2. QX 定时任务添加，例如 19:58 跑一次覆盖 20:00 开抢:
 *      58 19 * * * <本脚本地址>, tag=京东家居馆抢兑换, enabled=true
 *   3. 第一次先看日志确认商品名/库存/积分字段
 *
 * 说明:
 *   - TARGETS 留空 = 抢所有非券类；填关键字 = 只抢匹配的
 *   - 自动排除 5折券/代金券/红包等，只抢实物
 *   - 有库存且金币够才提交，成功后通知
 *   - 金币不够兑换任何一项时直接结束，不再空转轮询
 */

const KEY = "jd_jjg_cookie_v1";
const ACTIVITY_ID = "4";

// ---- 配置 ----
// 想抢的商品关键字；空数组 = 所有非券类都抢
const TARGETS = [];
// 排除关键字（券/代金券/红包等）
const EXCLUDE_KEYWORDS = ["券", "折", "红包", "代金", "PLUS", "会员"];
const POLL_MS = 900;
const MAX_RUNTIME_MS = 4 * 60 * 1000;
const DRY_RUN = false;

const START_TS = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms + Math.floor(Math.random() * 300)));
const enc = s => encodeURIComponent(s);

const EP_JSON = {"ciphertype":5,"cipher":{"ud":"EJCmZNLwDNczYtCnEJO4ZNrrYtO3CNSyDJGzC2UzCNUzDzC0CWSnYq==","sv":"CtYkDs4y","iad":""},"ts":0,"hdid":"JM9F1ywUPwflvMIpYPok0tt5k9kW4ArJEU3lfLhxBqw=","version":"1.0.3","appname":"com.360buy.jdmobile","ridx":-1};
const UA_HEAD = "jdapp;iPhone;16.1.90;;;M/5.0;appBuild/171240;jdSupportDarkMode/0;lang/zh_CN;ctype/0;site/CN;ccy/CNY;elder/0;ef/1;ep/";
const UA_TAIL = ";Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1;";
let UA = UA_HEAD + "{}" + UA_TAIL;
let prefsHandle = {};

function buildUA() {
    const ep = {};
    for (const k in EP_JSON) ep[k] = EP_JSON[k];
    ep.ts = Math.floor(Date.now() / 1000);
    UA = UA_HEAD + encodeURIComponent(JSON.stringify(ep)) + UA_TAIL;
}

function budgetOk() { return (Date.now() - START_TS) < (MAX_RUNTIME_MS - 8000); }

function screenInfo() {
    const m = String(prefsHandle.screen || "390*844").split("*");
    const w = parseInt(m[0], 10) || 390, h = parseInt(m[1], 10) || 844;
    return w + "," + h;
}

function fetchWithTimeout(opts, ms) {
    return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: "", timeout: true }); } }, ms);
        $task.fetch(opts).then(r => { if (!settled) { settled = true; clearTimeout(timer); resolve(r || {}); } },
            e => { if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: String((e && e.error) || e), error: true }); } });
    });
}

async function api(functionId, bodyObj) {
    const bodyStr = JSON.stringify(bodyObj);
    const t = Date.now();
    const common = "appid=home-marketing&loginType=2&area=" + enc(prefsHandle.area) +
        "&client=apple&osVersion=" + enc(prefsHandle.osVersion) +
        "&networkType=wifi&d_model=" + enc(prefsHandle.d_model) +
        "&d_brand=" + enc(prefsHandle.d_brand) + "&screen=" + enc(screenInfo()) +
        "&openudid=" + enc(prefsHandle.openudid) +
        "&clientVersion=" + enc(prefsHandle.clientVersion) + "&t=" + t;
    const url = "https://api.m.jd.com/api?functionId=" + enc(functionId) + "&body=" + enc(bodyStr) + "&" + common;
    const form = "functionId=" + enc(functionId) + "&body=" + enc(bodyStr) + "&" + common;
    const resp = await fetchWithTimeout({
        url: url, method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Origin": "https://pro.m.jd.com",
            "Referer": "https://pro.m.jd.com/mall/active/4SitPQagKibGQK1HX7J83sroHj5x/index.html",
            "User-Agent": UA,
            "Cookie": prefsHandle.cookie
        },
        body: form
    }, 20000);
    let j = null;
    try { j = JSON.parse(resp.body); } catch (e) { }
    return { status: resp.statusCode || 0, json: j, raw: resp.body || "" };
}

function dig(obj, key) {
    if (!obj || typeof obj !== "object") return undefined;
    if (key in obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
    for (const w of ["data", "result"]) {
        if (obj[w] && typeof obj[w] === "object") {
            const r = dig(obj[w], key);
            if (r !== undefined) return r;
        }
    }
    return undefined;
}

async function queryScore() {
    const r = await api("jjg_mainPage", { activityId: ACTIVITY_ID });
    const s = dig(r.json, "availableScore");
    if (s === undefined || s === null) return null;
    const n = Number(s);
    return isNaN(n) ? null : n;
}

async function queryTasks() {
    const r = await api("jjg_queryInteractiveInfoV3", {
        activityId: ACTIVITY_ID, isDistinguishReceivedNewUserAward: false, reqSource: 1
    });
    const md = dig(r.json, "hdInteractiveInfoDtoMap") || {};
    const list = [];
    for (const g in md) {
        const arr = (md[g] && md[g].assignmentList) || [];
        for (const t of arr) list.push(t);
    }
    return { list: list, raw: r.raw, status: r.status };
}

// assignmentType=30 (CREDITS) / 10191 (EXCHANGE)
function isExchangeTask(t) {
    return t && (t.assignmentType === 30 || t.assignmentType === 10191);
}
function taskId(t) {
    return (t && (t.encryptAssignmentId || t.assignId)) || "";
}
function taskName(t) {
    return (t && t.assignmentName) || "";
}
function taskDesc(t) {
    const e = (t && t.ext) || {};
    return [t && t.assignmentName, t && t.assignmentDesc, e.rewardName, e.rewardDesc].filter(Boolean).join(" ");
}
function isCouponTask(t) {
    // 真实商品 assignmentDesc=duihuangou；5折券/代金券 assignmentDesc=duihuan
    if (t && t.assignmentDesc === "duihuan") return true;
    const s = taskDesc(t);
    for (const k of EXCLUDE_KEYWORDS) if (s.indexOf(k) >= 0) return true;
    return false;
}
function numOrNull(v) {
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    return isNaN(n) ? null : n;
}
function firstReward(t) {
    return (t && t.rewards && t.rewards[0]) || {};
}
function taskPrice(t) {
    const e = (t && t.ext) || {};
    return numOrNull(e.exchangeRate !== undefined ? e.exchangeRate :
        (t.exchangeRate !== undefined ? t.exchangeRate : (e.score !== undefined ? e.score : e.price)));
}
function taskStock(t) {
    // 库存就在 rewards[0].restRewardStock2；ext 里没有
    const r = firstReward(t);
    const v = r.restRewardStock2 !== undefined ? r.restRewardStock2 :
        ((t && t.restRewardStock2) !== undefined ? t.restRewardStock2 : null);
    return numOrNull(v);
}

async function doExchange(t) {
    const id = taskId(t);
    if (!id) return { ok: false, code: -1, msg: "缺少 encryptAssignmentId" };
    const body = { activityId: ACTIVITY_ID, type: 5, encryptAssignId: id, itemId: id, assignId: id };
    const proj = t.encryptProjectId || (t.ext && t.ext.encryptProjectId);
    if (proj) body.encryptProjectId = proj;
    const r = await api("jjg_doInteractiveAssignment", body);
    const j = r.json || {};
    const code = j.code;
    const msg = j.msg || j.message || "";
    const ok = code === 0 || (j.data && j.data.rewardsInfo && j.data.rewardsInfo.successRewards);
    return { ok: ok, code: code, msg: msg, json: j };
}

async function main() {
    const raw = $prefs.valueForKey(KEY) || "";
    if (!raw) { $notify("京东家居馆抢兑❗️", "未获取到 cookie", "先开启 jd_jjg_cookie 抓一次"); $done(); return; }
    try { prefsHandle = JSON.parse(raw); } catch (e) {
        $notify("京东家居馆抢兑❗️", "cookie 数据损坏", "重新抓一次"); $done(); return;
    }
    if (!prefsHandle.cookie || (prefsHandle.cookie.indexOf("pt_key=") < 0 && prefsHandle.cookie.indexOf("wskey=") < 0)) {
        $notify("京东家居馆抢兑❗️", "cookie 缺失", "重新抓一次"); $done(); return;
    }
    buildUA();

    let score = null;
    try { score = await queryScore(); } catch (e) { score = null; }
    console.log("[jd_jjg_exchange] 当前金币=" + (score === null ? "未知" : score));

    let firstLog = true;
    let lastMsg = "";
    while (budgetOk()) {
        let q = null, tasks = [];
        try { q = await queryTasks(); tasks = q.list; } catch (e) { tasks = []; }

        if (!tasks.length) {
            console.log("[jd_jjg_exchange] 任务列表为空（登录/风控/接口变动）status=" + (q && q.status) +
                " raw=" + ((q && q.raw) || "").slice(0, 200));
            await sleep(2000);
            continue;
        }

        const exchangeAll = tasks.filter(isExchangeTask);
        const couponCount = exchangeAll.filter(isCouponTask).length;
        const candidates = exchangeAll.filter(t => taskId(t) && !t.completionFlag && !isCouponTask(t));

        if (firstLog) {
            console.log("[jd_jjg_exchange] 兑换任务 " + exchangeAll.length + " 项，可抢 " + candidates.length +
                " 项（券 " + couponCount + " 项已排除）");
            candidates.forEach(t => {
                const price = taskPrice(t), stock = taskStock(t);
                const afford = score !== null && price !== null ? score >= price : true;
                console.log("  · " + taskName(t) + " | 库存=" + (stock === null ? "?" : stock) +
                    " | 积分=" + (price === null ? "?" : price) + (!afford ? " | 金币不足" : "") + " | id=" + taskId(t));
            });
            if (!candidates.length && exchangeAll[0]) {
                console.log("[jd_jjg_exchange] 无候选，首条兑换任务 ext: " + JSON.stringify(exchangeAll[0].ext || {}).slice(0, 900));
            }
            firstLog = false;
        }

        // 金币不够兑换任何一项 → 直接结束，不再空转
        if (score !== null && candidates.length) {
            const prices = [];
            let anyAffordable = false;
            for (const t of candidates) {
                const p = taskPrice(t);
                if (p === null) { anyAffordable = true; break; }
                prices.push(p);
                if (p <= score) anyAffordable = true;
            }
            if (!anyAffordable && prices.length) {
                const minPrice = Math.min.apply(null, prices);
                console.log("[jd_jjg_exchange] 金币不足：当前 " + score + "，最低需要 " + minPrice + "，结束");
                $notify("京东家居馆抢兑", "金币不足，已停止", "当前 " + score + "，最低需要 " + minPrice);
                $done();
                return;
            }
        }

        for (const t of candidates) {
            const price = taskPrice(t), stock = taskStock(t);
            if (stock !== null && stock <= 0) continue;
            if (score !== null && price !== null && price > score) continue;
            if (DRY_RUN) { console.log("[jd_jjg_exchange] DRY_RUN: " + taskName(t)); continue; }

            console.log("[jd_jjg_exchange] 尝试兑换: " + taskName(t) + " 库存=" + (stock === null ? "?" : stock) + " 积分=" + (price === null ? "?" : price));
            const r = await doExchange(t);
            if (r.ok) {
                console.log("[jd_jjg_exchange] 兑换成功: " + taskName(t));
                $notify("京东家居馆抢兑🎉", "兑换成功", taskName(t));
                await sleep(1200);
                $done();
                return;
            }
            lastMsg = "code=" + r.code + " " + r.msg;
            console.log("[jd_jjg_exchange] 兑换失败: " + taskName(t) + " " + lastMsg);
            const m = String(r.msg || "");
            if (/积分不足|金币不足|登录|未登录|实名|地址/.test(m)) {
                $notify("京东家居馆抢兑❗️", "停止: " + m, taskName(t));
                $done();
                return;
            }
            await sleep(600 + Math.floor(Math.random() * 400));
        }

        await sleep(POLL_MS);
    }

    console.log("[jd_jjg_exchange] 本轮结束，未抢到。最后提示: " + lastMsg);
    $done();
}

main().catch(e => {
    console.log("[jd_jjg_exchange] 异常: " + (e && e.message));
    $notify("京东家居馆抢兑❗️", "脚本异常", String(e && e.message));
    $done();
});

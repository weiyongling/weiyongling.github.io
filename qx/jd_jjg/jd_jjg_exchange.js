/**
 * 京东家居馆 - 积分兑换自动抢（Quantumult X [task_local] 定时任务脚本）
 *
 * 原理（从活动页 main.js 逆出，和任务脚本同一套 cookie 鉴权，无需 h5st）:
 *   1. jjg_unionQueryProjectRewards  查兑换列表
 *      body {activityId:"4", pageNo, pageSize, ext:{needCouponStatus:1}, rewardTypes:[1,24]}
 *      每项关键字段: encryptAssignmentId / exchangeRate / completionFlag
 *                    rewards[0].restRewardStock2（剩余库存）、rewards[0].rewardName
 *   2. jjg_doInteractiveAssignment   兑换（type=5 VIRTUAL_EXCHANGE）
 *      body {type:5, encryptAssignId:id, itemId:id, assignId:id, activityId:"4"}
 *
 * 用法:
 *   1. 先把 jd_jjg_cookie.js 抓到的 cookie（键 jd_jjg_cookie_v1）准备好
 *   2. QX 定时任务添加，例如每 2 分钟一次:
 *      *\/2 * * * * <本脚本地址>, tag=京东家居馆抢兑换, enabled=true
 *   3. 第一次建议先看 QX 日志里的「兑换列表」，确认商品名和库存字段
 *
 * 说明:
 *   - TARGETS 留空 = 抢所有有库存的；填关键字 = 只抢名字/描述匹配的
 *   - 自动排除 5折券/代金券/红包等（关键字 + rewardType），只抢实物
 *   - 兑换前校验金币，金币不足的跳过，避免空跑
 *   - 有库存且积分够就下单，成功后通知；库存 0 继续轮询到本轮预算用完
 *   - 实物兑换需要账号已设置收货地址；积分不足/未登录会直接停止并通知
 */

const KEY = "jd_jjg_cookie_v1";
const ACTIVITY_ID = "4";

// ---- 配置 ----
// 想抢的商品关键字（匹配 rewardName / rewardDesc / rewardValue）；空数组 = 所有非券类、有库存且金币够的都抢
const TARGETS = [];
// 排除项：名字/描述命中这些词的一律不抢（5折券、代金券、红包等）
const EXCLUDE_KEYWORDS = ["券", "折", "红包", "代金", "PLUS", "会员"];
// 排除的奖励类型：TICKET(2)/RED_PACKET(4)/NORMAL_RED_PACKET(6)/COUPON(7)/GRAB_COUPONS(8)/FINANCING_COUPON(12)
const EXCLUDE_REWARD_TYPES = [2, 4, 6, 7, 8, 12];
// 积分兑换 tab: CREDITS=1, VIRTUAL_POINTS=24
const REWARD_TYPES = [1, 24];
const POLL_MS = 900;                 // 轮询间隔
const MAX_RUNTIME_MS = 4 * 60 * 1000; // 单次运行上限 4 分钟（QX 单任务别太久）
const MAX_PAGES = 5;
const DRY_RUN = false;               // true = 只打印列表不兑换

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

function cookieVal(cookie, name) {
    if (!cookie) return "";
    const m = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : "";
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

// 递归找数组（不同版本 data / result 包装不同）
function asList(j) {
    if (!j) return [];
    if (Array.isArray(j)) return j;
    for (const k of ["data", "result", "list"]) {
        if (Array.isArray(j[k])) return j[k];
        if (j[k] && typeof j[k] === "object") {
            const r = asList(j[k]);
            if (r.length) return r;
        }
    }
    return [];
}

function itemName(item) {
    const r = (item.rewards && item.rewards[0]) || {};
    return r.rewardName || item.rewardName || item.assignmentName || r.rewardDesc || "";
}
function itemDesc(item) {
    const r = (item.rewards && item.rewards[0]) || {};
    return [r.rewardName, r.rewardDesc, r.rewardValue, item.rewardName, item.assignmentName].filter(Boolean).join(" ");
}
function itemStock(item) {
    const r = (item.rewards && item.rewards[0]) || {};
    const v = r.restRewardStock2;
    if (v === undefined || v === null) return null; // 没有库存字段 = 可能不限量
    return Number(v);
}
function itemRewardType(item) {
    const r = (item.rewards && item.rewards[0]) || {};
    const v = r.rewardType !== undefined ? r.rewardType : item.rewardType;
    return v === undefined || v === null ? null : Number(v);
}
function isCoupon(item) {
    const desc = itemDesc(item);
    for (const k of EXCLUDE_KEYWORDS) if (desc.indexOf(k) >= 0) return true;
    const t = itemRewardType(item);
    return t !== null && EXCLUDE_REWARD_TYPES.indexOf(t) >= 0;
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

async function queryRewards() {
    const all = [];
    let lastRaw = "", lastJson = null, lastStatus = 0;
    for (let p = 1; p <= MAX_PAGES; p++) {
        const r = await api("jjg_unionQueryProjectRewards", {
            activityId: ACTIVITY_ID, pageNo: p, pageSize: 30,
            ext: { needCouponStatus: 1 }, rewardTypes: REWARD_TYPES
        });
        lastRaw = r.raw; lastJson = r.json; lastStatus = r.status;
        const list = asList(r.json);
        if (!list.length) break;
        all.push.apply(all, list);
        if (list.length < 30) break;
    }
    return { list: all, raw: lastRaw, json: lastJson, status: lastStatus };
}

function itemId(item) {
    return item.encryptAssignmentId ||
        (item.rewards && item.rewards[0] && item.rewards[0].encryptAssignmentId) || "";
}
// 只有真正可兑换的商品才有 id + 积分价格；过滤掉「金币」等奖励记录
function isValidExchangeItem(item) {
    if (!itemId(item)) return false;
    const p = Number(item.exchangeRate);
    return !isNaN(p) && p > 0;
}

function matchTargets(list) {
    const goods = list.filter(it => isValidExchangeItem(it) && !isCoupon(it)); // 去掉券和无效记录
    if (!TARGETS.length) return goods;
    return goods.filter(it => {
        const s = itemDesc(it);
        return TARGETS.some(k => s.indexOf(k) >= 0);
    });
}

async function doExchange(item) {
    const id = itemId(item);
    if (!id) return { ok: false, code: -1, msg: "缺少 encryptAssignmentId" };
    const body = { activityId: ACTIVITY_ID, type: 5, encryptAssignId: id, itemId: id, assignId: id };
    const proj = item.encryptProjectId || (item.rewards && item.rewards[0] && item.rewards[0].encryptProjectId);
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
    if (!prefsHandle.cookie || prefsHandle.cookie.indexOf("pt_key=") < 0 && prefsHandle.cookie.indexOf("wskey=") < 0) {
        $notify("京东家居馆抢兑❗️", "cookie 缺失", "重新抓一次"); $done(); return;
    }
    buildUA();

    let score = null;
    try { score = await queryScore(); } catch (e) { score = null; }
    console.log("[jd_jjg_exchange] 当前金币=" + (score === null ? "未知" : score));

    let firstLog = true;
    let lastNoStock = "";
    while (budgetOk()) {
        let list = [];
        let q = null;
        try { q = await queryRewards(); list = q.list; } catch (e) { list = []; }

        if (!list.length) {
            console.log("[jd_jjg_exchange] 列表为空（接口变动/风控/登录失效）status=" + (q && q.status) +
                " raw=" + ((q && q.raw) || "").slice(0, 300));
            await sleep(2000);
            continue;
        }

        const targets = matchTargets(list);
        if (firstLog) {
            const valid = list.filter(isValidExchangeItem).length;
            console.log("[jd_jjg_exchange] 兑换列表 " + list.length + " 项（有效 " + valid + "），可抢 " + targets.length + " 项");
            list.forEach(it => {
                const coupon = isCoupon(it);
                const price = Number(it.exchangeRate);
                const afford = score !== null && !isNaN(price) ? (score >= price) : true;
                console.log("  · " + (itemName(it) || "(无名称)") + " | 库存=" + itemStock(it) + " | 积分=" + it.exchangeRate +
                    " | 完成=" + !!it.completionFlag + (isValidExchangeItem(it) ? "" : " | 无效-跳过") +
                    (coupon ? " | 券-跳过" : "") + (!afford ? " | 金币不足" : "") + " | id=" + itemId(it));
            });
            if (list[0]) console.log("[jd_jjg_exchange] 首条原始结构: " + JSON.stringify(list[0]).slice(0, 1200));
            firstLog = false;
        }

        for (const it of targets) {
            const stock = itemStock(it);
            if (it.completionFlag) continue;
            if (stock !== null && stock <= 0) continue;
            const price = Number(it.exchangeRate);
            if (score !== null && !isNaN(price) && price > score) continue; // 金币不够，别浪费请求
            if (DRY_RUN) {
                console.log("[jd_jjg_exchange] DRY_RUN 可兑换: " + itemName(it) + " 库存=" + stock);
                continue;
            }
            console.log("[jd_jjg_exchange] 发现库存，尝试兑换: " + itemName(it) + " 库存=" + stock + " 积分=" + it.exchangeRate);
            const r = await doExchange(it);
            if (r.ok) {
                console.log("[jd_jjg_exchange] 兑换成功: " + itemName(it) + " " + JSON.stringify(r.json).slice(0, 300));
                $notify("京东家居馆抢兑🎉", "兑换成功", itemName(it) + (stock !== null ? "（库存 " + stock + "）" : ""));
                await sleep(1200);
                $done();
                return;
            }
            console.log("[jd_jjg_exchange] 兑换失败: " + itemName(it) + " code=" + r.code + " msg=" + r.msg);
            const m = String(r.msg || "");
            if (/积分不足|积分不够|登录|未登录|实名|地址/.test(m)) {
                $notify("京东家居馆抢兑❗️", "停止: " + m, itemName(it));
                $done();
                return;
            }
            // 抢光/库存不足/系统繁忙 → 继续轮询
            lastNoStock = m;
            await sleep(600 + Math.floor(Math.random() * 400));
        }

        await sleep(POLL_MS);
    }

    console.log("[jd_jjg_exchange] 本轮结束，未抢到。最后提示: " + lastNoStock);
    $done();
}

main().catch(e => {
    console.log("[jd_jjg_exchange] 异常: " + (e && e.message));
    $notify("京东家居馆抢兑❗️", "脚本异常", String(e && e.message));
    $done();
});

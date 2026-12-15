/**
 * 京东京豆任务 - checkInTask 渠道（Quantumult X [task_local]）
 *
 * 不逆向 h5st：由 jd_checkin_capture.js 在京东 App 打开京豆任务页时，
 * 抓取真实的 checkInTaskList / checkInTaskDo 请求参数（Cookie、UA、Referer、
 * x-api-eid-token、uuid、openudid、x_app_key、screen、area、body 模板）存到
 * 持久化键 jd_checkin_cfg_v1；本脚本定时用这些参数直接重放任务接口。
 *
 * 实测这组接口（appid=JDHOME_TARO）不带 h5st 也能成功，因此脚本发送时去掉
 * 旧 h5st（避免带上过期签名），其余字段全部沿用 App 抓到的真实参数。
 *
 * 流程:
 *   1) checkInTaskList 取任务列表
 *   2) checkInTaskList 里的签到任务 -> checkInTaskDo actionType=1 直接完成
 *   3) browseTaskList 里的浏览任务 -> actionType=1 领取 -> 打开 jumpUrl 停留
 *      -> actionType=0 完成
 *
 * 使用:
 *   - 重写引用导入 jd_jjg.snippet（含 jd_checkin_capture.js 抓参数规则）
 *   - 手机京东 App 打开京豆任务页一次（任务列表加载出来即可）
 *   - 定时任务面板添加: 30 8 * * * <本脚本地址>, tag=京东京豆任务
 */

const KEY = "jd_checkin_cfg_v1";
const DRY_RUN = false;
const MAX_TASKS = 20;
const GAP_MS = 2500;
const MAX_RUNTIME_MS = 5 * 60 * 1000;
const START_TS = Date.now();

const DEFAULT_UA = "jdapp;iPhone;16.2.50;;;M/5.0;appBuild/171288;jdSupportDarkMode/1;lang/zh_CN;ctype/0;site/CN;ccy/CNY;elder/0;ef/1";

const sleep = ms => new Promise(r => setTimeout(r, ms + Math.floor(Math.random() * 400)));
const log = (...a) => console.log("[jd_bean_checkin]", ...a);
const budgetOk = () => (Date.now() - START_TS) < (MAX_RUNTIME_MS - 12000);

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

function pickHeader(headers, name) {
    if (!headers) return "";
    const target = name.toLowerCase();
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === target) return headers[keys[i]];
    }
    return "";
}

function cookieVal(cookie, name) {
    if (!cookie) return "";
    const m = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : "";
}

function encodeForm(fields) {
    const parts = [];
    Object.keys(fields || {}).forEach(k => {
        if (k === "h5st") return;
        const v = fields[k];
        if (v === undefined || v === null) return;
        parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v)));
    });
    return parts.join("&");
}

function buildHeaders(cfg) {
    const src = cfg.headers || {};
    const h = {
        "Accept": "*/*",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": pickHeader(src, "user-agent") || DEFAULT_UA,
        "Origin": pickHeader(src, "origin") || "https://pro.m.jd.com",
        "Referer": pickHeader(src, "referer") || "https://pro.m.jd.com/",
        "Cookie": pickHeader(src, "cookie")
    };
    ["x-referer-page", "x-rp-client", "accept-language"].forEach(k => {
        const v = pickHeader(src, k);
        if (v) h[k] = v;
    });
    return h;
}

async function postFields(fn, fields, headers) {
    const url = "https://api.m.jd.com/?functionId=" + encodeURIComponent(fn);
    const body = encodeForm(fields);
    const r = await fetchWithTimeout({
        url: url,
        method: "POST",
        headers: headers,
        body: body
    }, 20000);
    let j = null;
    try { j = JSON.parse(r.body); } catch (e) { }
    return { status: r.statusCode, raw: r.body || "", json: j, timeout: !!r.timeout };
}

function cloneFields(fields) {
    const out = {};
    Object.keys(fields || {}).forEach(k => { if (k !== "h5st") out[k] = fields[k]; });
    return out;
}

function listFieldsOf(cfg) {
    const f = cloneFields(cfg.list_fields || cfg.fields || {});
    f.functionId = "checkInTaskList";
    return f;
}

function buildDoFields(cfg, actionType, taskMap) {
    const hasDoTemplate = !!(cfg.do_fields && cfg.do_fields.body);
    const f = cloneFields(hasDoTemplate ? cfg.do_fields : (cfg.list_fields || cfg.fields || {}));
    f.functionId = "checkInTaskDo";
    let body = {};
    try { body = JSON.parse(f.body || "{}") || {}; } catch (e) { body = {}; }
    if (!hasDoTemplate) delete body.isJdApp;
    const pm = body.checkInTaskParamMap || {};
    Object.keys(taskMap || {}).forEach(k => { pm[k] = taskMap[k]; });
    pm.actionType = actionType;
    body.checkInTaskParamMap = pm;
    f.body = JSON.stringify(body);
    return f;
}

function waitSeconds(desc) {
    let m = String(desc || "").match(/浏览\s*(\d+)\s*秒/);
    if (m) return parseInt(m[1], 10) + 2;
    m = String(desc || "").match(/(\d+)\s*s/);
    if (m) return parseInt(m[1], 10) + 2;
    return 7;
}

function finish(msg, notifyTitle) {
    log("FINISH:", msg);
    try {
        if (notifyTitle) $notify(notifyTitle, msg, "");
        else $notify("京东京豆任务", msg, "");
    } catch (e) { }
    try { $done({}); } catch (e) { }
}

async function main() {
    let cfg = {};
    try { cfg = JSON.parse($prefs.valueForKey(KEY) || "{}") || {}; } catch (e) { cfg = {}; }
    if (!cfg.list_fields || !cfg.list_fields.body) {
        return finish("未抓到参数：请先在京东 App 打开京豆任务页（加载出任务列表）", "京东京豆任务需要抓参");
    }
    const headers = buildHeaders(cfg);
    const cookie = headers.Cookie || "";
    if (!cookie || !(cookieVal(cookie, "pin") || cookieVal(cookie, "pt_pin"))) {
        return finish("cached cookie 缺少 pin：请在京东 App 重新登录并打开京豆任务页抓一次", "京东京豆任务 Cookie 失效");
    }
    if (cookie.indexOf("thor=") < 0 && cookie.indexOf("pt_key=") < 0) {
        return finish("cached cookie 缺少 thor/pt_key：请在京东 App 重新登录并打开京豆任务页抓一次", "京东京豆任务 Cookie 失效");
    }

    log("配置抓取时间:", new Date(cfg.updatedAt || 0).toISOString(),
        "list_at:", new Date(cfg.list_at || 0).toISOString(),
        "do_at:", new Date(cfg.do_at || 0).toISOString(), "pin:", cfg.pin || "-");

    // 1) 任务列表
    const lf = listFieldsOf(cfg);
    log("request checkInTaskList body=", lf.body);
    const listRes = await postFields("checkInTaskList", lf, headers);
    let data = listRes.json;
    if (!data || String(data.resultCode) !== "0") {
        const msg = (data && (data.message || data.msg)) || listRes.raw.slice(0, 120) || "empty";
        log("列表失败:", msg);
        if (/pin is null|未登陆|未登录/i.test(msg)) {
            return finish("Cookie 已失效(" + msg + ")：请重新在京东 App 打开京豆任务页抓一次", "京东京豆任务 Cookie 失效");
        }
        return finish("任务列表失败: " + msg, "京东京豆任务失败");
    }

    const signTasks = data.checkInTaskList || [];
    const browseTasks = data.browseTaskList || [];
    log("签到任务", signTasks.length, "浏览任务", browseTasks.length);
    signTasks.forEach(t => log("  [签到]", t.assignmentName, "完成=" + t.completionFlag));
    browseTasks.forEach(t => log("  [浏览]", t.assignmentName, (t.completionCnt || 0) + "/" + (t.assignmentTimesLimit || 0), t.assignmentDesc || ""));

    if (DRY_RUN) return finish("DRY_RUN：列表 " + signTasks.length + " 签到 / " + browseTasks.length + " 浏览", "京东京豆任务(仅查看)");

    let done = 0;
    let failed = 0;
    let claimed = 0;

    // 2) 签到任务：actionType=1 直接完成
    for (let i = 0; i < signTasks.length; i++) {
        const t = signTasks[i];
        if (t.completionFlag) continue;
        if (!budgetOk()) { log("时间预算不足，停止"); break; }
        const fields = buildDoFields(cfg, 1, {
            encryptAssignmentId: t.encryptAssignmentId,
            itemId: String(t.itemId === undefined || t.itemId === null || t.itemId === "" ? "1" : t.itemId),
            jumpUrl: "", requestScene: 0, prstate: 0
        });
        const res = await postFields("checkInTaskDo", fields, headers);
        const j = res.json || {};
        log("[签到]", t.assignmentName, "subCode=" + j.subCode, "msg=" + j.msg, j.resultCode !== "0" ? "resultCode=" + j.resultCode + " " + j.message : "");
        if (String(j.subCode) === "0" || /任务完成/.test(String(j.msg || ""))) done++;
        else if (String(j.subCode) !== "104" && !/已经做过/.test(String(j.msg || ""))) failed++;
        await sleep(GAP_MS);
    }

    // 3) 浏览任务
    for (let ti = 0; ti < browseTasks.length; ti++) {
        const t = browseTasks[ti];
        if (t.completionFlag) continue;
        const name = t.assignmentName || "";
        if (/邀请|小组件/.test(name)) { log("跳过:", name); continue; }
        const need = parseInt(t.assignmentTimesLimit || 1, 10) - parseInt(t.completionCnt || 0, 10);
        if (need <= 0) continue;
        let subs = (t.subTaskList || []).slice();
        if (subs.length < need && subs.length > 0) {
            const base = subs[0];
            const arr = [];
            for (let i = 0; i < need; i++) {
                const c = {};
                Object.keys(base).forEach(k => { c[k] = base[k]; });
                c.itemId = String(Date.now() * 10 + i);
                arr.push(c);
            }
            subs = arr;
        }
        for (let si = 0; si < subs.length && si < need; si++) {
            if (claimed >= MAX_TASKS) { log("达到 MAX_TASKS，停止"); break; }
            if (!budgetOk()) { log("时间预算不足，停止"); break; }
            claimed++;
            const sub = subs[si] || {};
            const jumpUrl = sub.url || "";
            const taskMap = {
                encryptAssignmentId: t.encryptAssignmentId,
                itemId: String(sub.itemId === undefined || sub.itemId === null ? "" : sub.itemId),
                jumpUrl: jumpUrl,
                requestScene: 0, prstate: 0
            };
            const f1 = buildDoFields(cfg, 1, taskMap);
            const r1 = await postFields("checkInTaskDo", f1, headers);
            const j1 = r1.json || {};
            if (String(j1.subCode) === "104" || /已经做过/.test(String(j1.msg || ""))) {
                log("[" + name + "] 已经做过，跳过"); continue;
            }
            const claimOk = String(j1.subCode) === "1" || String(j1.subCode) === "0" || /成功/.test(String(j1.msg || ""));
            if (!claimOk) {
                log("[" + name + "] 领取失败 subCode=" + j1.subCode + " msg=" + j1.msg + " resultCode=" + j1.resultCode + " message=" + j1.message);
                failed++;
                await sleep(GAP_MS);
                continue;
            }
            if (jumpUrl) {
                try {
                    await fetchWithTimeout({
                        url: jumpUrl, method: "GET",
                        headers: { "Cookie": cookie, "User-Agent": headers["User-Agent"], "Referer": headers.Referer }
                    }, 15000);
                } catch (e) { }
            }
            const wait = waitSeconds(t.assignmentDesc);
            log("[" + name + "] 已领取，停留 " + wait + "s ...");
            await sleep(wait * 1000);
            const f0 = buildDoFields(cfg, 0, taskMap);
            const r0 = await postFields("checkInTaskDo", f0, headers);
            const j0 = r0.json || {};
            const ok = String(j0.subCode) === "0" || /任务完成/.test(String(j0.msg || ""));
            log("[" + name + "] subCode=" + j0.subCode + " msg=" + j0.msg + (ok ? "" : " resultCode=" + j0.resultCode + " message=" + j0.message));
            if (ok) done++; else failed++;
            await sleep(GAP_MS);
        }
    }

    finish("本轮完成 " + done + " 个子任务" + (failed ? "，失败 " + failed : "") + "（领取 " + claimed + " 个浏览任务）", "京东京豆任务完成");
}

main().catch(e => {
    log("异常:", e && (e.stack || e));
    finish("执行异常: " + String((e && e.message) || e), "京东京豆任务异常");
});

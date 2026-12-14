/**
 * 京东京豆每日任务（Quantumult X [task_local]）
 *
 * 接口来源: JD 安卓包 assets/jdreact/JDReactJDBeansGame.jsbundle 反编译
 *   beanTaskList       查任务列表   body {rnVersion:"4.7"}
 *   beanDoTask         领/完成任务  body {actionType:1|0, taskToken}
 *   signBeanAct        京豆签到     body {eid, fp:"-1", shshshfp:"-1", shshshfpa:"-1",
 *                                        referUrl:"-1", userAgent:"-1", jda:"-1", rnVersion:"4.7"}
 *   morningGetBean     早安京豆     body 同 signBeanAct
 *   beanHomeIconDoTask 首页图标任务 body {flag:"1", viewChannel:"AppHome"}
 *
 * 流程（和 App 一致）:
 *   1) 领取 actionType=1 → 打开任务 URL 停留 → 完成 actionType=0
 *   2) 任务 token 来自 beanTaskList 的 subTaskVOS[].taskToken
 *
 * 注意:
 *   - 京东签到/做任务接口有风控，海外 IP 常返回 S109 / 402 / TI120。
 *     请先把 jd.com 流量切到 DIRECT 或国内节点，再跑本脚本。
 *   - TI106「点太快啦」= 频率限制，脚本会等待后重试。
 */

const KEY = "jd_jjg_cookie_v1";
const UA = "jdapp;iPhone;16.2.50;;;M/5.0;appBuild/172000;jdSupportDarkMode/0;lang/zh_CN;ctype/0;site/CN;ccy/CNY;elder/0;ef/1;Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1;";
const REFERER = "https://bean.m.jd.com/bean/signIndex.action";
const START_TS = Date.now();
const MAX_RUNTIME_MS = 6 * 60 * 1000;
const SAMPLE_GAP = 3500;
const MAX_ROUNDS = 8;

const sleep = ms => new Promise(r => setTimeout(r, ms + Math.floor(Math.random() * 400)));
const enc = s => encodeURIComponent(s);
const budgetOk = () => (Date.now() - START_TS) < (MAX_RUNTIME_MS - 15000);

let prefs = {}, cookie = "", eid = "", shshshfpb = "";

function cookieVal(c, name) {
    if (!c) return "";
    const m = c.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : "";
}

function fetchWithTimeout(opts, ms) {
    return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: "", timeout: true }); } }, ms);
        $task.fetch(opts).then(r => { if (!settled) { settled = true; clearTimeout(timer); resolve(r || {}); } },
            e => { if (!settled) { settled = true; resolve({ statusCode: 0, headers: {}, body: String((e && e.error) || e), error: true }); } });
    });
}

async function api(fn, bodyObj) {
    const bodyStr = JSON.stringify(bodyObj);
    const t = Date.now();
    const url = "https://api.m.jd.com/client.action?functionId=" + enc(fn) + "&appid=ld";
    const form = "body=" + enc(bodyStr) + "&client=wh5&clientVersion=16.2.50&t=" + t;
    const r = await fetchWithTimeout({
        url: url, method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": UA,
            "Cookie": cookie,
            "Referer": REFERER,
            "Origin": "https://bean.m.jd.com",
            "X-Requested-With": "com.jingdong.app.mall",
            "Accept": "application/json"
        },
        body: form
    }, 20000);
    let j = null;
    try { j = JSON.parse(r.body); } catch (e) { }
    return { status: r.statusCode, raw: r.body || "", json: j, timeout: !!r.timeout };
}

function riskOf(res) {
    const j = res.json || {};
    const code = String(j.errorCode || "");
    if (code === "S109") return "S109 风控";
    if (code === "TI120") return "TI120 人数多/风控";
    if (code === "TI106") return "TI106 点太快";
    if (String(j.code) === "402") return "402 挤不进去";
    if (String(j.code) === "3") return "cookie 失效";
    if (String(j.code) === "1" && /no access/.test(res.raw)) return "no access";
    return "";
}

function eidBody() {
    return { eid: eid, fp: "-1", shshshfp: "-1", shshshfpa: "-1", referUrl: "-1", userAgent: "-1", jda: "-1", rnVersion: "4.7" };
}

async function signBean() {
    const r = await api("signBeanAct", eidBody());
    const risk = riskOf(r);
    const d = (r.json && r.json.data) || {};
    const aw = d.dailyAward || d.continuityAward;
    if (aw && aw.beanAward) return "签到 +" + aw.beanAward.beanCount + "京豆";
    if (String((r.json || {}).code) === "0" && !risk) return "签到 已完成/无新增";
    return "签到失败: " + (risk || (r.json && r.json.message) || resBrief(r));
}

async function morningBean() {
    const r = await api("morningGetBean", eidBody());
    const risk = riskOf(r);
    const d = (r.json && r.json.data) || {};
    if (String((r.json || {}).code) === "0" && !risk) {
        if (d.bizMsg) return "早安豆: " + d.bizMsg;
        return "早安豆 OK";
    }
    return "早安豆失败: " + (risk || (r.json && r.json.message) || resBrief(r));
}

function resBrief(r) { return String(r.raw || "").replace(/\s+/g, " ").slice(0, 120); }

async function getTasks() {
    const r = await api("beanTaskList", { rnVersion: "4.7" });
    if (!r.json || !r.json.data) return { tasks: [], res: r };
    return { tasks: r.json.data.taskInfos || [], res: r };
}

function taskProgress(t) {
    const p = String(t.process || "0/0").split("/");
    const done = parseInt(p[0], 10) || 0;
    const total = parseInt(p[1], 10) || (t.maxTimes || 1);
    return { done: done, total: total };
}

async function homeIconTask() {
    const r = await api("beanHomeIconDoTask", { flag: "1", viewChannel: "AppHome" });
    const risk = riskOf(r);
    if (String((r.json || {}).code) === "0" && !risk) return "首页图标任务 OK";
    return "首页图标任务: " + (risk || (r.json && r.json.errorMessage) || resBrief(r));
}

async function openUrl(url) {
    if (!url || url.indexOf("http") !== 0) return;
    await fetchWithTimeout({ url: url, method: "GET", headers: { "User-Agent": UA, "Cookie": cookie, "Referer": REFERER } }, 15000);
}

function subTokens(t) {
    const out = [];
    for (const s of (t.subTaskVOS || [])) if (s && s.taskToken) out.push(s);
    if (!out.length && t.taskToken) out.push({ taskToken: t.taskToken, url: t.url });
    return out;
}

async function main() {
    let raw = $prefs.valueForKey(KEY) || "";
    if (!raw) { $notify("京东京豆任务❗️", "未获取到 cookie", "先开启 jd_jjg_cookie 抓一次"); $done(); return; }
    try { prefs = JSON.parse(raw); } catch (e) { $notify("京东京豆任务❗️", "cookie 损坏", "重新抓一次"); $done(); return; }
    cookie = prefs.cookie || "";
    if (!cookie || cookie.indexOf("pt_key=") < 0) { $notify("京东京豆任务❗️", "cookie 缺失", "重新抓一次"); $done(); return; }
    eid = cookieVal(cookie, "3AB9D23F7A4B3C9B") || prefs.eid || "";
    shshshfpb = cookieVal(cookie, "shshshfpb") || "";

    const lines = [];
    if (!eid) lines.push("⚠️ 没有 eid(3AB9D23F7A4B3C9B)，签到可能失败");

    // 1) 签到 + 早安豆
    lines.push(await signBean());
    await sleep(SAMPLE_GAP);
    lines.push(await morningBean());
    await sleep(SAMPLE_GAP);

    // 2) 任务列表
    let q = await getTasks();
    if (!q.tasks.length) {
        const risk = riskOf(q.res);
        lines.push("任务列表为空" + (risk ? "（" + risk + "）" : ""));
        $notify("京东京豆任务", lines.join(" | "), "");
        $done();
        return;
    }

    let rounds = 0, doneCount = 0, riskHit = "", stop = false;
    for (const t of q.tasks) {
        if (stop || !budgetOk() || rounds >= MAX_ROUNDS) break;
        const pg = taskProgress(t);
        if (pg.done >= pg.total) continue;

        // 首页图标任务
        if (t.taskType === 12) {
            const r = await homeIconTask();
            lines.push(r);
            if (/VH304|TI120|402|S109/.test(r)) { riskHit = r; stop = true; break; }
            await sleep(SAMPLE_GAP);
            continue;
        }

        // 每个子任务一次
        for (const sub of subTokens(t)) {
            if (stop || !budgetOk() || rounds >= MAX_ROUNDS) break;
            rounds++;

            const claim = await api("beanDoTask", { actionType: 1, taskToken: sub.taskToken });
            let risk = riskOf(claim);
            if (risk) {
                riskHit = risk;
                lines.push("[" + t.taskName + "] 领取失败 " + risk + "，停止本轮");
                stop = true;
                break;
            }

            // 打开任务页并按 waitDuration 停留
            await openUrl(sub.url || t.url);
            const wait = Math.max(5, Number(t.waitDuration) || 5) + 2;
            await sleep(wait * 1000);

            const fin = await api("beanDoTask", { actionType: 0, taskToken: sub.taskToken });
            risk = riskOf(fin);
            const g = fin.json && fin.json.data && fin.json.data.growthResult;
            if (String((fin.json || {}).code) === "0" && !risk) {
                doneCount++;
                lines.push("[" + t.taskName + "] 完成" + (g && g.addedGrowth ? " +" + g.addedGrowth + "成长值" : ""));
            } else {
                lines.push("[" + t.taskName + "] 完成失败 " + (risk || (fin.json && fin.json.errorMessage) || resBrief(fin)));
                if (risk) { riskHit = risk; stop = true; break; }
            }
            await sleep(SAMPLE_GAP);
        }
    }

    const summary = lines.slice(0, 6).join("\n");
    console.log("[jd_bean_tasks] " + lines.join(" | "));
    const title = "京东京豆任务" + (doneCount ? " 完成" + doneCount + "项" : "");
    const sub = riskHit ? "风控: " + riskHit + "（建议切国内 IP/DIRECT）" : "";
    $notify(title, summary || "无可做任务", sub);
    $done();
}

main().catch(e => {
    console.log("[jd_bean_tasks] 异常: " + (e && e.message));
    $notify("京东京豆任务❗️", "脚本异常", String(e && e.message));
    $done();
});

/* 回归套件：数据模型归一化 / 导入导出兼容 / 全局总开关 / 四条生效链路短路
   跑法：node test/modelAndSwitchTest.js   （退出码 0=全过，1=有失败）

   为什么这些断言值得固化：本项目的失效模式都不报错，只会表现成"规则全失效 / 全站掉登录 / 假暂停"。
   脚本加载的是仓库真实文件（src/**），只 stub 浏览器 API（chrome / localStorage / document），
   因此任何人改了 normalizeDomain 或短路位置，这里必须真失败而不是静默跳过。 */
"use strict";

const fs = require("fs");
const vm = require("vm");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const SRC = {
    util: read("src/background/util.js"),
    globalSwitch: read("src/background/globalSwitch.js"),
    background: read("src/background/background.js"),
    requestHandling: read("src/background/requestHandling.js"),
    headerHandling: read("src/background/headerHandling.js"),
    scriptInjector: read("src/inject/scriptInjector.js"),
    importExport: read("src/ui/importExport.js")
};

let pass = 0;
let fail = 0;
let current = null;
const groups = [];

function group(name) {
    if (current) { groups.push(current); }
    current = { name: name, pass: 0, fail: 0 };
}

function ok(name, cond, extra) {
    if (cond) {
        pass++; current.pass++;
    } else {
        fail++; current.fail++;
        console.log("  FAIL  " + name + (extra ? "   >>> " + extra : ""));
    }
}

function eq(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(name, a === e, "actual=" + a + " expected=" + e);
}

const describe = (v) => (v === undefined ? "undefined" : JSON.stringify(v));

/* 预期内的错误日志（如故意让 mainStorage 拒绝）不打到 stdout，保持输出干净 */
async function quiet(fn) {
    const orig = console.error;
    console.error = function () {};
    try {
        return await fn();
    } finally {
        console.error = orig;
    }
}

/* 迷你 glob 匹配：* 视为通配，足够覆盖短路用例 */
function makeMatch(log) {
    return function (pattern, url) {
        log.n++;
        if (pattern === "*") { return { matched: true, captures: [] }; }
        const parts = String(pattern).split("*");
        let idx = 0;
        for (const p of parts) {
            if (!p) { continue; }
            const found = String(url).indexOf(p, idx);
            if (found === -1) { return { matched: false, captures: [] }; }
            idx = found + p.length;
        }
        return { matched: true, captures: [] };
    };
}

/* 计数代理：用来证明"暂停时根本没开始遍历 ruleDomains" */
function countingDomains(obj, counter) {
    return new Proxy(obj, {
        ownKeys(target) { counter.ownKeys++; return Reflect.ownKeys(target); },
        get(target, prop) { return Reflect.get(target, prop); }
    });
}

function bootBackgroundUtil(localStorageObj, withGlobalSwitch) {
    const bgapp = {};
    const ctx = vm.createContext({
        bgapp: bgapp,
        localStorage: localStorageObj,
        chrome: { tabs: { sendMessage: function () {} } },
        console: console
    });
    vm.runInContext(SRC.util, ctx, { filename: "src/background/util.js" });
    if (withGlobalSwitch !== false) {
        vm.runInContext(SRC.globalSwitch, ctx, { filename: "src/background/globalSwitch.js" });
    }
    return { bgapp: bgapp, ctx: ctx };
}

/* ============================ 1) normalizeDomain ============================ */
function testNormalizeDomain() {
    group("normalizeDomain");
    const booted = bootBackgroundUtil({});
    const bgapp = booted.bgapp;
    const normalize = bgapp.util.normalizeDomain;

    // 加载守卫：文件没加载成功时必须立刻失败，否则后面会"0 failed 的假绿"
    ok("加载守卫：util.js 注入 normalizeDomain", typeof normalize === "function");
    if (typeof normalize !== "function") { return; }

    let d = normalize({});
    eq("空对象补齐默认值", d, { name: "", env: "", envLabel: "", on: true, rules: [] });

    d = normalize({ id: "d1", matchUrl: "*", name: "A", env: "dev", envLabel: "", on: false, rules: [{ type: "normalOverride" }] });
    eq("完整对象原样保留（不误改已有值）", d,
        { id: "d1", matchUrl: "*", name: "A", env: "dev", envLabel: "", on: false, rules: [{ type: "normalOverride" }] });

    eq("非法 env 归零", normalize({ env: "staging" }).env, "");

    // 守的失效模式：原型链穿透。ENV_KEYS 是对象字面量，会继承 Object.prototype；
    // 若用 ENV_KEYS[d.env] 判定，env="toString" 会取到继承来的函数（truthy）而漏过校验，
    // 最终让脏值落库、前端 ENV_NAMES[env] 渲染出 "function toString() {[native code]}"。
    ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf"].forEach(function (k) {
        eq("原型链属性归零: env=" + k, normalize({ env: k }).env, "");
    });
    eq("合法枚举不受影响: dev", normalize({ env: "dev" }).env, "dev");
    eq("合法枚举不受影响: custom", normalize({ env: "custom" }).env, "custom");
    eq("合法枚举不受影响: private", normalize({ env: "private" }).env, "private");

    d = normalize({ env: "custom", envLabel: "灰度A" });
    ok("custom + envLabel 保留", d.env === "custom" && d.envLabel === "灰度A");

    // 刻意不丢用户输入：切到预设环境时 envLabel 仍保留，切回 custom 时原文还在
    eq("预设 env 不清空 envLabel", normalize({ env: "dev", envLabel: "残留" }).envLabel, "残留");

    const src = { name: "x", env: "prod" };
    const once = normalize(src);
    const twice = normalize(once);
    ok("原地修改并返回同一引用（keyvalDB 会写 obj[dbKeyName]）", once === src && twice === src);
    eq("幂等：两次归一化结果一致", twice, once);

    ok("null 入参返回对象（不抛错）", typeof normalize(null) === "object");
    ok("undefined 入参返回对象（不抛错）", typeof normalize(undefined) === "object");
    ok("rules 非数组修成 []", Array.isArray(normalize({ rules: "oops" }).rules));
    eq("on=false 保留", normalize({ on: false }).on, false);
    eq("on 缺失默认 true（与升级前语义一致）", normalize({}).on, true);
}

/* ========================== 2) importExport 兼容性 ========================== */
function testImportExport() {
    group("importExport");
    const toasts = [];
    const sent = [];
    const app = {
        util: { showToast: function (m) { toasts.push(m); } },
        getDomainData: function (jq) { return jq.__data; }
    };
    const $ = function (arg) {
        if (arg && arg.__data) { return { __data: arg.__data }; }
        return {
            each(fn) {
                [
                    { __data: { id: "d1", name: "卡片1", env: "dev", envLabel: "", matchUrl: "*", on: true, rules: [] } },
                    { __data: { id: "d2", name: "", env: "", envLabel: "", matchUrl: "*", on: true, rules: [] } }
                ].forEach(function (el, i) { fn(i, el); });
            }
        };
    };
    $.isArray = Array.isArray;
    const ctx = vm.createContext({
        window: { app: app },
        $: $,
        chrome: { runtime: { sendMessage: function (msg) { sent.push(msg); } } },
        console: console
    });
    vm.runInContext(SRC.importExport, ctx, { filename: "src/ui/importExport.js" });

    ok("加载守卫：importExport 注入 app.import/app.export",
        typeof app.import === "function" && typeof app.export === "function");
    if (typeof app.import !== "function") { return; }

    const succeed = "Load Succeeded!";
    const refused = "Load Failed: Invalid Resource Override JSON.";
    const v1Domain = () => ({
        id: "d1", matchUrl: "*", on: true,
        rules: [{ type: "normalOverride", match: "a", replace: "b", on: true }]
    });

    // 守的失效模式：老备份必须能导入。若把新字段做成"必填"，v1 文件会被整份拒绝。
    toasts.length = sent.length = 0;
    app.import([v1Domain()], 1);
    eq("v1 老备份（无新字段）导入成功", toasts[0], succeed);
    eq("v1 导入透传 version", sent[0], { action: "import", data: [v1Domain()], version: 1 });

    toasts.length = sent.length = 0;
    app.import([Object.assign(v1Domain(), { name: "A", env: "custom", envLabel: "灰度B" })], 2);
    eq("v2 带新字段导入成功", toasts[0], succeed);
    eq("v2 新字段随消息透传", sent[0].data[0].envLabel, "灰度B");

    // 守的失效模式：不做版本门禁。否则"新版本导出、稍旧版本打不开"会死锁。
    toasts.length = sent.length = 0;
    app.import([v1Domain()], undefined);
    eq("version 缺失仍导入成功", toasts[0], succeed);
    toasts.length = sent.length = 0;
    app.import([v1Domain()], 99);
    eq("未来版本号仍导入成功（不做门禁）", toasts[0], succeed);

    // 新字段"存在则必须类型正确"，防手改 JSON 写脏值
    toasts.length = 0;
    app.import([Object.assign(v1Domain(), { env: "staging" })], 2);
    eq("非法 env 拒绝整份文件", toasts[0], refused);
    toasts.length = 0;
    app.import([Object.assign(v1Domain(), { name: 123 })], 2);
    eq("name 非字符串拒绝", toasts[0], refused);
    toasts.length = 0;
    app.import([Object.assign(v1Domain(), { envLabel: {} })], 2);
    eq("envLabel 非字符串拒绝", toasts[0], refused);

    // 与 normalizeDomain 同一条原型链防护，导入侧必须一致
    ["toString", "constructor", "__proto__", "hasOwnProperty"].forEach(function (k) {
        toasts.length = 0;
        app.import([Object.assign(v1Domain(), { env: k })], 2);
        eq("env 原型链属性拒绝: " + k, toasts[0], refused);
    });

    toasts.length = 0;
    app.import([Object.assign(v1Domain(), { env: "" })], 2);
    eq("env==='' 合法（未标注）", toasts[0], succeed);

    // 旧校验不能被放宽（放宽会放进结构不完整的规则，运行期才炸）
    toasts.length = 0;
    app.import([{ id: "x1", matchUrl: "*", on: true, rules: [] }], 1);
    eq("非法 id 仍拒绝（旧校验未放宽）", toasts[0], refused);
    toasts.length = 0;
    app.import([{ id: "d1", matchUrl: "*", on: true, rules: [{ type: "normalOverride", match: "a", on: true }] }], 1);
    eq("缺 replace 的规则仍拒绝", toasts[0], refused);
    toasts.length = 0;
    app.import({ notArray: true }, 2);
    eq("非数组输入拒绝", toasts[0], refused);

    const exported = app.export();
    eq("导出 v=2", exported.v, 2);
    eq("导出卡片数量", exported.data.length, 2);
    ok("导出保留新字段", exported.data[0].name === "卡片1" && exported.data[1].name === "");
}

/* ==================== 3) background.js 四处归一化调用点 ==================== */
async function testBackgroundNormalize() {
    group("background 四处归一化");
    const legacyDomains = [
        { id: "d1", matchUrl: "*", on: true, rules: [{ type: "normalOverride", match: "a", replace: "b", on: true }] },
        { id: "d2", matchUrl: "*example*", on: false, rules: [] }
    ];
    const puts = [];
    const bgapp = {
        ruleDomains: {}, syncFunctions: [], globalSyncFunctions: [],
        requestIdTracker: { has: () => false, push: () => {} },
        tabUrlTracker: { getUrlFromId: () => null },
        handleRequest: () => undefined,
        makeHeaderHandler: () => () => undefined,
        extractMimeType: () => ({ file: "", mime: "text/plain" }),
        mainStorage: {
            put: (d) => { puts.push(JSON.parse(JSON.stringify(d))); return Promise.resolve(); },
            getAll: () => Promise.resolve(JSON.parse(JSON.stringify(legacyDomains))),
            delete: () => Promise.resolve()
        }
    };
    let onMsg = null;
    const ctx = vm.createContext({
        bgapp: bgapp,
        chrome: {
            browserAction: { onClicked: { addListener: () => {} } },
            runtime: { onMessage: { addListener: (fn) => { onMsg = fn; } }, getURL: () => "" },
            webRequest: {
                onBeforeRequest: { addListener: () => {} },
                onHeadersReceived: { addListener: () => {} },
                onBeforeSendHeaders: { addListener: () => {} }
            },
            tabs: { query: () => {}, sendMessage: () => {} }
        },
        localStorage: {},
        match: () => ({ matched: false }),
        matchReplace: () => "",
        browser: {},
        console: console
    });
    vm.runInContext(SRC.util, ctx, { filename: "src/background/util.js" });
    vm.runInContext(SRC.globalSwitch, ctx, { filename: "src/background/globalSwitch.js" });
    vm.runInContext(SRC.background, ctx, { filename: "src/background/background.js" });

    ok("加载守卫：background.js 注册了 onMessage", typeof onMsg === "function");
    if (typeof onMsg !== "function") { return; }

    const tick = () => new Promise((r) => setTimeout(r, 0));
    // 带超时：某个 action 若忘了 sendResponse，要立刻暴露而不是让进程静默退出（假绿）
    const send = (msg) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("sendResponse 超时: " + msg.action)), 500);
        onMsg(msg, {}, (v) => { clearTimeout(t); resolve(v); });
    });
    // saveDomain / import 是"发完不管"型（不调用 sendResponse），只能直接发
    const fire = (msg) => onMsg(msg, {}, () => {});

    await tick(); await tick();

    // 守的失效模式：老数据缺字段 → 必须在这里补齐，否则下游各写一套默认值必然漂移
    const d1now = bgapp.ruleDomains.d1;
    ok("预热后 d1 已补齐三字段且保留原有规则",
        d1now.id === "d1" && d1now.matchUrl === "*" && d1now.on === true &&
        d1now.name === "" && d1now.env === "" && d1now.envLabel === "" &&
        Array.isArray(d1now.rules) && d1now.rules.length === 1 && d1now.rules[0].replace === "b");
    eq("预热不改写 on=false", bgapp.ruleDomains.d2.on, false);

    puts.length = 0;
    fire({ action: "saveDomain", data: { id: "d3", matchUrl: "*", on: true, rules: [] } });
    await tick();
    ok("saveDomain（旧形状入参）落库对象含三字段",
        puts.length === 1 && puts[0].name === "" && puts[0].env === "" && puts[0].envLabel === "");
    ok("saveDomain 写入内存的对象同样已补齐",
        bgapp.ruleDomains.d3.name === "" && bgapp.ruleDomains.d3.env === "");

    puts.length = 0;
    fire({ action: "saveDomain", data: { id: "d4", matchUrl: "*", on: true, name: "订单页", env: "custom", envLabel: "灰度A", rules: [] } });
    await tick();
    eq("saveDomain 保留新字段",
        { n: puts[0].name, e: puts[0].env, l: puts[0].envLabel }, { n: "订单页", e: "custom", l: "灰度A" });

    puts.length = 0;
    fire({ action: "saveDomain", data: { id: "d5", matchUrl: "*", on: true, env: "staging", rules: [] } });
    await tick();
    eq("saveDomain 非法 env 落库前归零", puts[0].env, "");

    puts.length = 0;
    fire({ action: "saveDomain", data: { id: "d6", matchUrl: "*", on: true, env: "toString", envLabel: "应保留", rules: [] } });
    await tick();
    eq("saveDomain 原型链 env 归零", puts[0].env, "");
    eq("归零 env 时不连带清空 envLabel", puts[0].envLabel, "应保留");

    const doms = await send({ action: "getDomains" });
    eq("getDomains 返回条数", doms.length, 2);
    ok("getDomains 每条都含三个 string 字段",
        doms.every((x) => typeof x.name === "string" && typeof x.env === "string" && typeof x.envLabel === "string"));
    eq("getDomains 不改写 on=false", doms[1].on, false);

    puts.length = 0;
    fire({
        action: "import", version: 1,
        data: [
            { id: "d1", matchUrl: "*", on: true, rules: [] },
            { id: "d2", matchUrl: "*x*", on: false, rules: [], name: "带名", env: "dev", envLabel: "" }
        ]
    });
    await tick(); await tick();
    eq("import 落库条数", puts.length, 2);
    ok("import 重新分配 id（不覆盖已有 d1/d2）",
        puts.every((x) => ["d1", "d2"].indexOf(x.id) === -1), "ids=" + puts.map((x) => x.id).join(","));
    ok("import 为 v1 条目补齐三字段",
        puts[0].name === "" && puts[0].env === "" && puts[0].envLabel === "");
    ok("import 保留 v2 条目新字段", puts[1].name === "带名" && puts[1].env === "dev");
}

/* ========================= 4) S2 全局开关状态机 + 协议 ========================= */
async function testGlobalSwitch() {
    group("S2 globalSwitch");

    /* ---- 4a 状态机：用同一个 localStorage 对象模拟"重载扩展" ---- */
    function boot(ls, withGlobalSwitch) {
        return bootBackgroundUtil(ls, withGlobalSwitch).bgapp;
    }

    const ls1 = {};
    let app = boot(ls1);
    ok("加载守卫：globalSwitch.js 注入 isPaused", typeof (app.globalSwitch && app.globalSwitch.isPaused) === "function");
    ok("加载守卫：util.js 注入 overridesPaused", typeof app.util.overridesPaused === "function");
    if (!app.globalSwitch) { return; }

    // 守的失效模式：缺键必须视为"未暂停"。若把默认值做成"关闭"，老用户升级后会静默全失效。
    eq("缺键 → isPaused()", app.globalSwitch.isPaused(), false);
    eq("缺键 → overridesPaused()", app.util.overridesPaused(), false);
    ok("hydrate 不写入任何键（降级零残留）", !Object.prototype.hasOwnProperty.call(ls1, "globalOverrideOff"),
        "keys=" + Object.keys(ls1));

    eq("setPaused(true) 返回值", app.globalSwitch.setPaused(true), true);
    eq("localStorage 落盘值", ls1.globalOverrideOff, "true");
    eq("isPaused() 为 true", app.globalSwitch.isPaused(), true);
    eq("overridesPaused() 为 true", app.util.overridesPaused(), true);

    app = boot(ls1);
    eq("重载扩展后 hydrate 恢复 true", app.globalSwitch.isPaused(), true);

    eq("setPaused(false) 返回值", app.globalSwitch.setPaused(false), false);
    eq("localStorage 落盘值", ls1.globalOverrideOff, "false");
    eq("isPaused() 为 false", app.globalSwitch.isPaused(), false);
    app = boot(ls1);
    eq("重载后仍为 false", app.globalSwitch.isPaused(), false);

    delete ls1.globalOverrideOff;
    app = boot(ls1);
    eq("删键 + 重载 → isPaused()", app.globalSwitch.isPaused(), false);

    ["TRUE", "True", "1", "yes", " true", "", "false"].forEach(function (dirty) {
        eq("脏值 " + JSON.stringify(dirty) + " → isPaused()", boot({ globalOverrideOff: dirty }).globalSwitch.isPaused(), false);
    });

    const throwingRead = {};
    Object.defineProperty(throwingRead, "globalOverrideOff", { get() { throw new Error("SecurityError"); } });
    let threw = false;
    try { app = boot(throwingRead); } catch (e) { threw = true; }
    ok("读 localStorage 抛异常不冒泡", !threw);
    eq("读取异常 → isPaused()", app.globalSwitch.isPaused(), false);

    const throwingWrite = {};
    Object.defineProperty(throwingWrite, "globalOverrideOff", {
        get() { return undefined; }, set() { throw new Error("QuotaExceededError"); }
    });
    app = boot(throwingWrite);
    threw = false;
    let ret;
    try { ret = app.globalSwitch.setPaused(true); } catch (e) { threw = true; }
    ok("写 localStorage 抛异常不冒泡", !threw);
    eq("写失败仍返回目标值", ret, true);
    eq("写失败内存仍生效", app.globalSwitch.isPaused(), true);

    app = boot({}, false);
    ok("globalSwitch 缺失时 overridesPaused() fail-safe 为 false",
        app.util.overridesPaused() === false);

    /* ---- 4b 消息协议：真实加载 background.js ---- */
    const legacyDomains = [
        { id: "d1", matchUrl: "*", on: true, rules: [] },
        { id: "d2", matchUrl: "*x*", on: false, rules: [] }
    ];
    let getAllImpl = () => Promise.resolve(JSON.parse(JSON.stringify(legacyDomains)));
    const puts = [];
    const bgapp = {
        ruleDomains: {}, syncFunctions: [], globalSyncFunctions: [],
        requestIdTracker: { has: () => false, push: () => {} },
        tabUrlTracker: { getUrlFromId: () => null },
        handleRequest: () => undefined,
        makeHeaderHandler: () => () => undefined,
        extractMimeType: () => ({ file: "", mime: "text/plain" }),
        mainStorage: {
            put: (d) => { puts.push(JSON.parse(JSON.stringify(d))); return Promise.resolve(); },
            getAll: () => getAllImpl(),
            delete: () => Promise.resolve()
        }
    };
    const ls = {};
    let onMsg = null;
    const ctxB = vm.createContext({
        bgapp: bgapp,
        chrome: {
            browserAction: { onClicked: { addListener: () => {} } },
            runtime: { onMessage: { addListener: (fn) => { onMsg = fn; } }, getURL: () => "" },
            webRequest: {
                onBeforeRequest: { addListener: () => {} },
                onHeadersReceived: { addListener: () => {} },
                onBeforeSendHeaders: { addListener: () => {} }
            },
            tabs: { query: () => {}, sendMessage: () => {} }
        },
        localStorage: ls,
        match: () => ({ matched: false }),
        matchReplace: () => "",
        browser: {},
        console: console
    });
    vm.runInContext(SRC.util, ctxB, { filename: "src/background/util.js" });
    vm.runInContext(SRC.globalSwitch, ctxB, { filename: "src/background/globalSwitch.js" });
    vm.runInContext(SRC.background, ctxB, { filename: "src/background/background.js" });
    ok("加载守卫：消息监听器已注册", typeof onMsg === "function");
    if (typeof onMsg !== "function") { return; }

    const tick = () => new Promise((r) => setTimeout(r, 0));
    const send = (msg) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("sendResponse 超时: " + msg.action)), 500);
        onMsg(msg, {}, (v) => { clearTimeout(t); resolve(v); });
    });
    await tick();

    eq("getGlobalOverride（初始）", await send({ action: "getGlobalOverride" }), { paused: false });

    let poll1 = null;
    onMsg({ action: "syncGlobalMe" }, {}, (state) => { poll1 = state; });
    eq("syncGlobalMe 注册后队列长度", bgapp.globalSyncFunctions.length, 1);

    eq("setGlobalOverride 响应", await send({ action: "setGlobalOverride", paused: true }), { paused: true });
    eq("长轮询收到广播", poll1, { paused: true });
    eq("广播后队列已清空", bgapp.globalSyncFunctions.length, 0);
    eq("服务端状态已更新", await send({ action: "getGlobalOverride" }), { paused: true });
    eq("localStorage 已落盘", ls.globalOverrideOff, "true");

    // 守的失效模式：先快照再清空。若先 forEach 后清空，回调里同步注册的新 sendResponse 会被一起丢掉，
    // 那个窗口就永久失去同步（现有 syncAllInstances 有这个问题，新通道已规避）。
    let poll3 = null;
    onMsg({ action: "syncGlobalMe" }, {}, function () {
        onMsg({ action: "syncGlobalMe" }, {}, (s) => { poll3 = s; });
    });
    await send({ action: "setGlobalOverride", paused: false });
    eq("回调内新注册的长轮询被保留", bgapp.globalSyncFunctions.length, 1);
    await send({ action: "setGlobalOverride", paused: true });
    eq("新注册的回调收到了后续广播", poll3, { paused: true });

    let poll4 = null;
    bgapp.globalSyncFunctions.push(() => { throw new Error("boom"); });
    onMsg({ action: "syncGlobalMe" }, {}, (s) => { poll4 = s; });
    await send({ action: "setGlobalOverride", paused: false });
    eq("单个回调抛异常不影响其它回调", poll4, { paused: false });

    let inj = await send({ action: "getInjectState" });
    ok("未暂停 → enabled===true", inj.enabled === true, "enabled=" + inj.enabled);
    ok("getInjectState 的 domains 已归一化",
        inj.domains.length === 2 && inj.domains.every((d) => typeof d.name === "string" && typeof d.env === "string"));
    eq("getInjectState 不改写 on=false", inj.domains[1].on, false);

    await send({ action: "setGlobalOverride", paused: true });
    inj = await send({ action: "getInjectState" });
    ok("暂停 → enabled===false", inj.enabled === false, "enabled=" + inj.enabled);
    eq("暂停时仍返回规则（过滤交给 content script 自己短路）", inj.domains.length, 2);

    getAllImpl = () => Promise.reject(new Error("IDB broken"));
    inj = await quiet(() => send({ action: "getInjectState" }));
    ok("读库失败时 enabled 兜底为 true（不误判为暂停）", inj.enabled === true, "enabled=" + inj.enabled);
    eq("读库失败时 domains 为空", inj.domains, []);
    getAllImpl = () => Promise.resolve(JSON.parse(JSON.stringify(legacyDomains)));

    // 守的失效模式：getDomains 绝不能被暂停过滤成空数组，
    // 否则 devtoolstab 的 else 分支会"自动新建一个 matchUrl='*' 的分组并落库"。
    const doms = await send({ action: "getDomains" });
    eq("暂停时 getDomains 仍返回全部规则", doms.length, 2);
    ok("暂停时 getDomains 返回对象已归一化", doms.every((d) => typeof d.name === "string"));

    puts.length = 0;
    onMsg({ action: "saveDomain", data: { id: "d9", matchUrl: "*", on: true, rules: [] } }, {}, () => {});
    await tick();
    eq("暂停时 saveDomain 仍可落库（协议层不拦）", puts.length, 1);
    eq("落库对象仍被归一化", { n: puts[0].name, e: puts[0].env }, { n: "", e: "" });

    let threwUnknown = false;
    try { onMsg({ action: "nope" }, {}, () => {}); } catch (e) { threwUnknown = true; }
    ok("未知 action 不抛错", !threwUnknown);

    const weird = await send({ action: "setGlobalOverride", paused: "false" });
    ok("契约要求 boolean：字符串 'false' 会被 !! 强转为 true（记录该边界，非缺陷）",
        weird.paused === true, "paused=" + weird.paused);
    await send({ action: "setGlobalOverride", paused: false });
}

/* ========================== 5) S3/S4 四条生效链路短路 ========================== */
function testShortCircuit() {
    group("S3/S4 短路");

    /* ---- 5a requestHandling ---- */
    {
        const bgapp = { ruleDomains: {}, util: {} };
        const matchLog = { n: 0 };
        let mimeCalls = 0;
        let filterCalls = 0;
        const ctx = vm.createContext({
            bgapp: bgapp,
            localStorage: {},
            chrome: { tabs: { sendMessage: () => {} } },
            browser: { webRequest: { filterResponseData: () => { filterCalls++; return { onstart: null }; } } },
            match: makeMatch(matchLog),
            matchReplace: () => "http://b/y.js",
            btoa: (s) => Buffer.from(String(s), "binary").toString("base64"),
            atob: (s) => Buffer.from(String(s), "base64").toString("binary"),
            unescape: global.unescape,
            encodeURIComponent: global.encodeURIComponent,
            TextEncoder: global.TextEncoder,
            console: console
        });
        vm.runInContext(SRC.util, ctx, { filename: "src/background/util.js" });
        vm.runInContext(SRC.globalSwitch, ctx, { filename: "src/background/globalSwitch.js" });
        bgapp.extractMimeType = () => { mimeCalls++; return { file: "FILE_CONTENT", mime: "text/javascript" }; };
        bgapp.ruleDomains = {
            d1: {
                id: "d1", matchUrl: "*", on: true, rules: [
                    { type: "normalOverride", match: "http://a/x.js", replace: "http://b/y.js", on: true },
                    { type: "fileOverride", match: "http://a/f.js", file: "FILE_CONTENT", fileId: "f1", on: true }
                ]
            }
        };
        vm.runInContext(SRC.requestHandling, ctx, { filename: "src/background/requestHandling.js" });

        ok("加载守卫：requestHandling 注入 handleRequest", typeof bgapp.handleRequest === "function");
        if (typeof bgapp.handleRequest !== "function") { return; }

        // 守的失效模式（最关键）：暂停必须返回 undefined。
        // 若返回 {cancel:true}，请求会以 ERR_BLOCKED_BY_CLIENT 失败 —— 用户看到的是断网/白屏，
        // 与"暂停代理"语义完全相反；而且这种错不会在控制台报错。
        bgapp.globalSwitch.setPaused(true);
        const counter = { ownKeys: 0 };
        bgapp.ruleDomains = countingDomains(bgapp.ruleDomains, counter);
        matchLog.n = 0;

        const r1 = bgapp.handleRequest("http://a/x.js", "http://a/", 1, "r1");
        ok("暂停时 handleRequest 返回 undefined（守：不是 cancel，用户不会断网）", r1 === undefined, "实际=" + describe(r1));
        ok("返回值不是 {cancel:true}", !(r1 && r1.cancel === true));
        ok("返回值不是 null", r1 !== null);
        eq("暂停时未遍历 ruleDomains（短路在遍历之前）", counter.ownKeys, 0);
        eq("暂停时未调用 match", matchLog.n, 0);

        mimeCalls = 0; filterCalls = 0;
        const r2 = bgapp.handleRequest("http://a/f.js", "http://a/", 1, "r2");
        ok("暂停时 fileOverride 返回 undefined", r2 === undefined, "实际=" + describe(r2));
        eq("暂停时未调用 extractMimeType", mimeCalls, 0);
        eq("暂停时未进入 filterResponseData（没有 cancel 路径）", filterCalls, 0);

        bgapp.globalSwitch.setPaused(false);
        eq("恢复后命中 URL→URL 返回 redirectUrl", bgapp.handleRequest("http://a/x.js", "http://a/", 1, "r3"),
            { redirectUrl: "http://b/y.js" });

        // 说明：fileOverride 在恢复后本来就会用 cancel + responseHeaders 改写响应体
        // （requestHandling 的 replaceContent），这是它的正常机制，与暂停无关。
        const r4 = bgapp.handleRequest("http://a/f.js", "http://a/", 1, "r4");
        ok("恢复后 fileOverride 恢复原有替换（filterResponseData 存在 → cancel + Content-Type）",
            !!(r4 && r4.cancel === true && Array.isArray(r4.responseHeaders) &&
               r4.responseHeaders.some((h) => h.name === "Content-Type")), "实际=" + describe(r4));

        delete ctx.browser.webRequest.filterResponseData;
        const r4b = bgapp.handleRequest("http://a/f.js", "http://a/", 1, "r4b");
        ok("无 filterResponseData 时恢复 data: 重定向分支", !!(r4b && /^data:/.test(r4b.redirectUrl || "")),
            "实际=" + describe(r4b));

        ok("恢复后不命中仍返回 undefined", bgapp.handleRequest("http://a/none.js", "http://a/", 1, "r5") === undefined);
    }

    /* ---- 5b headerHandling ---- */
    {
        const bgapp = { ruleDomains: {}, util: {} };
        const matchLog = { n: 0 };
        const trackerCalls = { n: 0 };
        const ctx = vm.createContext({
            bgapp: bgapp,
            localStorage: {},
            chrome: { tabs: { sendMessage: () => {} } },
            match: makeMatch(matchLog),
            console: console
        });
        vm.runInContext(SRC.util, ctx, { filename: "src/background/util.js" });
        vm.runInContext(SRC.globalSwitch, ctx, { filename: "src/background/globalSwitch.js" });
        bgapp.tabUrlTracker = { getUrlFromId: () => { trackerCalls.n++; return "http://a/"; } };
        bgapp.ruleDomains = {
            d1: {
                id: "d1", matchUrl: "*", on: true, rules: [
                    { type: "headerRule", match: "*", requestRules: "set x-test: 1", responseRules: "set access-control-allow-origin: *", on: true }
                ]
            }
        };
        vm.runInContext(SRC.headerHandling, ctx, { filename: "src/background/headerHandling.js" });

        ok("加载守卫：headerHandling 注入 makeHeaderHandler", typeof bgapp.makeHeaderHandler === "function");
        if (typeof bgapp.makeHeaderHandler !== "function") { return; }

        const cookieHeader = [{ name: "Cookie", value: "sid=1" }];

        bgapp.globalSwitch.setPaused(true);
        const counter = { ownKeys: 0 };
        bgapp.ruleDomains = countingDomains(bgapp.ruleDomains, counter);
        trackerCalls.n = 0;

        // 守的失效模式（最关键）：暂停必须返回 undefined。
        // 若返回 {requestHeaders: []}，Cookie / UA / Referer / Authorization 会被整段抹掉，
        // 全站掉登录，比 cancel 更难排查；同样不会报错。
        const h1 = bgapp.makeHeaderHandler("request")({ tabId: 1, url: "http://a/", requestHeaders: cookieHeader });
        ok("暂停时 request handler 返回 undefined（守：不是空数组，不掉登录）", h1 === undefined, "实际=" + describe(h1));
        eq("暂停时未查 tabUrlTracker（短路在取 tabUrl 之前）", trackerCalls.n, 0);
        eq("暂停时未遍历 ruleDomains（handleHeaders 的 for 循环没进入）", counter.ownKeys, 0);

        const h2 = bgapp.makeHeaderHandler("response")({ tabId: 1, url: "http://a/", responseHeaders: [{ name: "Set-Cookie", value: "a=1" }] });
        ok("暂停时 response handler 返回 undefined", h2 === undefined, "实际=" + describe(h2));

        bgapp.globalSwitch.setPaused(false);
        const h3 = bgapp.makeHeaderHandler("request")({ tabId: 1, url: "http://a/", requestHeaders: cookieHeader });
        ok("恢复后返回 requestHeaders 对象", !!(h3 && Array.isArray(h3.requestHeaders)), "实际=" + describe(h3));
        const names3 = (h3.requestHeaders || []).map((h) => String(h.name).toLowerCase());
        ok("恢复后 Cookie 仍在", names3.indexOf("cookie") !== -1, "names=" + names3.join(","));
        ok("恢复后规则头 x-test 已生效", names3.indexOf("x-test") !== -1, "names=" + names3.join(","));
        eq("恢复后头数量 = 2（Cookie + x-test）", (h3.requestHeaders || []).length, 2);

        bgapp.ruleDomains = {
            d1: { id: "d1", matchUrl: "*", on: true, rules: [{ type: "headerRule", match: "http://never/", requestRules: "set x: 1", responseRules: "", on: true }] }
        };
        const h4 = bgapp.makeHeaderHandler("request")({ tabId: 1, url: "http://a/", requestHeaders: cookieHeader });
        ok("无规则命中时 Cookie 仍原样透传（回归）",
            !!(h4 && h4.requestHeaders && h4.requestHeaders.length === 1 && h4.requestHeaders[0].name === "Cookie"),
            "实际=" + describe(h4));

        // 遗留 bug 的既有表现：handleHeaders 的 for 循环首行即 return，
        // 只有 id 字典序最小的分组生效。本次不修，此处固定该行为以便将来修 bug 时能感知变更。
        bgapp.ruleDomains = {
            d1: { id: "d1", matchUrl: "*", on: true, rules: [{ type: "headerRule", match: "*", requestRules: "set x-test: 1", responseRules: "", on: true }] },
            d2: { id: "d2", matchUrl: "*", on: true, rules: [{ type: "headerRule", match: "*", requestRules: "set y-test: 2", responseRules: "", on: true }] }
        };
        const h5 = bgapp.makeHeaderHandler("request")({ tabId: 1, url: "http://a/", requestHeaders: cookieHeader });
        const names5 = (h5.requestHeaders || []).map((h) => String(h.name).toLowerCase());
        ok("多分组时只有 d1 生效（遗留 bug 的既有表现，非本次回归）",
            names5.indexOf("x-test") !== -1 && names5.indexOf("y-test") === -1, "names=" + names5.join(","));
    }

    /* ---- 5c scriptInjector（跨进程链路） ---- */
    {
        const created = [];
        const appended = [];
        const messages = [];
        let injectCb = null;

        const documentStub = {
            createElement: (tag) => {
                const el = { tagName: tag, children: [], appendChild: (c) => { el.children.push(c); } };
                created.push(tag);
                return el;
            },
            createTextNode: (t) => ({ text: t }),
            head: {
                children: [],
                insertBefore: (el) => { appended.push("head:" + el.tagName); },
                appendChild: (el) => { appended.push("head:" + el.tagName); }
            },
            body: { appendChild: (el) => { appended.push("body:" + el.tagName); } },
            addEventListener: () => {}
        };
        const chromeStub = {
            runtime: {
                sendMessage: (msg, cb) => {
                    messages.push(msg.action);
                    if (msg.action === "getInjectState") {
                        injectCb = cb;
                    } else if (msg.action === "match" && cb) {
                        cb(true);
                    }
                },
                onMessage: { addListener: () => {} }
            }
        };
        const ctx = vm.createContext({
            chrome: chromeStub,
            document: documentStub,
            location: { href: "http://a/page" },
            setTimeout: () => 0,
            console: console
        });
        vm.runInContext(SRC.scriptInjector, ctx, { filename: "src/inject/scriptInjector.js" });

        ok("加载守卫：scriptInjector 发出了首条消息", messages.length === 1 && typeof injectCb === "function",
            "messages=" + JSON.stringify(messages));
        if (typeof injectCb !== "function") { return; }

        eq("首条消息为 getInjectState（不再用 getDomains）", messages[0], "getInjectState");
        ok("不再使用 getDomains（否则暂停过滤会波及 UI 渲染）", messages.indexOf("getDomains") === -1);

        const injectDomain = {
            on: true, matchUrl: "*",
            rules: [{ type: "fileInject", on: true, fileType: "js", file: "console.log(1)", injectLocation: "head" }]
        };

        // 守的失效模式：注入链路跨进程、不经 bgapp.*，最容易漏；漏了就是"UI 已暂停、页面仍在被注入"。
        messages.length = 0; created.length = 0;
        injectCb({ enabled: false, domains: [injectDomain] });
        eq("暂停时不创建任何元素", created, []);
        eq("暂停时连 match 消息都不发", messages, []);

        messages.length = 0; created.length = 0;
        injectCb(null);
        eq("state 为 null 时不注入（防御）", created, []);

        messages.length = 0; created.length = 0; appended.length = 0;
        injectCb({ enabled: true, domains: [injectDomain] });
        eq("恢复后创建 script 元素", created, ["script"]);
        ok("注入到 head", appended.some((x) => x.indexOf("head:script") === 0), "appended=" + JSON.stringify(appended));
        eq("恢复后 match 消息恢复", messages, ["match"]);

        created.length = 0; messages.length = 0;
        injectCb({ enabled: true, domains: [{ on: true, matchUrl: "*", rules: [{ type: "fileInject", on: false, fileType: "css", file: "x", injectLocation: "head" }] }] });
        eq("rule.on=false 仍不注入（原语义未变）", created, []);

        created.length = 0; messages.length = 0;
        injectCb({ enabled: true, domains: [{ on: false, matchUrl: "*", rules: [injectDomain.rules[0]] }] });
        eq("domain.on=false 仍不注入（原语义未变）", created, []);
        eq("domain.on=false 也不发 match", messages, []);
    }
}

/* ================================== 主流程 ================================== */
(async function main() {
    testNormalizeDomain();
    testImportExport();
    await testBackgroundNormalize();
    await testGlobalSwitch();
    testShortCircuit();

    if (current) { groups.push(current); }

    groups.forEach(function (g) {
        console.log("[" + g.name + "] " + g.pass + " passed" + (g.fail ? ", " + g.fail + " failed" : ""));
    });
    console.log("---- " + pass + " passed, " + fail + " failed ----");
    process.exit(fail === 0 ? 0 : 1);
})().catch(function (e) {
    if (current) { groups.push(current); }
    groups.forEach(function (g) {
        console.log("[" + g.name + "] " + g.pass + " passed" + (g.fail ? ", " + g.fail + " failed" : ""));
    });
    console.log("---- " + pass + " passed, " + (fail + 1) + " failed ----");
    console.error("\n测试脚本自身异常：" + (e && e.message));
    process.exit(1);
});

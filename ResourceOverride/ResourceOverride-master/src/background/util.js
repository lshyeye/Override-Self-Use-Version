/* global bgapp, chrome */
{
    bgapp.util = {};

    bgapp.util.logOnTab = function(tabId, message, important) {
        if (localStorage.showLogs === "true") {
            important = !!important;
            chrome.tabs.sendMessage(tabId, {
                action: "log",
                message: message,
                important: important
            });
        }
    };

    bgapp.util.simpleError = function(err) {
        if (err.stack) {
            console.error("=== Printing Stack ===");
            console.error(err.stack);
        }
        console.error(err);
    };

    const ENV_KEYS = { dev: 1, test: 1, daily: 1, pre: 1, prod: 1, private: 1, custom: 1 };
    // 用 hasOwnProperty 判定：ENV_KEYS 会继承 Object.prototype，
    // 否则 env="toString"/"constructor"/"__proto__" 会取到继承来的 truthy 值而漏过校验。
    const hasOwn = Object.prototype.hasOwnProperty;

    // 幂等、就地补齐缺省字段。入参必须是非冻结对象（keyvalDB 会写 obj[dbKeyName]）。
    // envLabel 永远不清空，哪怕 env 是预设值：用户切到 custom 再切回来时原文还在。
    bgapp.util.normalizeDomain = function(domainObj) {
        const d = domainObj || {};
        if (typeof d.name !== "string") { d.name = ""; }
        if (typeof d.env !== "string" || (d.env !== "" && !hasOwn.call(ENV_KEYS, d.env))) { d.env = ""; }
        if (typeof d.envLabel !== "string") { d.envLabel = ""; }
        if (typeof d.on !== "boolean") { d.on = d.on !== false; }
        if (!Array.isArray(d.rules)) { d.rules = []; }
        return d;
    };

    // 全局总开关的唯一判断入口。模块缺失时 fail-safe 为"未暂停"（等价升级前行为）。
    // 禁止任何业务代码直接读 localStorage.globalOverrideOff，否则内存与持久化会分裂。
    bgapp.util.overridesPaused = function() {
        return !!(bgapp.globalSwitch && bgapp.globalSwitch.isPaused());
    };
}

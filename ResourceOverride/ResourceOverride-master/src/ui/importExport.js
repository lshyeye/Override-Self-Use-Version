(function() {
    "use strict";

    /* globals $, chrome */

    const app = window.app;
    const util = app.util;

    function checkRule(rule) {
        let valid = true;
        if (rule.type === "normalOverride") {
            valid = valid && rule.match !== undefined;
            valid = valid && rule.replace !== undefined;
            valid = valid && rule.on !== undefined;
        } else if (rule.type === "fileOverride") {
            valid = valid && rule.match !== undefined;
            valid = valid && rule.file !== undefined;
            valid = valid && (/^f[0-9]+$/).test(rule.fileId);
            valid = valid && rule.on !== undefined;
        } else if (rule.type === "fileInject") {
            valid = valid && rule.fileName !== undefined;
            valid = valid && rule.file !== undefined;
            valid = valid && (/^f[0-9]+$/).test(rule.fileId);
            valid = valid && rule.fileType !== undefined;
            valid = valid && rule.injectLocation !== undefined;
            valid = valid && rule.on !== undefined;
        } else if (rule.type === "headerRule") {
            valid = valid && rule.match !== undefined;
            valid = valid && rule.requestRules !== undefined;
            valid = valid && rule.responseRules !== undefined;
            valid = valid && rule.on !== undefined;
        }
        return valid;
    }

    const ENV_KEYS = { dev: 1, test: 1, daily: 1, pre: 1, prod: 1, private: 1, custom: 1 };

    function checkDomain(domain) {
        let valid = (/^d[0-9]+$/).test(domain.id);
        valid = valid && domain.matchUrl !== undefined;
        valid = valid && domain.on !== undefined;
        valid = valid && $.isArray(domain.rules);
        valid = valid && domain.rules.every(checkRule);
        // 新字段：缺失则放过（v1 老备份必须能导入），存在则必须类型正确（防脏数据）。
        // env 用 hasOwnProperty 判定，避免 "toString"/"constructor"/"__proto__" 命中原型链漏过校验。
        if (valid && domain.name !== undefined && typeof domain.name !== "string") { valid = false; }
        if (valid && domain.env !== undefined && !(domain.env === "" || Object.prototype.hasOwnProperty.call(ENV_KEYS, domain.env))) { valid = false; }
        if (valid && domain.envLabel !== undefined && typeof domain.envLabel !== "string") { valid = false; }
        return valid;
    }

    function importData(data, version) {
        // check data first.
        if ($.isArray(data) && data.every(checkDomain)) {
            // this will call the sync function so stuff will get re-rendered.
            // version 只做透传记录，不做门禁（不能用 v===1 就拒绝，否则老备份全导不进来）。
            chrome.runtime.sendMessage({action: "import", data: data, version: version});
            util.showToast("Load Succeeded!");
        } else {
            util.showToast("Load Failed: Invalid Resource Override JSON.");
        }
    }

    function exportData() {
        const allData = [];
        $(".domainContainer").each(function(idx, domain) {
            allData.push(app.getDomainData($(domain)));
        });
        return {v: 2, data: allData};
    }

    app.import = importData;
    app.export = exportData;

})();

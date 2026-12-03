(function() {
    "use strict";

    /* globals $, chrome */

    const app = window.app;
    const ui = app.ui;
    const util = {};

    util.instanceTemplate = function(template) {
        // We have to fetch first child (the container element) because
        // document fragments are not supported by JQ
        const newDom = document.importNode(template[0].content, true).children[0];
        const switchDiv = newDom.querySelector(".switch");
        if (switchDiv) {
            switchDiv.appendChild(app.createOnOffSwitch());
        }
        return $(newDom);
    };

    util.deleteButtonIsSure = function(deleteBtn) {
        if (!deleteBtn.data("isSure")) {
            deleteBtn.data("isSure", 1);
            deleteBtn.css("font-size", "10px");
            deleteBtn.text("Sure?");
            return false;
        }
        return true;
    };

    util.deleteButtonIsSureReset = function(deleteBtn) {
        deleteBtn.text("\u00d7");
        deleteBtn.css("font-size", "28px");
        deleteBtn.data("isSure", 0);
    };

    util.debounce = function(fn, amt) {
        let timeout;
        return function() {
            if (timeout) {
                clearTimeout(timeout);
            }
            timeout = setTimeout(fn, amt);
        };
    };

    util.getNextId = function(jqResults, prefix) {
        let maxId = 0;
        jqResults.each(function(idx, el) {
            const id = parseInt(el.id.substring(1), 10);
            if (!isNaN(id) && id > maxId) {
                maxId = id;
            }
        });
        return prefix.charAt(0) + (maxId + 1);
    };

    util.makeFieldRequired = function(input) {
        // 只切 class，不写内联样式：配色交给 style.css，
        // 以后换皮肤不用再改 JS（原来是内联 #ffaaaa / #ffffff）
        const checkRequiredField = function() {
            input.toggleClass("is-empty-required", input.val() === "");
        };
        input.on("keyup", checkRequiredField);
        checkRequiredField();
    };

    /* 自定义环境的稳定配色。
       预设环境走 CSS token（返回 null）；自定义标签用字符串哈希 → 固定色相，
       同一个标签永远是同一个颜色，刷新/导出导入后都不变（不要用随机数）。 */
    util.envColor = function(key) {
        const PRESET = { dev: 1, test: 1, daily: 1, pre: 1, prod: 1, "private": 1 };
        const k = String(key == null ? "" : key);
        if (PRESET[k] || k === "" || k === "custom") {
            return null;
        }
        const label = k.indexOf("custom:") === 0 ? k.slice(7) : k;
        if (!label) {
            return null;
        }

        let h = 0;
        for (let i = 0; i < label.length; i++) {
            h = (h * 31 + label.charCodeAt(i)) % 360;
        }
        // 固定 S/L，只让色相变化：浅底 + 深字的对比度才能保持一致。
        // 用逗号语法而非 CSS Color 4 的空格语法，兼容旧版 Edge/Chrome 的 MV2 环境。
        return {
            dot: "hsl(" + h + ", 62%, 46%)",
            bg: "hsl(" + h + ", 78%, 96%)",
            fg: "hsl(" + h + ", 55%, 32%)"
        };
    };

    util.shortenString = function(str, limit) {
        const over = str.length - limit;
        if (over > 0) {
            const halfPos = str.length / 2;
            const firstOffset = Math.floor(over / 2 + 2);
            const secondOffset = Math.ceil(over / 2 + 3);
            return str.substring(0, halfPos - firstOffset) + " ... " +
                str.substring(halfPos + secondOffset);
        }
        return str;
    };

    util.getTabResources = function(cb) {
        if (chrome.devtools && chrome.devtools.inspectedWindow && chrome.devtools.inspectedWindow.getResources) {
            chrome.devtools.inspectedWindow.getResources(function(resourceList) {
                if (resourceList) {
                    const filteredList = resourceList.filter(function(resource) {
                        const url = resource.url.trim();
                        if (url) {
                            const validStart = (/^http/).test(url);
                            const invalidFormat = (/\.jpg$|\.jpeg$|\.gif$|\.png$/).test(url);
                            return validStart && !invalidFormat;
                        }
                        return false;
                    }).map(function(resource) {
                        return resource.url;
                    });
                    cb(filteredList.sort());
                }
            });
        } else {
            app.mainSuggest.setShouldSuggest(false);
        }
    };

    util.showToast = function(message) {
        ui.generalToast.html(message);
        ui.generalToast.fadeIn();
        setTimeout(function() {
            ui.generalToast.fadeOut();
        }, 3500);
    };

    util.isChrome = function() {
        return navigator.userAgent.indexOf("Chrome") > -1;
    };

    app.util = util;
})();

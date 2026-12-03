(function() {
    "use strict";

    /* globals $, chrome */

    const app = window.app;
    const util = app.util;
    const ui = app.ui;

    let currentAddRuleBtn;
    let currentAddRuleFunc;
    let currentSaveFunc;

    const ENV_NAMES = {
        dev: "开发",
        test: "测试",
        daily: "日常",
        pre: "预发",
        prod: "生产",
        "private": "私有"
    };

    let currentEnvDomain;
    let currentEnvSaveFunc;
    let currentEnvBadge;

    /* 环境以两个隐藏控件（.domainEnvSelect / .domainEnvLabelInput）为唯一真相。
       返回徽章展示用的 key（用于配色）+ 文本。 */
    function getEnvData(domain) {
        const env = domain.find(".domainEnvSelect").val() || "";
        const envLabel = (domain.find(".domainEnvLabelInput").val() || "").trim();

        // env 为空但存了自定义名（手改 JSON / 降级数据）：按 custom 展示，不吞原文
        if (!env) {
            return envLabel ? {key: "custom", text: envLabel} : {key: "", text: "未设置"};
        }
        if (env === "custom") {
            return {key: "custom", text: envLabel || "自定义"};
        }
        // hasOwnProperty 防御：env 可能来自手改 JSON，避免 __proto__ / constructor 命中原型链
        return {key: env, text: Object.prototype.hasOwnProperty.call(ENV_NAMES, env) ? ENV_NAMES[env] : env};
    }

    function refreshEnvBadge(domain) {
        const data = getEnvData(domain);
        /* getEnvData 对自定义环境返回裸 "custom"（CSS 的 [data-env="custom"] 选择器依赖它），
           但配色必须带标签的 "custom:<label>" 才能哈希出不同颜色。两条线分开，不能互相覆盖。 */
        const label = (domain.find(".domainEnvLabelInput").val() || "").trim();
        const colorKey = (data.key === "custom" && label) ? ("custom:" + label) : data.key;
        const color = util.envColor(colorKey);
        const $badge = domain.find(".env-badge")
            .text(data.text)
            .attr("data-env", data.key)
            .attr("aria-label", "环境：" + data.text + "，点击切换");

        /* 自定义环境用标签哈希色；预设环境清掉内联变量，回到 CSS token */
        if (color) {
            $badge[0].style.setProperty("--env", color.fg);
            $badge[0].style.setProperty("--env-bg", color.bg);
        } else {
            $badge[0].style.removeProperty("--env");
            $badge[0].style.removeProperty("--env-bg");
        }

        /* 卡片左侧色条走 .domainContainer::before，靠 --env-custom 传色 */
        const card = domain[0];
        if (data.key === "custom" && color) {
            card.style.setProperty("--env-custom", color.dot);
        } else {
            card.style.removeProperty("--env-custom");
        }
    }

    function positionEnvPop(badgeEl) {
        const rect = badgeEl.getBoundingClientRect();
        ui.envPop.css({
            top: rect.bottom + 6 + "px",
            left: rect.left + "px"
        });

        const popRect = ui.envPop[0].getBoundingClientRect();
        if (popRect.right > window.innerWidth - 8) {
            ui.envPop.css("left", Math.max(8, window.innerWidth - 8 - popRect.width) + "px");
        }
        if (popRect.bottom > window.innerHeight - 8) {
            ui.envPop.css("top", Math.max(8, rect.top - popRect.height - 6) + "px");
        }
    }

    function hideEnvPop() {
        if (ui.envPop.is(":visible")) {
            ui.envPop.hide();
        }
        if (currentEnvBadge) {
            currentEnvBadge.setAttribute("aria-expanded", "false");
        }
        currentEnvDomain = null;
        currentEnvSaveFunc = null;
        currentEnvBadge = null;
    }

    /* 收集当前所有自定义环境 label，供气泡与顶部筛选栏保持同步：
       来源 = 筛选栏列表里的 custom:<label> + 所有分组已用的 envLabel。
       两者合并去重（保留首次出现顺序），这样：
       - 顶部筛选栏新增的环境 → 气泡里能直接选
       - 分组里已用的环境 → 顶部筛选栏也能被同步（由 devtoolstab.js 的钩子负责） */
    function collectCustomLabels() {
        const seen = {};
        const labels = [];
        const add = function(label) {
            label = (label || "").trim();
            if (!label || seen[label]) { return; }
            seen[label] = 1;
            labels.push(label);
        };
        // 筛选栏（devtoolstab.js 在运行时已把 app.envFilterList 挂到 app 上）
        const list = app.envFilterList;
        if (Array.isArray(list)) {
            list.forEach(function(key) {
                if (typeof key === "string" && key.indexOf("custom:") === 0) {
                    add(key.slice(7));
                }
            });
        }
        // 所有分组已用的自定义 label
        $("#domainDefs .domainContainer .domainEnvLabelInput").each(function() {
            add($(this).val());
        });
        return labels;
    }

    /* label 来自用户输入/导入的 rules.json，插入 innerHTML 前必须完整转义。
       & 必须最先替换，否则后续实体会被二次转义。 */
    function escapeHtml(s) {
        return String(s == null ? "" : s)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function renderCustomEnvItems() {
        const box = ui.envPop.find(".envPop-custom-list");
        if (!box.length) { return; }
        let html = "";
        collectCustomLabels().forEach(function(label) {
            const color = util.envColor("custom:" + label); // 算色用原始 label，不受转义影响
            const dotStyle = color ? ' style="background:' + color.dot + '"' : "";
            html += '<button type="button" class="envPop-item envPop-item--custom" role="option"' +
                ' data-env="custom" data-custom-label="' + escapeHtml(label) + '">' +
                '<span class="envPop-cdot"' + dotStyle + '></span>' +
                '<span class="envPop-clabel">' + escapeHtml(label) + '</span></button>';
        });
        box.html(html);
    }

    function showEnvPop(domain, saveFunc, badgeEl) {
        currentEnvDomain = domain;
        currentEnvSaveFunc = saveFunc;
        currentEnvBadge = badgeEl;

        // 每次打开都重建自定义项，保证与筛选栏/其它分组同步
        renderCustomEnvItems();

        const env = domain.find(".domainEnvSelect").val() || "";
        const envLabel = (domain.find(".domainEnvLabelInput").val() || "").trim();
        ui.envPop.find(".envPop-custom").toggleClass("is-open", env === "custom");
        ui.envPop.find(".envPopCustomInput").val(envLabel);
        ui.envPop.find(".envPop-item").each(function() {
            const itemEnv = $(this).attr("data-env") || "";
            const itemLabel = ($(this).attr("data-custom-label") || "").trim();
            // 自定义项按 label 匹配；「自定义…」动作入口（itemLabel 空）永不高亮
            let isCurrent;
            if (itemEnv === "custom") {
                isCurrent = !!itemLabel && env === "custom" && itemLabel === envLabel;
            } else {
                isCurrent = itemEnv === env;
            }
            $(this).toggleClass("is-current", isCurrent)
                .attr("aria-selected", isCurrent ? "true" : "false");
        });

        ui.envPop.show();
        positionEnvPop(badgeEl);
        badgeEl.setAttribute("aria-expanded", "true");
    }

    /* 只允许在用户操作路径调用：会触发 saveFunc（debounce 后落库）。
       初始渲染路径禁止调用，否则每渲染一张卡就写一次库。 */
    function applyEnv(env, envLabel) {
        if (!currentEnvDomain) {
            return;
        }
        currentEnvDomain.find(".domainEnvSelect").val(env);
        currentEnvDomain.find(".domainEnvLabelInput").val(envLabel || "");
        refreshEnvBadge(currentEnvDomain);
        if (currentEnvSaveFunc) {
            currentEnvSaveFunc();
        }
    }

    function positionRuleDropdown(addBtn) {
        const offset = addBtn.offset();
        ui.addRuleDropdown.css({
            top: offset.top + 40 + "px",
            left: offset.left - 40 + "px"
        });

        const rect = ui.addRuleDropdown[0].getBoundingClientRect();
        if (rect.top + rect.height > window.innerHeight && offset.top - rect.height > 0) {
            ui.addRuleDropdown.css({
                top: offset.top - rect.height + "px",
                left: offset.left - 40 + "px"
            });
            ui.addRuleDropdown.addClass("reverse");
        } else {
            ui.addRuleDropdown.removeClass("reverse");
        }
    }

    function showRuleDropdown(addBtn, addRuleFunc, saveFunc) {
        if (ui.addRuleDropdown.is(":visible") && currentAddRuleFunc === addRuleFunc) {
            ui.addRuleDropdown.hide();
        } else {
            currentAddRuleBtn = addBtn;
            currentAddRuleFunc = addRuleFunc;
            currentSaveFunc = saveFunc;
            ui.addRuleDropdown.show();
            positionRuleDropdown(addBtn);
        }
    }

    function createSaveFunction(id) {
        return function() {
            const $domain = $("#" + id);
            const data = app.getDomainData($domain);
            chrome.runtime.sendMessage({action: "saveDomain", data: data});
            app.skipNextSync = true;
        };
    }

    function getDomainData(domain) {
        const rules = [];
        domain.find(".ruleContainer").each(function(idx, el) {
            const $el = $(el);
            if ($el.hasClass("normalOverride")) {
                rules.push({
                    type: "normalOverride",
                    match: $el.find(".matchInput").val(),
                    replace: $el.find(".replaceInput").val(),
                    on: $el.find(".onoffswitch")[0].isOn
                });
            } else if ($el.hasClass("fileOverride")) {
                rules.push({
                    type: "fileOverride",
                    match: $el.find(".matchInput").val(),
                    file: app.files[el.id] || "",
                    fileId: el.id,
                    on: $el.find(".onoffswitch")[0].isOn
                });
            } else if ($el.hasClass("fileInject")) {
                rules.push({
                    type: "fileInject",
                    fileName: $el.find(".fileName").val(),
                    file: app.files[el.id] || "",
                    fileId: el.id,
                    fileType: $el.find(".fileTypeSelect").val(),
                    injectLocation: $el.find(".injectLocationSelect").val(),
                    on: $el.find(".onoffswitch")[0].isOn
                });
            } else if ($el.hasClass("headerRule")) {
                rules.push({
                    type: "headerRule",
                    match: $el.find(".matchInput").val(),
                    requestRules: $el.find(".requestRules").data("rules") || "",
                    responseRules: $el.find(".responseRules").data("rules") || "",
                    on: $el.find(".onoffswitch")[0].isOn
                });
            }
        });

        return {
            id: domain[0].id,
            name: (domain.find(".domainNameInput").val() || "").trim(),
            env: domain.find(".domainEnvSelect").val() || "",
            envLabel: (domain.find(".domainEnvLabelInput").val() || "").trim(),
            matchUrl: domain.find(".domainMatchInput").val(),
            rules: rules,
            on: domain.find(".onoffswitch")[0].isOn
        };
    }

    function createDomainMarkup(savedData) {
        savedData = savedData || {};
        const domain = util.instanceTemplate(ui.domainTemplate);
        const overrideRulesContainer = domain.find(".overrideRules");
        const addRuleBtn = domain.find(".addRuleBtn");
        const domainMatchInput = domain.find(".domainMatchInput");
        const onOffBtn = domain.find(".onoffswitch");
        const deleteBtn = domain.find(".deleteBtn");
        const domainNameInput = domain.find(".domainNameInput");
        const envSelect = domain.find(".domainEnvSelect");
        const envLabelInput = domain.find(".domainEnvLabelInput");
        const envBadge = domain.find(".env-badge");
        const rules = savedData.rules || [];

        /* 分组拖拽手柄：只放手柄，不能整卡可拖（否则名称/URL 输入框没法选文字） */
        domain.find(".domain-head__top").prepend(
            '<span class="domainDragHandle" title="拖动排序" aria-label="拖动排序">\u28ff</span>'
        );

        const id = savedData.id || util.getNextId($(".domainContainer"), "d");
        domain[0].id = id;
        const saveFunc = util.debounce(createSaveFunction(id), 700);

        if (rules.length) {
            rules.forEach(function(rule) {
                if (rule.type === "normalOverride") {
                    overrideRulesContainer.append(app.createWebOverrideMarkup(rule, saveFunc));
                } else if (rule.type === "fileOverride") {
                    overrideRulesContainer.append(app.createFileOverrideMarkup(rule, saveFunc));
                } else if (rule.type === "fileInject") {
                    overrideRulesContainer.append(app.createFileInjectMarkup(rule, saveFunc));
                } else if (rule.type === "headerRule") {
                    overrideRulesContainer.append(app.createHeaderRuleMarkup(rule, saveFunc));
                }
            });
        }

        const mvRules = app.moveableRules(overrideRulesContainer[0], ".handle");
        mvRules.onMove(saveFunc);

        domainMatchInput.val(savedData.matchUrl || "");
        domainNameInput.val(savedData.name || "");
        envSelect.val(savedData.env || "");
        envLabelInput.val(savedData.envLabel || "");
        refreshEnvBadge(domain);
        onOffBtn[0].isOn = savedData.on === false ? false : true;

        if (savedData.on === false) {
            domain.addClass("disabled");
        }

        const addRuleCallback = function(markup) {
            mvRules.assignHandleListener(markup.find(".handle")[0]);
            overrideRulesContainer.append(markup);
        };

        addRuleBtn.on("click", function() {
            showRuleDropdown(addRuleBtn, addRuleCallback, saveFunc);
        });

        domainMatchInput.on("keyup", saveFunc);
        domainNameInput.on("keyup", saveFunc);
        envLabelInput.on("keyup", saveFunc);

        // 直接改 select（脚本化/调试）也要能刷新徽章并落库；
        // 走气泡选择时不触发 change，避免一次操作写两次
        envSelect.on("change", function() {
            refreshEnvBadge(domain);
            saveFunc();
        });

        envBadge.on("click", function(e) {
            e.stopPropagation();
            if (ui.envPop.is(":visible") && currentEnvBadge === this) {
                hideEnvPop();
                return;
            }
            hideEnvPop();
            showEnvPop(domain, saveFunc, this);
        });

        onOffBtn.on("click change", function() {
            domain.toggleClass("disabled", !onOffBtn[0].isOn);
            saveFunc();
        });

        deleteBtn.on("click", function() {
            if (!util.deleteButtonIsSure(deleteBtn)) {
                return;
            }
            chrome.runtime.sendMessage({action: "deleteDomain", id: id});
            // 顺序表里也要剔除，否则残留 id 会让下次排序把已删的项算进去
            if (typeof app.dropDomainFromOrder === "function") {
                app.dropDomainFromOrder(id);
            }
            domain.css("transition", "none");
            domain.fadeOut(function() {
                domain.remove();
            });
            app.skipNextSync = true;
        });

        deleteBtn.on("mouseout", function() {
            util.deleteButtonIsSureReset(deleteBtn);
        });

        return domain;
    }

    ui.addWebRuleBtn.on("click", function() {
        currentAddRuleFunc(app.createWebOverrideMarkup({}, currentSaveFunc));
    });

    ui.addFileRuleBtn.on("click", function() {
        currentAddRuleFunc(app.createFileOverrideMarkup({}, currentSaveFunc));
    });

    ui.addInjectRuleBtn.on("click", function() {
        currentAddRuleFunc(app.createFileInjectMarkup({}, currentSaveFunc));
    });

    ui.addHeaderRuleBtn.on("click", function() {
        currentAddRuleFunc(app.createHeaderRuleMarkup({}, currentSaveFunc));
    });

    /* ---------- 环境气泡（单例，按需定位） ---------- */

    ui.envPop.on("click", function(e) {
        e.stopPropagation();
    });

    ui.envPop.on("click", ".envPop-item", function() {
        const env = $(this).attr("data-env");
        const customLabel = ($(this).attr("data-custom-label") || "").trim();
        // 已存在的自定义环境项：直接套用该 label
        if (env === "custom" && customLabel) {
            applyEnv("custom", customLabel);
            hideEnvPop();
            return;
        }
        if (env === "custom") {
            ui.envPop.find(".envPop-custom").addClass("is-open");
            ui.envPop.find(".envPopCustomInput").trigger("focus");
            return;
        }
        applyEnv(env, "");
        hideEnvPop();
    });

    ui.envPop.on("click", ".envPopCustomOk", function() {
        const value = (ui.envPop.find(".envPopCustomInput").val() || "").trim();
        applyEnv("custom", value);
        // 反向同步：新环境加入顶部筛选栏，两处选项保持一致
        if (value && typeof app.syncCustomEnvToFilter === "function") {
            app.syncCustomEnvToFilter(value);
        }
        hideEnvPop();
    });

    ui.envPop.on("keydown", ".envPopCustomInput", function(e) {
        if (e.key === "Enter") {
            e.preventDefault();
            ui.envPop.find(".envPopCustomOk").trigger("click");
        }
    });

    $(window).on("keydown", function(e) {
        if (e.key === "Escape") {
            hideEnvPop();
        }
    });

    $(window).on("click", function(e) {
        if (!$(e.target).closest("#envPop").length && !$(e.target).closest(".env-badge").length) {
            hideEnvPop();
        }
    });

    $(window).on("resize", function() {
        if (currentAddRuleBtn) {
            positionRuleDropdown(currentAddRuleBtn);
        }
        if (currentEnvBadge) {
            positionEnvPop(currentEnvBadge);
        }
    });

    $(window).on("click", function(e) {
        const $target = $(e.target);
        if (!$target.hasClass("addRuleBtn") && e.target.id !== "addRuleDropdown") {
            ui.addRuleDropdown.hide();
        }
    });

    app.createDomainMarkup = createDomainMarkup;
    app.getDomainData = getDomainData;

})();

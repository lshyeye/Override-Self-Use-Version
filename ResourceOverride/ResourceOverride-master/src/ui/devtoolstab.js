(function() {
    "use strict";

    /* globals chrome, $ */

    const app = window.app;
    const ui = app.ui;
    const util = app.util;

    app.mainSuggest = app.suggest();
    app.requestHeadersSuggest = app.suggest();
    app.responseHeadersSuggest = app.suggest();
    app.files = {};
    app.skipNextSync = false;

    /* 全局总开关 / 环境筛选：都是内存态，筛选不落库 */
    app.overridesPaused = false;
    app.envFilter = "all";
    /* 被用户手动隐藏的环境 key（持久化在 setting hiddenEnvs 里） */
    app.hiddenEnvs = [];
    /* 后台是否已实现全局开关协议。background.js 对所有 action 无条件 return true，
       未知 action 的回调永远不会到达（不是“立即回调 undefined”），所以必须靠
       “探测 + 超时”判断，不能靠回调延迟。未探到时不允许点击、也不挂长轮询。 */
    app.globalProbeOk = false;

    const ENV_ORDER = ["dev", "test", "daily", "pre", "prod", "private"];
    const ENV_LABELS = {
        dev: "开发",
        test: "测试",
        daily: "日常",
        pre: "预发",
        prod: "生产",
        "private": "私有",
        custom: "自定义"
    };

    let statEl = null;
    let emptyEl = null;
    let observerTimer = null;
    let globalProbeTimer = null;
    let globalSyncStarted = false;

    function renderData() {
        app.files = {};
        ui.domainDefs.children().remove();
        chrome.runtime.sendMessage({action: "getDomains"}, function(domains) {
            if (domains.length) {
                domains.forEach(function(domain) {
                    const domainMarkup = app.createDomainMarkup(domain);
                    ui.domainDefs.append(domainMarkup);
                });
            } else {
                const newDomain = app.createDomainMarkup({rules: [{type: "normalOverride"}]});
                ui.domainDefs.append(newDomain);
                newDomain.find(".domainMatchInput").val("*");
                chrome.runtime.sendMessage({
                    action: "saveDomain",
                    data: app.getDomainData(newDomain)
                });
                app.skipNextSync = true;
            }
            util.getTabResources(function(res) {
                app.mainSuggest.fillOptions(res);
            });
            refreshAll();
        });
    }

    function setupSynchronizeConnection() {
        chrome.runtime.sendMessage({action: "syncMe"}, function() {
            if (!app.skipNextSync) {
                renderData();
            }
            app.skipNextSync = false;
            setupSynchronizeConnection();
        });
    }

    /* ==================================================================
       全局总开关
       只切类名 / inert / 文案，绝不重建 DOM —— 否则正在输入的框会失焦。
       也绝不改任何分组或规则的开关状态，“暂停后再恢复”必须原样还原配置。
       ================================================================== */

    function applyPausedUI(paused) {
        app.overridesPaused = !!paused;
        document.body.classList.toggle("overrides-paused", app.overridesPaused);

        const defs = document.getElementById("domainDefs");
        const addDomain = document.getElementById("addDomain");

        if (app.overridesPaused) {
            // 焦点若在被冻结区域内，先 blur，否则 inert 会把焦点丢到 body。
            // 只有这种情况才把焦点搬到总开关；若用户正在别处（如 Options 弹层、
            // 编辑器）操作，跨窗口同步不能抢走焦点。
            const active = document.activeElement;
            const focusWasFrozen = !!active && (
                (defs && defs.contains(active)) || (addDomain && addDomain.contains(active))
            );
            if (focusWasFrozen) {
                active.blur();
            }
            if (defs) { defs.setAttribute("inert", ""); }
            // 漏了 addDomain，“Add Tab Group” 仍可点，会立刻建组并落库
            if (addDomain) { addDomain.setAttribute("inert", ""); }
            if (focusWasFrozen) {
                const masterSwitch = document.getElementById("masterSwitch");
                if (masterSwitch) { masterSwitch.focus(); }
            }
        } else {
            // inert 不会自动失效，漏了这里规则区会永久不可编辑
            if (defs) { defs.removeAttribute("inert"); }
            if (addDomain) { addDomain.removeAttribute("inert"); }
        }

        const label = document.getElementById("masterLabel");
        if (label) {
            label.textContent = app.overridesPaused ? "全局已暂停" : "全局代理";
        }
        const sw = document.getElementById("masterSwitch");
        if (sw) {
            sw.setAttribute("aria-checked", app.overridesPaused ? "false" : "true");
            sw.classList.toggle("is-paused", app.overridesPaused);
        }

        updateStats();
    }

    function setupGlobalSyncConnection() {
        const started = Date.now();
        chrome.runtime.sendMessage({action: "syncGlobalMe"}, function(state) {
            // 广播时若后台恰好重启，回调可能是 undefined —— 拿不到就不动 UI，
            // 绝不能当成 paused:false，否则会闪一下“恢复”
            if (state && typeof state.paused === "boolean") {
                applyPausedUI(state.paused);
            }
            // 真长轮询不会空转；这条只在通道异常地“立即回调”时降频，防打满浏览器
            const elapsed = Date.now() - started;
            const wait = (elapsed < 100 && !state) ? 1000 : 0;
            setTimeout(setupGlobalSyncConnection, wait);
        });
    }

    /* 后台未实现全局开关协议时的降级。
       刻意不用原生 disabled：disabled 元素不派发 click，提示就永远触达不了，
       用户看到的是"灰且点了没反应"。改成 aria-disabled + class（CSS 里 pointer-events:none），
       由父级 .masterSwitchWrap 接住点击给出提示。 */
    function markGlobalUnsupported() {
        app.globalProbeOk = false;
        const sw = document.getElementById("masterSwitch");
        const wrap = document.querySelector(".masterSwitchWrap");
        if (sw) {
            sw.disabled = false;
            sw.setAttribute("aria-disabled", "true");
            sw.title = "后台未响应全局开关，请到 chrome://extensions 重载扩展";
            sw.classList.add("is-unsupported");
        }
        if (wrap) {
            wrap.classList.add("is-unsupported");
        }
        // 文案必须和"暂停"区分开：灰开关 +「全局代理」会被读成"代理被暂停了"，
        // 而实际是"协议不可用、开关根本用不了"，两件事视觉不能长一样
        const label = document.getElementById("masterLabel");
        if (label) {
            label.textContent = "开关不可用";
        }
    }

    /* 幂等解除降级：慢响应（扩展刚重载、background 还在初始化）时先降级后成功，
       必须能把 disabled / aria-disabled / title / class 全部清掉，
       否则开关会永久灰掉且点不动，用户只能整页重载。 */
    function markGlobalSupported() {
        app.globalProbeOk = true;
        const sw = document.getElementById("masterSwitch");
        const wrap = document.querySelector(".masterSwitchWrap");
        if (sw) {
            sw.disabled = false;
            sw.removeAttribute("aria-disabled");
            sw.removeAttribute("title");
            sw.classList.remove("is-unsupported");
        }
        if (wrap) {
            wrap.classList.remove("is-unsupported");
        }
        // 恢复文案（只写 DOM，不触发任何状态写入）。
        // 调用方 probeGlobalSwitch 紧接着会 applyPausedUI(state.paused) 覆盖成最终值；
        // 这一行是为了让 markGlobalSupported 单独被调用时也不留下"开关不可用"。
        const label = document.getElementById("masterLabel");
        if (label) {
            label.textContent = app.overridesPaused ? "全局已暂停" : "全局代理";
        }
    }

    /* 可安全重入的探测：先探到 {paused:boolean} 才挂长轮询。
       旧后台下不会留下永不回收的挂起消息；focus 时可以再次调用来自愈。 */
    function probeGlobalSwitch() {
        if (globalProbeTimer) {
            clearTimeout(globalProbeTimer);
        }
        globalProbeTimer = setTimeout(function() {
            globalProbeTimer = null;
            if (!app.globalProbeOk) {
                markGlobalUnsupported();
            }
        }, 1500);

        chrome.runtime.sendMessage({action: "getGlobalOverride"}, function(state) {
            if (globalProbeTimer) {
                clearTimeout(globalProbeTimer);
                globalProbeTimer = null;
            }
            if (!state || typeof state.paused !== "boolean") {
                markGlobalUnsupported();
                return;
            }
            // 先解锁再上状态，语义更清楚
            markGlobalSupported();
            applyPausedUI(state.paused);
            if (!globalSyncStarted) {
                globalSyncStarted = true;
                setupGlobalSyncConnection();
            }
        });
    }

    /* 覆盖层 top:var(--hdr) —— 顶栏高度变化（换行/窄宽）时回写，覆盖层自动让位 */
    function syncHdrHeight() {
        const topbar = document.querySelector(".topbar");
        if (!topbar) { return; }
        document.documentElement.style.setProperty("--hdr", topbar.offsetHeight + "px");
    }

    function setupHdrTracking() {
        syncHdrHeight();
        window.addEventListener("resize", syncHdrHeight);
        if (window.ResizeObserver) {
            new ResizeObserver(syncHdrHeight).observe(document.querySelector(".topbar"));
        }
    }

    /* ==================================================================
       环境筛选（纯视图过滤：只改 display，绝不碰开关、绝不落库）
       ================================================================== */

    function getEnvOfCard($card) {
        return $card.find(".domainEnvSelect").first().val() || "";
    }

    function envLabelOf(key) {
        if (key === "all") { return "全部"; }
        if (key === "") { return "未标注"; }
        return Object.prototype.hasOwnProperty.call(ENV_LABELS, key) ? ENV_LABELS[key] : key;
    }

    function getEnvCounts() {
        const counts = {};
        $("#domainDefs .domainContainer").each(function() {
            const env = getEnvOfCard($(this));
            counts[env] = (counts[env] || 0) + 1;
        });
        return counts;
    }

    function saveHiddenEnvs() {
        chrome.runtime.sendMessage({
            action: "setSetting",
            setting: "hiddenEnvs",
            value: JSON.stringify(app.hiddenEnvs || [])
        });
    }

    function loadHiddenEnvs(done) {
        chrome.runtime.sendMessage({action: "getSetting", setting: "hiddenEnvs"}, function(data) {
            let list = [];
            try {
                list = JSON.parse(data || "[]");     // 脏数据/旧格式一律当空
            } catch (e) {
                list = [];
            }
            if (!Array.isArray(list)) { list = []; }
            app.hiddenEnvs = list.filter(function(k) { return typeof k === "string"; });
            if (typeof done === "function") { done(); }
        });
    }

    /* 被隐藏但该恢复的环境：一旦 counts 里还有分组（从环境气泡选回来 / 导入 JSON），
       必须自动恢复显示，否则这些分组会从所有筛选项里消失 */
    function visibleHiddenList(counts) {
        const before = app.hiddenEnvs || [];
        const kept = before.filter(function(k) { return !(counts[k] > 0); });
        if (kept.length !== before.length) {
            app.hiddenEnvs = kept;
            saveHiddenEnvs();          // 剪枝也要落库，否则计数回到 0 时会莫名其妙又藏起来
        }
        return kept;
    }

    function ensureStatEl() {
        if (statEl && document.body.contains(statEl)) {
            return;
        }
        const title = document.getElementById("title");
        if (!title) { return; }
        statEl = title.querySelector(".topbar__meta");
        if (!statEl) {
            statEl = document.createElement("p");
            statEl.className = "topbar__meta";
            title.appendChild(statEl);
        }
    }

    function ensureEmptyEl() {
        const defs = document.getElementById("domainDefs");
        if (!defs) { return; }
        if (emptyEl && document.body.contains(emptyEl)) {
            return;
        }
        emptyEl = document.createElement("div");
        emptyEl.className = "filter-empty";
        const text = document.createElement("p");
        text.className = "filter-empty__text";
        text.textContent = "该筛选条件下没有分组。筛选只影响显示，规则仍按各分组自身的开关生效。";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn";
        btn.textContent = "查看全部分组";
        btn.addEventListener("click", function() {
            app.envFilter = "all";
            renderChips();
            applyFilter();
            updateStats();
        });
        emptyEl.appendChild(text);
        emptyEl.appendChild(btn);
        defs.appendChild(emptyEl);
    }

    function renderChips() {
        const box = document.getElementById("envChips");
        if (!box) { return; }

        const counts = getEnvCounts();
        let total = 0;
        Object.keys(counts).forEach(function(k) { total += counts[k]; });
        const hidden = visibleHiddenList(counts);

        const keys = ["all"].concat(ENV_ORDER);
        if (counts.custom) {
            keys.push("custom");
        }
        keys.push("");

        let html = "";
        keys.forEach(function(key) {
            const isAll = key === "all";
            if (!isAll && hidden.indexOf(key) > -1) { return; }

            const n = isAll ? total : (counts[key] || 0);
            const label = envLabelOf(key);
            const active = app.envFilter === key;
            const cls = "chip" + (active ? " is-active" : "") + (n === 0 ? " is-zero" : "") +
                (isAll ? "" : " chip--closable");

            const button = '<button type="button" class="' + cls + '" data-env="' + key + '"' +
                ' aria-pressed="' + active + '">' +
                (isAll ? "" : '<span class="chip__dot"></span>') +
                '<span class="chip__label">' + label + '</span>' +
                '<span class="chip__n">' + n + '</span>' +
                '</button>';

            if (isAll) {
                html += button;                 // 「全部」不可隐藏
                return;
            }
            // 删除按钮不能嵌在 button 里（非法 HTML，浏览器会把外层 button 截断），
            // 所以用 .chip-group 包裹，× 绝对定位在 chip 右内边距上
            html += '<span class="chip-group">' + button +
                '<button type="button" class="chip__del" data-del-env="' + key + '"' +
                ' aria-label="隐藏「' + label + '」环境">\u00d7</button></span>';
        });

        if (hidden.length) {
            html += '<button type="button" class="chip chip--manage" data-act="env-manage">' +
                '已隐藏 ' + hidden.length + '</button>';
        }
        box.innerHTML = html;
    }

    /* ==================================================================
       已隐藏环境气泡（单例，按需定位；与 #envPop 同一套边界收敛）
       ================================================================== */

    function ensureManagePop() {
        let pop = document.querySelector(".env-manage-pop");
        if (!pop) {
            pop = document.createElement("div");
            pop.className = "env-manage-pop";
            pop.setAttribute("role", "dialog");
            pop.setAttribute("aria-label", "已隐藏的环境");
            document.body.appendChild(pop);
        }
        return pop;
    }

    function renderManagePop() {
        const pop = ensureManagePop();
        const hidden = app.hiddenEnvs || [];

        let html = '<div class="env-manage-pop__title">已隐藏的环境</div><div class="env-manage-pop__list">';
        hidden.forEach(function(key) {
            html += '<div class="env-manage-pop__row">' +
                '<span class="env-manage-pop__name">' + envLabelOf(key) + '</span>' +
                '<button type="button" class="btn env-manage-pop__restore" data-restore-env="' + key + '">恢复</button>' +
                '</div>';
        });
        html += '</div><div class="env-manage-pop__foot">' +
            '<button type="button" class="btn" data-restore-all="1">全部恢复</button></div>';
        pop.innerHTML = html;
        return pop;
    }

    function positionManagePop(pop, anchor) {
        const rect = anchor.getBoundingClientRect();
        pop.style.top = (rect.bottom + 6) + "px";
        pop.style.left = rect.left + "px";
        const popRect = pop.getBoundingClientRect();
        if (popRect.right > window.innerWidth - 8) {
            pop.style.left = Math.max(8, window.innerWidth - 8 - popRect.width) + "px";
        }
        if (popRect.bottom > window.innerHeight - 8) {
            pop.style.top = Math.max(8, rect.top - popRect.height - 6) + "px";
        }
    }

    function openManagePop(anchor) {
        const pop = renderManagePop();
        pop.classList.add("is-open");
        positionManagePop(pop, anchor);
        app.manageAnchor = anchor;
    }

    function closeManagePop() {
        const pop = document.querySelector(".env-manage-pop");
        if (pop) { pop.classList.remove("is-open"); }
        app.manageAnchor = null;
    }

    function refreshChipsAndFilter() {
        renderChips();
        applyFilter();
        updateStats();
    }

    function applyFilter() {
        let filter = app.envFilter || "all";
        // 当前筛选的环境若被隐藏，自动回「全部」，否则会停在"没有任何 chip 高亮、也筛不出东西"的状态
        if (filter !== "all" && (app.hiddenEnvs || []).indexOf(filter) > -1) {
            filter = "all";
            app.envFilter = "all";
        }
        let visible = 0;

        $("#domainDefs .domainContainer").each(function() {
            const show = filter === "all" || getEnvOfCard($(this)) === filter;
            // display:none 而不是半透明 —— 半透明会让人怀疑它是不是还在生效
            $(this).toggleClass("is-hidden", !show).css("display", show ? "" : "none");
            if (show) { visible++; }
        });

        const total = $("#domainDefs .domainContainer").length;
        if (emptyEl) {
            emptyEl.classList.toggle("is-visible", visible === 0 && total > 0);
        }
        return visible;
    }

    function updateStats() {
        if (!statEl) { return; }
        const $all = $("#domainDefs .domainContainer");
        const total = $all.length;
        const visible = $all.filter(function() {
            return this.style.display !== "none";
        }).length;
        // 生效规则 = 未停用分组下、未停用的规则
        const activeRules = $all.filter(function() {
            return !$(this).hasClass("disabled");
        }).find(".ruleContainer").filter(function() {
            return !$(this).hasClass("disabled");
        }).length;

        // 两段拼接：范围（分组数 / 筛选中 n/N）+ 状态（生效数 / 全部暂停）。
        // 暂停时也要保留“筛选中”信息，否则暂停+筛选下就看不到过滤结果了。
        const scope = (app.envFilter === "all")
            ? (total + " 个分组")
            : ("筛选中 " + visible + " / " + total + " 个分组");
        const status = app.overridesPaused ? "全部暂停" : (activeRules + " 条规则生效");
        statEl.textContent = scope + " · " + status;
    }

    function refreshAll() {
        ensureStatEl();
        ensureEmptyEl();
        renderChips();
        applyFilter();
        updateStats();
    }

    /* 环境变更 / 增删分组后同步 chips 与统计（tabGroup.js 只改 DOM，不发通知） */
    function watchDomains() {
        const target = document.getElementById("domainDefs");
        if (!target || !window.MutationObserver) { return; }
        const observer = new MutationObserver(function() {
            if (observerTimer) { clearTimeout(observerTimer); }
            observerTimer = setTimeout(function() {
                observerTimer = null;
                refreshAll();
            }, 40);
        });
        observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-env"]
        });
    }

    /* ==================================================================
       Options 弹层定位：改成按按钮 rect 动态算，替换 S5a 的 right:0 硬编码
       ================================================================== */

    function positionOptionsPop() {
        const pop = ui.optionsPopOver[0];
        const btn = document.getElementById("optionsBtn");
        const container = document.getElementById("helpAndOptions");
        if (!pop || !btn || !container || pop.style.display === "none") { return; }

        const btnRect = btn.getBoundingClientRect();
        const contRect = container.getBoundingClientRect();
        const width = pop.offsetWidth;

        let left = btnRect.right - contRect.left - width;
        const minLeft = 8 - contRect.left;
        const maxLeft = window.innerWidth - 8 - contRect.left - width;
        left = Math.max(minLeft, Math.min(left, maxLeft));

        pop.style.left = left + "px";
        pop.style.right = "auto";
        pop.style.top = (btnRect.bottom - contRect.top + 8) + "px";
    }

    function init() {
        app.mainSuggest.init();
        app.requestHeadersSuggest.init();
        app.responseHeadersSuggest.init();
        app.requestHeadersSuggest.fillOptions(app.headersLists.requestHeaders);
        app.responseHeadersSuggest.fillOptions(app.headersLists.responseHeaders);

        setupSynchronizeConnection();

        renderData();

        refreshAll();
        watchDomains();
        setupHdrTracking();

        // 读回被隐藏的环境；拿到后重绘一次（首次渲染时还没读到，先按全显渲染）
        loadHiddenEnvs(refreshChipsAndFilter);

        /* ---- 全局总开关 ----
           click 只在这里绑一次（探测函数可重入，绑在里面会重复触发） */
        probeGlobalSwitch();

        ui.masterSwitch.on("click", function() {
            if (!app.globalProbeOk) {
                return;                             // 降级态由 wrap 上的提示接管
            }
            const paused = !app.overridesPaused;
            applyPausedUI(paused);                  // 乐观更新
            chrome.runtime.sendMessage({action: "setGlobalOverride", paused: paused}, function(res) {
                if (res && typeof res.paused === "boolean" && res.paused !== paused) {
                    applyPausedUI(res.paused);      // 以服务端为准纠正
                }
            });
        });

        // 降级时按钮是 pointer-events:none，点击落到父级，在这里给出解释
        const masterWrap = document.querySelector(".masterSwitchWrap");
        if (masterWrap) {
            masterWrap.addEventListener("click", function() {
                if (!app.globalProbeOk) {
                    util.showToast("全局开关的后台通道未就绪，请重载扩展后再试");
                }
            });
        }

        // 页面休眠 / 长轮询漏事件时兜底；降级状态下再探一次（后台可能只是还在加载）
        window.addEventListener("focus", function() {
            if (!app.globalProbeOk) {
                probeGlobalSwitch();
                return;
            }
            chrome.runtime.sendMessage({action: "getGlobalOverride"}, function(state) {
                if (state && typeof state.paused === "boolean") {
                    applyPausedUI(state.paused);
                }
            });
        });

        /* ---- 环境筛选（委托，chips 会被重建） ---- */
        $(document).on("click", "#envChips .chip", function() {
            if (this.getAttribute("data-act") === "env-manage") {
                const pop = document.querySelector(".env-manage-pop.is-open");
                if (pop && app.manageAnchor === this) {
                    closeManagePop();
                } else {
                    openManagePop(this);
                }
                return;
            }
            app.envFilter = this.getAttribute("data-env");
            refreshChipsAndFilter();
        });

        /* 删除 chip：只是视图层的可见性，绝不碰任何分组数据 */
        $(document).on("click", "#envChips .chip__del", function(e) {
            e.preventDefault();
            e.stopPropagation();

            const key = this.getAttribute("data-del-env");
            const label = envLabelOf(key);
            const n = getEnvCounts()[key] || 0;

            if (n > 0) {
                util.showToast("「" + label + "」还有 " + n + " 个分组，先把它们改成其他环境再隐藏");
                return;
            }
            if ((app.hiddenEnvs || []).indexOf(key) === -1) {
                app.hiddenEnvs.push(key);
            }
            // 必须先重置 filter 再渲染：refreshChipsAndFilter 里 renderChips 在 applyFilter 之前，
            // 若等到 applyFilter 才回退，"全部" chip 会少一次高亮（要等下次重绘才对）
            if (app.envFilter === key) {
                app.envFilter = "all";
            }
            saveHiddenEnvs();
            closeManagePop();
            refreshChipsAndFilter();
            util.showToast("已隐藏「" + label + "」环境，可在筛选行末尾恢复");
        });

        $(document).on("click", ".env-manage-pop__restore", function() {
            const key = this.getAttribute("data-restore-env");
            app.hiddenEnvs = (app.hiddenEnvs || []).filter(function(k) { return k !== key; });
            saveHiddenEnvs();
            refreshChipsAndFilter();

            const anchor = document.querySelector("#envChips .chip--manage");
            if (anchor) {
                openManagePop(anchor);      // chip 行重建了，用新的「已隐藏 n」当锚点
            } else {
                closeManagePop();
            }
        });

        $(document).on("click", "[data-restore-all]", function() {
            app.hiddenEnvs = [];
            saveHiddenEnvs();
            closeManagePop();
            refreshChipsAndFilter();
            util.showToast("已恢复全部隐藏的环境");
        });

        $(document).on("click", function(e) {
            if (!$(e.target).closest(".env-manage-pop").length &&
                !$(e.target).closest(".chip--manage").length) {
                closeManagePop();
            }
        });

        $(window).on("keydown", function(e) {
            if (e.key === "Escape") { closeManagePop(); }
        });

        $(window).on("resize", function() {
            closeManagePop();               // 定位会漂移，直接关掉最省事
        });

        /* ---- Options 弹层定位（options.js 的 toggle 已先执行） ---- */
        $(window).on("click", function(e) {
            if (e.target.id === "optionsBtn") {
                positionOptionsPop();
            }
        });

        ui.addDomainBtn.on("click", function() {
            const newDomain = app.createDomainMarkup();
            newDomain.find(".domainMatchInput").val("*");
            ui.domainDefs.append(newDomain);
            chrome.runtime.sendMessage({action: "saveDomain", data: app.getDomainData(newDomain)});
            app.skipNextSync = true;
            refreshAll();
        });

        ui.helpBtn.on("click", function() {
            ui.helpOverlay.toggle();
        });

        ui.helpCloseBtn.on("click", function() {
            ui.helpOverlay.hide();
        });

        if (!chrome.devtools) {
            ui.showSuggestions.hide();
            ui.showSuggestionsText.hide();
            chrome.runtime.sendMessage({
                action: "getSetting",
                setting: "tabPageNotice"
            }, function(data) {

                if (data !== "true") {
                    ui.tabPageNotice.find("a").on("click", function(e) {
                        e.preventDefault();
                        chrome.runtime.sendMessage({
                            action: "setSetting",
                            setting: "tabPageNotice",
                            value: "true"
                        });
                        ui.tabPageNotice.fadeOut();
                    });
                    ui.tabPageNotice.fadeIn();
                    setTimeout(function() {
                        ui.tabPageNotice.fadeOut();
                    }, 6000);
                }
            });
        }

        if (navigator.userAgent.indexOf("Firefox") > -1 && !!chrome.devtools) {
            // Firefox is really broken with the "/" and "'" keys. They just dont work.
            // So try to fix them here.. wow.. just wow. I can't believe I'm fixing the ability to type.
            const brokenKeys = { "/": 1, "?": 1, "'": 1, '"': 1 };
            window.addEventListener("keydown", e => {
                const brokenKey = brokenKeys[e.key];
                const activeEl = document.activeElement;
                if (brokenKey && (activeEl.nodeName === "INPUT" || activeEl.nodeName === "TEXTAREA") &&
                    activeEl.className !== "ace_text-input") {

                    e.preventDefault();
                    const start = activeEl.selectionStart;
                    const end = activeEl.selectionEnd;
                    activeEl.value = activeEl.value.substring(0, start) + e.key +
                        activeEl.value.substring(end, activeEl.value.length);
                    activeEl.selectionStart = start + 1;
                    activeEl.selectionEnd = start + 1;
                }
            });
        }
    }

    init();

})();

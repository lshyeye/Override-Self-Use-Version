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

    /* 全局总开关是内存态；环境筛选的"当前选中项"持久化到 setting envFilterSelected，
       重开管理页时自动定位回上次选中的环境 */
    app.overridesPaused = false;
    app.envFilter = "all";
    /* selected 是否读回。applyFilter 的自动回退要等它读完再落库，
       否则启动竞态会用初始值 all 覆盖用户上次的选择 */
    app.envFilterSelectedLoaded = false;
    /* 筛选项列表（持久化在 setting envFilterList）：ordered key 数组。
       null 表示还没从 storage 读到，交给 ensureEnvFilterList 决定默认值 */
    app.envFilterList = null;
    app.domainsLoaded = false;
    /* storage 是否已读过。两个闸门都必须为 true 才允许把"默认列表"写回库，
       否则启动时若 getDomains 先返回，会用默认值覆盖用户已保存的列表 */
    app.envFilterLoaded = false;
    /* 分组显示顺序（setting domainOrder）；null = 还没读到 */
    app.domainOrder = null;
    app.domainOrderLoaded = false;
    app.domainOrderLoading = false;
    let groupMv = null;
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

    /* 分组顺序：getDomains 返回的是 IDB 的 id 字典序，视觉顺序必须显式持久化 */
    function loadDomainOrder(done) {
        chrome.runtime.sendMessage({action: "getSetting", setting: "domainOrder"}, function(data) {
            let list = null;
            try {
                const parsed = JSON.parse(data || "null");
                if (Array.isArray(parsed)) {
                    list = parsed.filter(function(k) { return typeof k === "string"; });
                }
            } catch (e) {
                list = null;
            }
            app.domainOrder = list;          // null = 从没存过，按服务端顺序渲染
            if (typeof done === "function") { done(); }
        });
    }

    function saveDomainOrder(ids) {
        app.domainOrder = ids.slice();
        chrome.runtime.sendMessage({
            action: "setSetting",
            setting: "domainOrder",
            value: JSON.stringify(app.domainOrder)
        });
    }

    /* 不在顺序表里的 id（新建 / 导入）一律追加到末尾 */
    function sortDomainsByOrder(domains) {
        const order = app.domainOrder || [];
        const idx = {};
        order.forEach(function(id, i) { idx[id] = i; });
        return domains.slice().sort(function(a, b) {
            const ia = idx[a.id];
            const ib = idx[b.id];
            if (ia === undefined && ib === undefined) { return 0; }
            if (ia === undefined) { return 1; }
            if (ib === undefined) { return -1; }
            return ia - ib;
        });
    }

    function persistDomainOrderFromDom() {
        const ids = [];
        $(ui.domainDefs[0]).children(".domainContainer").each(function() {
            if (this.id) { ids.push(this.id); }
        });
        saveDomainOrder(ids);
        app.skipNextSync = true;             // 别让服务端同步把顺序刷回去
    }

    app.dropDomainFromOrder = function(id) {
        if (!Array.isArray(app.domainOrder)) { return; }
        saveDomainOrder(app.domainOrder.filter(function(x) { return x !== id; }));
    };

    /* 分组拖拽：复用 moveableRules，但用 class 高亮（background 模式会把卡片刷成透明） */
    function setupGroupDrag() {
        if (groupMv) { return; }
        groupMv = app.moveableRules(ui.domainDefs[0], ".domainDragHandle", {
            highlight: "class",
            dragClass: "is-dragging",
            // 分组卡片高度随规则条数变化，必须按指针相对父容器精确定位 + 动态占位高度
            precise: true
        });
        groupMv.onMove(persistDomainOrderFromDom);
    }

    function bindGroupDragHandles() {
        setupGroupDrag();
        ui.domainDefs.find(".domainDragHandle").each(function() {
            if (this.dataset.dragBound) { return; }
            groupMv.assignHandleListener(this);
            this.dataset.dragBound = "1";
        });
    }

    function renderData() {
        // 顺序还没读回来就先读，否则会先按 id 序渲染、再跳一下
        if (!app.domainOrderLoaded) {
            if (!app.domainOrderLoading) {
                app.domainOrderLoading = true;
                loadDomainOrder(function() {
                    app.domainOrderLoading = false;
                    app.domainOrderLoaded = true;
                    renderData();
                });
            }
            return;
        }

        app.files = {};
        ui.domainDefs.children().remove();
        chrome.runtime.sendMessage({action: "getDomains"}, function(domains) {
            if (domains.length) {
                sortDomainsByOrder(domains).forEach(function(domain) {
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
            // 分组已渲染，此后才能按真实计数生成"默认筛选项"（是否追加 custom）
            app.domainsLoaded = true;
            refreshAll();
            bindGroupDragHandles();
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

    /* 一个分组归到哪个筛选项。必须与 tabGroup.getEnvData（徽章展示）保持同一套归类：
       - env 空 + 有 label（手改 JSON / 降级数据）→ "custom:<label>"，徽章也显示该 label，
         不能再归到未标注，否则出现"徽章写开发、却在未标注筛选里"的错位
       - env 空 + 无 label → "" 未标注
       - custom + 有 label → "custom:灰度"；custom 无 label → "custom"；其余 → 预设 key */
    function keyOfGroup(env, envLabel) {
        if (!env) { return envLabel ? "custom:" + envLabel : ""; }
        if (env === "custom") {
            return envLabel ? "custom:" + envLabel : "custom";
        }
        return env;
    }

    function keyOfCard($card) {
        const env = $card.find(".domainEnvSelect").first().val() || "";
        const label = ($card.find(".domainEnvLabelInput").first().val() || "").trim();
        return keyOfGroup(env, label);
    }

    /* keyOfGroup 的反向映射：某个筛选 key 下新建的分组该存成什么 env/envLabel。
       与 keyOfGroup 必须互为逆运算，否则新分组会落到别的 chip 底下 */
    function envDataForFilterKey(key) {
        if (key === "custom") { return {env: "custom", envLabel: ""}; }
        if (key.indexOf("custom:") === 0) { return {env: "custom", envLabel: key.slice(7)}; }
        // 预设 key（dev/test/...）与 "" 未标注都直接落 env
        return {env: key, envLabel: ""};
    }

    /* 当前筛选下最后一个可见的分组卡片；没有可见分组时返回 null。
       用 is-hidden 而不是内联 display：applyFilter 是 class + display 一起写的，
       读 class 不受浏览器对 style.display 归一化的影响 */
    function lastVisibleDomainCard() {
        let anchor = null;
        $("#domainDefs .domainContainer").each(function() {
            if (!$(this).hasClass("is-hidden")) { anchor = this; }
        });
        return anchor;
    }

    function keyLabel(key) {
        if (key === "all") { return "全部"; }
        if (key === "") { return "未标注"; }
        if (key.indexOf("custom:") === 0) { return key.slice(7) || "自定义"; }
        if (key === "custom") { return "自定义"; }
        return Object.prototype.hasOwnProperty.call(ENV_LABELS, key) ? ENV_LABELS[key] : key;
    }

    function getEnvCounts() {
        const counts = {};
        $("#domainDefs .domainContainer").each(function() {
            const key = keyOfCard($(this));
            counts[key] = (counts[key] || 0) + 1;
        });
        return counts;
    }

    function saveEnvFilterList() {
        chrome.runtime.sendMessage({
            action: "setSetting",
            setting: "envFilterList",
            value: JSON.stringify(app.envFilterList || [])
        });
    }

    /* 记住上次选中的筛选项（"all" 或某个 key）。
       写入用 JSON.stringify 包一层：原始 key 可能是空串（未标注），直接存空串会被后台当"无值"。
       注意不能用 app.envFilter || "all" —— 空串是合法 key（未标注），却会被 || 当成 falsy 存成 "all"。 */
    function saveEnvFilterSelected() {
        chrome.runtime.sendMessage({
            action: "setSetting",
            setting: "envFilterSelected",
            value: JSON.stringify(typeof app.envFilter === "string" ? app.envFilter : "all")
        });
    }

    /* 启动时读回选中项。必须在列表读回之后调用（init 里串行），
       否则校验"选中项是否仍在列表里"会误判。读到非法值回退 all。 */
    function loadEnvFilterSelected(done) {
        chrome.runtime.sendMessage({action: "getSetting", setting: "envFilterSelected"}, function(data) {
            let key = "all";
            try {
                const parsed = JSON.parse(data || "null");
                if (typeof parsed === "string") { key = parsed; }
            } catch (e) { key = "all"; }
            // 选中的项若已不在筛选栏（被删除 / 旧数据），回退全部，避免空高亮
            if (key !== "all" && ensureEnvFilterList().indexOf(key) === -1) {
                key = "all";
            }
            app.envFilter = key;
            app.envFilterSelectedLoaded = true;
            if (typeof done === "function") { done(); }
        });
    }

    function loadEnvFilterList(done) {
        chrome.runtime.sendMessage({action: "getSetting", setting: "envFilterList"}, function(data) {
            let list = null;
            try {
                const parsed = JSON.parse(data || "null");
                if (Array.isArray(parsed)) {
                    list = parsed.filter(function(k) { return typeof k === "string"; });
                }
            } catch (e) {
                list = null;                      // 脏数据/旧格式 → 走默认值
            }
            app.envFilterList = list;             // null = 尚未初始化，交给 ensureEnvFilterList
            app.envFilterLoaded = true;
            if (typeof done === "function") { done(); }
        });
    }

    /* 默认筛选项：6 个预设 + 未标注，若存在"自定义但无 label"的分组再追加 custom */
    function defaultEnvFilterList() {
        const list = ENV_ORDER.concat([""]);
        const counts = getEnvCounts();
        if (counts.custom > 0) {
            list.push("custom");
        }
        return list;
    }

    /* 列表可能是 null（setting 还没读到）：
       两个闸门都开了才把默认值固化，避免"数据先到、设置后到"时覆盖用户配置 */
    function ensureEnvFilterList() {
        if (Array.isArray(app.envFilterList)) {
            return app.envFilterList;
        }
        const list = defaultEnvFilterList();
        if (app.envFilterLoaded && app.domainsLoaded) {
            app.envFilterList = list;
            saveEnvFilterList();
        }
        return list;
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
            saveEnvFilterSelected();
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
        const list = ensureEnvFilterList();

        function chipMarkup(key, label, n, closable) {
            const active = app.envFilter === key;
            const cls = "chip" + (active ? " is-active" : "") + (n === 0 ? " is-zero" : "") +
                (closable ? " chip--closable" : "");
            // 自定义环境用标签哈希色（与卡片徽章、左色条同一套颜色）
            const color = util.envColor(key);
            const styleAttr = color ? ' style="--env-custom:' + color.dot + '"' : "";
            const button = '<button type="button" class="' + cls + '" data-env="' + key + '"' +
                styleAttr + ' aria-pressed="' + active + '">' +
                (closable ? '<span class="chip__dot"></span>' : "") +
                '<span class="chip__label">' + label + '</span>' +
                '<span class="chip__n">' + n + '</span>' +
                '</button>';

            if (!closable) { return button; }       // 「全部」固定不可删
            // 删除按钮不能嵌在 button 里（非法 HTML，会截断外层 button），
            // 所以用 .chip-group 包裹，× 绝对定位在 chip 右内边距上
            return '<span class="chip-group">' + button +
                '<button type="button" class="chip__del" data-del-env="' + key + '"' +
                ' aria-label="删除「' + label + '」筛选项">\u00d7</button></span>';
        }

        let html = chipMarkup("all", "全部", total, false);
        list.forEach(function(key) {
            html += chipMarkup(key, keyLabel(key), counts[key] || 0, true);
        });
        html += '<button type="button" class="chip chip--add" data-act="env-add"' +
            ' title="新增环境筛选项" aria-label="新增环境筛选项">\uff0b \u73af\u5883</button>';
        box.innerHTML = html;
    }

    /* ==================================================================
       添加筛选项气泡（单例，按需定位；与 #envPop 同一套边界收敛）
       ================================================================== */

    function ensureAddPop() {
        let pop = document.querySelector(".env-add-pop");
        if (!pop) {
            pop = document.createElement("div");
            pop.className = "env-add-pop";
            pop.setAttribute("role", "dialog");
            pop.setAttribute("aria-label", "添加环境筛选项");
            document.body.appendChild(pop);
        }
        return pop;
    }

    /* 可添加的 key：所有"有分组或属预设"的环境，减去已在列表里的 */
    function availableEnvKeys() {
        const counts = getEnvCounts();
        const list = ensureEnvFilterList();
        const candidates = ENV_ORDER.concat([""]);

        if (counts.custom > 0) {
            candidates.push("custom");
        }
        Object.keys(counts).forEach(function(k) {
            if (k.indexOf("custom:") === 0 && candidates.indexOf(k) === -1) {
                candidates.push(k);
            }
        });

        return candidates.filter(function(k) { return list.indexOf(k) === -1; });
    }

    function renderAddPop() {
        const pop = ensureAddPop();
        const counts = getEnvCounts();
        const available = availableEnvKeys();

        // 新建区放最前：用户反馈"找不到新建入口"，藏在列表底部等于没有
        let html = '<div class="env-add-pop__title">新建自定义环境</div>' +
            '<div class="env-add-pop__new">' +
            '<input type="input" class="env-add-pop__input" placeholder="如：灰度" aria-label="新建环境名称">' +
            '<button type="button" class="btn env-add-pop__ok" data-add-custom="1">添加</button>' +
            '</div>' +
            '<div class="env-add-pop__sep"></div>' +
            '<div class="env-add-pop__title">可添加的环境</div>';

        if (available.length) {
            available.forEach(function(key) {
                const color = util.envColor(key);
                html += '<button type="button" class="env-add-pop__row" data-add-env="' + key + '">' +
                    '<span class="env-add-pop__name">' +
                    (color ? '<span class="env-add-pop__dot" style="background:' + color.dot + '"></span>' : "") +
                    keyLabel(key) + '</span>' +
                    '<span class="env-add-pop__count">' + (counts[key] || 0) + '</span></button>';
            });
        } else {
            html += '<div class="env-add-pop__empty">全部环境已在筛选栏中</div>';
        }

        pop.innerHTML = html;
        return pop;
    }

    function positionAddPop(pop, anchor) {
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

    function openAddPop(anchor) {
        const pop = renderAddPop();
        pop.classList.add("is-open");
        positionAddPop(pop, anchor);
        app.addPopAnchor = anchor;

        // 点开即可直接打字：聚焦新建输入框
        const input = pop.querySelector(".env-add-pop__input");
        if (input) {
            try {
                input.focus({preventScroll: true});
            } catch (e) {
                input.focus();
            }
            // 极端情况下（元素刚由 visibility:hidden 转为可见）首帧聚焦会失败，补一次
            if (document.activeElement !== input && window.requestAnimationFrame) {
                window.requestAnimationFrame(function() {
                    try {
                        input.focus({preventScroll: true});
                    } catch (e) {
                        input.focus();
                    }
                });
            }
        }
    }

    function closeAddPop() {
        const pop = document.querySelector(".env-add-pop");
        if (pop) { pop.classList.remove("is-open"); }
        app.addPopAnchor = null;
        const input = document.querySelector(".env-add-pop__input");
        if (input) { input.value = ""; }
    }

    /* 新增自定义环境：空值忽略、重复提示、成功后追加到末尾 */
    function addCustomEnv(rawValue) {
        const label = (rawValue || "").trim();
        if (!label) { return; }
        const key = "custom:" + label;
        const list = ensureEnvFilterList();
        if (list.indexOf(key) > -1) {
            util.showToast("该环境已存在");
            return;
        }
        app.envFilterList = list.concat([key]);
        saveEnvFilterList();
        closeAddPop();
        refreshChipsAndFilter();
        util.showToast("已添加「" + label + "」筛选项");
    }

    /* 分组气泡里新建/使用的自定义环境 → 静默同步进顶部筛选栏。
       与 addCustomEnv 的区别：这是被动同步路径，调用方（tabGroup.js）不希望重复 toast 或关弹层。
       幂等：已存在则直接返回，避免重复 chip。 */
    app.syncCustomEnvToFilter = function(label) {
        label = (label || "").trim();
        if (!label) { return; }
        const key = "custom:" + label;
        const list = ensureEnvFilterList();
        if (list.indexOf(key) > -1) { return; }
        app.envFilterList = list.concat([key]);
        saveEnvFilterList();
        refreshChipsAndFilter();
    };

    function refreshChipsAndFilter() {
        renderChips();
        applyFilter();
        updateStats();
    }

    /* ==================================================================
       环境筛选 chip 横向拖拽排序
       chips 是 flex nowrap + 横向滚动，不能复用 moveableRules 的纵向网格算法。
       只在 .chip-group（可删筛选项）之间重排；「全部」与「＋环境」固定不参与。
       拖动中临时禁用 click（抑制误切筛选），松手后按 DOM 顺序回写列表并持久化。
       ================================================================== */
    let chipDrag = null;              // { el, startX, started } —— null 表示没在拖
    let suppressChipClick = false;    // 拖拽松手后抑制一次 click（避免误切筛选）

    function chipGroups() {
        return Array.prototype.slice.call(
            document.querySelectorAll("#envChips .chip-group")
        );
    }

    function setupChipDrag() {
        const box = document.getElementById("envChips");
        if (!box) { return; }

        // 用事件委托：renderChips 会重建 chip，委托绑在容器上不受影响
        $(box).on("mousedown", ".chip-group", function(e) {
            if (e.button !== 0) { return; }
            // 点删除按钮不触发拖拽
            if ($(e.target).closest(".chip__del").length) { return; }
            chipDrag = { el: this, startX: e.pageX, started: false };
        });

        document.addEventListener("mousemove", function(e) {
            if (!chipDrag) { return; }
            const dx = e.pageX - chipDrag.startX;
            // 3px 阈值：小于它当点击（交给 click 切筛选），大于才进入拖拽
            if (!chipDrag.started) {
                if (Math.abs(dx) < 3) { return; }
                chipDrag.started = true;
                chipDrag.el.classList.add("is-dragging");
                document.body.classList.add("chip-dragging");
                e.preventDefault();
            }
            e.preventDefault();

            // 依鼠标 X 找插入锚点：落在某 chip 左半→插它前面，右半→插它后面；
            // 越过所有 chip 右边界→排到末尾（"＋环境"按钮之前）。
            const x = e.clientX;
            const groups = chipGroups().filter(function(g) { return g !== chipDrag.el; });
            const addBtn = box.querySelector(".chip--add");
            let ref = null;
            for (let i = 0; i < groups.length; i++) {
                const r = groups[i].getBoundingClientRect();
                const mid = (r.left + r.right) / 2;
                if (x < mid) { ref = groups[i]; break; }
            }
            if (ref) {
                if (ref !== chipDrag.el.nextElementSibling) {
                    box.insertBefore(chipDrag.el, ref);
                }
            } else if (groups.length) {
                // 末尾：插到最后一个 chip 之后、"＋环境"之前
                const last = groups[groups.length - 1];
                const anchor = last.nextElementSibling && last.nextElementSibling !== chipDrag.el
                    ? last.nextElementSibling : addBtn;
                if (anchor && chipDrag.el !== anchor.previousElementSibling) {
                    box.insertBefore(chipDrag.el, anchor);
                }
            }
        });

        document.addEventListener("mouseup", function() {
            if (!chipDrag) { return; }
            const wasDragging = chipDrag.started;
            const el = chipDrag.el;
            if (wasDragging) {
                el.classList.remove("is-dragging");
                document.body.classList.remove("chip-dragging");
                // 抑制拖拽松手时浏览器补发的 click（否则会误切换筛选）
                suppressChipClick = true;
                setTimeout(function() { suppressChipClick = false; }, 0);
                // 按 DOM 顺序回写列表并持久化
                app.envFilterList = chipGroups().map(function(g) {
                    return g.querySelector(".chip").getAttribute("data-env");
                });
                saveEnvFilterList();
            }
            chipDrag = null;
        });
    }

    function applyFilter() {
        // 空串是合法 key（未标注），不能用 || 兜底，否则点"未标注"会变成"全部"
        let filter = (typeof app.envFilter === "string") ? app.envFilter : "all";
        // 当前筛选的项若已被删除，自动回「全部」，否则会停在"没有 chip 高亮、也筛不出东西"的状态
        if (filter !== "all" && ensureEnvFilterList().indexOf(filter) === -1) {
            filter = "all";
            app.envFilter = "all";
            // 只有选中项已读回、确认是用户真实选择被删才落库；
            // 启动竞态阶段（selected 未读回）别用初始值 all 覆盖已保存的选择
            if (app.envFilterSelectedLoaded) { saveEnvFilterSelected(); }
        }
        let visible = 0;

        $("#domainDefs .domainContainer").each(function() {
            const show = filter === "all" || keyOfCard($(this)) === filter;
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

        // 读回筛选项列表，再串行读回上次选中的筛选项，最后重绘。
        // 串行是必须的：校验"选中项是否仍在列表里"依赖列表已就绪。
        // 首次渲染可能早于读回，先按默认(all)渲染，读回后再定位。
        loadEnvFilterList(function() {
            loadEnvFilterSelected(refreshChipsAndFilter);
        });

        // 筛选 chip 横向拖拽排序（容器静态，委托随时可绑）
        setupChipDrag();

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
            if (suppressChipClick) { return; }   // 拖拽松手补发的 click，不切筛选
            if (this.getAttribute("data-act") === "env-add") {
                const pop = document.querySelector(".env-add-pop.is-open");
                if (pop && app.addPopAnchor === this) {
                    closeAddPop();
                } else {
                    openAddPop(this);
                }
                return;
            }
            app.envFilter = this.getAttribute("data-env");
            saveEnvFilterSelected();             // 记住选中项，重开自动定位
            refreshChipsAndFilter();
        });

        /* 删除筛选项：只改列表与视图，绝不碰任何分组数据 */
        $(document).on("click", "#envChips .chip__del", function(e) {
            e.preventDefault();
            e.stopPropagation();

            const key = this.getAttribute("data-del-env");
            const label = keyLabel(key);
            const n = getEnvCounts()[key] || 0;

            app.envFilterList = ensureEnvFilterList().filter(function(k) { return k !== key; });
            // 先重置 filter 再渲染：refreshChipsAndFilter 里 renderChips 在 applyFilter 之前，
            // 若等到 applyFilter 才回退，「全部」会少一次高亮
            if (app.envFilter === key) {
                app.envFilter = "all";
                saveEnvFilterSelected();
            }
            saveEnvFilterList();
            closeAddPop();
            refreshChipsAndFilter();

            util.showToast(n > 0
                ? "已删除「" + label + "」筛选项；该环境仍有 " + n + " 个分组，可在「全部」中查看，或用 ＋ 重新添加"
                : "已删除「" + label + "」筛选项");
        });

        /* 从气泡里添加一个已存在的环境 */
        $(document).on("click", ".env-add-pop__row", function() {
            const key = this.getAttribute("data-add-env");
            const list = ensureEnvFilterList();
            if (list.indexOf(key) === -1) {
                app.envFilterList = list.concat([key]);
                saveEnvFilterList();
            }
            closeAddPop();
            refreshChipsAndFilter();
        });

        $(document).on("click", "[data-add-custom]", function() {
            const input = document.querySelector(".env-add-pop__input");
            addCustomEnv(input ? input.value : "");
        });

        $(document).on("keydown", ".env-add-pop__input", function(e) {
            if (e.key !== "Enter") { return; }
            e.preventDefault();                 // 防重：不让 Enter 再触发一次按钮
            addCustomEnv(this.value);
        });

        $(document).on("click", function(e) {
            if (!$(e.target).closest(".env-add-pop").length &&
                !$(e.target).closest(".chip--add").length) {
                closeAddPop();
            }
        });

        $(window).on("keydown", function(e) {
            if (e.key === "Escape") { closeAddPop(); }
        });

        $(window).on("resize", function() {
            closeAddPop();                  // 定位会漂移，直接关掉最省事
        });

        /* ---- Options 弹层定位（options.js 的 toggle 已先执行） ---- */
        $(window).on("click", function(e) {
            if (e.target.id === "optionsBtn") {
                positionOptionsPop();
            }
        });

        /* 新增分组：归属「当前筛选环境」，并插到该环境分组的末尾。
           原来无脑 append + env 留空，在某个环境的筛选下会同时踩两个坑：
           1. 新分组 env=""（未标注）→ applyFilter 立刻把它 display:none，用户看不到刚建的组
           2. append 到整个列表末尾 = 「全部」的底部，不是用户眼前的这段环境分组下方，
              而且 domainOrder 也追加到末尾，刷新后 sortDomainsByOrder 还会把它排回去 */
        ui.addDomainBtn.on("click", function() {
            // 空串是合法 key（未标注），不能用 || 兜底成 all
            const filter = (typeof app.envFilter === "string") ? app.envFilter : "all";
            // 由筛选 key 反推新分组的归属；「全部」视图不猜环境，维持未标注
            const envData = (filter === "all")
                ? {env: "", envLabel: ""}
                : envDataForFilterKey(filter);

            const newDomain = app.createDomainMarkup({env: envData.env, envLabel: envData.envLabel});
            newDomain.find(".domainMatchInput").val("*");

            // 锚点 = 当前筛选下最后一个可见分组；定位不到（该环境下还没有分组）才退回追加末尾
            const anchor = (filter === "all") ? null : lastVisibleDomainCard();
            if (anchor) {
                $(anchor).after(newDomain);
            } else {
                ui.domainDefs.append(newDomain);
            }

            // 顺序表必须同步插在锚点之后：只改 DOM 不改 domainOrder，刷新后它会跑回末尾
            if (Array.isArray(app.domainOrder)) {
                const order = app.domainOrder.slice();
                const at = anchor ? order.indexOf(anchor.id) : -1;
                if (at > -1) {
                    order.splice(at + 1, 0, newDomain[0].id);
                } else {
                    order.push(newDomain[0].id);
                }
                saveDomainOrder(order);
            }

            chrome.runtime.sendMessage({action: "saveDomain", data: app.getDomainData(newDomain)});
            app.skipNextSync = true;
            refreshAll();
            bindGroupDragHandles();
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

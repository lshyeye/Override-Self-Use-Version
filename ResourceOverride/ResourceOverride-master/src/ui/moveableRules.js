(function() {
    "use strict";

    const app = window.app;

    /* opts.highlight: "background"（默认，规则行的老行为）| "class"（卡片用，
       避免把卡片背景刷成透明/灰色）
       opts.dragClass: 拖动中的元素要加的类，松手后移除
       opts.precise: true —— 高度可变的大卡片用。除相对定位外，还把占位符高度设成
       被拖卡片实际高度并固定 left，避免卡片塌陷/横向跳位；规则行(固定高)不需要。
       两种模式都按「起始 top + 指针位移」相对真实 offsetParent 定位：
       pageY 是文档坐标，而 absolute 元素的 top 相对最近的 positioned 祖先解析，
       .domainContainer 加了 position:relative 后两者不再等价，混用会导致拖拽跳位。 */
    function moveableRules(parent, handleSelector, opts) {
        opts = opts || {};
        const highlight = opts.highlight || "background";
        const dragClass = opts.dragClass || null;
        const precise = !!opts.precise;
        const placeholder = document.createElement("div");
        const handles = Array.prototype.slice.call(parent.querySelectorAll(handleSelector));
        let children;
        let mouseDown = false;
        let currentMovingEl;
        let currentIndex;
        // 每开始一轮新拖拽自增：让上一轮遗留的占位符删除超时失效（占位符是单例、会被复用）
        let dragGeneration = 0;
        let grid;
        let onMove = function() {};
        // precise 模式（分组）：拖拽起始时元素相对 parent 的 top、鼠标起始 Y、元素自身高度
        let startTop;
        let startMouseY;
        let dragHeight;
        // 默认模式（规则行）：parent 是 .overrideRules（静态定位），而 top 实际相对
        // .domainContainer 解析，所以单独记录相对真实 offsetParent 的起始 top。
        let startTopOffsetParent;
        let startMouseYDefault;
        placeholder.className = "sortable-placeholder";

        const regetChildren = function() {
            children = Array.prototype.slice.call(parent.children);
        };
        regetChildren();

        const setBorders = function() {
            children.forEach(function(el) {
                if (highlight === "background") {
                    el.style.background = "transparent";
                } else {
                    el.classList.remove("is-drop-target");
                }
            });
        };

        const getElFullHeight = function(el) {
            const innerHeight = el.getBoundingClientRect().height;
            const compStyle = window.getComputedStyle(el);
            // 间距靠下外边距撑开（卡片 16px、占位符 16px）。原来只用 margin-top，
            // 卡片 margin-top=0 导致累加漏掉 16px/张，放到第 N 张时偏移 N×16px。
            const mb = parseFloat(compStyle["margin-bottom"]) || 0;
            return innerHeight + mb;
        };

        const getChildIndex = function(el) {
            const children = parent.children;
            let idx = children.length;
            while (idx-- > 0) {
                if (children[idx] === el) {
                    return idx;
                }
            }
            return null;
        };

        const getQualifiedChild = function(el) {
            let lastEl;
            while (el && el !== parent) {
                lastEl = el;
                el = el.parentElement;
            }
            return lastEl;
        };

        const after = function(parent, newEl, targetEl) {
            const nextSib = targetEl.nextElementSibling;
            if (!nextSib) {
                parent.appendChild(newEl);
            } else {
                parent.insertBefore(newEl, nextSib);
            }
        };

        const remove = function(el) {
            el.parentElement.removeChild(el);
        };

        const makeGrid = function() {
            grid = [];
            regetChildren();
            let currentOffset = 0;
            children.forEach(function(el) {
                if (el !== currentMovingEl) {
                    currentOffset += getElFullHeight(el);
                    grid.push({
                        el: el,
                        offset: currentOffset
                    });
                }
            });
        };

        const getElFromGridWithY = function(y) {
            if (y < 0) {
                return null;
            }
            for (let x = 0, len = grid.length; x < len; ++x) {
                if (y < grid[x].offset) {
                    return grid[x].el;
                }
            }
            return null;
        };

        let lastDropTarget;
        document.addEventListener("mousemove", function(e) {
            if (mouseDown) {
                // 自愈兜底：鼠标键已经松开（buttons=0）但 mouseup 在窗口外丢失了，
                // 用户把指针移回页面时立刻收尾。此处绝不能重排——指针位置不可信。
                if (currentMovingEl && e.buttons === 0) {
                    finishDrag();
                    return;
                }
                e.preventDefault();
                if (precise) {
                    // 分组：相对 #domainDefs（已有 position:relative）按指针位移精确定位。
                    currentMovingEl.style.top = (startTop + (e.clientY - startMouseY)) + "px";
                } else {
                    // 规则行：相对真实 offsetParent（.domainContainer）按指针位移定位。
                    currentMovingEl.style.top = (startTopOffsetParent + (e.clientY - startMouseYDefault)) + "px";
                }
                const mouseParentY = e.clientY - parent.getBoundingClientRect().top;
                const dropTarget = getElFromGridWithY(mouseParentY);
                if (dropTarget !== lastDropTarget) {
                    setBorders();
                    if (dropTarget) {
                        if (highlight === "background") {
                            dropTarget.style.background = "#dddddd";
                        } else {
                            dropTarget.classList.add("is-drop-target");
                        }
                    }
                    lastDropTarget = dropTarget;
                }
            }
        });

        /* 异常兜底收尾的唯一出口：只清状态与样式，绝不做重排。
           正常落位由下面 document 的 mouseup 分支独占——中断兜底触发时指针位置不可信，
           若在 finishDrag 里重排会把行插到错误位置。
           幂等保护：mouseup 同时冒泡到 document 和 window，重复调用必须安全。 */
        const finishDrag = function() {
            mouseDown = false;
            if (!currentMovingEl) {
                return;
            }
            const el = currentMovingEl;
            currentMovingEl = null; // 先清空，重入 / onMove 回调期间不会出现半清理状态
            const generation = dragGeneration;

            // this prevents a reflow from changing scroll position.
            setTimeout(function() {
                // 期间若已开始新一轮拖拽（占位符被复用），旧超时不得删掉新占位符。
                if (dragGeneration !== generation) { return; }
                if (placeholder.parentElement) {
                    remove(placeholder);
                }
            }, 1);

            el.style.position = "";
            el.style.width = "";
            el.style.height = "";
            el.style.opacity = "";
            el.style.left = "";
            // 关键：卡片 CSS 是 position:relative，残留的 top/left 会让它相对偏移，
            // 造成拖完后"大片空白/卡片重叠"。规则行无 relative 所以历史上没暴露。
            el.style.top = "";
            if (dragClass) {
                el.classList.remove(dragClass);
            }
            setBorders();
            onMove();
        };

        // 正常落位：仅 document 内的 mouseup 拥有可信指针坐标，排序逻辑保持原样。
        document.addEventListener("mouseup", function(e) {
            mouseDown = false;
            if (!currentMovingEl) {
                return;
            }
            const mouseParentY = e.clientY - parent.getBoundingClientRect().top;
            const dropTarget = getElFromGridWithY(mouseParentY) || placeholder;
            const dropIndex = getChildIndex(dropTarget);
            if (dropIndex > currentIndex) {
                after(parent, currentMovingEl, dropTarget);
            } else {
                parent.insertBefore(currentMovingEl, dropTarget);
            }
            // 状态与样式收尾统一交给 finishDrag
            finishDrag();
        });
        // 以下均为异常兜底：只收尾、不重排。
        window.addEventListener("mouseup", function() {
            finishDrag();
        });
        window.addEventListener("blur", function() {
            finishDrag();
        });
        document.addEventListener("mouseleave", function(e) {
            // mouseleave 不会因子元素切换触发（那是 mouseout）；再判 relatedTarget
            // 严格为 null，确保只有真正离开窗口才收尾，不误伤拖拽中途经过子元素。
            if (e.relatedTarget === null) {
                finishDrag();
            }
        });

        const assignHandleListener = function(handle) {
            // 幂等：构造函数会批量绑定已有手柄，外部（如分组拖拽）又会对同一批
            // 手柄再调一次。没有这个标记会导致 mousedown 监听重复注册、拖一次触发多次。
            if (!handle || handle.dataset.dragBound) { return; }
            handle.dataset.dragBound = "1";
            const el = getQualifiedChild(handle);

            handle.addEventListener("mousedown", function(e) {
                // 上一次拖拽若因窗口外松手/失焦未收尾，先收尾（只清状态样式、不重排）再开始新的：
                // 否则 currentMovingEl 被覆盖，前一行会永久残留 opacity/absolute 脱离文档流。
                finishDrag();
                dragGeneration++;
                const boundingRect = el.getBoundingClientRect();
                mouseDown = true;
                currentMovingEl = el;
                currentIndex = getChildIndex(el);

                if (!precise) {
                    // 取真实定位参照系：CSS 中 absolute 元素的 top 相对 offsetParent 的
                    // padding box 解析，clientTop 是它的 border-top 宽度。
                    const offsetParentEl = el.offsetParent || document.body;
                    const offsetParentRect = offsetParentEl.getBoundingClientRect();
                    startTopOffsetParent = boundingRect.top - offsetParentRect.top - offsetParentEl.clientTop;
                    startMouseYDefault = e.clientY;
                }

                if (precise) {
                    // 相对父容器定位：父容器已有 position:relative。
                    // 记录起始 top 和鼠标 Y，之后按位移增量移动，避免 pageY 与祖先定位的偏差。
                    const parentRect = parent.getBoundingClientRect();
                    startTop = boundingRect.top - parentRect.top;
                    startMouseY = e.clientY;
                    dragHeight = boundingRect.height;
                    // 占位符高度 = 被拖卡片真实高度，松手前后文档流高度一致，不会塌出空白。
                    placeholder.style.height = dragHeight + "px";
                    // left 固定在元素当前水平位置，避免 absolute 后横向跳到最左。
                    el.style.left = (boundingRect.left - parentRect.left) + "px";
                }

                el.style.position = "absolute";
                el.parentElement.insertBefore(placeholder, el);
                el.style.width = boundingRect.width + "px";
                el.style.height = boundingRect.height + "px";
                el.style.top = precise ? (startTop + "px") : (startTopOffsetParent + "px");
                el.style.opacity = 0.5;
                if (dragClass) {
                    el.classList.add(dragClass);
                }
                makeGrid();
            });
        };

        handles.forEach(assignHandleListener);

        return {
            assignHandleListener: assignHandleListener,
            onMove: function(fn) {
                onMove = fn;
            }
        };
    }

    app.moveableRules = moveableRules;
})();

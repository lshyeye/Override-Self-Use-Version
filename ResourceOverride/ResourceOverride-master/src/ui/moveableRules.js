(function() {
    "use strict";

    const app = window.app;

    /* opts.highlight: "background"（默认，规则行的老行为）| "class"（卡片用，
       避免把卡片背景刷成透明/灰色）
       opts.dragClass: 拖动中的元素要加的类，松手后移除
       opts.precise: true —— 高度可变的大卡片用。相对父容器按指针位移精确定位，
       并把占位符高度设成被拖卡片实际高度；规则行(固定高)不用，保持老行为不回归 */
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
        let offsetY;
        let currentIndex;
        let grid;
        let onMove = function() {};
        // precise 模式：拖拽起始时元素相对父容器的 top、鼠标起始 Y、元素自身高度
        let startTop;
        let startMouseY;
        let dragHeight;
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
                e.preventDefault();
                if (precise) {
                    // 相对父容器用「起始 top + 鼠标位移」，不受页面滚动 / 祖先定位影响。
                    currentMovingEl.style.top = (startTop + (e.clientY - startMouseY)) + "px";
                } else {
                    currentMovingEl.style.top = e.pageY - offsetY + "px";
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

        document.addEventListener("mouseup", function(e) {
            mouseDown = false;
            if (currentMovingEl) {
                const mouseParentY = e.clientY - parent.getBoundingClientRect().top;
                const dropTarget = getElFromGridWithY(mouseParentY) || placeholder;
                const dropIndex = getChildIndex(dropTarget);
                if (dropIndex > currentIndex) {
                    after(parent, currentMovingEl, dropTarget);
                } else {
                    parent.insertBefore(currentMovingEl, dropTarget);
                }
                // this prevents a reflow from changing scroll position.
                setTimeout(function() {
                    remove(placeholder);
                }, 1);

                currentMovingEl.style.position = "";
                currentMovingEl.style.width = "";
                currentMovingEl.style.height = "";
                currentMovingEl.style.opacity = "";
                currentMovingEl.style.left = "";
                // 关键：卡片 CSS 是 position:relative，残留的 top/left 会让它相对偏移，
                // 造成拖完后"大片空白/卡片重叠"。规则行无 relative 所以历史上没暴露。
                currentMovingEl.style.top = "";
                if (dragClass) {
                    currentMovingEl.classList.remove(dragClass);
                }
                currentMovingEl = null;
                setBorders();
                onMove();
            }
        });

        const assignHandleListener = function(handle) {
            // 幂等：构造函数会批量绑定已有手柄，外部（如分组拖拽）又会对同一批
            // 手柄再调一次。没有这个标记会导致 mousedown 监听重复注册、拖一次触发多次。
            if (!handle || handle.dataset.dragBound) { return; }
            handle.dataset.dragBound = "1";
            const el = getQualifiedChild(handle);
            const compStyle = window.getComputedStyle(el);

            handle.addEventListener("mousedown", function(e) {
                const boundingRect = el.getBoundingClientRect();
                mouseDown = true;
                currentMovingEl = el;
                currentIndex = getChildIndex(el);
                offsetY = e.offsetY + parseInt(compStyle["margin-top"]);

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
                el.style.top = precise ? (startTop + "px") : (e.pageY - offsetY + "px");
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

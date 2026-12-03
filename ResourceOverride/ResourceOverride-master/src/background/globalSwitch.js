/* global bgapp */
{
    // 反向命名：只在"暂停"时写 "true"。缺键 / 被清空 / 降级 一律视为"未暂停"，
    // 异常全部退化到升级前行为，绝不出现"静默全局失效"。
    const STORAGE_KEY = "globalOverrideOff";
    let paused = false;   // 热路径唯一读源

    bgapp.globalSwitch = (function() {
        const hydrate = function() {
            try {
                paused = localStorage[STORAGE_KEY] === "true";
            } catch (e) {
                paused = false;
            }
            return paused;
        };

        const isPaused = function() { return paused; };

        // 幂等：接收绝对值，不做 toggle（避免双窗口同时点造成翻转竞态）
        const setPaused = function(val) {
            paused = !!val;
            try {
                localStorage[STORAGE_KEY] = paused ? "true" : "false";
            } catch (e) { /* 持久化失败：内存已生效，下次启动回落到旧值 */ }
            return paused;
        };

        return { hydrate: hydrate, isPaused: isPaused, setPaused: setPaused, STORAGE_KEY: STORAGE_KEY };
    })();

    bgapp.globalSwitch.hydrate();   // 冷启动即预热，早于任何 webRequest 回调
}

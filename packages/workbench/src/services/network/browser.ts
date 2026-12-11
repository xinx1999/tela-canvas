import { normalizeLocalProxyUrl, useConfigStore } from "@workbench/stores/use-config-store";
import type { NetworkAdapter } from "./runtime";

// 本机回环地址的服务（如 tela）不返回 CORS 头，纯 Web 直连会被浏览器拦掉。
const isLoopbackUrl = (url: string) => {
    try {
        const { hostname } = new URL(url);
        return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
    } catch {
        return false;
    }
};

export function createBrowserNetwork(): NetworkAdapter {
    return {
        kind: "browser",
        url(url, mode) {
            const { proxyEnabled, proxyUrl } = useConfigStore.getState().config;
            if (!/^https?:\/\//i.test(url)) return url;
            const base = normalizeLocalProxyUrl(proxyUrl);
            if (!base || url.startsWith(`${base}/`)) return url;
            // 回环地址始终走代理，避免浏览器 CORS 拦截；其他地址仍由开关决定。
            if (!proxyEnabled && !isLoopbackUrl(url)) return url;
            return mode === "sync" ? `${base}/_sync/${encodeURIComponent(url)}` : `${base}/${url}`;
        },
    };
}

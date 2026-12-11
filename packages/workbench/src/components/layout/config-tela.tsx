import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { AlertTriangle, CheckCircle2, Cpu, Download, HardDrive, LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { updateChannels, useConfigStore } from "@workbench/stores/use-config-store";

/**
 * 本地运行时服务的地址。它由 apps/tela-runtime/server.mjs 提供，
 * 负责 tela 的安装升级与模型下载——浏览器自己写不了磁盘，这些事必须交给本机进程。
 */
const RUNTIME_URL = "http://127.0.0.1:23211";
const TELA_BASE_URL = "http://127.0.0.1:8765";

/**
 * 档位对应的渠道模型。INT8 没有生图权重，生图仍用 INT4；
 * 切换档位后同步渠道，避免请求的模型和启动的权重不一致。
 */
const PROFILE_MODELS: Record<string, { name: string; capability: "image" | "video"; scriptId: string }[]> = {
    int4: [
        { name: "minimax-h3-image-int4.safetensors", capability: "image", scriptId: "tela-image" },
        { name: "minimax-h3-fl2va-int4.safetensors", capability: "video", scriptId: "tela-video" },
        { name: "minimax-h3-ref2va-int4.safetensors", capability: "video", scriptId: "tela-video" },
    ],
    int8: [
        { name: "minimax-h3-image-int4.safetensors", capability: "image", scriptId: "tela-image" },
        { name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors", capability: "video", scriptId: "tela-video" },
        { name: "minimax_h3_ref2va_pruned_int8_convrot.safetensors", capability: "video", scriptId: "tela-video" },
    ],
};

/** 只替换 tela 本地渠道的模型列表，其他渠道不动。 */
async function syncTelaChannel(profile: string) {
    const models = PROFILE_MODELS[profile];
    if (!models) return;
    const channels = useConfigStore.getState().config.channels;
    const tela = channels.find((channel) => channel.baseUrl.replace(/\/+$/, "") === TELA_BASE_URL);
    if (!tela) return;
    // 旧模型名在新档位里不存在，先清空选择，由 updateChannels 重新挑默认模型。
    useConfigStore.setState((state) => ({ config: { ...state.config, imageModel: "", videoModel: "" } }));
    await updateChannels(channels.map((channel) => channel.id === tela.id
        ? { ...channel, groups: channel.groups.map((group) => ({ ...group, models })) }
        : channel));
}

type TelaState = {
    installed: boolean;
    version: string | null;
    latest: string | null;
    updateAvailable: boolean;
    exe: string;
};

type ModelFile = {
    path: string;
    name: string;
    dir: string;
    size: number;
    local: boolean;
    localSize: number;
    partial?: boolean;
};

type RuntimeStatus = {
    ok: boolean;
    runtimeRoot: string;
    modelsDir: string;
    tela: TelaState;
    diskFree: number | null;
    models: ModelFile[];
};

type RuntimeTask = {
    id: string;
    kind: string;
    label: string;
    status: "running" | "completed" | "failed";
    done: number;
    total: number;
    error: string | null;
};

type ServeSettings = { profile: string; preset: string; vramBudget: string; ramBudget: string; spillDir: string };

type ServePayload = {
    port: number;
    profiles: { id: string; label: string }[];
    presets: { id: string; label: string }[];
    settings: ServeSettings;
    serve: { settings: ServeSettings; status: "stopped" | "loading" | "ready" | "failed"; error: string | null; startedAt: number | null };
};

const VRAM_OPTIONS = ["auto", "3gb", "4gb", "6gb", "8gb", "12gb", "16gb", "24gb"];
const RAM_OPTIONS = ["auto", "8gb", "12gb", "16gb", "24gb", "32gb"];

const DIR_LABELS: Record<string, string> = {
    diffusion_models: "扩散模型（DiT）",
    text_encoders: "文本编码器",
    vae: "VAE 编解码",
    loras: "LoRA 加速与风格",
    model_patches: "模型补丁",
    latent_upscale_models: "潜空间放大",
    refmods: "参考编码",
    plato_keys: "Plato Key 校准",
};

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;

const percent = (task: RuntimeTask) => {
    if (!task.total) return 0;
    return Math.min(100, Math.round((task.done / task.total) * 100));
};

export function ConfigTela({ signal }: { signal: AbortSignal }) {
    const [status, setStatus] = useState<RuntimeStatus | null>(null);
    const [tasks, setTasks] = useState<RuntimeTask[]>([]);
    const [serve, setServe] = useState<ServePayload | null>(null);
    const [draft, setDraft] = useState<ServeSettings | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState<string | null>(null);
    const seen = useRef(new Set<string>());

    const request = useCallback(
        async (path: string, init?: RequestInit) => {
            const response = await fetch(`${RUNTIME_URL}${path}`, {
                ...init,
                signal,
                headers: init?.body ? { "Content-Type": "application/json" } : undefined,
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`);
            return payload;
        },
        [signal],
    );

    const loadStatus = useCallback(async () => {
        try {
            const payload = (await request("/api/status")) as RuntimeStatus;
            if (!signal.aborted) {
                setStatus(payload);
                setError(null);
            }
        } catch (cause) {
            if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [request, signal]);

    const loadServe = useCallback(async () => {
        try {
            const payload = (await request("/api/tela/serve")) as ServePayload;
            if (!signal.aborted) {
                setServe(payload);
                setDraft(current => current ?? payload.settings);
            }
        } catch {
            // 运行时服务还没起来时保持原状。
        }
    }, [request, signal]);

    useEffect(() => {
        void loadStatus();
        void loadServe();
    }, [loadStatus, loadServe]);

    // 切换档位后 tela 要重新加载权重，加载期间轮询状态。
    const loadingServe = serve?.serve.status === "loading";
    useEffect(() => {
        if (!loadingServe || signal.aborted) return;
        const timer = window.setInterval(() => void loadServe(), 2000);
        return () => window.clearInterval(timer);
    }, [loadingServe, loadServe, signal]);

    // 有任务在跑时轮询进度，任务结束后刷新一次清单。
    const running = tasks.some(task => task.status === "running");
    useEffect(() => {
        if (!running || signal.aborted) return;
        const timer = window.setInterval(async () => {
            try {
                const payload = (await request("/api/tasks")) as { tasks: RuntimeTask[] };
                if (signal.aborted) return;
                setTasks(payload.tasks);
                for (const task of payload.tasks) {
                    if (task.status === "running" || seen.current.has(task.id)) continue;
                    seen.current.add(task.id);
                    if (task.status === "completed") {
                        toast.success(`${task.kind === "tela" ? "tela 已就绪" : "模型下载完成"}：${task.label}`, workbenchMessageOptions.success);
                    } else {
                        toast.error(`${task.label} 失败：${task.error ?? "未知原因"}`, workbenchMessageOptions.error);
                    }
                    void loadStatus();
                }
            } catch {
                // 服务暂时不可达时保持界面不动，下一轮再试。
            }
        }, 1500);
        return () => window.clearInterval(timer);
    }, [running, request, signal, loadStatus]);

    const startTask = async (path: string, body: unknown, key: string) => {
        setBusy(key);
        try {
            const payload = (await request(path, { method: "POST", body: JSON.stringify(body) })) as { taskId: string };
            const list = (await request("/api/tasks")) as { tasks: RuntimeTask[] };
            setTasks(list.tasks);
            toast.message("任务已开始", { description: `任务编号 ${payload.taskId}`, ...workbenchMessageOptions.success });
        } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : String(cause), workbenchMessageOptions.error);
        } finally {
            if (!signal.aborted) setBusy(null);
        }
    };

    const applySettings = async () => {
        if (!draft) return;
        setBusy("serve");
        try {
            await request("/api/tela/serve", { method: "POST", body: JSON.stringify(draft) });
            await syncTelaChannel(draft.profile);
            await loadServe();
            toast.message("正在应用运行配置，模型加载需要一些时间", workbenchMessageOptions.success);
        } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : String(cause), workbenchMessageOptions.error);
        } finally {
            if (!signal.aborted) setBusy(null);
        }
    };

    const grouped = useMemo(() => {
        const map = new Map<string, ModelFile[]>();
        for (const file of status?.models ?? []) {
            const list = map.get(file.dir) ?? [];
            list.push(file);
            map.set(file.dir, list);
        }
        return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    }, [status]);

    const activeTask = (predicate: (task: RuntimeTask) => boolean) => tasks.find(task => task.status === "running" && predicate(task));

    if (loading) {
        return (
            <div className="flex items-center gap-2 text-sm text-stone-500">
                <LoaderCircle aria-hidden className="size-4 animate-spin" />
                正在读取本地运行时状态…
            </div>
        );
    }

    if (error) {
        return (
            <div className="space-y-3 text-sm">
                <div className="flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                    <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
                    <div>
                        <div className="font-medium">连不上本地运行时服务</div>
                        <div className="mt-1 text-xs leading-relaxed">{error}</div>
                    </div>
                </div>
                <div className="rounded-md bg-stone-100 px-3 py-2 text-xs text-stone-600 dark:bg-stone-900 dark:text-stone-400">
                    在仓库根目录运行下面的命令后重试：
                    <code className="mt-1 block text-xs">node apps/tela-runtime/server.mjs</code>
                </div>
                <Button type="button" variant="outline" size="sm" onClick={() => { setLoading(true); void loadStatus(); }}>
                    <RefreshCw aria-hidden className="size-3.5" />
                    重新检测
                </Button>
            </div>
        );
    }

    const tela = status?.tela;
    const installTask = activeTask(task => task.kind === "tela");
    const serveState = serve?.serve;
    const currentProfileLabel = serve?.profiles.find(item => item.id === serveState?.settings.profile)?.label ?? serveState?.settings.profile ?? "未启动";
    const currentPresetLabel = serve?.presets.find(item => item.id === serveState?.settings.preset)?.label ?? serveState?.settings.preset ?? "";
    const dirty = Boolean(draft && serve?.settings && JSON.stringify(draft) !== JSON.stringify(serve.settings));

    return (
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-4 text-sm sm:p-6 lg:px-8">
            <div>
                <div className="flex items-center gap-2 font-semibold">
                    <Cpu aria-hidden className="size-4" />
                    tela 运行时
                </div>
                <div className="mt-1 text-xs text-stone-500">
                    本机推理引擎，负责出图与出视频。安装和模型下载都在这里完成，全部落在仓库内的 runtime/tela 目录。
                </div>
            </div>

            <div className="rounded-md border border-stone-200 px-3 py-3 dark:border-stone-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        {tela?.installed ? (
                            <CheckCircle2 aria-hidden className="size-4 text-emerald-600" />
                        ) : (
                            <AlertTriangle aria-hidden className="size-4 text-amber-600" />
                        )}
                        <span className="font-medium">{tela?.installed ? `已安装 v${tela.version}` : "尚未安装"}</span>
                        {tela?.latest ? <span className="text-xs text-stone-500">最新 v{tela.latest}</span> : null}
                        {tela?.updateAvailable ? (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">可升级</span>
                        ) : null}
                    </div>
                    <div className="flex gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => { setLoading(true); void loadStatus(); }}>
                            <RefreshCw aria-hidden className="size-3.5" />
                            检测更新
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            disabled={Boolean(installTask) || Boolean(busy)}
                            onClick={() => void startTask("/api/tela/install", {}, "tela")}
                        >
                            {installTask ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <Download aria-hidden className="size-3.5" />}
                            {tela?.installed ? (tela.updateAvailable ? "升级" : "重新安装") : "安装 tela"}
                        </Button>
                    </div>
                </div>
                {installTask ? (
                    <div className="mt-3">
                        <div className="mb-1 flex justify-between text-xs text-stone-500">
                            <span>{installTask.label}</span>
                            <span>{percent(installTask)}%</span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded bg-stone-200 dark:bg-stone-800">
                            <div className="h-full bg-stone-900 transition-all dark:bg-stone-100" style={{ width: `${percent(installTask)}%` }} />
                        </div>
                    </div>
                ) : null}
                <div className="mt-3 space-y-1 text-xs text-stone-500">
                    <div className="truncate" title={status?.runtimeRoot}>运行时目录：{status?.runtimeRoot}</div>
                    <div className="truncate" title={status?.modelsDir}>模型目录：{status?.modelsDir}</div>
                    {status?.diskFree ? (
                        <div className="flex items-center gap-1">
                            <HardDrive aria-hidden className="size-3" />
                            磁盘剩余 {gb(status.diskFree)}
                        </div>
                    ) : null}
                </div>
            </div>

            <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold">运行配置</div>
                    <div className="text-xs text-stone-500">
                        {serveState?.status === "loading" ? "正在加载模型…" : serveState?.status === "ready" ? `当前：${currentProfileLabel} · ${currentPresetLabel}` : "未启动"}
                    </div>
                </div>
                <div className="mt-1 text-xs text-stone-500">应用后会重启 tela 并重新加载权重，正在生成的任务会中断。预算保持 auto 时由 tela 自行判断。</div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1.5 text-xs font-medium">
                        运行档位
                        <Select value={draft?.profile} onValueChange={value => setDraft(item => item ? { ...item, profile: value } : item)}>
                            <SelectTrigger aria-label="运行档位" className="w-full"><SelectValue placeholder="选择档位" /></SelectTrigger>
                            <SelectContent>{(serve?.profiles ?? []).map(profile => <SelectItem key={profile.id} value={profile.id}>{profile.label}</SelectItem>)}</SelectContent>
                        </Select>
                    </label>
                    <label className="grid gap-1.5 text-xs font-medium">
                        管线预设
                        <Select value={draft?.preset} onValueChange={value => setDraft(item => item ? { ...item, preset: value } : item)}>
                            <SelectTrigger aria-label="管线预设" className="w-full"><SelectValue placeholder="选择预设" /></SelectTrigger>
                            <SelectContent>{(serve?.presets ?? []).map(preset => <SelectItem key={preset.id} value={preset.id}>{preset.label}</SelectItem>)}</SelectContent>
                        </Select>
                    </label>
                    <label className="grid gap-1.5 text-xs font-medium">
                        显存预算
                        <Select value={draft?.vramBudget} onValueChange={value => setDraft(item => item ? { ...item, vramBudget: value } : item)}>
                            <SelectTrigger aria-label="显存预算" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>{VRAM_OPTIONS.map(value => <SelectItem key={value} value={value}>{value === "auto" ? "auto（由 tela 判断）" : value}</SelectItem>)}</SelectContent>
                        </Select>
                    </label>
                    <label className="grid gap-1.5 text-xs font-medium">
                        内存预算
                        <Select value={draft?.ramBudget} onValueChange={value => setDraft(item => item ? { ...item, ramBudget: value } : item)}>
                            <SelectTrigger aria-label="内存预算" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>{RAM_OPTIONS.map(value => <SelectItem key={value} value={value}>{value === "auto" ? "auto（由 tela 判断）" : value}</SelectItem>)}</SelectContent>
                        </Select>
                    </label>
                    <label className="grid gap-1.5 text-xs font-medium sm:col-span-2">
                        spill 目录
                        <Input className="text-sm!" value={draft?.spillDir ?? ""} onChange={event => setDraft(item => item ? { ...item, spillDir: event.target.value } : item)} placeholder="留空使用 tela 默认，建议指向 SSD" />
                    </label>
                </div>
                <div className="mt-3 flex items-center gap-2">
                    <Button type="button" size="sm" disabled={!draft || !dirty || Boolean(busy) || Boolean(installTask)} onClick={() => void applySettings()}>
                        {busy === "serve" ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : null}
                        应用并重启
                    </Button>
                    <Button type="button" variant="ghost" size="sm" disabled={!draft || Boolean(busy)} onClick={() => setDraft(serve?.settings ?? null)}>还原</Button>
                </div>
                {serveState?.error ? <div className="mt-2 text-xs text-amber-600 dark:text-amber-400">{serveState.error}</div> : null}
            </div>

            <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold">模型权重</div>
                    <div className="text-xs text-stone-500">
                        来源 ModelScope · 已就绪 {(status?.models ?? []).filter(file => file.local).length} / {(status?.models ?? []).length}
                    </div>
                </div>
                <div className="mt-1 text-xs text-stone-500">下载会跳过已完整的文件，支持断点续传；体积较大，请预留足够磁盘空间。</div>
                <div className="mt-3 space-y-4">
                    {grouped.map(([dir, files]) => (
                        <div key={dir}>
                            <div className="mb-1.5 text-xs font-medium text-stone-600 dark:text-stone-400">{DIR_LABELS[dir] ?? dir}</div>
                            <div className="space-y-1">
                                {files.map(file => {
                                    const task = activeTask(item => item.kind === "model" && item.label.endsWith(file.name));
                                    const key = `${dir}/${file.name}`;
                                    return (
                                        <div key={file.path} className="rounded-md px-2 py-1.5 hover:bg-stone-50 dark:hover:bg-stone-900">
                                            <div className="flex items-center justify-between gap-3">
                                                <div className="min-w-0 flex-1">
                                                    <div className="truncate text-xs" title={file.name}>{file.name}</div>
                                                    <div className="mt-0.5 flex items-center gap-2 text-xs text-stone-500">
                                                        <span>{gb(file.size)}</span>
                                                        {file.local ? (
                                                            <span className="text-emerald-600 dark:text-emerald-400">已就绪</span>
                                                        ) : file.partial ? (
                                                            <span className="text-amber-600 dark:text-amber-400">未下完 {gb(file.localSize)}</span>
                                                        ) : (
                                                            <span>未下载</span>
                                                        )}
                                                    </div>
                                                </div>
                                                <Button
                                                    type="button"
                                                    variant="outline"
                                                    size="xs"
                                                    disabled={file.local || Boolean(task) || Boolean(busy)}
                                                    onClick={() => void startTask("/api/models/download", { path: file.path }, key)}
                                                >
                                                    {task ? <LoaderCircle aria-hidden className="size-3 animate-spin" /> : <Download aria-hidden className="size-3" />}
                                                    {file.local ? "已下载" : task ? `${percent(task)}%` : "下载"}
                                                </Button>
                                            </div>
                                            {task ? (
                                                <div className="mt-1.5 h-1 overflow-hidden rounded bg-stone-200 dark:bg-stone-800">
                                                    <div className="h-full bg-stone-900 transition-all dark:bg-stone-100" style={{ width: `${percent(task)}%` }} />
                                                </div>
                                            ) : null}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    ))}
                </div>
            </div>

            <div className="rounded-md bg-stone-100 px-3 py-2 text-xs leading-relaxed text-stone-600 dark:bg-stone-900 dark:text-stone-400">
                模型下载完成后，在「渠道」里把服务地址填成 <code>http://127.0.0.1:8765</code>、本地代理填 <code>http://127.0.0.1:23210</code> 并打开开关，调用脚本选「tela 本地生图」或「tela 本地视频」。
            </div>
        </div>
    );
}

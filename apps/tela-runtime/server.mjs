#!/usr/bin/env node
/**
 * tela 本地运行时服务。
 *
 * 浏览器不能写磁盘，所以 tela 的安装升级、模型下载这些事必须由本机进程来做。
 * 这个服务不依赖任何第三方包，只用 Node 内置模块，默认监听 127.0.0.1:23211。
 *
 * 目录约定（都在仓库内，已加入 .gitignore）：
 *   runtime/tela/bin/       tela 可执行文件
 *   runtime/tela/models/    模型权重
 *
 * 用法：
 *   node apps/tela-runtime/server.mjs [--port 23211] [--root <dir>]
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const PORT = Number(argValue("port", process.env.TELA_RUNTIME_PORT || 23211));
const HOST = argValue("host", "127.0.0.1");
const RUNTIME_ROOT = resolve(argValue("root", process.env.TELA_RUNTIME_ROOT || join(repoRoot, "runtime/tela")));

const isWindows = process.platform === "win32";
const BIN_DIR = join(RUNTIME_ROOT, "bin");
const TELA_EXE = join(BIN_DIR, isWindows ? "tela.exe" : "tela");

/**
 * 模型目录优先级：--models > runtime/tela/models > $TELA_MODELS。
 * 环境变量放最后，避免机器上残留的旧路径把项目内目录盖掉。
 */
const resolveModelsDir = () => {
    const explicit = argValue("models", "");
    if (explicit) return resolve(explicit);
    const local = join(RUNTIME_ROOT, "models");
    if (existsSync(local)) return local;
    if (process.env.TELA_MODELS) return resolve(process.env.TELA_MODELS);
    return local;
};
const MODELS_DIR = resolveModelsDir();

const TELA_REPO = "sfumato-ai/tela";
// ModelScope 上的权重镜像，结构为 telamodels/<子目录>/<文件名>。
const MODELSCOPE = { owner: "leisongde", repo: "tela", root: "telamodels" };
const MODEL_SUBDIRS = ["diffusion_models", "text_encoders", "vae", "loras", "model_patches", "latent_upscale_models", "refmods", "plato_keys"];

/** 任务表只在内存里，服务重启即清空；下载产物本身落盘，不会丢。 */
const tasks = new Map();
let taskSeq = 0;

const createTask = (kind, label) => {
    const id = `task_${++taskSeq}`;
    const task = { id, kind, label, status: "running", done: 0, total: 0, error: null, startedAt: Date.now(), finishedAt: null };
    tasks.set(id, task);
    return task;
};

const finishTask = (task, error) => {
    task.status = error ? "failed" : "completed";
    task.error = error ? String(error.message || error) : null;
    task.finishedAt = Date.now();
    if (error) console.error(`[tela-runtime] ${task.kind} 失败: ${task.error}`);
};

const run = (command, commandArgs, options = {}) =>
    new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(command, commandArgs, { stdio: ["ignore", "pipe", "pipe"], ...options });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
        child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
        child.on("error", rejectPromise);
        child.on("close", code => resolvePromise({ code, stdout, stderr }));
    });

const telaVersion = async () => {
    if (!existsSync(TELA_EXE)) return null;
    try {
        const { stdout } = await run(TELA_EXE, ["--version"], { cwd: RUNTIME_ROOT });
        const match = stdout.match(/(\d+\.\d+\.\d+)/);
        return match ? match[1] : stdout.trim() || null;
    } catch {
        return null;
    }
};

const latestRelease = async () => {
    const response = await fetch(`https://api.github.com/repos/${TELA_REPO}/releases/latest`, {
        headers: { "User-Agent": "tela-canvas-runtime", Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error(`查询 tela 最新版本失败: HTTP ${response.status}`);
    const data = await response.json();
    const variant = process.env.TELA_CUDA === "cu128" ? "cu128" : "cu134";
    const asset = data.assets?.find(item => item.name === `tela-${isWindows ? "windows" : "linux"}-x86_64-${variant}.zip`);
    if (!asset) throw new Error(`该版本没有找到 ${variant} 的发行包`);
    return { tag: data.tag_name, version: String(data.tag_name).replace(/^v/, ""), variant, asset };
};

/**
 * GitHub 发行包的 CDN 在部分网络下不可达，这里优先走 API 资源地址（同样是官方内容）。
 */
const downloadTo = async (url, target, task, options = {}) => {
    const existing = existsSync(target) ? (await stat(target)).size : 0;
    const headers = { ...(options.headers || {}) };
    if (existing > 0) headers.Range = `bytes=${existing}-`;
    const response = await fetch(url, { headers, redirect: "follow" });
    if (!response.ok && response.status !== 206) throw new Error(`下载失败: HTTP ${response.status}`);
    const remaining = Number(response.headers.get("content-length") || 0);
    task.total = options.totalBytes || remaining + existing;
    task.done = existing;
    const stream = Readable.fromWeb(response.body);
    stream.on("data", chunk => { task.done += chunk.length; });
    await mkdir(dirname(target), { recursive: true });
    await pipeline(stream, createWriteStream(target, { flags: existing > 0 ? "a" : "w" }));
    return target;
};

const extractZip = async (zipPath, destination) => {
    await mkdir(destination, { recursive: true });
    if (isWindows) {
        // Windows 自带 bsdtar 能解 zip；Expand-Archive 对大包更慢，作为兜底。
        const bsdtar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
        if (existsSync(bsdtar)) {
            const result = await run(bsdtar, ["-xf", zipPath, "-C", destination]);
            if (result.code === 0) return;
        }
        const result = await run("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destination}' -Force`]);
        if (result.code !== 0) throw new Error(`解压失败: ${result.stderr.slice(0, 200)}`);
        return;
    }
    const result = await run("unzip", ["-o", "-q", zipPath, "-d", destination]);
    if (result.code !== 0) throw new Error(`解压失败: ${result.stderr.slice(0, 200)}`);
};

const installTela = async (task) => {
    const release = await latestRelease();
    task.label = `下载 tela ${release.tag} (${release.variant})`;
    const zipPath = join(RUNTIME_ROOT, `tela-${release.version}-${release.variant}.zip`);
    // 先用直链；CDN 被墙时回退到 API 资源地址。
    try {
        await downloadTo(release.asset.browser_download_url, zipPath, task);
    } catch (error) {
        await downloadTo(`https://api.github.com/repos/${TELA_REPO}/releases/assets/${release.asset.id}`, zipPath, task, {
            headers: { Accept: "application/octet-stream" },
            totalBytes: release.asset.size,
        });
    }
    task.label = "解压并安装";
    await extractZip(zipPath, RUNTIME_ROOT);
    await rm(zipPath, { force: true });
    if (!existsSync(TELA_EXE)) throw new Error(`安装后未找到可执行文件: ${TELA_EXE}`);
    if (!isWindows) await run("chmod", ["+x", TELA_EXE]);
    return { version: release.version, path: TELA_EXE };
};

const listModelscopeFiles = async () => {
    const files = [];
    for (const dir of MODEL_SUBDIRS) {
        const url = `https://www.modelscope.cn/api/v1/models/${MODELSCOPE.owner}/${MODELSCOPE.repo}/repo/files?Revision=master&Root=${MODELSCOPE.root}/${dir}`;
        try {
            const response = await fetch(url, { headers: { "User-Agent": "tela-canvas-runtime" } });
            if (!response.ok) continue;
            const payload = await response.json();
            for (const file of payload.Data?.Files || []) {
                if (file.Type !== "blob") continue;
                files.push({
                    path: file.Path,
                    name: basename(file.Path),
                    dir,
                    size: file.Size,
                    url: `https://www.modelscope.cn/models/${MODELSCOPE.owner}/${MODELSCOPE.repo}/resolve/master/${file.Path}`,
                });
            }
        } catch {
            // 单个目录失败不影响其他目录。
        }
    }
    return files;
};

const localModelState = async (file) => {
    const target = join(MODELS_DIR, file.dir, file.name);
    if (!existsSync(target)) return { local: false, localSize: 0 };
    const info = await stat(target);
    return { local: info.size === file.size, localSize: info.size, partial: info.size > 0 && info.size < file.size };
};

const downloadModel = async (task, file) => {
    const target = join(MODELS_DIR, file.dir, file.name);
    task.label = `下载 ${file.name}`;
    await mkdir(dirname(target), { recursive: true });
    await downloadTo(file.url, target, task, { totalBytes: file.size });
    const info = await stat(target);
    if (info.size !== file.size) throw new Error(`文件大小不符：期望 ${file.size}，实际 ${info.size}`);
    return { path: target, size: info.size };
};

const diskFree = async () => {
    try {
        const info = await statfs(RUNTIME_ROOT);
        return Number(info.bavail) * Number(info.bsize);
    } catch {
        return null;
    }
};

const readJson = async (request) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (!chunks.length) return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return {};
    }
};

const send = (response, status, payload) => {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Cache-Control": "no-store",
    });
    response.end(body);
};

const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", `http://${request.headers.host}`);
    try {
        if (request.method === "OPTIONS") {
            response.writeHead(204, {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
            });
            response.end();
            return;
        }

        if (url.pathname === "/api/status") {
            const installed = existsSync(TELA_EXE);
            const version = installed ? await telaVersion() : null;
            let latest = null;
            try {
                latest = (await latestRelease()).version;
            } catch {
                latest = null;
            }
            const models = (await listModelscopeFiles()).map(file => ({ ...file, url: undefined }));
            const withState = await Promise.all(models.map(async file => ({ ...file, ...(await localModelState(file)) })));
            send(response, 200, {
                ok: true,
                runtimeRoot: RUNTIME_ROOT,
                modelsDir: MODELS_DIR,
                tela: { installed, version, latest, updateAvailable: Boolean(installed && latest && version && latest !== version), exe: TELA_EXE },
                diskFree: await diskFree(),
                models: withState,
            });
            return;
        }

        if (url.pathname === "/api/tela/install" && request.method === "POST") {
            const task = createTask("tela", "准备安装 tela");
            installTela(task).then(result => { task.result = result; finishTask(task); }).catch(error => finishTask(task, error));
            send(response, 202, { taskId: task.id });
            return;
        }

        if (url.pathname === "/api/models/download" && request.method === "POST") {
            const body = await readJson(request);
            const files = await listModelscopeFiles();
            const file = files.find(item => item.path === body.path);
            if (!file) {
                send(response, 404, { ok: false, error: "模型文件不在镜像清单中" });
                return;
            }
            const task = createTask("model", file.name);
            downloadModel(task, file).then(result => { task.result = result; finishTask(task); }).catch(error => finishTask(task, error));
            send(response, 202, { taskId: task.id });
            return;
        }

        if (url.pathname === "/api/tasks") {
            send(response, 200, { ok: true, tasks: [...tasks.values()] });
            return;
        }

        const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
        if (taskMatch) {
            const task = tasks.get(taskMatch[1]);
            if (!task) send(response, 404, { ok: false, error: "任务不存在" });
            else send(response, 200, { ok: true, task });
            return;
        }

        if (url.pathname === "/api/models/local") {
            if (!existsSync(MODELS_DIR)) {
                send(response, 200, { ok: true, dirs: [] });
                return;
            }
            const dirs = [];
            for (const entry of await readdir(MODELS_DIR, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;
                const files = await readdir(join(MODELS_DIR, entry.name));
                dirs.push({ dir: entry.name, files });
            }
            send(response, 200, { ok: true, dirs });
            return;
        }

        send(response, 404, { ok: false, error: "未知接口" });
    } catch (error) {
        send(response, 500, { ok: false, error: String(error.message || error) });
    }
});

await mkdir(MODELS_DIR, { recursive: true });
server.listen(PORT, HOST, () => {
    console.log(`[tela-runtime] http://${HOST}:${PORT}`);
    console.log(`[tela-runtime] 运行时目录 ${RUNTIME_ROOT}`);
    console.log(`[tela-runtime] 模型目录   ${MODELS_DIR}`);
    console.log(`[tela-runtime] 可执行文件 ${existsSync(TELA_EXE) ? TELA_EXE : "（未安装，可在画布设置里安装）"}`);
});

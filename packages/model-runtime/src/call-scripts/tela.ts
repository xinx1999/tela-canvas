import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

// tela 的错误体是 { error: { message } }，其余协议可能给字符串。
const failHelper = `function fail(payload, fallback) {
    if (!payload || !payload.error) return;
    throw new Error(typeof payload.error === "string" ? payload.error : payload.error.message || fallback);
}`;

// tela 的 MiniMax-H3 只接受 17k+5 帧（24fps）；这里按同一规则向上取整，避免服务端静默改写时长。
const framesHelper = `${failHelper}
// 17k+5 帧换算：按最近的网格取整，3s→73、5s→124、10s→243、15s→362，最大 651。
function framesFor(seconds) {
    const target = Math.max(1, Math.round(seconds * 24));
    const k = Math.min(38, Math.max(1, Math.round((target - 5) / 17)));
    return 17 * k + 5;
}`;

const videoBody = (extraOptions: string[]) => String.raw`const { model, prompt, images, videos, audios, taskId, options, apiKey, utils } = params;
const { seconds, size, generateAudio, mode } = options;
${framesHelper}
// taskId 为空时创建任务；有值时只查询一次，应用负责持续轮询与恢复。
if (taskId) {
    const state = await utils.http.get("/videos/" + encodeURIComponent(taskId));
    if (state.status === "failed") {
        return { status: "failed" };
    }
    if (state.status === "completed") {
        return {
            status: "completed",
            result: await utils.http.get("/videos/" + encodeURIComponent(taskId) + "/content", {
                responseType: "blob",
            }),
        };
    }
    // tela 返回 0-100 的真实进度，交给应用决定是否展示。
    return { status: "pending", progress: state.progress };
}
const form = new FormData();
form.set("model", model);
form.set("prompt", prompt);
form.set("frames", String(framesFor(seconds || 3)));
if (size) {
    form.set("size", size);
}
form.set("audio", generateAudio ? "generate" : "none");
// 稀疏注意力在长视频与高分图上收益明显，tela 侧默认开启更省显存。
form.append("options", "spark=on");
${extraOptions.map(option => `form.append("options", ${JSON.stringify(option)});`).join("\n")}
// 视频接口用 ref / first_frame / last_frame，tela 不接受 image。
// 全能参考模式或 ref2va 模型全部按 ref；首尾帧模式第一张作首帧、第二张作尾帧，其余按 ref。
const referenceMode = mode === "reference" || /ref2va/i.test(model);
for (let index = 0; index < images.length; index += 1) {
    const field = referenceMode || index > 1 ? "ref" : index === 0 ? "first_frame" : "last_frame";
    form.append(field, await utils.toBlob(images[index]), "ref" + index + ".png");
}
for (let index = 0; index < videos.length; index += 1) {
    form.append("video", await utils.toBlob(videos[index]), "ref" + index + ".mp4");
}
for (let index = 0; index < audios.length; index += 1) {
    form.append("audio", await utils.toBlob(audios[index]), "ref" + index + ".wav");
}
const created = await utils.request({
    method: "post",
    url: utils.http.url("/videos"),
    headers: { Authorization: "Bearer " + apiKey },
    data: form,
    timeout: 600000,
});
fail(created, "tela video request failed");
return { id: created.id };`;

const imageBody = String.raw`const { model, prompt, images, apiKey, options, utils } = params;
${failHelper}
const { size } = options;
const fields = { model, prompt, response_format: "b64_json" };
// tela 要求显式尺寸为 32 的倍数，不是时向上补齐，避免界面按 16 对齐时直接报错。
if (size) {
    const [width, height] = size.split("x").map(Number);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error("tela 需要有效的尺寸");
    }
    const align = (value) => Math.ceil(value / 32) * 32;
    fields.size = align(width) + "x" + align(height);
    // 8MP 以上开启稀疏注意力，小图开启反而增加调度开销。
    if (width * height >= 8000000) {
        fields.options = ["spark=on"];
    }
}
let payload;
if (images.length) {
    // 有参考图时走编辑端点：第一张作为画布主图，其余作为参考。
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", prompt);
    if (size) {
        form.set("size", size);
    }
    for (let index = 0; index < images.length; index += 1) {
        form.append(index === 0 ? "image" : "ref", await utils.toBlob(images[index]), "ref" + index + ".png");
    }
    payload = await utils.request({
        method: "post",
        url: utils.http.url("/images/edits"),
        headers: { Authorization: "Bearer " + apiKey },
        data: form,
        timeout: 600000,
    });
} else {
    payload = await utils.request({
        method: "post",
        url: utils.http.url("/images/generations"),
        headers: { Authorization: "Bearer " + apiKey },
        data: fields,
        timeout: 600000,
    });
}
fail(payload, "tela image request failed");
return payload.data;`;

export const telaScripts: CallScript[] = [
    {
        id: "tela-image",
        name: "tela 本地生图",
        description: "POST /v1/images/generations\n编辑：POST /v1/images/edits\n需本地 tela serve 与本机代理。",
        logo: "/icons/tela.svg",
        invertInDark: false,
        capability: "image",
        source: createCallScriptSource("image", imageBody),
    },
    {
        id: "tela-video",
        name: "tela 本地视频",
        description: "POST /v1/videos\n查询与下载：/{id}、/{id}/content\n自动按 17k+5 换算帧数。",
        logo: "/icons/tela.svg",
        invertInDark: false,
        capability: "video",
        source: createCallScriptSource("video", videoBody([])),
    },
    {
        id: "tela-video-upscale",
        name: "tela 视频（2× 放大）",
        description: "同上，并在生成后串联 SeedVR2 2× 放大。\n需要本机已放置 seedvr2 权重。",
        logo: "/icons/tela.svg",
        invertInDark: false,
        capability: "video",
        source: createCallScriptSource("video", videoBody(["upscaler=seedvr2"])),
    },
];

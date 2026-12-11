# tela 本地运行时

这个目录（`apps/tela-runtime`）提供两件事：

1. 一个**零依赖的本地服务**，让画布的设置页能安装/升级 tela、下载模型权重；
2. 一份**手动下载安装说明**，用于服务起不来、网络受限或想自己控制的情况。

tela 本体和模型都不入库，统一放在仓库根目录的 `runtime/tela`（已在 `.gitignore` 中忽略）。

```
runtime/tela/
├── bin/tela.exe            可执行文件
├── models/
│   ├── diffusion_models/   扩散模型（DiT）
│   ├── text_encoders/      文本编码器
│   ├── vae/                VAE 编解码
│   ├── loras/              LoRA 加速与风格
│   ├── model_patches/      模型补丁（ControlNet 等）
│   ├── latent_upscale_models/
│   └── plato_keys/
└── cache/
```

---

## 方式一：用设置页（推荐）

```bash
node apps/tela-runtime/server.mjs
```

服务默认监听 `127.0.0.1:23211`。然后在画布里打开「配置 → tela 运行时」：

- **安装 tela**：点一下，服务会去 GitHub 拉对应平台的发行包、解压到 `runtime/tela`；
- **检测更新**：对比本地版本与 GitHub 最新 release；
- **模型权重**：按目录列出 ModelScope 镜像里的全部文件，标出已就绪/未下载，点「下载」即可，支持断点续传。

> 浏览器本身写不了磁盘，所以这些操作都由这个本地服务完成，设置页只是发指令和看进度。

---

## 方式二：手动下载

适合服务起不来、或者想用下载工具（IDM、aria2、浏览器）自己下。

### 1. 下载 tela 可执行文件

从 GitHub Releases 取对应平台的包：

| 平台 | 文件 |
| --- | --- |
| Windows | `tela-windows-x86_64-cu134.zip`（CUDA 13.0+ 驱动）或 `-cu128` |
| Linux | `tela-linux-x86_64-cu134.tar.gz` 或 `-cu128` |

地址格式：

```
https://github.com/sfumato-ai/tela/releases/latest/download/tela-windows-x86_64-cu134.zip
```

**如果发行包下载很慢或直接超时**，说明 `objects.githubusercontent.com` 这个 CDN 被拦了。两个绕法：

- 用 GitHub API 的资源地址（同样是官方内容，走 `api.github.com`）：
  ```bash
  # 先查 asset id
  curl -s https://api.github.com/repos/sfumato-ai/tela/releases/latest \
    | grep -B2 -A2 '"name": "tela-windows-x86_64-cu134.zip"'
  # 再用 id 下载
  curl -L -H "Accept: application/octet-stream" \
    -o tela.zip https://api.github.com/repos/sfumato-ai/tela/releases/assets/<ASSET_ID>
  ```
- 或者挂代理后直接用上面的 releases 地址。

解压到 `runtime/tela`，确认结构里直接就是 `bin/`、`lib/`、`assets/`（不要多套一层目录）：

```bash
mkdir -p runtime/tela && tar -xf tela.zip -C runtime/tela
runtime/tela/bin/tela.exe --version      # Windows
runtime/tela/bin/tela --version          # Linux
```

版本对得上会输出类似 `sfumato tela 0.5.19 (abi v5)`。

### 2. 下载模型

镜像仓库：<https://www.modelscope.cn/models/leisongde/tela/tree/master/telamodels>

直链格式（**支持 Range，可以断点续传**）：

```
https://www.modelscope.cn/models/leisongde/tela/resolve/master/telamodels/<子目录>/<文件名>
```

命令行批量下载示例：

```bash
BASE=https://www.modelscope.cn/models/leisongde/tela/resolve/master/telamodels
M=runtime/tela/models

# 最小可用组合（出图 / 出视频各一套，按需取）
curl -L --create-dirs -C - -o $M/diffusion_models/minimax-h3-fl2va-int4.safetensors \
  "$BASE/diffusion_models/minimax-h3-fl2va-int4.safetensors"
curl -L --create-dirs -C - -o $M/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors \
  "$BASE/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
curl -L --create-dirs -C - -o $M/vae/minimax_h3_video_vae_int8_convrot.safetensors \
  "$BASE/vae/minimax_h3_video_vae_int8_convrot.safetensors"
curl -L --create-dirs -C - -o $M/vae/minimax_h3_audio_vae_fp32.safetensors \
  "$BASE/vae/minimax_h3_audio_vae_fp32.safetensors"
```

`-C -` 就是断点续传：中断后重跑同一条命令会接着下。

### 3. 完整清单

镜像里现有的全部文件（`telamodels/` 下）：

| 子目录 | 文件 | 大小 | 说明 |
| --- | --- | ---: | --- |
| `diffusion_models` | `minimax-h3-fl2va-int4.safetensors` | 11.78 GB | 文生视频 / 首尾帧，通用 INT4 |
| | `minimax-h3-ref2va-int4.safetensors` | 11.77 GB | 参考图换人，通用 INT4 |
| | `Minimax-h3_Singularity_ref2va_Pruned_v1.3_int8.safetensors` | 20.97 GB | INT8 高质量，`default.txt` 预设依赖它 |
| | `minimax_h3_fl2va_pruned_int8_convrot.safetensors` | 20.97 GB | INT8 文生视频 |
| | `minimax_h3_ref2va_pruned_int8_convrot.safetensors` | 20.97 GB | INT8 参考换人 |
| | `MiniMax_H3_FL2VA_pruned_nvfp4.safetensors` | 12.53 GB | 仅 Blackwell（sm_120/121） |
| | `MiniMax_H3_Ref2VA_pruned_nvfp4.safetensors` | 12.53 GB | 仅 Blackwell |
| `text_encoders` | `qwen3vl_32b_minimax_h3_int8_convrot.safetensors` | 27.14 GB | INT8 文本编码器 |
| `vae` | `minimax_h3_video_vae_int8_convrot.safetensors` | 2.81 GB | 视频解码（含编码器） |
| | `minimax_h3_video_vae_fp16.safetensors` | 5.21 GB | 视频解码 FP16 |
| | `minimax_h3_audio_vae_fp32.safetensors` | 0.61 GB | 音频（BigVGAN 32kHz 立体声） |
| `loras` | `minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors` | 1.96 GB | 8 步加速（文生视频） |
| | `minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors` | 1.96 GB | 4 步加速，更快 |
| | `minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors` | 1.96 GB | 8 步加速（换人） |
| | `pika_h3_flex_fl2va_v1_bf16.safetensors` | 1.96 GB | 6 步 LCM |
| | `pika_h3_flex_ref2va_v1_bf16.safetensors` | 1.96 GB | 6 步 LCM（换人） |
| | `pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors` | 2.19 GB | pi-H3 免解码器，需 INT8/BF16 底座 |
| | `codecopsd_minimax_h3_ref2va.safetensors` | 2.62 GB | 参考 token 压缩 |
| `latent_upscale_models` | `minimax_h3_latent_upscaler_3d_conv_v1_fp32.pth` | 1.38 GB | 潜空间放大（调用入口未文档化） |

> 注意：镜像里**没有** `ostris_h3_image_vae_fp16.safetensors`（2D 图像 VAE）、INT4 文本编码器、SeedVR2 与 RelayVSR 放大权重，这些需要从 Hugging Face 另行获取。国内访问 `huggingface.co` 通常不通，可用 `hf-mirror.com` 替换域名：
>
> ```
> https://hf-mirror.com/<org>/<repo>/resolve/main/<path>
> ```

### 4. 验证

```bash
TELA_MODELS=$(pwd)/runtime/tela/models runtime/tela/bin/tela.exe doctor
```

输出里应当能看到 GPU 架构（`sm_86`/`sm_89`/`sm_120`）、显存、以及已识别的 checkpoint 数量。

---

## 8GB 显存的最小可用组合

以 RTX 5060 8GB 实测为例，够跑通出图和出视频的最小集合约 **18 GB**：

| 用途 | 文件 | 大小 |
| --- | --- | ---: |
| 出视频 | `diffusion_models/minimax-h3-fl2va-int4.safetensors` | 11.78 GB |
| 文本编码 | `text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors` | 27.14 GB |

> 文本编码器有 27 GB，内存紧张时会走 mmap 流式加载，慢但能跑。若内存 ≤16 GB，建议改用 Hugging Face 上的 INT4 版（14.73 GB）。
>
> 出图还需要 `vae/ostris_h3_image_vae_fp16.safetensors`（1.17 GB，不在本镜像内）。

实测速度参考（RTX 5060 8GB）：出图 1024×1376 约 21–28 秒；10 秒视频（243 帧）约 8 分 50 秒。

---

## 常见问题

**发行包下载卡住不动**
CDN 被拦。用上面「GitHub API 资源地址」那个办法，或者挂代理。断掉的文件删掉重下，服务端下载支持续传。

**模型下到一半断了**
直链支持 Range，重跑同一条 `curl -C -` 命令会接着下。设置页的下载也会读已有文件大小续传。

**磁盘空间**
先确认剩余空间：完整镜像约 200 GB，最小组合约 18 GB。`runtime/tela` 可以整体挪到别的盘，用 `--root` 参数或 `TELA_RUNTIME_ROOT` 环境变量指过去。

**服务端口冲突**
```bash
node apps/tela-runtime/server.mjs --port 23212
```
端口变了要同步改 `packages/workbench/src/components/layout/config-tela.tsx` 里的 `RUNTIME_URL`。

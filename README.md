# dsh-vqa

用多模态模型（默认 MiMo v2.5，或任意 OpenAI 兼容端点）对项目效果做视觉问答检查的 DSH 插件。

## 能力

| 工具 | 说明 |
| --- | --- |
| `vqa_check` | 对图片/截图（本地路径、http(s) URL、data URL）做视觉问答检查，调用配置的多模态端点回答，报告 Markdown 落盘（默认 `~/.dsh/dsh-vqa/reports/`） |
| `vqa_screenshot` | 无头 Chrome 截图（URL 或本地 HTML/文件路径 → PNG），供 `vqa_check` 检查网页/项目界面效果 |
| `vqa_history` | 列出历史检查报告（按时间倒序、可限条数） |
| `vqa_compare` | 两张图片对比检查（同一次多模态调用，多图输入） |

## 安装

注入式插件，通过 dsh-super-injector 运行时注入后即可用（host + UI 一注入即生效）。

## 配置

在 **Settings → vqa 视觉检查** 面板填写（API 信息仅存本机 dsh 设置，不写入项目文件）：

| 字段 | 说明 |
| --- | --- |
| API 地址 `baseURL` | OpenAI 兼容 base URL（自动拼接 `/chat/completions`）。MiMo 官方 `https://api.mimo.mi.com/v1`；DeepInfra `https://api.deepinfra.com/v1/openai`；本地 Ollama `http://localhost:11434/v1` |
| API 密钥 `apiKey` | secret 角色，仅存本机设置；留空回退环境变量 `DSH_VQA_API_KEY` / `MIMO_API_KEY` / `DEEPINFRA_API_KEY`；本地无鉴权端点可留空 |
| 模型 `model` | MiMo v2.5：`XiaomiMiMo/MiMo-V2.5`；也可用任意 OpenAI 兼容视觉模型 id |
| 最大输出 token `maxTokens` | 默认 2048 |
| 请求超时（毫秒）`timeoutMs` | 默认 60000 |
| 图片大小上限（字节）`maxImageBytes` | 默认 10MB |
| Chrome 路径 `chromePath` | 留空自动探测常见安装位置 |
| 报告目录 `reportsDir` | 留空 = `~/.dsh/dsh-vqa/reports` |
| 截图目录 `screenshotsDir` | 留空 = `~/.dsh/dsh-vqa/screenshots` |

> **注意**：DSH Web 设置页仅展示 `dsh-host-apiproxy/lib/index.js` 的 `WEB_SETTINGS_NAMESPACES` 白名单内的 namespace。要让本插件设置面板在设置页可见，需把 `dsh-vqa` 加进该数组（`dsh-vision` 同理已在其内）。

## 使用示例

```text
用 vqa_screenshot 对 http://127.0.0.1:62640 截图，再用 vqa_check 问：
「布局是否对齐？列出所有可见文字」
```

## 构建

```bash
npm install        # 需 junction 到 .deps 的 @deepseek-ai 类型源
npm run build      # tsc -p tsconfig.json
```

## 端到端自检

```bash
node selftest/run.mjs    # 截图 → VLM 问答 → 报告落盘
node selftest/run2.mjs   # compare 双图 + history 列表
```

## 许可证

BSD-3-Clause

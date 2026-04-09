# Sim AI Color

一个零依赖的 Node Web 原型：

- 三个可切换的手机模拟界面：`小红书`、`微信聊天`、`桌面`
- 浏览器内可点击、拖动、滚动
- 录制 10 秒交互事件
- 将交互记录发送到 `Ollama / OpenAI 兼容 API`
- 获取结构化判断：用户在使用什么界面、心情如何、建议的 LED 颜色
- 按 [`docs/api.md`](/docs/api.md) 里的接口调用 LED 设备

## 运行

```bash
npm start
```

默认启动地址：

```text
http://localhost:3000
```

## 配置

页面内可直接配置：

- `模型 API Base URL`
  - Ollama 常见写法：`http://127.0.0.1:11434`
  - OpenAI 常见写法：`https://api.openai.com` 或 `https://api.openai.com/v1`
- `模型名称`
- `API Key`
- `LED Base URL`
  - 例如：`http://192.168.1.50`

配置会保存在浏览器 `localStorage`。

## 说明

- 模型接口使用 OpenAI 兼容的 `chat completions`
- 前端只负责录制和展示，后端负责转发模型请求与 LED 请求，便于规避浏览器跨域限制
- LED 更新使用：

```text
POST /api/led?power=on&brightness=...&r=...&g=...&b=...
```

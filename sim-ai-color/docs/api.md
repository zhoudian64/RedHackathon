# LED HTTP API

这个文档描述设备侧当前已经实现的 HTTP 接口，用于控制 LED 状态。

## 基本信息

- 默认端口：`80`
- 配置项：`Example Configuration -> HTTP server port`
- 基础地址：`http://<device-ip>:<port>`
- 内容类型：
  - `/` 返回 `text/html`
  - `/api/led` 返回 `application/json`

设备成功连上 Wi‑Fi 后，会在串口日志中打印 IP 地址。

## 接口列表

### `GET /`

返回一个内置的控制页面，浏览器可直接打开。

用途：

- 查看当前 LED 状态
- 调整开关
- 调整亮度
- 调整 RGB 颜色

示例：

```http
GET / HTTP/1.1
Host: 192.168.1.50
```

### `GET /api/led`

读取当前 LED 状态。

示例请求：

```http
GET /api/led HTTP/1.1
Host: 192.168.1.50
```

成功响应：

```json
{
  "power": true,
  "brightness": 128,
  "r": 255,
  "g": 32,
  "b": 0
}
```

字段说明：

- `power`：是否点亮，布尔值
- `brightness`：亮度，范围 `0-255`
- `r`：红色通道，范围 `0-255`
- `g`：绿色通道，范围 `0-255`
- `b`：蓝色通道，范围 `0-255`

### `POST /api/led`

更新 LED 状态。

当前实现通过 URL query 参数传参，不读取 JSON body。

示例请求：

```http
POST /api/led?power=on&brightness=128&r=255&g=32&b=0 HTTP/1.1
Host: 192.168.1.50
```

也可以用 `curl`：

```bash
curl -X POST "http://192.168.1.50/api/led?power=on&brightness=128&r=255&g=32&b=0"
```

成功响应：

```json
{
  "power": true,
  "brightness": 128,
  "r": 255,
  "g": 32,
  "b": 0
}
```

## 请求参数

所有参数都是可选的；未提供的字段保持当前值不变。

### `power`

类型：字符串

允许值：

- `on`
- `off`
- `true`
- `false`
- `1`
- `0`

说明：

- `on` / `true` / `1` 表示开启
- `off` / `false` / `0` 表示关闭
- 大小写不敏感

### `brightness`

类型：整数

范围：

- `0-255`

### `r`

类型：整数

范围：

- `0-255`

### `g`

类型：整数

范围：

- `0-255`

### `b`

类型：整数

范围：

- `0-255`

## 错误响应

参数非法时，服务返回 `400 Bad Request` 和纯文本错误消息。

示例：

```http
POST /api/led?brightness=300 HTTP/1.1
Host: 192.168.1.50
```

响应：

```text
invalid brightness
```

当前已实现的错误文本包括：

- `invalid power`
- `invalid brightness`
- `invalid r`
- `invalid g`
- `invalid b`

## 行为说明

- `power=false` 时，LED 输出关闭，但内部仍保留最近一次的 `brightness` 和 `r/g/b` 状态。
- 下次重新打开 `power` 时，会按保存的亮度和颜色恢复。
- 对普通 GPIO LED：
  - 只有开关语义有效
  - `brightness` 和 `r/g/b` 只会保存在状态里，不会产生真实的亮度和颜色变化
- 对可编址 RGB LED：
  - 实际输出颜色会按 `brightness` 对 `r/g/b` 做缩放
  - 缩放公式等价于：`channel_out = channel * brightness / 255`

## 调用示例

关闭 LED：

```bash
curl -X POST "http://192.168.1.50/api/led?power=off"
```

设置为白色半亮：

```bash
curl -X POST "http://192.168.1.50/api/led?power=on&brightness=128&r=255&g=255&b=255"
```

设置为红色全亮：

```bash
curl -X POST "http://192.168.1.50/api/led?power=on&brightness=255&r=255&g=0&b=0"
```

只改蓝色通道，其他值保持不变：

```bash
curl -X POST "http://192.168.1.50/api/led?b=255"
```

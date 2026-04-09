# BLE/WLAN IMU Data Pipeline

这个工程给你的设备侧数据链路准备了三个独立程序：

1. `receiver`：接收来自 BLE / WLAN 的原始 LSM6DSOX 数据并按会话落盘。
2. `labeler`：读取录制会话，人工标注点击 / 滑动时间段和屏幕区域。
3. `trainer`：把原始数据和标签切窗，训练一个可先跑通的基线模型。

当前实现优先保证流程跑通，先解决“采集 -> 标注 -> 训练”闭环。模型部分使用纯 Python 的最近质心分类器，方便后续移植到嵌入式侧。

## 数据目录

每次录制会生成一个会话目录：

```text
data/
  20260408_101530_phone_back/
    metadata.json
    samples.jsonl
    labels.jsonl
```

字段约定：

- `samples.jsonl`：每行一个 IMU 样本，核心字段包括 `t_ms`、`ax`、`ay`、`az`、`gx`、`gy`、`gz`。
- `labels.jsonl`：每行一个标注片段，核心字段包括 `start_ms`、`end_ms`、`gesture`、`zone`。

## 设备侧建议数据格式

无论 BLE 还是 WLAN，建议都发 JSON。单条样本示例：

```json
{
  "device_ts_ms": 123456,
  "ax": -0.12,
  "ay": 0.03,
  "az": 0.98,
  "gx": 12.4,
  "gy": -5.1,
  "gz": 0.8
}
```

批量样本也支持：

```json
{
  "samples": [
    {"device_ts_ms": 123456, "ax": 0.1, "ay": 0.2, "az": 0.9, "gx": 1, "gy": 2, "gz": 3},
    {"device_ts_ms": 123466, "ax": 0.1, "ay": 0.2, "az": 0.9, "gx": 1, "gy": 2, "gz": 3}
  ]
}
```

## 安装

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
```

如果你需要桌面 BLE 接入，再额外安装：

```bash
pip install bleak
```

## 程序 1：接收程序

WLAN UDP：

```bash
python3 -m ble_recv.receiver udp --host 0.0.0.0 --port 9000 --session-name phone_back
```

WLAN TCP：

```bash
python3 -m ble_recv.receiver tcp --host 0.0.0.0 --port 9000 --session-name phone_back
```

BLE：

```bash
python3 -m ble_recv.receiver ble \
  --address AA:BB:CC:DD:EE:FF \
  --characteristic 0000ffe1-0000-1000-8000-00805f9b34fb \
  --session-name phone_back
```

说明：

- WLAN 模式下每个包都可以是单个 JSON 或包含 `samples` 数组的 JSON。
- TCP 模式下支持 NDJSON，一行一个 JSON。
- BLE 模式假设通知内容是 UTF-8 JSON；如果不是 JSON，会以十六进制原始负载保存。

## 程序 2：标注程序

```bash
python3 -m ble_recv.labeler --data-root ./data
```

这个工具是一个 Tk 桌面 GUI，支持：

- 选择录制会话
- 查看时间段内的 `ax/ay/az` 波形
- 设置标注区间
- 填写 `gesture` 和 `zone`
- 保存为 `labels.jsonl`

推荐的 `gesture`：

- `tap`
- `swipe`
- `press`
- `idle`

推荐的 `zone`：

- `top_left`
- `top_right`
- `center`
- `bottom_left`
- `bottom_right`

## 程序 3：训练程序

```bash
python3 -m ble_recv.trainer \
  --data-root ./data \
  --target gesture \
  --model-out ./artifacts/gesture_centroid_model.json
```

可选目标：

- `gesture`
- `zone`

训练输出：

- 控制台打印样本数和准确率
- 导出一个 JSON 模型，包含各类别质心和特征定义

## 建议的下一步

当前版本适合作为第一阶段数据流水线。等你采到第一批数据后，下一步通常是：

1. 把 `zone` 从 5 类扩大到更细的屏幕网格。
2. 在训练程序里加入频域特征和滑动方向特征。
3. 再决定是继续做离散分类，还是改成回归预测屏幕坐标。


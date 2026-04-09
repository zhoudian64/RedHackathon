| Supported Targets | ESP32 | ESP32-C2 | ESP32-C3 | ESP32-C5 | ESP32-C6 | ESP32-C61 | ESP32-H2 | ESP32-H21 | ESP32-P4 | ESP32-S2 | ESP32-S3 |
| ----------------- | ----- | -------- | -------- | -------- | -------- | --------- | -------- | --------- | -------- | -------- | -------- |

# IMU + LED HTTP Control

(See the README.md file in the upper level 'examples' directory for more information about examples.)

这个工程当前做两件事：

* 通过 I2C 读取 LSM6DSOX IMU，并通过 UDP 持续发出采样数据
* 连接 Wi‑Fi 后启动一个 HTTP 服务器，用来控制 LED 开关、颜色和亮度

如果你使用的是可编址灯珠，例如 WS2812，颜色和亮度会完整生效；如果使用的是普通 GPIO LED，则 HTTP 控制只体现为开/关。

## How to Use Example

Before project configuration and build, be sure to set the correct chip target using `idf.py set-target <chip_name>`.

### Hardware Required

* A development board with normal LED or addressable LED on-board (e.g., ESP32-S3-DevKitC, ESP32-C6-DevKitC etc.)
* A USB cable for Power supply and programming

See [Development Boards](https://www.espressif.com/en/products/devkits) for more information about it.

### Configure the Project

Open the project configuration menu (`idf.py menuconfig`).

In the `Example Configuration` menu:

* Select the LED type in the `Blink LED type` option.
  * Use `GPIO` for regular LED
  * Use `LED strip` for addressable LED
* If the LED type is `LED strip`, select the backend peripheral
  * `RMT` is only available for ESP targets with RMT peripheral supported
  * `SPI` is available for all ESP targets
* Set the GPIO number used for the signal in the `Blink GPIO number` option.
* Set `Wi-Fi SSID` and `Wi-Fi password`
* Set `Sensor server IP`, `Sensor server port`, and `Sensor send period in ms`
* Optionally change `HTTP server port` if port 80 is not convenient

### Build and Flash

Run `idf.py -p PORT flash monitor` to build, flash and monitor the project.

(To exit the serial monitor, type ``Ctrl-]``.)

See the [Getting Started Guide](https://docs.espressif.com/projects/esp-idf/en/latest/get-started/index.html) for full steps to configure and use ESP-IDF to build projects.

### LED HTTP Control

设备连上 Wi‑Fi 后，串口日志会打印获取到的 IP。浏览器直接访问：

```text
http://<device-ip>/
```

页面会提供 LED 开关、亮度和 RGB 滑块。

也可以直接调用接口：

```bash
curl http://<device-ip>/api/led
curl -X POST "http://<device-ip>/api/led?power=on&brightness=128&r=255&g=32&b=0"
```

返回示例：

```json
{"power":true,"brightness":128,"r":255,"g":32,"b":0}
```

## Example Output

As you run the example, you will see the LED blinking, according to the previously defined period. For the addressable LED, you can also change the LED color by setting the `led_strip_set_pixel(led_strip, 0, 16, 16, 16);` (LED Strip, Pixel Number, Red, Green, Blue) with values from 0 to 255 in the [source file](main/blink_example_main.c).

```text
I (315) example: Example configured to blink addressable LED!
I (325) example: Turning the LED OFF!
I (1325) example: Turning the LED ON!
I (2325) example: Turning the LED OFF!
I (3325) example: Turning the LED ON!
I (4325) example: Turning the LED OFF!
I (5325) example: Turning the LED ON!
I (6325) example: Turning the LED OFF!
I (7325) example: Turning the LED ON!
I (8325) example: Turning the LED OFF!
```

Note: The color order could be different according to the LED model.

The pixel number indicates the pixel position in the LED strip. For a single LED, use 0.

## Troubleshooting

* If the LED isn't blinking, check the GPIO or the LED type selection in the `Example Configuration` menu.

For any technical queries, please open an [issue](https://github.com/espressif/esp-idf/issues) on GitHub. We will get back to you soon.

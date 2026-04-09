/* IMU UDP + HTTP LED control on ESP32 */
#include <ctype.h>
#include <errno.h>
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/param.h>
#include <sys/socket.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_event.h"
#include "esp_check.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "led_strip.h"
#include "nvs_flash.h"
#include "sdkconfig.h"

static const char *TAG = "imu_led";

#define BLINK_GPIO CONFIG_BLINK_GPIO
#define LED_MAX_CHANNEL 255

#define IMU_SDA_GPIO    CONFIG_IMU_SDA_GPIO
#define IMU_SCL_GPIO    CONFIG_IMU_SCL_GPIO
#define IMU_ADDR        0x6A
#define IMU_I2C_PORT    I2C_NUM_0
#define IMU_I2C_FREQ_HZ 400000
#define IMU_I2C_TIMEOUT_MS 10
#define UDP_SAMPLE_ENTRY_MAX_BYTES 128
#define UDP_PAYLOAD_MAX 1400

#define REG_WHO_AM_I 0x0F
#define REG_OUTX_L_G 0x22
#define REG_CTRL1_XL 0x10
#define REG_CTRL2_G  0x11
#define REG_CTRL3_C  0x12
#define REG_STATUS   0x1E
#define REG_OUTX_L_A 0x28

#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAIL_BIT      BIT1
#define WIFI_MAX_RETRY     10

#define IMU_ACCEL_SENSITIVITY_G_PER_LSB (0.061f / 1000.0f)
#define IMU_GYRO_SENSITIVITY_DPS_PER_LSB (70.0f / 1000.0f)

typedef struct {
    int64_t device_ts_ms;
    float ax;
    float ay;
    float az;
    float gx;
    float gy;
    float gz;
} imu_sample_t;

typedef struct {
    bool power;
    uint8_t brightness;
    uint8_t red;
    uint8_t green;
    uint8_t blue;
} led_state_t;

static i2c_master_bus_handle_t s_i2c_bus;
static i2c_master_dev_handle_t s_imu_dev;
static EventGroupHandle_t s_wifi_event_group;
static SemaphoreHandle_t s_led_lock;
static led_state_t s_led_state = {
    .power = true,
    .brightness = 64,
    .red = 255,
    .green = 255,
    .blue = 255,
};
static int s_wifi_retry_num;
static httpd_handle_t s_http_server;

#if CONFIG_BLINK_LED_STRIP
static led_strip_handle_t s_led_strip;
#endif

static void wifi_event_handler(void *arg, esp_event_base_t event_base,
                               int32_t event_id, void *event_data)
{
    (void)arg;
    (void)event_data;

    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
        return;
    }

    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        if (s_wifi_retry_num < WIFI_MAX_RETRY) {
            esp_wifi_connect();
            s_wifi_retry_num++;
            ESP_LOGW(TAG, "Wi-Fi disconnected, retry %d/%d", s_wifi_retry_num, WIFI_MAX_RETRY);
        } else {
            xEventGroupSetBits(s_wifi_event_group, WIFI_FAIL_BIT);
        }
        return;
    }

    if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)event_data;
        s_wifi_retry_num = 0;
        xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
        ESP_LOGI(TAG, "Wi-Fi connected, IP=" IPSTR, IP2STR(&event->ip_info.ip));
    }
}

static esp_err_t imu_write(uint8_t reg, uint8_t val)
{
    uint8_t buf[2] = {reg, val};
    return i2c_master_transmit(s_imu_dev, buf, sizeof(buf), IMU_I2C_TIMEOUT_MS);
}

static esp_err_t imu_read(uint8_t reg, uint8_t *data, size_t len)
{
    return i2c_master_transmit_receive(s_imu_dev, &reg, 1, data, len, IMU_I2C_TIMEOUT_MS);
}

static void i2c_scan(void)
{
    ESP_LOGI(TAG, "Scanning I2C bus...");
    for (uint8_t addr = 1; addr < 127; addr++) {
        if (i2c_master_probe(s_i2c_bus, addr, IMU_I2C_TIMEOUT_MS) == ESP_OK) {
            ESP_LOGI(TAG, "  Found device at 0x%02X", addr);
        }
    }
    ESP_LOGI(TAG, "Scan done.");
}

static esp_err_t imu_init(void)
{
    uint8_t who = 0;
    esp_err_t ret = imu_read(REG_WHO_AM_I, &who, 1);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "I2C read failed (err=0x%x). Running bus scan:", ret);
        i2c_scan();
        return ESP_FAIL;
    }
    if (who != 0x6C) {
        ESP_LOGE(TAG, "LSM6DSOX not found (WHO_AM_I=0x%02X, expected 0x6C)", who);
        return ESP_FAIL;
    }

    ESP_ERROR_CHECK(imu_write(REG_CTRL3_C, 0x44));
    ESP_ERROR_CHECK(imu_write(REG_CTRL1_XL, 0x68)); /* accel 416 Hz, ±4 g */
    ESP_ERROR_CHECK(imu_write(REG_CTRL2_G, 0x6C));  /* gyro  416 Hz, ±2000 dps */
    ESP_LOGI(TAG, "LSM6DSOX initialized");
    return ESP_OK;
}

static bool imu_data_ready(void)
{
    uint8_t status = 0;
    if (imu_read(REG_STATUS, &status, 1) != ESP_OK) {
        return false;
    }
    /* bit 0 = accel ready, bit 1 = gyro ready; wait for both */
    return (status & 0x03) == 0x03;
}

static bool imu_read_sample(imu_sample_t *sample)
{
    uint8_t raw[12]; /* gyro (0x22-0x27) + accel (0x28-0x2D) contiguous */

    if (!imu_data_ready()) {
        return false;
    }

    if (imu_read(REG_OUTX_L_G, raw, sizeof(raw)) != ESP_OK) {
        return false;
    }

    int16_t gx_raw = (int16_t)((raw[1]  << 8) | raw[0]);
    int16_t gy_raw = (int16_t)((raw[3]  << 8) | raw[2]);
    int16_t gz_raw = (int16_t)((raw[5]  << 8) | raw[4]);
    int16_t ax_raw = (int16_t)((raw[7]  << 8) | raw[6]);
    int16_t ay_raw = (int16_t)((raw[9]  << 8) | raw[8]);
    int16_t az_raw = (int16_t)((raw[11] << 8) | raw[10]);

    sample->device_ts_ms = esp_timer_get_time() / 1000;
    sample->gx = (float)gx_raw * IMU_GYRO_SENSITIVITY_DPS_PER_LSB;
    sample->gy = (float)gy_raw * IMU_GYRO_SENSITIVITY_DPS_PER_LSB;
    sample->gz = (float)gz_raw * IMU_GYRO_SENSITIVITY_DPS_PER_LSB;
    sample->ax = (float)ax_raw * IMU_ACCEL_SENSITIVITY_G_PER_LSB;
    sample->ay = (float)ay_raw * IMU_ACCEL_SENSITIVITY_G_PER_LSB;
    sample->az = (float)az_raw * IMU_ACCEL_SENSITIVITY_G_PER_LSB;
    return true;
}

static uint8_t scale_channel(uint8_t value, uint8_t brightness)
{
    return (uint8_t)((value * brightness) / LED_MAX_CHANNEL);
}

static esp_err_t led_render(const led_state_t *state)
{
#if CONFIG_BLINK_LED_STRIP
    uint8_t red = 0;
    uint8_t green = 0;
    uint8_t blue = 0;

    if (state->power) {
        red = scale_channel(state->red, state->brightness);
        green = scale_channel(state->green, state->brightness);
        blue = scale_channel(state->blue, state->brightness);
    }

    for (int i = 0; i < CONFIG_BLINK_LED_COUNT; i++) {
        ESP_RETURN_ON_ERROR(led_strip_set_pixel(s_led_strip, i, red, green, blue), TAG,
                            "failed to set pixel");
    }
    return led_strip_refresh(s_led_strip);
#else
    int level = (state->power && state->brightness > 0) ? 1 : 0;
    return gpio_set_level(BLINK_GPIO, level);
#endif
}

static esp_err_t led_apply_state(const led_state_t *new_state)
{
    esp_err_t ret;

    xSemaphoreTake(s_led_lock, portMAX_DELAY);
    s_led_state = *new_state;
    ret = led_render(&s_led_state);
    xSemaphoreGive(s_led_lock);

    if (ret == ESP_OK) {
        ESP_LOGI(TAG, "LED state power=%d brightness=%u rgb=(%u,%u,%u)",
                 s_led_state.power, s_led_state.brightness,
                 s_led_state.red, s_led_state.green, s_led_state.blue);
    }
    return ret;
}

static void led_get_state(led_state_t *out_state)
{
    xSemaphoreTake(s_led_lock, portMAX_DELAY);
    *out_state = s_led_state;
    xSemaphoreGive(s_led_lock);
}

static void configure_led(void)
{
#if CONFIG_BLINK_LED_STRIP
    led_strip_config_t strip_config = {
        .strip_gpio_num = BLINK_GPIO,
        .max_leds = CONFIG_BLINK_LED_COUNT,
    };
#if CONFIG_BLINK_LED_STRIP_BACKEND_RMT
    led_strip_rmt_config_t rmt_config = {
        .resolution_hz = 10 * 1000 * 1000,
        .flags.with_dma = false,
    };
    ESP_ERROR_CHECK(led_strip_new_rmt_device(&strip_config, &rmt_config, &s_led_strip));
#elif CONFIG_BLINK_LED_STRIP_BACKEND_SPI
    led_strip_spi_config_t spi_config = {
        .spi_bus = SPI2_HOST,
        .flags.with_dma = true,
    };
    ESP_ERROR_CHECK(led_strip_new_spi_device(&strip_config, &spi_config, &s_led_strip));
#else
#error "unsupported LED strip backend"
#endif
    ESP_ERROR_CHECK(led_strip_clear(s_led_strip));
#else
    gpio_config_t io_config = {
        .pin_bit_mask = 1ULL << BLINK_GPIO,
        .mode = GPIO_MODE_OUTPUT,
    };
    ESP_ERROR_CHECK(gpio_config(&io_config));
#endif

    s_led_lock = xSemaphoreCreateMutex();
    assert(s_led_lock != NULL);
    ESP_ERROR_CHECK(led_apply_state(&s_led_state));
}

static void configure_imu(void)
{
    i2c_master_bus_config_t bus_config = {
        .i2c_port = IMU_I2C_PORT,
        .sda_io_num = IMU_SDA_GPIO,
        .scl_io_num = IMU_SCL_GPIO,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    i2c_device_config_t dev_config = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = IMU_ADDR,
        .scl_speed_hz = IMU_I2C_FREQ_HZ,
    };

    ESP_ERROR_CHECK(i2c_new_master_bus(&bus_config, &s_i2c_bus));
    ESP_ERROR_CHECK(i2c_master_bus_add_device(s_i2c_bus, &dev_config, &s_imu_dev));
    ESP_ERROR_CHECK(imu_init());
}

static void configure_wifi(void)
{
    if (strlen(CONFIG_WIFI_SSID) == 0) {
        ESP_LOGE(TAG, "Wi-Fi SSID is empty. Configure Example Configuration -> Wi-Fi SSID.");
        ESP_ERROR_CHECK(ESP_ERR_INVALID_STATE);
    }

    s_wifi_event_group = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));

    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL, NULL));

    wifi_config_t wifi_config = {
        .sta = {
            .threshold.authmode = WIFI_AUTH_WPA2_PSK,
            .pmf_cfg = {
                .capable = true,
                .required = false,
            },
        },
    };
    strlcpy((char *)wifi_config.sta.ssid, CONFIG_WIFI_SSID, sizeof(wifi_config.sta.ssid));
    strlcpy((char *)wifi_config.sta.password, CONFIG_WIFI_PASSWORD, sizeof(wifi_config.sta.password));

    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi_config));
    ESP_ERROR_CHECK(esp_wifi_start());

    EventBits_t bits = xEventGroupWaitBits(
        s_wifi_event_group,
        WIFI_CONNECTED_BIT | WIFI_FAIL_BIT,
        pdFALSE,
        pdFALSE,
        portMAX_DELAY);

    if (bits & WIFI_CONNECTED_BIT) {
        ESP_LOGI(TAG, "Connected to AP \"%s\"", CONFIG_WIFI_SSID);
        return;
    }

    ESP_LOGE(TAG, "Failed to connect to AP \"%s\"", CONFIG_WIFI_SSID);
    ESP_ERROR_CHECK(ESP_FAIL);
}

static esp_err_t get_query_value(httpd_req_t *req, const char *key, char *value, size_t value_len)
{
    size_t query_len = httpd_req_get_url_query_len(req);
    if (query_len == 0) {
        return ESP_ERR_NOT_FOUND;
    }

    char query[256];
    if (query_len >= sizeof(query)) {
        return ESP_ERR_INVALID_SIZE;
    }

    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK) {
        return ESP_FAIL;
    }

    return httpd_query_key_value(query, key, value, value_len);
}

static bool parse_u8(const char *text, uint8_t *out_value)
{
    char *end = NULL;
    long value = strtol(text, &end, 10);
    if (end == text || *end != '\0' || value < 0 || value > 255) {
        return false;
    }
    *out_value = (uint8_t)value;
    return true;
}

static bool equals_ignore_case(const char *lhs, const char *rhs)
{
    while (*lhs != '\0' && *rhs != '\0') {
        if (tolower((unsigned char)*lhs) != tolower((unsigned char)*rhs)) {
            return false;
        }
        lhs++;
        rhs++;
    }
    return *lhs == '\0' && *rhs == '\0';
}

static esp_err_t send_led_state_json(httpd_req_t *req)
{
    led_state_t state;
    char response[128];

    led_get_state(&state);
    int len = snprintf(response, sizeof(response),
                       "{\"power\":%s,\"brightness\":%u,\"r\":%u,\"g\":%u,\"b\":%u}",
                       state.power ? "true" : "false",
                       state.brightness, state.red, state.green, state.blue);
    if (len <= 0 || len >= (int)sizeof(response)) {
        return ESP_FAIL;
    }

    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, response, len);
}

static esp_err_t led_get_handler(httpd_req_t *req)
{
    return send_led_state_json(req);
}

static esp_err_t led_post_handler(httpd_req_t *req)
{
    led_state_t state;
    char value[16];

    led_get_state(&state);

    if (get_query_value(req, "power", value, sizeof(value)) == ESP_OK) {
        if (equals_ignore_case(value, "on") || strcmp(value, "1") == 0 ||
            equals_ignore_case(value, "true")) {
            state.power = true;
        } else if (equals_ignore_case(value, "off") || strcmp(value, "0") == 0 ||
                   equals_ignore_case(value, "false")) {
            state.power = false;
        } else {
            httpd_resp_set_status(req, "400 Bad Request");
            return httpd_resp_sendstr(req, "invalid power");
        }
    }

    if (get_query_value(req, "brightness", value, sizeof(value)) == ESP_OK &&
        !parse_u8(value, &state.brightness)) {
        httpd_resp_set_status(req, "400 Bad Request");
        return httpd_resp_sendstr(req, "invalid brightness");
    }
    if (get_query_value(req, "r", value, sizeof(value)) == ESP_OK && !parse_u8(value, &state.red)) {
        httpd_resp_set_status(req, "400 Bad Request");
        return httpd_resp_sendstr(req, "invalid r");
    }
    if (get_query_value(req, "g", value, sizeof(value)) == ESP_OK && !parse_u8(value, &state.green)) {
        httpd_resp_set_status(req, "400 Bad Request");
        return httpd_resp_sendstr(req, "invalid g");
    }
    if (get_query_value(req, "b", value, sizeof(value)) == ESP_OK && !parse_u8(value, &state.blue)) {
        httpd_resp_set_status(req, "400 Bad Request");
        return httpd_resp_sendstr(req, "invalid b");
    }

    ESP_RETURN_ON_ERROR(led_apply_state(&state), TAG, "failed to update LED");
    return send_led_state_json(req);
}

static esp_err_t root_get_handler(httpd_req_t *req)
{
    static const char page[] =
        "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        "<title>LED Control</title><style>"
        "body{font-family:Helvetica,Arial,sans-serif;background:#101418;color:#f3f4f6;margin:0;padding:24px}"
        ".card{max-width:520px;margin:0 auto;background:#182028;border-radius:16px;padding:20px}"
        "label{display:block;margin:14px 0 6px}.row{display:flex;gap:12px;align-items:center}"
        "input[type=range]{width:100%}button{border:0;border-radius:999px;padding:12px 18px;background:#38bdf8;color:#001018;font-weight:700}"
        "#swatch{width:100%;height:80px;border-radius:12px;margin:16px 0;background:#fff}</style></head><body>"
        "<div class=\"card\"><h1>ESP LED</h1><p>调颜色、亮度和开关。</p><div id=\"swatch\"></div>"
        "<label><input id=\"power\" type=\"checkbox\" checked> Power</label>"
        "<label>Brightness <span id=\"brightnessValue\"></span></label><input id=\"brightness\" type=\"range\" min=\"0\" max=\"255\">"
        "<label>Red <span id=\"rValue\"></span></label><input id=\"r\" type=\"range\" min=\"0\" max=\"255\">"
        "<label>Green <span id=\"gValue\"></span></label><input id=\"g\" type=\"range\" min=\"0\" max=\"255\">"
        "<label>Blue <span id=\"bValue\"></span></label><input id=\"b\" type=\"range\" min=\"0\" max=\"255\">"
        "<div class=\"row\"><button id=\"apply\">Apply</button><span id=\"status\"></span></div></div>"
        "<script>"
        "const powerEl=document.getElementById('power');const brightnessEl=document.getElementById('brightness');"
        "const redEl=document.getElementById('r');const greenEl=document.getElementById('g');const blueEl=document.getElementById('b');"
        "const swatchEl=document.getElementById('swatch');const statusEl=document.getElementById('status');const applyButton=document.getElementById('apply');"
        "const ids=['brightness','r','g','b'];"
        "function refreshLabels(){ids.forEach(id=>document.getElementById(id+'Value').textContent=document.getElementById(id).value);"
        "const color=`rgb(${redEl.value},${greenEl.value},${blueEl.value})`;swatchEl.style.background=powerEl.checked?color:'#000';"
        "swatchEl.style.opacity=(brightnessEl.value/255).toFixed(2);}"
        "async function loadState(){const res=await fetch('/api/led');const s=await res.json();powerEl.checked=s.power;brightnessEl.value=s.brightness;"
        "redEl.value=s.r;greenEl.value=s.g;blueEl.value=s.b;refreshLabels();}"
        "async function applyState(){statusEl.textContent='Saving...';const q=`/api/led?power=${powerEl.checked?'on':'off'}&brightness=${brightnessEl.value}&r=${redEl.value}&g=${greenEl.value}&b=${blueEl.value}`;"
        "const res=await fetch(q,{method:'POST'});statusEl.textContent=res.ok?'Saved':'Failed';if(res.ok){refreshLabels();}}"
        "ids.forEach(id=>document.getElementById(id).addEventListener('input',refreshLabels));powerEl.addEventListener('change',refreshLabels);applyButton.addEventListener('click',applyState);loadState();"
        "</script></body></html>";

    httpd_resp_set_type(req, "text/html; charset=utf-8");
    return httpd_resp_send(req, page, HTTPD_RESP_USE_STRLEN);
}

static void start_http_server(void)
{
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.server_port = CONFIG_HTTP_SERVER_PORT;

    ESP_ERROR_CHECK(httpd_start(&s_http_server, &config));

    httpd_uri_t root_uri = {
        .uri = "/",
        .method = HTTP_GET,
        .handler = root_get_handler,
    };
    httpd_uri_t led_get_uri = {
        .uri = "/api/led",
        .method = HTTP_GET,
        .handler = led_get_handler,
    };
    httpd_uri_t led_post_uri = {
        .uri = "/api/led",
        .method = HTTP_POST,
        .handler = led_post_handler,
    };

    ESP_ERROR_CHECK(httpd_register_uri_handler(s_http_server, &root_uri));
    ESP_ERROR_CHECK(httpd_register_uri_handler(s_http_server, &led_get_uri));
    ESP_ERROR_CHECK(httpd_register_uri_handler(s_http_server, &led_post_uri));
    ESP_LOGI(TAG, "HTTP LED control ready on port %d", CONFIG_HTTP_SERVER_PORT);
}

static void udp_sender_task(void *arg)
{
    char payload[UDP_PAYLOAD_MAX];
    char entry[UDP_SAMPLE_ENTRY_MAX_BYTES];
    imu_sample_t sample;
    struct sockaddr_in dest_addr = {
        .sin_family = AF_INET,
        .sin_port = htons(CONFIG_SENSOR_SERVER_PORT),
    };

    (void)arg;

    if (inet_pton(AF_INET, CONFIG_SENSOR_SERVER_IP, &dest_addr.sin_addr) != 1) {
        ESP_LOGE(TAG, "Invalid server IP: %s", CONFIG_SENSOR_SERVER_IP);
        vTaskDelete(NULL);
        return;
    }

    uint32_t read_ok = 0;
    uint32_t send_ok = 0;
    int64_t last_report_us = esp_timer_get_time();

    int sock = -1;
    size_t pos = 0;   /* current write position in payload */
    int samples = 0;  /* samples in current payload */

    while (1) {
        if (sock < 0) {
            sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
            if (sock < 0) {
                ESP_LOGE(TAG, "Unable to create UDP socket: errno=%d", errno);
                vTaskDelay(pdMS_TO_TICKS(2000));
                continue;
            }
            ESP_LOGI(TAG, "Sending IMU samples to %s:%d",
                     CONFIG_SENSOR_SERVER_IP, CONFIG_SENSOR_SERVER_PORT);
        }

        if (!imu_read_sample(&sample)) {
            usleep(500);
            continue;
        }
        read_ok++;

        int elen = snprintf(entry, sizeof(entry),
                            "{\"device_ts_ms\":%lld,\"ax\":%.4f,\"ay\":%.4f,\"az\":%.4f,"
                            "\"gx\":%.4f,\"gy\":%.4f,\"gz\":%.4f}",
                            sample.device_ts_ms, sample.ax, sample.ay, sample.az,
                            sample.gx, sample.gy, sample.gz);
        if (elen <= 0 || elen >= (int)sizeof(entry)) {
            continue;
        }

        /* start new payload or check if this entry still fits */
        /* overhead: {"samples":[  ]}  = 14 bytes, comma per extra entry */
        size_t overhead = 14;
        size_t need = pos + (samples > 0 ? 1 : 0) + (size_t)elen + overhead;

        if (samples > 0 && need > sizeof(payload)) {
            /* flush current payload */
            payload[pos++] = ']';
            payload[pos++] = '}';
            int err = sendto(sock, payload, pos, 0,
                             (struct sockaddr *)&dest_addr, sizeof(dest_addr));
            if (err < 0) {
                ESP_LOGE(TAG, "UDP send failed: errno=%d", errno);
                close(sock);
                sock = -1;
                pos = 0;
                samples = 0;
                vTaskDelay(pdMS_TO_TICKS(1000));
                continue;
            }
            send_ok++;
            pos = 0;
            samples = 0;
            usleep(2000); /* 2 ms: let lwIP reclaim pbuf */
        }

        if (samples == 0) {
            pos = (size_t)snprintf(payload, sizeof(payload), "{\"samples\":[");
        } else {
            payload[pos++] = ',';
        }
        memcpy(&payload[pos], entry, (size_t)elen);
        pos += (size_t)elen;
        samples++;

        int64_t now_us = esp_timer_get_time();
        if (now_us - last_report_us >= 5000000) {
            ESP_LOGI(TAG, "stats(5s): samples=%"PRIu32"  packets=%"PRIu32"  samples/pkt=%"PRIu32,
                     read_ok, send_ok, send_ok > 0 ? read_ok / send_ok : 0);
            read_ok = 0;
            send_ok = 0;
            last_report_us = now_us;
        }
    }
}

void app_main(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());
    configure_led();
    configure_imu();
    configure_wifi();
    start_http_server();
    xTaskCreate(udp_sender_task, "imu_udp", 4096, NULL, 5, NULL);
}

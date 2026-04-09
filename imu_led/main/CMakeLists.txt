idf_component_register(SRCS "blink_example_main.c"
                       INCLUDE_DIRS "."
                       REQUIRES driver esp_event esp_http_server esp_netif esp_timer esp_wifi led_strip lwip nvs_flash)

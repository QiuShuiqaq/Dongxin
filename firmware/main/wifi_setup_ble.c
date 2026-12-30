#include "wifi_setup_ble.h"

#include "sdkconfig.h"

#if defined(CONFIG_DX_BLE_PROVISIONING) && CONFIG_DX_BLE_PROVISIONING

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "protocomm.h"
#include "protocomm_ble.h"
#include "protocomm_security1.h"
#include "protocomm_security.h"
#include "mbedtls/platform_util.h"

static const char *TAG = "WIFI_SETUP_BLE";
static const uint64_t SETUP_WINDOW_US = 10ULL * 60ULL * 1000000ULL;
static const int64_t SUBMISSION_GUARD_US = 75LL * 1000000LL;
static const uint8_t SERVICE_UUID[16] = {
    0x07, 0xed, 0x9b, 0x2d, 0x0f, 0x06, 0x7c, 0x87,
    0x9b, 0x43, 0x43, 0x6b, 0x4d, 0x24, 0x75, 0x17,
};
static protocomm_ble_name_uuid_t s_endpoints[] = {
    {"proto-ver", 0xFF50}, {"prov-session", 0xFF51},
    {"dx-wifi", 0xFF52}, {"dx-status", 0xFF53},
};

static SemaphoreHandle_t s_lock;
static TaskHandle_t s_stop_task;
static esp_timer_handle_t s_close_timer;
static esp_event_handler_instance_t s_security_event_instance;
static protocomm_t *s_pc;
static dx_wifi_setup_submit_cb_t s_submit;
static dx_wifi_setup_state_t s_state;
static bool s_active;
static bool s_submitting;
static bool s_stopping;
static bool s_close_requested;
static uint8_t s_failed_auth_count;
static int64_t s_close_deadline_us;
static char s_pop[64];
static struct {
    char ssid[33];
    char password[64];
} s_pending_credentials;
static protocomm_security1_params_t s_security_params;

static esp_err_t write_response(const char *value, uint8_t **outbuf, ssize_t *outlen)
{
    const size_t length = strlen(value);
    *outbuf = malloc(length);
    if (*outbuf == NULL) return ESP_ERR_NO_MEM;
    memcpy(*outbuf, value, length);
    *outlen = (ssize_t)length;
    return ESP_OK;
}

static esp_err_t status_handler(uint32_t session_id, const uint8_t *inbuf, ssize_t inlen,
                                uint8_t **outbuf, ssize_t *outlen, void *priv_data)
{
    (void)session_id;
    (void)priv_data;
    if (inbuf == NULL || inlen != 2 || memcmp(inbuf, "{}", 2) != 0) return ESP_ERR_INVALID_ARG;
    static const char *states[] = {"idle", "connecting", "connected", "failed"};
    xSemaphoreTake(s_lock, portMAX_DELAY);
    dx_wifi_setup_state_t state = s_state;
    xSemaphoreGive(s_lock);
    if (state < DX_WIFI_SETUP_IDLE || state > DX_WIFI_SETUP_FAILED) state = DX_WIFI_SETUP_IDLE;
    char response[48];
    snprintf(response, sizeof(response), "{\"state\":\"%s\"}", states[state]);
    return write_response(response, outbuf, outlen);
}

static esp_err_t wifi_handler(uint32_t session_id, const uint8_t *inbuf, ssize_t inlen,
                              uint8_t **outbuf, ssize_t *outlen, void *priv_data)
{
    (void)session_id;
    (void)priv_data;
    if (inbuf == NULL || inlen <= 0 || inlen > 256) return ESP_ERR_INVALID_ARG;
    char body[257];
    memcpy(body, inbuf, (size_t)inlen);
    body[inlen] = '\0';
    if (memchr(body, '\0', (size_t)inlen) != NULL) {
        mbedtls_platform_zeroize(body, sizeof(body));
        return ESP_ERR_INVALID_ARG;
    }
    cJSON *json = cJSON_ParseWithLength(body, (size_t)inlen);
    mbedtls_platform_zeroize(body, sizeof(body));
    if (json == NULL) return ESP_ERR_INVALID_ARG;
    const cJSON *ssid = cJSON_GetObjectItemCaseSensitive(json, "ssid");
    const cJSON *password = cJSON_GetObjectItemCaseSensitive(json, "password");
    esp_err_t result = ESP_ERR_INVALID_ARG;
    if (cJSON_IsString(ssid) && cJSON_IsString(password) &&
        ssid->valuestring != NULL && password->valuestring != NULL &&
        strlen(ssid->valuestring) > 0 && strlen(ssid->valuestring) <= 32 &&
        (strlen(password->valuestring) == 0 ||
         (strlen(password->valuestring) >= 8 && strlen(password->valuestring) <= 63))) {
        result = write_response("{\"accepted\":true}", outbuf, outlen);
        if (result == ESP_OK) {
            xSemaphoreTake(s_lock, portMAX_DELAY);
            const bool allowed = s_active && !s_stopping && !s_submitting &&
                !s_close_requested && s_close_deadline_us - esp_timer_get_time() >= SUBMISSION_GUARD_US &&
                s_state != DX_WIFI_SETUP_CONNECTED;
            if (allowed) {
                s_submitting = true;
                s_state = DX_WIFI_SETUP_CONNECTING;
                strcpy(s_pending_credentials.ssid, ssid->valuestring);
                strcpy(s_pending_credentials.password, password->valuestring);
            }
            xSemaphoreGive(s_lock);
            if (allowed) {
                xTaskNotifyGive(s_stop_task);
            } else {
                free(*outbuf);
                *outbuf = NULL;
                *outlen = 0;
                result = ESP_ERR_INVALID_STATE;
            }
        }
    }
    if (cJSON_IsString(password)) {
        mbedtls_platform_zeroize(password->valuestring, strlen(password->valuestring));
    }
    cJSON_Delete(json);
    if (result != ESP_OK) return result;
    return ESP_OK;
}

static void close_timer_cb(void *arg)
{
    (void)arg;
    if (s_stop_task != NULL) xTaskNotifyGive(s_stop_task);
}

static void security_event_handler(void *arg, esp_event_base_t base, int32_t event_id, void *data)
{
    (void)arg;
    (void)base;
    (void)data;
    if (event_id != PROTOCOMM_SECURITY_SESSION_CREDENTIALS_MISMATCH &&
        event_id != PROTOCOMM_SECURITY_SESSION_INVALID_SECURITY_PARAMS) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_active && ++s_failed_auth_count >= 5) {
        s_close_requested = true;
        if (s_stop_task != NULL) xTaskNotifyGive(s_stop_task);
    }
    xSemaphoreGive(s_lock);
}

static void stop_worker(void *arg)
{
    (void)arg;
    for (;;) {
        (void)ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        const bool submit = s_submitting;
        dx_wifi_setup_submit_cb_t callback = s_submit;
        char ssid[sizeof(s_pending_credentials.ssid)];
        char password[sizeof(s_pending_credentials.password)];
        if (submit) {
            memcpy(ssid, s_pending_credentials.ssid, sizeof(ssid));
            memcpy(password, s_pending_credentials.password, sizeof(password));
            mbedtls_platform_zeroize(&s_pending_credentials, sizeof(s_pending_credentials));
        }
        xSemaphoreGive(s_lock);
        if (submit) {
            const esp_err_t err = callback(ssid, password);
            mbedtls_platform_zeroize(ssid, sizeof(ssid));
            mbedtls_platform_zeroize(password, sizeof(password));
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_submitting = false;
            if (err != ESP_OK && s_active) s_state = DX_WIFI_SETUP_FAILED;
            xSemaphoreGive(s_lock);
        }
        xSemaphoreTake(s_lock, portMAX_DELAY);
        const bool close = s_active && (s_close_requested ||
                            esp_timer_get_time() >= s_close_deadline_us);
        if (close) s_close_requested = true;
        xSemaphoreGive(s_lock);
        if (!close) continue;
        for (;;) {
            const esp_err_t err = wifi_setup_ble_stop();
            if (err != ESP_ERR_INVALID_STATE) break;
            vTaskDelay(pdMS_TO_TICKS(100));
        }
    }
}

esp_err_t wifi_setup_ble_init(void)
{
    if (s_lock != NULL) return ESP_OK;
    s_lock = xSemaphoreCreateMutex();
    if (s_lock == NULL) return ESP_ERR_NO_MEM;
    const esp_timer_create_args_t timer_config = {
        .callback = close_timer_cb,
        .name = "wifi_ble_window",
    };
    esp_err_t err = esp_timer_create(&timer_config, &s_close_timer);
    if (err != ESP_OK) {
        vSemaphoreDelete(s_lock);
        s_lock = NULL;
        return err;
    }
    if (xTaskCreate(stop_worker, "wifi_ble_stop", 3072, NULL, 4,
                    &s_stop_task) != pdPASS) {
        esp_timer_delete(s_close_timer);
        s_close_timer = NULL;
        vSemaphoreDelete(s_lock);
        s_lock = NULL;
        return ESP_ERR_NO_MEM;
    }
    err = esp_event_handler_instance_register(PROTOCOMM_SECURITY_SESSION_EVENT,
                                               ESP_EVENT_ANY_ID, security_event_handler,
                                               NULL, &s_security_event_instance);
    if (err != ESP_OK) {
        vTaskDelete(s_stop_task);
        s_stop_task = NULL;
        esp_timer_delete(s_close_timer);
        s_close_timer = NULL;
        vSemaphoreDelete(s_lock);
        s_lock = NULL;
    }
    if (err != ESP_OK) return err;
    return ESP_OK;
}

esp_err_t wifi_setup_ble_start(const char *proof_of_possession,
                               dx_wifi_setup_submit_cb_t submit)
{
    if (s_lock == NULL || proof_of_possession == NULL || submit == NULL ||
        strlen(proof_of_possession) < 12 || strlen(proof_of_possession) > 63) {
        return ESP_ERR_INVALID_ARG;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_active || s_stopping) {
        xSemaphoreGive(s_lock);
        return ESP_ERR_INVALID_STATE;
    }
    s_stopping = true;
    s_close_requested = false;
    s_failed_auth_count = 0;
    s_close_deadline_us = esp_timer_get_time() + SETUP_WINDOW_US;
    s_submit = submit;
    s_state = DX_WIFI_SETUP_IDLE;
    memcpy(s_pop, proof_of_possession, strlen(proof_of_possession) + 1);
    s_security_params.data = (const uint8_t *)s_pop;
    s_security_params.len = (uint16_t)strlen(s_pop);
    xSemaphoreGive(s_lock);

    esp_err_t err = ESP_FAIL;
    protocomm_t *pc = protocomm_new();
    if (pc == NULL) goto failed;
    protocomm_ble_config_t config = {0};
    uint8_t mac[6];
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK) goto failed;
    snprintf(config.device_name, sizeof(config.device_name), "DX-BLE-%02X%02X%02X",
             mac[3], mac[4], mac[5]);
    memcpy(config.service_uuid, SERVICE_UUID, sizeof(SERVICE_UUID));
    config.nu_lookup = s_endpoints;
    config.nu_lookup_count = sizeof(s_endpoints) / sizeof(s_endpoints[0]);
    err = protocomm_set_version(pc, "proto-ver",
                               "{\"prov\":{\"ver\":\"v1\",\"sec_ver\":1},\"app\":{\"name\":\"Dongxin\",\"ver\":\"1\"}}");
    if (err == ESP_OK) err = protocomm_set_security(pc, "prov-session", &protocomm_security1,
                                                     &s_security_params);
    if (err == ESP_OK) err = protocomm_add_endpoint(pc, "dx-wifi", wifi_handler, NULL);
    if (err == ESP_OK) err = protocomm_add_endpoint(pc, "dx-status", status_handler, NULL);
    if (err == ESP_OK) err = protocomm_ble_start(pc, &config);
    if (err == ESP_OK) err = esp_timer_start_once(s_close_timer, SETUP_WINDOW_US);
    if (err != ESP_OK) {
        (void)protocomm_ble_stop(pc);
        goto failed;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_pc = pc;
    s_active = true;
    s_stopping = false;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "Time-limited BLE setup opened: %s", config.device_name);
    return ESP_OK;

failed:
    if (pc != NULL) protocomm_delete(pc);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    mbedtls_platform_zeroize(s_pop, sizeof(s_pop));
    s_security_params.data = NULL;
    s_security_params.len = 0;
    s_submit = NULL;
    s_stopping = false;
    xSemaphoreGive(s_lock);
    return err;
}

esp_err_t wifi_setup_ble_stop(void)
{
    if (s_lock == NULL) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!s_active) {
        xSemaphoreGive(s_lock);
        return ESP_OK;
    }
    if (s_submitting || s_stopping) {
        xSemaphoreGive(s_lock);
        return ESP_ERR_INVALID_STATE;
    }
    s_stopping = true;
    protocomm_t *pc = s_pc;
    xSemaphoreGive(s_lock);
    (void)esp_timer_stop(s_close_timer);
    const esp_err_t err = protocomm_ble_stop(pc);
    protocomm_delete(pc);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_pc = NULL;
    s_active = false;
    s_submit = NULL;
    s_state = DX_WIFI_SETUP_IDLE;
    mbedtls_platform_zeroize(s_pop, sizeof(s_pop));
    s_security_params.data = NULL;
    s_security_params.len = 0;
    s_stopping = false;
    s_close_requested = false;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "BLE setup closed");
    return err;
}

bool wifi_setup_ble_is_active(void)
{
    if (s_lock == NULL) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const bool active = s_active;
    xSemaphoreGive(s_lock);
    return active;
}

void wifi_setup_ble_set_state(dx_wifi_setup_state_t state)
{
    if (s_lock == NULL) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_active) s_state = state;
    xSemaphoreGive(s_lock);
}

void wifi_setup_ble_close_after(uint32_t delay_ms)
{
    if (s_lock == NULL) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!s_active || s_stopping || s_close_requested) {
        xSemaphoreGive(s_lock);
        return;
    }
    s_close_deadline_us = esp_timer_get_time() + (uint64_t)delay_ms * 1000ULL;
    (void)esp_timer_stop(s_close_timer);
    const esp_err_t err = esp_timer_start_once(s_close_timer, (uint64_t)delay_ms * 1000ULL);
    if (err != ESP_OK) s_close_requested = true;
    xSemaphoreGive(s_lock);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Failed to schedule BLE setup close: %s", esp_err_to_name(err));
        if (s_stop_task != NULL) xTaskNotifyGive(s_stop_task);
    }
}

#else

esp_err_t wifi_setup_ble_init(void) { return ESP_ERR_NOT_SUPPORTED; }
esp_err_t wifi_setup_ble_start(const char *proof_of_possession,
                               dx_wifi_setup_submit_cb_t submit)
{
    (void)proof_of_possession;
    (void)submit;
    return ESP_ERR_NOT_SUPPORTED;
}
esp_err_t wifi_setup_ble_stop(void) { return ESP_ERR_NOT_SUPPORTED; }
bool wifi_setup_ble_is_active(void) { return false; }
void wifi_setup_ble_set_state(dx_wifi_setup_state_t state) { (void)state; }
void wifi_setup_ble_close_after(uint32_t delay_ms) { (void)delay_ms; }

#endif

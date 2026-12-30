#ifndef DX_WIFI_SETUP_BLE_H
#define DX_WIFI_SETUP_BLE_H

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "wifi_setup_portal.h"

esp_err_t wifi_setup_ble_init(void);
esp_err_t wifi_setup_ble_start(const char *proof_of_possession,
                               dx_wifi_setup_submit_cb_t submit);
esp_err_t wifi_setup_ble_stop(void);
bool wifi_setup_ble_is_active(void);
void wifi_setup_ble_set_state(dx_wifi_setup_state_t state);
void wifi_setup_ble_close_after(uint32_t delay_ms);

#endif

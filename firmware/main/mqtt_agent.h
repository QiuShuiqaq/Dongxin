#ifndef MQTT_AGENT_H
#define MQTT_AGENT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "stm32_protocol.h"

typedef struct {
    const char *stage;
    const char *reason;
    const char *turn_id;
    const char *session_id;
    const char *test_session_id;
    uint8_t wake_sequence;
    bool has_wake_sequence;
    int32_t error_code;
    bool has_error_code;
    int32_t tls_error;
    bool has_tls_error;
    int32_t mbedtls_error;
    bool has_mbedtls_error;
    int32_t socket_error;
    bool has_socket_error;
    uint32_t free_heap_bytes;
    uint32_t largest_heap_block_bytes;
    bool has_heap_metrics;
    uint32_t voice_peak;
    uint32_t voice_threshold;
    bool has_voice_levels;
    uint32_t uart_bytes;
    uint32_t valid_frames;
    uint32_t rejected_frames;
    uint32_t ci_wake_frames;
    bool has_uart_counters;
    uint32_t duration_ms;
    bool has_duration_ms;
    uint32_t audio_bytes;
    bool has_audio_bytes;
    uint8_t volume_percent;
    bool has_volume_percent;
} dx_voice_diagnostic_t;

void mqtt_agent_init(void);
bool mqtt_agent_is_connected(void);
esp_err_t mqtt_agent_report_state(void);
esp_err_t mqtt_agent_report_ci_event(const dx_stm32_status_t *status);
esp_err_t mqtt_agent_report_occupancy_event(const dx_stm32_status_t *status);
/* Non-blocking and bounded; diagnostics survive short MQTT outages without retaining audio. */
esp_err_t mqtt_agent_report_voice_diagnostic(const dx_voice_diagnostic_t *report);
esp_err_t mqtt_agent_report_stm32_link(
    const char *direction,
    const char *event_type,
    const uint8_t *frame,
    size_t frame_length,
    const dx_stm32_status_t *status,
    bool valid,
    const char *result,
    uint32_t rejected_frames,
    uint32_t discarded_bytes
);
esp_err_t mqtt_agent_report_voice_test(
    const char *test_session_id,
    const char *status,
    const char *message
);
esp_err_t mqtt_agent_report_audio_test(
    const char *test_id,
    const char *status,
    const char *message
);

#endif

#include "voice_engine.h"

#include <inttypes.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "app_config.h"
#include "board_profile.h"
#include "ci_adpcm.h"
#include "cJSON.h"
#include "driver/gpio.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_tls.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mqtt_agent.h"
#include "sample_uart_monitor.h"

#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
#include "driver/i2c.h"
#include "driver/i2s_std.h"
#include "es8311.h"
#include "wifi_manager.h"
#endif

static const char *TAG = "VOICE_ENG";

#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO

#define VOICE_TASK_STACK_SIZE 8192
#define VOICE_TASK_PRIORITY 5
#define VOICE_REQUEST_QUEUE_DEPTH 2
#define VOICE_TEST_SESSION_ID_SIZE 40
#define AUDIO_TEST_ID_SIZE 40
#define AUDIO_TEST_PATH_SIZE 192
#define AUDIO_TEST_MAX_BYTES (1024 * 1024)
#define VOICE_IO_BUFFER_SIZE 2048
#define VOICE_AUDIO_RESUME_ATTEMPTS 3
#define VOICE_AUDIO_READ_TIMEOUT_RETRIES 1
#define VOICE_RESPONSE_BUFFER_SIZE (16 * 1024)
#define CI_PREROLL_FRAME_BYTES 1024
#define CI_PREROLL_FRAMES 24
#define CI_CONNECT_CAPTURE_STACK_SIZE 3072
#define CI_CONNECT_TIMEOUT_MS 7000
#define CI_CAPTURE_MIN_BLOCKS 64U
#define CI_WAKE_ECHO_GUARD_MS 600U
#define CI_WAKE_ECHO_GUARD_MAX_MS 3000U
#define CI_WAKE_ECHO_QUIET_FRAMES 4U
#define CI_EARLY_SPEECH_PREROLL_FRAMES 10U
#define CI_IDLE_FOLLOWUP_MS 10000
#define CI_COMPANION_FOLLOWUP_MS 15000
#define VOICE_MCLK_MULTIPLE 384
#define VOICE_MCLK_FREQUENCY (DX_VOICE_SAMPLE_RATE * VOICE_MCLK_MULTIPLE)
#define VOICE_TOTAL_BYTES \
    (DX_VOICE_SAMPLE_RATE * DX_VOICE_CHANNELS * (DX_VOICE_BITS_PER_SAMPLE / 8) * DX_VOICE_RECORD_SECONDS)

static i2s_chan_handle_t s_rx_channel;
static i2s_chan_handle_t s_tx_channel;
static es8311_handle_t s_codec;
static QueueHandle_t s_voice_request_queue;
static QueueHandle_t s_audio_test_queue;
static volatile bool s_capture_active;
static volatile bool s_capture_pending;
static volatile bool s_cancel_requested;
static volatile bool s_playback_active;
static volatile bool s_playback_pending;
static volatile bool s_playback_cancel_requested;
static char s_active_audio_test_id[AUDIO_TEST_ID_SIZE];
static char s_active_test_id[VOICE_TEST_SESSION_ID_SIZE];
static bool s_wake_ack_failed;
static uint8_t *s_ci_preroll;
static size_t s_ci_preroll_count;
static size_t s_ci_preroll_index;
static volatile bool s_ci_wake_pending;
static volatile TickType_t s_ci_wake_tick;
static volatile uint8_t s_ci_wake_sequence;
static volatile uint32_t s_ci_wake_generation;
static volatile uint32_t s_ci_local_generation;
static portMUX_TYPE s_ci_wake_lock = portMUX_INITIALIZER_UNLOCKED;

typedef struct {
    int32_t tls_error;
    int32_t mbedtls_error;
    int32_t socket_error;
    bool seen;
} voice_http_error_t;

static void log_voice_allocation_failure(const char *stage)
{
    ESP_LOGE(TAG, "%s: 8-bit heap free=%u largest=%u", stage,
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT));
}

static void log_voice_connection_failure(const char *stage, esp_err_t err)
{
    ESP_LOGE(TAG, "%s: %s; 8-bit heap free=%u largest=%u", stage,
             esp_err_to_name(err),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT));
}

static esp_err_t log_voice_http_event(esp_http_client_event_t *event)
{
    if (event->event_id != HTTP_EVENT_ERROR) return ESP_OK;

    esp_err_t tls_error = ESP_OK;
    int mbedtls_error = 0;
    int certificate_flags = 0;
    int socket_error = 0;
    if (event->data != NULL) {
        esp_tls_error_handle_t handle = (esp_tls_error_handle_t)event->data;
        (void)esp_tls_get_and_clear_error_type(handle, ESP_TLS_ERR_TYPE_SYSTEM, &socket_error);
        tls_error = esp_tls_get_and_clear_last_error(handle, &mbedtls_error, &certificate_flags);
    }
    voice_http_error_t *details = (voice_http_error_t *)event->user_data;
    if (details != NULL) {
        details->tls_error = (int32_t)tls_error;
        details->mbedtls_error = mbedtls_error;
        details->socket_error = socket_error;
        details->seen = true;
    }
    ESP_LOGE(TAG, "Voice HTTP transport: tls=0x%x mbedtls=0x%x cert=0x%x socket=%d; "
             "8-bit heap free=%u largest=%u",
             (unsigned)tls_error, (unsigned)mbedtls_error,
             (unsigned)certificate_flags, socket_error,
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT));
    return ESP_OK;
}

typedef struct {
    char test_session_id[VOICE_TEST_SESSION_ID_SIZE];
    bool asr_only;
    bool ci_wake_online_fallback;
    bool continuous;
    bool ci_hardware_triggered;
    bool ci_auto_session;
    bool ci_conversation_start;
    uint32_t ci_wake_generation;
    uint8_t ci_wake_sequence;
    TickType_t ci_wake_tick;
    int endpoint_silence_ms;
    int idle_timeout_ms;
    int max_utterance_seconds;
    int voice_threshold;
    int noise_multiplier_tenths;
    char conversation_id[48];
    char last_turn_id[48];
    bool allow_idle_followup;
    int idle_silence_ms;
    unsigned idle_prepare_retries;
} voice_test_request_t;

typedef struct {
    char test_id[AUDIO_TEST_ID_SIZE];
    char audio_path[AUDIO_TEST_PATH_SIZE];
    uint32_t ci_wake_generation;
    int volume_percent;
    bool listen_after_playback;
} audio_test_request_t;

typedef struct {
    bool play_wake_ack;
    bool end_session;
    bool empty_reply;
    char audio_path[AUDIO_TEST_PATH_SIZE];
    char turn_id[48];
    char session_id[48];
    char test_session_id[VOICE_TEST_SESSION_ID_SIZE];
    int volume_percent;
    bool allow_idle_followup;
} pipeline_playback_t;

typedef struct {
    uint8_t *blocks;
    size_t capacity;
    uint32_t read_sequence;
    uint32_t write_sequence;
    SemaphoreHandle_t lock;
    SemaphoreHandle_t finished;
    int threshold;
    int noise_multiplier_tenths;
    int endpoint_silence_ms;
    int idle_timeout_ms;
    int max_utterance_seconds;
    int64_t ignore_until_us;
    int64_t guard_deadline_us;
    bool wait_for_post_wake_quiet;
    int64_t first_voice_at_us;
    int64_t last_voice_at_us;
    uint32_t peak;
    uint32_t noise_level;
    uint32_t effective_threshold;
    bool guard_opened;
    int voiced_ms;
    bool speech_confirmed;
    bool overrun;
    bool timed_out;
    bool done;
    volatile bool stop;
} ci_stream_capture_t;

static void ci_capture_stream(void *arg)
{
    ci_stream_capture_t *capture = (ci_stream_capture_t *)arg;
    int16_t pcm[DX_CI_ADPCM_SAMPLES];
    uint8_t block[DX_CI_ADPCM_BLOCK_BYTES];
    uint32_t noise_level = capture->noise_level;
    int loud_frames = 0;
    int64_t first_voice_at_us = 0;
    int64_t last_voice_at_us = 0;
    int voiced_ms = 0;
    uint32_t peak = 0;
    bool speech_confirmed = false;
    uint32_t candidate_start_sequence = 0;
    uint32_t guard_open_sequence = 0;
    uint32_t quiet_frames = 0;
    bool guard_open = !capture->wait_for_post_wake_quiet;
    const int64_t waiting_since_us = esp_timer_get_time();
    while (!capture->stop) {
        size_t bytes_read = 0;
        if (i2s_channel_read(s_rx_channel, pcm, CI_PREROLL_FRAME_BYTES,
                             &bytes_read, pdMS_TO_TICKS(100)) != ESP_OK ||
            bytes_read != CI_PREROLL_FRAME_BYTES) continue;
        uint64_t magnitude = 0;
        for (size_t i = 0; i < DX_CI_ADPCM_SAMPLES; i++) {
            const int32_t sample = pcm[i];
            magnitude += (uint32_t)(sample < 0 ? -sample : sample);
        }
        const uint32_t level = (uint32_t)(magnitude / DX_CI_ADPCM_SAMPLES);
        const int64_t now = esp_timer_get_time();
        const uint32_t dynamic_threshold = noise_level * (uint32_t)capture->noise_multiplier_tenths / 10;
        const uint32_t threshold = dynamic_threshold > (uint32_t)capture->threshold
            ? dynamic_threshold : (uint32_t)capture->threshold;
        const bool guard_elapsed = now >= capture->ignore_until_us;
        if (!guard_open && guard_elapsed) {
            quiet_frames = level < threshold ? quiet_frames + 1U : 0U;
            if (quiet_frames >= CI_WAKE_ECHO_QUIET_FRAMES || now >= capture->guard_deadline_us) {
                guard_open = true;
                guard_open_sequence = capture->write_sequence + 1U;
                ESP_LOGI(TAG, "CI wake echo guard opened after quiet=%u frames", (unsigned)quiet_frames);
            }
        }
        const bool loud = guard_open && guard_elapsed && level >= threshold;
        if (guard_open && guard_elapsed && level > peak) peak = level;
        if (guard_elapsed && level < threshold) noise_level = (noise_level * 31 + level) / 32;
        loud_frames = loud ? loud_frames + 1 : 0;
        if (first_voice_at_us == 0 && loud_frames >= 2) {
            first_voice_at_us = now - 32000;
            last_voice_at_us = now;
            voiced_ms = 64;
            const uint32_t rewind = CI_EARLY_SPEECH_PREROLL_FRAMES + 1U;
            candidate_start_sequence = capture->write_sequence > rewind
                ? capture->write_sequence - rewind : 0;
            if (candidate_start_sequence < guard_open_sequence) {
                candidate_start_sequence = guard_open_sequence;
            }
        } else if (first_voice_at_us != 0 && loud) {
            last_voice_at_us = now;
            voiced_ms += 32;
        }
        if (first_voice_at_us != 0) {
            if (!speech_confirmed && voiced_ms < 300 &&
                now - first_voice_at_us > 700000) {
                first_voice_at_us = 0;
                last_voice_at_us = 0;
                voiced_ms = 0;
                loud_frames = 0;
                candidate_start_sequence = 0;
            } else if (voiced_ms >= 300) {
                speech_confirmed = true;
            }
        }

        dx_ci_adpcm_encode(pcm, block);
        xSemaphoreTake(capture->lock, portMAX_DELAY);
        if (capture->write_sequence - capture->read_sequence == capture->capacity) {
            capture->overrun = true;
        } else {
            const size_t index = capture->write_sequence % capture->capacity;
            memcpy(capture->blocks + index * DX_CI_ADPCM_BLOCK_BYTES,
                   block, DX_CI_ADPCM_BLOCK_BYTES);
            capture->write_sequence++;
            if (guard_open_sequence != 0 && capture->read_sequence < guard_open_sequence) {
                capture->read_sequence = guard_open_sequence;
            }
            if (!speech_confirmed &&
                capture->write_sequence - capture->read_sequence > CI_PREROLL_FRAMES) {
                capture->read_sequence++;
            }
            if (speech_confirmed && capture->read_sequence < candidate_start_sequence) {
                capture->read_sequence = candidate_start_sequence;
            }
        }
        capture->noise_level = noise_level;
        capture->peak = peak;
        capture->effective_threshold = threshold;
        capture->guard_opened = guard_open;
        capture->first_voice_at_us = first_voice_at_us;
        capture->last_voice_at_us = last_voice_at_us;
        capture->voiced_ms = voiced_ms;
        capture->speech_confirmed = speech_confirmed;
        const bool endpoint = speech_confirmed &&
            (now - last_voice_at_us >= (int64_t)capture->endpoint_silence_ms * 1000 ||
             now - first_voice_at_us >= (int64_t)capture->max_utterance_seconds * 1000000);
        const bool idle_timeout = !speech_confirmed &&
            now - waiting_since_us >= (int64_t)capture->idle_timeout_ms * 1000;
        if (idle_timeout) capture->timed_out = true;
        if (capture->overrun || endpoint || idle_timeout) capture->done = true;
        xSemaphoreGive(capture->lock);
        if (capture->overrun || endpoint || idle_timeout) break;
    }
    xSemaphoreTake(capture->lock, portMAX_DELAY);
    capture->done = true;
    xSemaphoreGive(capture->lock);
    xSemaphoreGive(capture->finished);
    vTaskDelete(NULL);
}

extern const uint8_t wake_ack_pcm_start[]
    asm("_binary_wake_ack_16k_mono_pcm_start");
extern const uint8_t wake_ack_pcm_end[]
    asm("_binary_wake_ack_16k_mono_pcm_end");

static esp_err_t configure_i2c(void)
{
    const i2c_config_t config = {
        .mode = I2C_MODE_MASTER,
        .sda_io_num = (gpio_num_t)DX_LICHUANG_I2C_SDA_GPIO,
        .scl_io_num = (gpio_num_t)DX_LICHUANG_I2C_SCL_GPIO,
        .sda_pullup_en = GPIO_PULLUP_ENABLE,
        .scl_pullup_en = GPIO_PULLUP_ENABLE,
        .master.clk_speed = 100000,
    };

    esp_err_t err = i2c_param_config((i2c_port_t)DX_LICHUANG_I2C_PORT, &config);
    if (err != ESP_OK) {
        return err;
    }

    err = i2c_driver_install((i2c_port_t)DX_LICHUANG_I2C_PORT, I2C_MODE_MASTER, 0, 0, 0);
    return err == ESP_ERR_INVALID_STATE ? ESP_OK : err;
}

static esp_err_t configure_i2s(void)
{
    i2s_chan_config_t channel_config = I2S_CHANNEL_DEFAULT_CONFIG(
        (i2s_port_t)DX_LICHUANG_I2S_PORT,
        I2S_ROLE_MASTER
    );
    channel_config.auto_clear = true;
    channel_config.dma_desc_num = 8;
    channel_config.dma_frame_num = 512;

    esp_err_t err = i2s_new_channel(&channel_config, &s_tx_channel, &s_rx_channel);
    if (err != ESP_OK) {
        return err;
    }

    i2s_std_config_t standard_config = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(DX_VOICE_SAMPLE_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(
            I2S_DATA_BIT_WIDTH_16BIT,
            I2S_SLOT_MODE_MONO
        ),
        .gpio_cfg = {
            .mclk = (gpio_num_t)DX_LICHUANG_I2S_MCLK_GPIO,
            .bclk = (gpio_num_t)DX_LICHUANG_I2S_BCLK_GPIO,
            .ws = (gpio_num_t)DX_LICHUANG_I2S_WS_GPIO,
            .dout = (gpio_num_t)DX_LICHUANG_I2S_DOUT_GPIO,
            .din = (gpio_num_t)DX_LICHUANG_I2S_DIN_GPIO,
            .invert_flags = {
                .mclk_inv = false,
                .bclk_inv = false,
                .ws_inv = false,
            },
        },
    };
    standard_config.clk_cfg.mclk_multiple = I2S_MCLK_MULTIPLE_384;
    standard_config.slot_cfg.slot_mask = I2S_STD_SLOT_LEFT;

    err = i2s_channel_init_std_mode(s_tx_channel, &standard_config);
    if (err != ESP_OK) {
        return err;
    }
    err = i2s_channel_init_std_mode(s_rx_channel, &standard_config);
    if (err != ESP_OK) {
        return err;
    }
    err = i2s_channel_enable(s_tx_channel);
    if (err != ESP_OK) {
        return err;
    }
    err = i2s_channel_enable(s_rx_channel);
    if (err != ESP_OK) {
        i2s_channel_disable(s_tx_channel);
    }
    return err;
}

static esp_err_t configure_codec(void)
{
    s_codec = es8311_create(
        (i2c_port_t)DX_LICHUANG_I2C_PORT,
        ES8311_ADDRRES_0
    );
    if (s_codec == NULL) {
        return ESP_ERR_NO_MEM;
    }

    const es8311_clock_config_t clock_config = {
        .mclk_inverted = false,
        .sclk_inverted = false,
        .mclk_from_mclk_pin = true,
        .mclk_frequency = VOICE_MCLK_FREQUENCY,
        .sample_frequency = DX_VOICE_SAMPLE_RATE,
    };

    esp_err_t err = es8311_init(
        s_codec,
        &clock_config,
        ES8311_RESOLUTION_16,
        ES8311_RESOLUTION_16
    );
    if (err != ESP_OK) {
        return err;
    }
    if ((err = es8311_sample_frequency_config(
             s_codec,
             VOICE_MCLK_FREQUENCY,
             DX_VOICE_SAMPLE_RATE
         )) != ESP_OK) {
        return err;
    }
    if ((err = es8311_voice_volume_set(s_codec, 0, NULL)) != ESP_OK) {
        return err;
    }
    if ((err = es8311_voice_mute(s_codec, true)) != ESP_OK) {
        return err;
    }
    if ((err = es8311_microphone_config(s_codec, false)) != ESP_OK) {
        return err;
    }
    return es8311_microphone_gain_set(s_codec, ES8311_MIC_GAIN_18DB);
}

static esp_err_t configure_button(void)
{
    const gpio_config_t button_config = {
        .pin_bit_mask = 1ULL << DX_LICHUANG_RECORD_BUTTON_GPIO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    return gpio_config(&button_config);
}

static const char *json_string_or(const cJSON *object, const char *name, const char *fallback)
{
    const cJSON *item = object == NULL
        ? NULL
        : cJSON_GetObjectItemCaseSensitive(object, name);
    return cJSON_IsString(item) && item->valuestring != NULL
        ? item->valuestring
        : fallback;
}

static bool parse_pipeline_response(
    char *response,
    int status_code,
    pipeline_playback_t *playback
)
{
    if (playback == NULL) {
        return false;
    }
    memset(playback, 0, sizeof(*playback));
    playback->volume_percent = DX_LICHUANG_PLAYBACK_DEFAULT_VOLUME;
    cJSON *root = cJSON_Parse(response);
    if (root == NULL) {
        ESP_LOGE(TAG, "HTTP %d returned invalid JSON: %.240s", status_code, response);
        return false;
    }

    const cJSON *success = cJSON_GetObjectItemCaseSensitive(root, "success");
    const cJSON *data = cJSON_GetObjectItemCaseSensitive(root, "data");
    if (!cJSON_IsTrue(success) || !cJSON_IsObject(data)) {
        ESP_LOGE(TAG, "HTTP %d pipeline error: %.400s", status_code, response);
        cJSON_Delete(root);
        return false;
    }

    const cJSON *ai_result = cJSON_GetObjectItemCaseSensitive(data, "aiResult");
    const cJSON *safety_result = cJSON_GetObjectItemCaseSensitive(data, "safetyResult");
    ESP_LOGI(TAG, "ASR transcript: %s", json_string_or(data, "transcript", "<none>"));
    ESP_LOGI(TAG, "Pipeline route: %s", json_string_or(data, "route", "<unknown>"));
    ESP_LOGI(TAG, "Result type: %s", json_string_or(ai_result, "resultType", "<unknown>"));
    ESP_LOGI(TAG, "Intent: %s", json_string_or(ai_result, "intent", "<none>"));
    ESP_LOGI(TAG, "Safety decision: %s", json_string_or(safety_result, "decision", "<unknown>"));
    ESP_LOGI(TAG, "Safety reason: %s", json_string_or(safety_result, "reason", "<none>"));
    const cJSON *reply_item = cJSON_GetObjectItemCaseSensitive(data, "replyText");
    const char *reply_text = json_string_or(data, "replyText", "<none>");
    ESP_LOGI(TAG, "Reply text: %s", reply_text);
    playback->empty_reply = cJSON_IsString(reply_item) && reply_text[0] == '\0';
    playback->play_wake_ack = strcmp(reply_text, "我在") == 0;
    playback->end_session = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(data, "endSession"));
    playback->allow_idle_followup = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(data, "allowIdleFollowup"));
    const char *audio_path = json_string_or(data, "ttsAudioPath", "");
    const char *turn_id = json_string_or(data, "sessionId", "");
    const char *session_id = json_string_or(data, "conversationId", "");
    if (strlen(turn_id) < sizeof(playback->turn_id)) {
        strcpy(playback->turn_id, turn_id);
    }
    if (strlen(session_id) < sizeof(playback->session_id)) {
        strcpy(playback->session_id, session_id);
    }
    const cJSON *volume = cJSON_GetObjectItemCaseSensitive(data, "volumePercent");
    if (cJSON_IsNumber(volume) && volume->valuedouble == volume->valueint &&
        volume->valueint >= DX_LICHUANG_PLAYBACK_MIN_VOLUME &&
        volume->valueint <= DX_LICHUANG_PLAYBACK_MAX_VOLUME) {
        playback->volume_percent = volume->valueint;
    }
    if (audio_path[0] != '\0') {
        if (strlen(audio_path) >= sizeof(playback->audio_path)) {
            ESP_LOGE(TAG, "TTS audio path is too long");
            cJSON_Delete(root);
            return false;
        }
        strncpy(playback->audio_path, audio_path, sizeof(playback->audio_path) - 1);
    }

    cJSON_Delete(root);
    return true;
}

static esp_err_t begin_audio_output(int volume_percent)
{
    if (s_tx_channel == NULL || s_codec == NULL) {
        return ESP_ERR_INVALID_STATE;
    }
    if (volume_percent < DX_LICHUANG_PLAYBACK_MIN_VOLUME ||
        volume_percent > DX_LICHUANG_PLAYBACK_MAX_VOLUME) {
        return ESP_ERR_INVALID_ARG;
    }

    static const int16_t silence[256] = {0};
    size_t bytes_written = 0;
    esp_err_t err = i2s_channel_write(
        s_tx_channel,
        silence,
        sizeof(silence),
        &bytes_written,
        250
    );
    if (err == ESP_OK) {
        err = es8311_voice_volume_set(s_codec, volume_percent, NULL);
    }
    if (err == ESP_OK) {
        err = es8311_voice_mute(s_codec, false);
    }
    if (err == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(15));
        gpio_set_level((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, 1);
        ESP_LOGI(TAG, "Audio output enabled at %d%% volume", volume_percent);
        return ESP_OK;
    }

    gpio_set_level((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, 0);
    es8311_voice_mute(s_codec, true);
    es8311_voice_volume_set(s_codec, 0, NULL);
    ESP_LOGE(TAG, "Audio output start failed: %s", esp_err_to_name(err));
    return err;
}

static void end_audio_output(void)
{
    static const int16_t silence[256] = {0};
    size_t bytes_written = 0;
    i2s_channel_write(
        s_tx_channel,
        silence,
        sizeof(silence),
        &bytes_written,
        250
    );
    // The last I2S write can still be queued in DMA when it returns.
    vTaskDelay(pdMS_TO_TICKS(270));
    gpio_set_level((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, 0);
    es8311_voice_mute(s_codec, true);
    es8311_voice_volume_set(s_codec, 0, NULL);
}

static void report_reply_playback_detail(const pipeline_playback_t *playback, const char *stage,
                                         const char *reason, esp_err_t error,
                                         int64_t started_at_us, size_t audio_bytes,
                                         int wake_sequence, const voice_http_error_t *transport,
                                         int socket_errno)
{
    if (playback == NULL) return;
    dx_voice_diagnostic_t report = {
        .stage = stage,
        .turn_id = playback->turn_id,
        .session_id = playback->session_id,
        .test_session_id = playback->test_session_id,
        .volume_percent = (uint8_t)playback->volume_percent,
        .has_volume_percent = true,
        .audio_bytes = (uint32_t)audio_bytes,
        .has_audio_bytes = true,
        .duration_ms = (uint32_t)((esp_timer_get_time() - started_at_us) / 1000),
        .has_duration_ms = true,
    };
    if (wake_sequence >= 0) {
        report.wake_sequence = (uint8_t)wake_sequence;
        report.has_wake_sequence = true;
    }
    if (error != ESP_OK) {
        report.reason = reason == NULL ? esp_err_to_name(error) : reason;
        report.error_code = error;
        report.has_error_code = true;
    }
    if (transport != NULL && transport->seen) {
        report.tls_error = transport->tls_error;
        report.mbedtls_error = transport->mbedtls_error;
        report.has_tls_error = true;
        report.has_mbedtls_error = true;
        report.socket_error = transport->socket_error;
        report.has_socket_error = true;
    }
    if (socket_errno != 0) {
        report.socket_error = socket_errno;
        report.has_socket_error = true;
    }
    (void)mqtt_agent_report_voice_diagnostic(&report);
}

static void report_reply_playback(const pipeline_playback_t *playback, const char *stage,
                                  const char *reason, esp_err_t error,
                                  int64_t started_at_us, size_t audio_bytes,
                                  int wake_sequence)
{
    report_reply_playback_detail(playback, stage, reason, error, started_at_us,
                                 audio_bytes, wake_sequence, NULL, 0);
}

static esp_err_t play_wake_ack(int volume_percent)
{
    esp_err_t err = begin_audio_output(volume_percent);
    if (err != ESP_OK) {
        s_wake_ack_failed = true;
        return err;
    }
    const size_t audio_length = (size_t)(wake_ack_pcm_end - wake_ack_pcm_start);
    ESP_LOGI(TAG, "Playing local wake acknowledgement: bytes=%u volume=%d%%",
             (unsigned)audio_length, volume_percent);
    for (size_t offset = 0; offset < audio_length && !s_cancel_requested; ) {
        const size_t length = audio_length - offset < VOICE_IO_BUFFER_SIZE
            ? audio_length - offset : VOICE_IO_BUFFER_SIZE;
        size_t bytes_written = 0;
        err = i2s_channel_write(s_tx_channel, wake_ack_pcm_start + offset,
                                length, &bytes_written, 1000);
        if (err != ESP_OK || bytes_written != length) {
            ESP_LOGE(TAG, "Wake acknowledgement I2S write failed: offset=%u requested=%u written=%u error=%s",
                     (unsigned)offset, (unsigned)length, (unsigned)bytes_written, esp_err_to_name(err));
            if (err == ESP_OK) err = ESP_ERR_TIMEOUT;
            break;
        }
        offset += length;
    }
    if (s_cancel_requested) err = ESP_ERR_INVALID_STATE;
    end_audio_output();
    if (err != ESP_OK) {
        s_wake_ack_failed = true;
        ESP_LOGE(TAG, "Wake acknowledgement playback failed: %s", esp_err_to_name(err));
    }
    return err;
}

static esp_err_t download_and_play_pcm(
    const char *audio_path,
    int volume_percent,
    const char *audio_test_id,
    uint32_t expected_ci_generation,
    const pipeline_playback_t *playback,
    int wake_sequence,
    bool *recoverable_failure
)
{
    const int64_t started_at_us = esp_timer_get_time();
    size_t total_bytes = 0;
    bool pcm_started = false;
    bool transport_failure = false;
    voice_http_error_t transport_error = {0};
    int last_socket_errno = 0;
    if (recoverable_failure != NULL) *recoverable_failure = false;
    const char *failure_reason = "AUDIO_DOWNLOAD_FAILED";
    static const char *test_prefix = "/api/device/v1/audio-tests/";
    static const char *reply_prefix = "/api/device/v1/voice-replies/";
    const bool resumable = audio_path != NULL &&
        strncmp(audio_path, reply_prefix, strlen(reply_prefix)) == 0;
    if (audio_path == NULL ||
        (strncmp(audio_path, test_prefix, strlen(test_prefix)) != 0 &&
         strncmp(audio_path, reply_prefix, strlen(reply_prefix)) != 0)) {
        report_reply_playback(playback, "PLAYBACK_FAILED", "INVALID_AUDIO_PATH", ESP_ERR_INVALID_ARG,
                              started_at_us, total_bytes, wake_sequence);
        return ESP_ERR_INVALID_ARG;
    }
    if (s_ci_wake_pending || s_ci_local_generation != expected_ci_generation ||
        !wifi_manager_wait_connected(DX_WIFI_CONNECT_TIMEOUT_SECONDS * 1000)) {
        report_reply_playback(playback, "PLAYBACK_FAILED", "WIFI_OR_LOCAL_COMMAND", ESP_ERR_INVALID_STATE,
                              started_at_us, total_bytes, wake_sequence);
        return ESP_ERR_INVALID_STATE;
    }

    char url[320];
    const int url_length = snprintf(url, sizeof(url), "%s%s", DX_GATEWAY_BASE_URL, audio_path);
    if (url_length <= 0 || (size_t)url_length >= sizeof(url)) {
        report_reply_playback(playback, "PLAYBACK_FAILED", "AUDIO_URL_TOO_LONG", ESP_ERR_INVALID_SIZE,
                              started_at_us, total_bytes, wake_sequence);
        return ESP_ERR_INVALID_SIZE;
    }
    // Playback and pre-roll capture run on the same task, so this storage is idle here.
    uint8_t *buffer = s_ci_preroll;
    const bool buffer_owned = buffer == NULL;
    if (buffer_owned) buffer = malloc(VOICE_IO_BUFFER_SIZE);
    if (buffer == NULL) {
        log_voice_allocation_failure("Playback PCM buffer allocation failed");
        report_reply_playback(playback, "PLAYBACK_FAILED", "AUDIO_BUFFER_NO_MEM", ESP_ERR_NO_MEM,
                              started_at_us, total_bytes, wake_sequence);
        return ESP_ERR_NO_MEM;
    }
    const esp_http_client_config_t config = {
        .url = url,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .method = HTTP_METHOD_GET,
        .event_handler = log_voice_http_event,
        .user_data = &transport_error,
        .timeout_ms = 5000,
        .buffer_size = VOICE_IO_BUFFER_SIZE,
        .keep_alive_enable = true,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (client == NULL) {
        log_voice_allocation_failure("Playback HTTP client allocation failed");
        if (buffer_owned) free(buffer);
        else s_ci_preroll_count = s_ci_preroll_index = 0;
        report_reply_playback(playback, "PLAYBACK_FAILED", "AUDIO_HTTP_NO_MEM", ESP_ERR_NO_MEM,
                              started_at_us, total_bytes, wake_sequence);
        return ESP_ERR_NO_MEM;
    }
    esp_http_client_set_header(client, "X-Device-Id", DX_DEVICE_ID);
    esp_http_client_set_header(client, "Authorization", "Bearer " DX_DEVICE_HTTP_SECRET);

    report_reply_playback(playback, "PLAYBACK_FETCH_STARTED", NULL, ESP_OK,
                          started_at_us, total_bytes, wake_sequence);
    esp_err_t err = ESP_FAIL;
    for (unsigned attempt = 0; attempt < VOICE_AUDIO_RESUME_ATTEMPTS; attempt++) {
        memset(&transport_error, 0, sizeof(transport_error));
        err = esp_http_client_open(client, 0);
        if (err == ESP_OK) break;
        last_socket_errno = esp_http_client_get_errno(client);
        transport_failure = true;
        failure_reason = "AUDIO_HTTP_CONNECT";
        if (!resumable || attempt + 1 >= VOICE_AUDIO_RESUME_ATTEMPTS) break;
        esp_http_client_close(client);
        vTaskDelay(pdMS_TO_TICKS(150 * (attempt + 1)));
        if (s_playback_cancel_requested || s_cancel_requested || s_ci_wake_pending ||
            s_ci_local_generation != expected_ci_generation) {
            err = ESP_ERR_INVALID_STATE;
            break;
        }
    }
    if (err != ESP_OK) {
        goto cleanup;
    }
    transport_failure = false;
    const int64_t content_length = esp_http_client_fetch_headers(client);
    const int status_code = esp_http_client_get_status_code(client);
    if (status_code != 200 || content_length <= 0 ||
        content_length > AUDIO_TEST_MAX_BYTES || (content_length & 1) != 0) {
        ESP_LOGE(TAG, "Audio GET rejected: status=%d content_length=%lld",
                 status_code, (long long)content_length);
        failure_reason = status_code != 200
            ? "AUDIO_HTTP_STATUS" : "AUDIO_LENGTH_INVALID";
        err = ESP_ERR_INVALID_SIZE;
        goto close_connection;
    }
    if (s_playback_cancel_requested || s_cancel_requested || s_ci_wake_pending ||
        s_ci_local_generation != expected_ci_generation) {
        err = ESP_ERR_INVALID_STATE;
        goto close_connection;
    }
    err = begin_audio_output(volume_percent);
    if (err != ESP_OK) {
        failure_reason = "AUDIO_OUTPUT_START";
        goto close_connection;
    }
    if (audio_test_id != NULL) {
        mqtt_agent_report_audio_test(audio_test_id, "PLAYING", "Low-volume PCM playback started");
    }

    const size_t expected_bytes = (size_t)content_length;
    bool have_pending_byte = false;
    uint8_t pending_byte = 0;
    unsigned resume_attempts = 0;
    unsigned read_timeout_retries = 0;
    while (total_bytes < expected_bytes &&
           !s_playback_cancel_requested && !s_cancel_requested && !s_ci_wake_pending &&
           s_ci_local_generation == expected_ci_generation) {
        const size_t prefix_bytes = have_pending_byte ? 1U : 0U;
        if (have_pending_byte) buffer[0] = pending_byte;
        const size_t bytes_requested = expected_bytes - total_bytes < VOICE_IO_BUFFER_SIZE - prefix_bytes
            ? expected_bytes - total_bytes : VOICE_IO_BUFFER_SIZE - prefix_bytes;
        const int bytes_read = esp_http_client_read(
            client, (char *)buffer + prefix_bytes, bytes_requested);
        if (bytes_read == -ESP_ERR_HTTP_EAGAIN &&
            read_timeout_retries < VOICE_AUDIO_READ_TIMEOUT_RETRIES) {
            read_timeout_retries++;
            ESP_LOGW(TAG, "PCM read waiting for data: offset=%u retry=%u/%u errno=%d",
                     (unsigned)total_bytes, read_timeout_retries,
                     VOICE_AUDIO_READ_TIMEOUT_RETRIES, esp_http_client_get_errno(client));
            continue;
        }
        if (bytes_read <= 0) {
            last_socket_errno = esp_http_client_get_errno(client);
            failure_reason = bytes_read == -ESP_ERR_HTTP_EAGAIN ? "AUDIO_HTTP_TIMEOUT"
                : bytes_read < 0 ? "AUDIO_HTTP_READ" : "AUDIO_TRUNCATED";
            err = bytes_read < 0 ? (esp_err_t)bytes_read : ESP_ERR_INVALID_SIZE;
            transport_failure = true;
            if (!resumable || resume_attempts >= VOICE_AUDIO_RESUME_ATTEMPTS) break;

            // The odd trailing byte has not reached I2S; request it again from
            // an even offset so a resumed stream never duplicates played PCM.
            const size_t resume_offset = total_bytes - (have_pending_byte ? 1U : 0U);
            total_bytes = resume_offset;
            have_pending_byte = false;
            char range[40];
            snprintf(range, sizeof(range), "bytes=%u-", (unsigned)resume_offset);
            bool resumed = false;
            while (resume_attempts < VOICE_AUDIO_RESUME_ATTEMPTS) {
                resume_attempts++;
                esp_http_client_close(client);
                vTaskDelay(pdMS_TO_TICKS(150 * resume_attempts));
                if (s_playback_cancel_requested || s_cancel_requested || s_ci_wake_pending ||
                    s_ci_local_generation != expected_ci_generation) {
                    err = ESP_ERR_INVALID_STATE;
                    break;
                }
                esp_http_client_set_header(client, "Range", range);
                memset(&transport_error, 0, sizeof(transport_error));
                ESP_LOGW(TAG, "Resuming PCM download at %u/%u (attempt %u/%u)",
                         (unsigned)resume_offset, (unsigned)expected_bytes,
                         resume_attempts, VOICE_AUDIO_RESUME_ATTEMPTS);
                err = esp_http_client_open(client, 0);
                if (err != ESP_OK) {
                    last_socket_errno = esp_http_client_get_errno(client);
                    failure_reason = "AUDIO_RESUME_CONNECT";
                    transport_failure = true;
                    continue;
                }
                const int64_t remaining = esp_http_client_fetch_headers(client);
                const int resume_status = esp_http_client_get_status_code(client);
                if (resume_status != 206 || remaining != (int64_t)(expected_bytes - resume_offset)) {
                    ESP_LOGE(TAG, "PCM resume rejected: status=%d remaining=%lld expected=%u",
                             resume_status, (long long)remaining,
                             (unsigned)(expected_bytes - resume_offset));
                    failure_reason = "AUDIO_RESUME_INVALID";
                    err = ESP_ERR_INVALID_RESPONSE;
                    break;
                }
                resumed = true;
                err = ESP_OK;
                transport_failure = false;
                last_socket_errno = 0;
                read_timeout_retries = 0;
                break;
            }
            if (!resumed) break;
            continue;
        }
        read_timeout_retries = 0;
        if ((size_t)bytes_read > expected_bytes - total_bytes) {
            failure_reason = "AUDIO_LENGTH_INVALID";
            err = ESP_ERR_INVALID_SIZE;
            break;
        }
        const size_t available_bytes = prefix_bytes + (size_t)bytes_read;
        const size_t aligned_bytes = available_bytes & ~(size_t)1;
        have_pending_byte = available_bytes != aligned_bytes;
        if (have_pending_byte) pending_byte = buffer[aligned_bytes];
        if (aligned_bytes != 0) {
            size_t bytes_written = 0;
            err = i2s_channel_write(s_tx_channel, buffer, aligned_bytes,
                                    &bytes_written, 1000);
            if (err != ESP_OK || bytes_written != aligned_bytes) {
                failure_reason = "AUDIO_I2S_WRITE";
                err = ESP_FAIL;
                break;
            }
        }
        total_bytes += (size_t)bytes_read;
        if (aligned_bytes != 0 && !pcm_started) {
            pcm_started = true;
            report_reply_playback(playback, "PLAYBACK_STARTED", NULL, ESP_OK,
                                  started_at_us, total_bytes, wake_sequence);
        }
        if (total_bytes > AUDIO_TEST_MAX_BYTES) {
            err = ESP_ERR_INVALID_SIZE;
            break;
        }
    }
    if (err == ESP_OK && (total_bytes != expected_bytes || have_pending_byte)) {
        failure_reason = "AUDIO_TRUNCATED";
        err = ESP_ERR_INVALID_SIZE;
    }
    if (s_playback_cancel_requested || s_cancel_requested || s_ci_wake_pending ||
        s_ci_local_generation != expected_ci_generation) {
        err = ESP_ERR_INVALID_STATE;
    }
    if (err == ESP_OK) {
        report_reply_playback(playback, "REPLY_AUDIO_DOWNLOADED", NULL, ESP_OK,
                              started_at_us, total_bytes, wake_sequence);
    }
    end_audio_output();

close_connection:
    esp_http_client_close(client);
cleanup:
    gpio_set_level((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, 0);
    es8311_voice_mute(s_codec, true);
    es8311_voice_volume_set(s_codec, 0, NULL);
    esp_http_client_cleanup(client);
    if (buffer_owned) free(buffer);
    else s_ci_preroll_count = s_ci_preroll_index = 0;
    if (err == ESP_OK && pcm_started) {
        report_reply_playback(playback, "PLAYBACK_COMPLETED", NULL, ESP_OK,
                              started_at_us, total_bytes, wake_sequence);
    } else {
        report_reply_playback_detail(playback, "PLAYBACK_FAILED", failure_reason,
                                     err == ESP_OK ? ESP_FAIL : err,
                                     started_at_us, total_bytes, wake_sequence,
                                     transport_failure ? &transport_error : NULL,
                                     transport_failure ? last_socket_errno : 0);
    }
    if (recoverable_failure != NULL && err != ESP_OK) {
        *recoverable_failure = transport_failure;
    }
    return err;
}

static esp_err_t write_all(esp_http_client_handle_t client, const uint8_t *data, size_t length)
{
    size_t offset = 0;
    while (offset < length) {
        if (s_cancel_requested) {
            return ESP_ERR_INVALID_STATE;
        }
        const int written = esp_http_client_write(
            client,
            (const char *)data + offset,
            (int)(length - offset)
        );
        if (written <= 0) {
            return ESP_FAIL;
        }
        offset += (size_t)written;
    }
    return ESP_OK;
}

static esp_err_t write_pcm_chunk(esp_http_client_handle_t client, const uint8_t *pcm, size_t length)
{
    char prefix[16];
    const int prefix_length = snprintf(prefix, sizeof(prefix), "%x\r\n", (unsigned)length);
    if (prefix_length <= 0 || prefix_length >= sizeof(prefix)) return ESP_ERR_INVALID_SIZE;
    esp_err_t err = write_all(client, (const uint8_t *)prefix, (size_t)prefix_length);
    if (err == ESP_OK) err = write_all(client, pcm, length);
    if (err == ESP_OK) err = write_all(client, (const uint8_t *)"\r\n", 2);
    return err;
}

static void report_voice_progress(const voice_test_request_t *request, const char *status, const char *message)
{
    if (request->test_session_id[0] != '\0') {
        (void)mqtt_agent_report_voice_test(request->test_session_id, status, message);
    }
}

static void report_ci_stage(const voice_test_request_t *request, const char *stage,
                            const char *reason, esp_err_t error)
{
    if (!request->ci_auto_session && request->test_session_id[0] == '\0') return;
    dx_voice_diagnostic_t report = {
        .stage = stage,
        .reason = reason,
        .test_session_id = request->test_session_id,
        .wake_sequence = request->ci_wake_sequence,
        .has_wake_sequence = request->ci_auto_session,
    };
    if (error != ESP_OK) {
        report.error_code = error;
        report.has_error_code = true;
        report.free_heap_bytes = heap_caps_get_free_size(MALLOC_CAP_8BIT);
        report.largest_heap_block_bytes = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
        report.has_heap_metrics = true;
    }
    (void)mqtt_agent_report_voice_diagnostic(&report);
}

static const char *diagnostic_error_name(esp_err_t error)
{
    const char *name = esp_err_to_name(error);
    const size_t length = strlen(name);
    if (length == 0 || length > 32) return "UNKNOWN_ERROR";
    for (size_t i = 0; i < length; i++) {
        const char c = name[i];
        if ((c < 'A' || c > 'Z') && (c < '0' || c > '9') &&
            c != '_' && c != ':' && c != '-') return "UNKNOWN_ERROR";
    }
    return name;
}

static void report_ci_http_failure(const voice_test_request_t *request, esp_err_t error,
                                   const voice_http_error_t *transport)
{
    if (!request->ci_auto_session && request->test_session_id[0] == '\0') return;
    dx_voice_diagnostic_t report = {
        .stage = "HTTP_OPEN_FAILED",
        .reason = diagnostic_error_name(error),
        .test_session_id = request->test_session_id,
        .wake_sequence = request->ci_wake_sequence,
        .has_wake_sequence = request->ci_auto_session,
        .error_code = error,
        .has_error_code = true,
        .free_heap_bytes = heap_caps_get_free_size(MALLOC_CAP_8BIT),
        .largest_heap_block_bytes = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT),
        .has_heap_metrics = true,
    };
    if (transport != NULL && transport->seen) {
        report.tls_error = transport->tls_error;
        report.mbedtls_error = transport->mbedtls_error;
        report.socket_error = transport->socket_error;
        report.has_tls_error = true;
        report.has_mbedtls_error = true;
        report.has_socket_error = true;
    }
    (void)mqtt_agent_report_voice_diagnostic(&report);
}

static void report_ci_speech(const voice_test_request_t *request, uint32_t peak,
                             uint32_t threshold)
{
    if (!request->ci_auto_session && request->test_session_id[0] == '\0') return;
    dx_voice_diagnostic_t report = {
        .stage = "SPEECH_DETECTED",
        .test_session_id = request->test_session_id,
        .wake_sequence = request->ci_wake_sequence,
        .has_wake_sequence = request->ci_auto_session,
        .voice_peak = peak,
        .voice_threshold = threshold,
        .has_voice_levels = true,
    };
    (void)mqtt_agent_report_voice_diagnostic(&report);
}

static esp_err_t request_ci_idle_followup(voice_test_request_t *request,
                                         uint32_t expected_ci_generation,
                                         bool *spoke, bool *preparing)
{
    *spoke = false;
    *preparing = false;
    if (!request->allow_idle_followup || request->conversation_id[0] == '\0' ||
        request->last_turn_id[0] == '\0' || s_ci_wake_pending ||
        !wifi_manager_is_connected()) return ESP_ERR_INVALID_STATE;

    cJSON *body = cJSON_CreateObject();
    if (body == NULL) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(body, "deviceId", DX_DEVICE_ID);
    cJSON_AddStringToObject(body, "conversationId", request->conversation_id);
    cJSON_AddStringToObject(body, "afterTurnId", request->last_turn_id);
    cJSON_AddNumberToObject(body, "silenceMs", request->idle_silence_ms);
    char *payload = cJSON_PrintUnformatted(body);
    cJSON_Delete(body);
    if (payload == NULL) return ESP_ERR_NO_MEM;

    voice_http_error_t transport_error = {0};
    const esp_http_client_config_t config = {
        .url = DX_GATEWAY_BASE_URL "/api/device/v1/voice-companion/idle",
        .crt_bundle_attach = esp_crt_bundle_attach,
        .method = HTTP_METHOD_POST,
        .timeout_ms = 5000,
        .event_handler = log_voice_http_event,
        .user_data = &transport_error,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (client == NULL) {
        cJSON_free(payload);
        return ESP_ERR_NO_MEM;
    }
    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_header(client, "X-Device-Id", DX_DEVICE_ID);
    esp_http_client_set_header(client, "Authorization", "Bearer " DX_DEVICE_HTTP_SECRET);
    report_ci_stage(request, "IDLE_PROMPT_REQUESTED", NULL, ESP_OK);
    esp_err_t err = esp_http_client_open(client, (int)strlen(payload));
    if (err == ESP_OK) err = write_all(client, (const uint8_t *)payload, strlen(payload));
    cJSON_free(payload);
    char *response = (char *)s_ci_preroll;
    int status = 0;
    if (err == ESP_OK && response != NULL) {
        const int64_t length = esp_http_client_fetch_headers(client);
        status = esp_http_client_get_status_code(client);
        if (length < 0 || length >= 4096 || status != 200) {
            err = ESP_ERR_INVALID_RESPONSE;
        } else {
            const int received = esp_http_client_read_response(client, response, 4095);
            if (received <= 0) err = ESP_ERR_INVALID_RESPONSE;
            else response[received] = '\0';
        }
    } else if (response == NULL && err == ESP_OK) {
        err = ESP_ERR_NO_MEM;
    }
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    if (err != ESP_OK) {
        report_ci_stage(request, "IDLE_PROMPT_FAILED", "HTTP_REQUEST_FAILED", err);
        return err;
    }

    cJSON *root = cJSON_Parse(response);
    const cJSON *data = root == NULL ? NULL : cJSON_GetObjectItemCaseSensitive(root, "data");
    const cJSON *success = root == NULL ? NULL : cJSON_GetObjectItemCaseSensitive(root, "success");
    if (!cJSON_IsTrue(success) || !cJSON_IsObject(data)) {
        cJSON_Delete(root);
        report_ci_stage(request, "IDLE_PROMPT_FAILED", "INVALID_RESPONSE", ESP_ERR_INVALID_RESPONSE);
        return ESP_ERR_INVALID_RESPONSE;
    }
    if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(data, "shouldSpeak"))) {
        const char *reason = json_string_or(data, "reason", "UNKNOWN");
        ESP_LOGI(TAG, "Idle follow-up skipped: %s", reason);
        if (strcmp(reason, "PREPARING") == 0 && request->idle_prepare_retries < 8U) {
            request->idle_prepare_retries++;
            request->idle_timeout_ms = 1000;
            *preparing = true;
        } else {
            request->allow_idle_followup = false;
        }
        cJSON_Delete(root);
        report_ci_stage(request, "IDLE_PROMPT_SKIPPED", NULL, ESP_OK);
        return ESP_OK;
    }

    pipeline_playback_t playback = {0};
    playback.volume_percent = DX_LICHUANG_PLAYBACK_DEFAULT_VOLUME;
    const char *turn_id = json_string_or(data, "turnId", "");
    const char *audio_path = json_string_or(data, "ttsAudioPath", "");
    if (strlen(turn_id) >= sizeof(playback.turn_id) || strlen(audio_path) >= sizeof(playback.audio_path) ||
        turn_id[0] == '\0' || audio_path[0] == '\0') {
        cJSON_Delete(root);
        report_ci_stage(request, "IDLE_PROMPT_FAILED", "INVALID_AUDIO_RESPONSE", ESP_ERR_INVALID_RESPONSE);
        return ESP_ERR_INVALID_RESPONSE;
    }
    strcpy(playback.turn_id, turn_id);
    strcpy(playback.session_id, request->conversation_id);
    strcpy(playback.audio_path, audio_path);
    const cJSON *volume = cJSON_GetObjectItemCaseSensitive(data, "volumePercent");
    if (cJSON_IsNumber(volume) && volume->valueint >= DX_LICHUANG_PLAYBACK_MIN_VOLUME &&
        volume->valueint <= DX_LICHUANG_PLAYBACK_MAX_VOLUME) playback.volume_percent = volume->valueint;
    playback.allow_idle_followup = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(data, "allowIdleFollowup"));
    ESP_LOGI(TAG, "Idle follow-up mode=%s reply=%s", json_string_or(data, "companionMode", "STANDARD"),
             json_string_or(data, "replyText", ""));
    cJSON_Delete(root);

    if (s_ci_wake_pending || s_cancel_requested || s_ci_local_generation != expected_ci_generation) {
        report_ci_stage(request, "IDLE_PROMPT_SKIPPED", "SUPERSEDED", ESP_OK);
        return ESP_ERR_NOT_FOUND;
    }
    report_reply_playback(&playback, "REPLY_RECEIVED", NULL, ESP_OK, esp_timer_get_time(), 0,
                          request->ci_wake_sequence);
    err = download_and_play_pcm(playback.audio_path, playback.volume_percent, NULL,
                                expected_ci_generation, &playback, request->ci_wake_sequence, NULL);
    if (err == ESP_OK) {
        snprintf(request->last_turn_id, sizeof(request->last_turn_id), "%s", playback.turn_id);
        request->allow_idle_followup = playback.allow_idle_followup;
        request->idle_timeout_ms = CI_COMPANION_FOLLOWUP_MS;
        request->idle_silence_ms = 0;
        request->idle_prepare_retries = 0;
        *spoke = true;
        report_ci_stage(request, "IDLE_PROMPT_PLAYED", NULL, ESP_OK);
    }
    return err;
}

static void set_stm32_revision_header(esp_http_client_handle_t client)
{
    const int revision = sample_uart_monitor_control_revision();
    if (revision >= 0 && revision <= 255) {
        char value[4];
        snprintf(value, sizeof(value), "%d", revision);
        esp_http_client_set_header(client, "X-Stm32-Control-Revision", value);
    }
}

static esp_http_client_handle_t create_voice_stream_client(
    const char *url, const voice_test_request_t *request,
    voice_http_error_t *transport_error, int timeout_ms)
{
    const esp_http_client_config_t config = {
        .url = url, .method = HTTP_METHOD_POST,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .event_handler = log_voice_http_event,
        .user_data = transport_error,
        .timeout_ms = timeout_ms,
        .buffer_size = 2048, .buffer_size_tx = 2048,
        .keep_alive_enable = true,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (client == NULL) return NULL;
    esp_http_client_set_header(client, "Content-Type", "application/octet-stream");
    esp_http_client_set_header(client, "X-Device-Id", DX_DEVICE_ID);
    esp_http_client_set_header(client, "Authorization", "Bearer " DX_DEVICE_HTTP_SECRET);
    set_stm32_revision_header(client);
    if (request->test_session_id[0] != '\0') {
        esp_http_client_set_header(client, "X-Voice-Test-Session-Id", request->test_session_id);
    }
    if (request->ci_auto_session) {
        char sequence[4];
        snprintf(sequence, sizeof(sequence), "%u", (unsigned)request->ci_wake_sequence);
        esp_http_client_set_header(client, "X-Ci-Wake-Sequence", sequence);
    }
    return client;
}

static esp_err_t capture_continuous_turn(
    voice_test_request_t *request,
    bool require_wake_word,
    bool start_ci_conversation,
    uint32_t expected_ci_local_generation,
    bool *end_session
)
{
    enum { FRAME_BYTES = CI_PREROLL_FRAME_BYTES, PREROLL_FRAMES = CI_PREROLL_FRAMES, MIN_VOICED_MS = 300 };
    report_ci_stage(request, "CAPTURE_START", start_ci_conversation ? "FIRST_TURN" : "FOLLOWUP_TURN", ESP_OK);
    // The pre-roll ring is idle while this task captures; the HTTP reply arrives
    // only after the final audio frame has been sent, so it can reuse the ring.
    uint8_t *frames = s_ci_preroll;
    const bool frames_owned = frames == NULL;
    if (frames_owned) frames = malloc(FRAME_BYTES * PREROLL_FRAMES);
    if (frames == NULL) {
        log_voice_allocation_failure("Continuous PCM ring allocation failed");
        report_ci_stage(request, "VOICE_FAILED", "CAPTURE_RING_NO_MEM", ESP_ERR_NO_MEM);
        return ESP_ERR_NO_MEM;
    }
    char *response = (char *)frames;
    esp_err_t err = ESP_OK;
    esp_http_client_handle_t client = NULL;
    pipeline_playback_t playback = {0};
    voice_http_error_t transport_error = {0};
    const char *failure_reason = NULL;
    bool recoverable_playback_failure = false;
    int64_t waiting_since = esp_timer_get_time();
    int64_t recording_since = 0;
    int64_t last_voice_at = 0;
    int64_t candidate_started_at = 0;
    uint32_t noise_level = 100;
    uint32_t voice_peak = 0;
    int loud_frames = 0;
    int candidate_voiced_ms = 0;
    int voiced_ms = 0;
    size_t frame_count = 0;
    size_t frame_index = 0;
    size_t total_bytes = 0;
    bool recording = false;
    int64_t ignore_until_us = 0;
    ci_stream_capture_t capture = {0};
    bool capture_started = false;
    bool capture_joined = false;
    const uint32_t ci_local_generation = expected_ci_local_generation;
    const char *url = request->asr_only ? DX_VOICE_PCM_ASR_ONLY_URL
        : require_wake_word ? DX_VOICE_PCM_URL
        : start_ci_conversation ? DX_VOICE_PCM_CI_WAKE_START_URL
        : DX_VOICE_PCM_CI_WAKE_FALLBACK_URL;

    // The pre-wake PCM ring mostly contains the wake phrase, not the user's question.
    // Continuous capture preserves speech while HTTPS is connecting.

    if (s_ci_local_generation != ci_local_generation) {
        err = ESP_ERR_NOT_FOUND;
        failure_reason = "CI_LOCAL_SUPERSEDED";
        goto cleanup;
    }
    if (!wifi_manager_wait_connected(DX_WIFI_CONNECT_TIMEOUT_SECONDS * 1000)) {
        err = ESP_ERR_INVALID_STATE;
        report_ci_stage(request, "VOICE_FAILED", "WIFI_DISCONNECTED", err);
        goto cleanup;
    }
    if (s_ci_local_generation != ci_local_generation) {
        err = ESP_ERR_NOT_FOUND;
        failure_reason = "CI_LOCAL_SUPERSEDED";
        goto cleanup;
    }
    size_t discarded = 0;
    if (!request->ci_hardware_triggered) {
        while (i2s_channel_read(s_rx_channel, frames, FRAME_BYTES, &discarded, 0) == ESP_OK && discarded > 0) {}
    }
    report_voice_progress(request, "WAITING", "Listening for speech; amplifier muted");

    if (request->ci_auto_session || request->continuous) {
        capture.threshold = request->voice_threshold;
        capture.noise_multiplier_tenths = request->noise_multiplier_tenths;
        capture.endpoint_silence_ms = request->endpoint_silence_ms;
        capture.idle_timeout_ms = request->idle_timeout_ms;
        capture.max_utterance_seconds = request->max_utterance_seconds;
        capture.noise_level = noise_level;
        const uint32_t wake_elapsed_ms = request->ci_auto_session && start_ci_conversation
            ? (uint32_t)pdTICKS_TO_MS((TickType_t)(xTaskGetTickCount() - request->ci_wake_tick))
            : CI_WAKE_ECHO_GUARD_MS;
        const uint32_t guard_remaining_ms = request->ci_auto_session &&
            wake_elapsed_ms < CI_WAKE_ECHO_GUARD_MS
            ? CI_WAKE_ECHO_GUARD_MS - wake_elapsed_ms : 0;
        capture.ignore_until_us = esp_timer_get_time() + (int64_t)guard_remaining_ms * 1000;
        capture.wait_for_post_wake_quiet = request->ci_auto_session && start_ci_conversation;
        const uint32_t guard_max_remaining_ms = wake_elapsed_ms < CI_WAKE_ECHO_GUARD_MAX_MS
            ? CI_WAKE_ECHO_GUARD_MAX_MS - wake_elapsed_ms : 0;
        capture.guard_deadline_us = esp_timer_get_time() + (int64_t)guard_max_remaining_ms * 1000;
        // The pre-roll ring is idle during capture and becomes the HTTP response buffer afterward.
        capture.blocks = frames;
        capture.capacity = FRAME_BYTES * PREROLL_FRAMES / DX_CI_ADPCM_BLOCK_BYTES;
        if (capture.capacity < CI_CAPTURE_MIN_BLOCKS) {
            err = ESP_ERR_INVALID_SIZE;
            report_ci_stage(request, "VOICE_FAILED", "CAPTURE_SPOOL_TOO_SMALL", err);
            goto cleanup;
        }
        capture.lock = xSemaphoreCreateMutex();
        capture.finished = xSemaphoreCreateBinary();
        if (capture.lock == NULL || capture.finished == NULL) {
            err = ESP_ERR_NO_MEM;
            report_ci_stage(request, "VOICE_FAILED", "CAPTURE_SYNC_NO_MEM", err);
            goto cleanup;
        }
        if (xTaskCreate(ci_capture_stream, "ci_capture_stream",
                        CI_CONNECT_CAPTURE_STACK_SIZE, &capture,
                        VOICE_TASK_PRIORITY + 1, NULL) != pdPASS) {
            err = ESP_ERR_NO_MEM;
            report_ci_stage(request, "VOICE_FAILED", "CAPTURE_TASK_NO_MEM", err);
            goto cleanup;
        }
        capture_started = true;
        if (!request->ci_auto_session) {
            while (!s_cancel_requested) {
                if (s_ci_local_generation != ci_local_generation) {
                    err = ESP_ERR_NOT_FOUND;
                    failure_reason = "CI_LOCAL_SUPERSEDED";
                    goto close_connection;
                }
                xSemaphoreTake(capture.lock, portMAX_DELAY);
                const bool confirmed = capture.speech_confirmed;
                const bool done = capture.done;
                const bool overrun = capture.overrun;
                xSemaphoreGive(capture.lock);
                if (overrun) {
                    err = ESP_ERR_INVALID_SIZE;
                    failure_reason = "CAPTURE_SPOOL_OVERRUN";
                    goto close_connection;
                }
                if (confirmed) break;
                if (done) {
                    err = ESP_ERR_TIMEOUT;
                    goto close_connection;
                }
                vTaskDelay(pdMS_TO_TICKS(10));
            }
            if (s_cancel_requested) {
                err = ESP_ERR_INVALID_STATE;
                goto close_connection;
            }
        }
        client = create_voice_stream_client(url, request, &transport_error, CI_CONNECT_TIMEOUT_MS);
        if (client == NULL) {
            err = ESP_ERR_NO_MEM;
        } else {
            err = esp_http_client_open(client, -1);
        }
        if (s_cancel_requested || s_ci_wake_pending ||
            s_ci_local_generation != ci_local_generation) {
            err = s_cancel_requested ? ESP_ERR_INVALID_STATE : ESP_ERR_NOT_FOUND;
            if (err == ESP_ERR_NOT_FOUND) failure_reason = s_ci_wake_pending
                ? "NEW_CI_WAKE" : "CI_LOCAL_SUPERSEDED";
            goto close_connection;
        }
        if (err != ESP_OK) {
            log_voice_connection_failure("CI HTTP connection failed", err);
            report_ci_http_failure(request, err, &transport_error);
            goto close_connection;
        }
        esp_http_client_set_timeout_ms(client, DX_VOICE_HTTP_TIMEOUT_MS);
        uint8_t encoded[DX_CI_ADPCM_BLOCK_BYTES];
        int16_t decoded[DX_CI_ADPCM_SAMPLES];
        bool speech_reported = false;
        while (!s_cancel_requested) {
            if (s_ci_wake_pending) {
                err = ESP_ERR_NOT_FOUND;
                failure_reason = "NEW_CI_WAKE";
                goto close_connection;
            }
            if (s_ci_local_generation != ci_local_generation) {
                err = ESP_ERR_NOT_FOUND;
                failure_reason = "CI_LOCAL_SUPERSEDED";
                goto close_connection;
            }
            xSemaphoreTake(capture.lock, portMAX_DELAY);
            const bool overrun = capture.overrun;
            const bool confirmed = capture.speech_confirmed;
            const bool done = capture.done;
            const bool timed_out = capture.timed_out;
            const uint32_t peak = capture.peak;
            const uint32_t threshold = capture.effective_threshold;
            bool have_block = false;
            if (confirmed && !overrun && capture.read_sequence != capture.write_sequence) {
                const size_t index = capture.read_sequence % capture.capacity;
                memcpy(encoded, capture.blocks + index * DX_CI_ADPCM_BLOCK_BYTES,
                       DX_CI_ADPCM_BLOCK_BYTES);
                capture.read_sequence++;
                have_block = true;
            }
            xSemaphoreGive(capture.lock);
            if (overrun) {
                err = ESP_ERR_INVALID_SIZE;
                report_ci_stage(request, "VOICE_FAILED", "CAPTURE_SPOOL_OVERRUN", err);
                goto close_connection;
            }
            if (confirmed && !speech_reported) {
                report_ci_speech(request, peak, threshold);
                report_voice_progress(request, "RECORDING", "Speech detected; recording until silence");
                speech_reported = true;
            }
            if (have_block) {
                dx_ci_adpcm_decode(encoded, decoded);
                err = write_pcm_chunk(client, (const uint8_t *)decoded, FRAME_BYTES);
                if (err != ESP_OK) goto close_connection;
                total_bytes += FRAME_BYTES;
            } else if (done) {
                if (timed_out || !confirmed) {
                    err = ESP_ERR_TIMEOUT;
                    goto close_connection;
                }
                break;
            } else {
                vTaskDelay(pdMS_TO_TICKS(10));
            }
        }
        if (s_cancel_requested) {
            err = ESP_ERR_INVALID_STATE;
            goto close_connection;
        }
        capture.stop = true;
        xSemaphoreTake(capture.finished, portMAX_DELAY);
        capture_joined = true;
        if (request->ci_wake_online_fallback) {
            vTaskDelay(pdMS_TO_TICKS(DX_CI_FIXED_COMMAND_GRACE_MS));
            if (s_ci_local_generation != ci_local_generation) {
                err = ESP_ERR_NOT_FOUND;
                failure_reason = "CI_LOCAL_SUPERSEDED";
                goto close_connection;
            }
        }
        err = write_all(client, (const uint8_t *)"0\r\n\r\n", 5);
        if (err != ESP_OK) goto close_connection;
        report_ci_stage(request, "UPLOAD_COMPLETE", NULL, ESP_OK);
        report_voice_progress(request, "UPLOADING", "Utterance ended; awaiting ASR and reply");
        if (esp_http_client_fetch_headers(client) < 0) {
            err = ESP_FAIL;
            failure_reason = "HTTP_RESPONSE_HEADERS";
            goto close_connection;
        }
        const int length = esp_http_client_read_response(client, response, VOICE_RESPONSE_BUFFER_SIZE - 1);
        if (length <= 0) {
            err = ESP_FAIL;
            failure_reason = "HTTP_RESPONSE_READ";
            goto close_connection;
        }
        response[length] = '\0';
        const int status = esp_http_client_get_status_code(client);
        const bool parsed = parse_pipeline_response(response, status, &playback);
        err = status >= 200 && status < 300 && parsed ? ESP_OK : ESP_FAIL;
        if (err != ESP_OK) failure_reason = status < 200 || status >= 300
            ? "HTTP_RESPONSE_STATUS" : "HTTP_RESPONSE_PARSE";
        if (err == ESP_OK) {
            snprintf(playback.test_session_id, sizeof(playback.test_session_id), "%s",
                     request->test_session_id);
            report_reply_playback(&playback, "REPLY_RECEIVED", NULL, ESP_OK,
                                  esp_timer_get_time(), 0,
                                  request->ci_auto_session ? request->ci_wake_sequence : -1);
        }
        if (s_ci_local_generation != ci_local_generation) {
            err = ESP_ERR_NOT_FOUND;
            failure_reason = "CI_LOCAL_SUPERSEDED";
        }
        ESP_LOGI(TAG, "CI utterance: bytes=%u HTTP=%d spool=%u ms",
                 (unsigned)total_bytes, status, (unsigned)(capture.capacity * 32));
        goto close_connection;
    }

    while (!s_cancel_requested) {
        if (s_ci_wake_pending) {
            err = ESP_ERR_NOT_FOUND;
            failure_reason = "NEW_CI_WAKE";
            goto close_connection;
        }
        if (s_ci_local_generation != ci_local_generation) {
            err = ESP_ERR_NOT_FOUND;
            failure_reason = "CI_LOCAL_SUPERSEDED";
            goto close_connection;
        }
        uint8_t *frame = frames + frame_index * FRAME_BYTES;
        size_t bytes_read = 0;
        err = i2s_channel_read(s_rx_channel, frame, FRAME_BYTES, &bytes_read, 1000);
        if (err != ESP_OK || bytes_read != FRAME_BYTES) {
            ESP_LOGE(TAG, "Continuous microphone read failed: requested=%u read=%u error=%s",
                     (unsigned)FRAME_BYTES, (unsigned)bytes_read, esp_err_to_name(err));
            if (err == ESP_OK) err = ESP_ERR_TIMEOUT;
            goto close_connection;
        }
        if (s_ci_local_generation != ci_local_generation) {
            err = ESP_ERR_NOT_FOUND;
            failure_reason = "CI_LOCAL_SUPERSEDED";
            goto close_connection;
        }
        uint64_t sum = 0;
        const int16_t *samples = (const int16_t *)frame;
        for (size_t i = 0; i < FRAME_BYTES / sizeof(int16_t); i++) {
            int32_t value = samples[i];
            sum += (uint32_t)(value < 0 ? -value : value);
        }
        const uint32_t level = (uint32_t)(sum / (FRAME_BYTES / sizeof(int16_t)));
        const uint32_t dynamic_threshold = noise_level * (uint32_t)request->noise_multiplier_tenths / 10;
        const uint32_t threshold = dynamic_threshold > (uint32_t)request->voice_threshold
            ? dynamic_threshold : (uint32_t)request->voice_threshold;
        const int64_t now = esp_timer_get_time();
        const bool loud = now >= ignore_until_us && level >= threshold;
        if (!loud && now >= ignore_until_us) noise_level = (noise_level * 31 + level) / 32;
        if (loud && level > voice_peak) voice_peak = level;
        frame_index = (frame_index + 1) % PREROLL_FRAMES;
        if (frame_count < PREROLL_FRAMES) frame_count++;

        if (!recording) {
            loud_frames = loud ? loud_frames + 1 : 0;
            if (candidate_started_at == 0 && loud_frames >= 2) {
                candidate_started_at = now;
                candidate_voiced_ms = 64;
            } else if (candidate_started_at != 0 && loud) {
                candidate_voiced_ms += 32;
            }
            if (candidate_started_at != 0 &&
                now - candidate_started_at > 700000 && candidate_voiced_ms < MIN_VOICED_MS) {
                candidate_started_at = 0;
                candidate_voiced_ms = 0;
                loud_frames = 0;
            }
            if (candidate_voiced_ms < MIN_VOICED_MS) {
                if (now - waiting_since >= (int64_t)request->idle_timeout_ms * 1000) {
                    err = ESP_ERR_TIMEOUT;
                    goto close_connection;
                }
                continue;
            }
            if (client == NULL) {
                client = create_voice_stream_client(url, request, &transport_error,
                                                    DX_VOICE_HTTP_TIMEOUT_MS);
                if (client == NULL) {
                    log_voice_allocation_failure("Continuous HTTP client allocation failed");
                    err = ESP_ERR_NO_MEM;
                    goto close_connection;
                }
                err = esp_http_client_open(client, -1);
                if (err != ESP_OK) {
                    log_voice_connection_failure("Continuous HTTP connection failed", err);
                    report_ci_http_failure(request, err, &transport_error);
                    goto close_connection;
                }
            }
            recording = true;
            report_ci_speech(request, voice_peak, threshold);
            report_voice_progress(request, "RECORDING", "Speech detected; recording until silence");
            recording_since = candidate_started_at;
            last_voice_at = now;
            voiced_ms = candidate_voiced_ms - (loud ? 32 : 0);
            for (size_t i = 0; i < frame_count; i++) {
                const size_t index = (frame_index + PREROLL_FRAMES - frame_count + i) % PREROLL_FRAMES;
                err = write_pcm_chunk(client, frames + index * FRAME_BYTES, FRAME_BYTES);
                if (err != ESP_OK) goto close_connection;
                total_bytes += FRAME_BYTES;
            }
        } else {
            err = write_pcm_chunk(client, frame, FRAME_BYTES);
            if (err != ESP_OK) goto close_connection;
            total_bytes += FRAME_BYTES;
        }
        if (loud) {
            last_voice_at = now;
            voiced_ms += 32;
        }
        if (now - last_voice_at < (int64_t)request->endpoint_silence_ms * 1000 &&
            now - recording_since < (int64_t)request->max_utterance_seconds * 1000000) continue;

        if (voiced_ms < MIN_VOICED_MS) {
            err = ESP_ERR_NOT_FOUND;
            goto close_connection;
        }
        if (request->ci_wake_online_fallback) {
            vTaskDelay(pdMS_TO_TICKS(DX_CI_FIXED_COMMAND_GRACE_MS));
            if (s_ci_local_generation != ci_local_generation) {
                err = ESP_ERR_NOT_FOUND;
                failure_reason = "CI_LOCAL_SUPERSEDED";
                goto close_connection;
            }
        }
        err = write_all(client, (const uint8_t *)"0\r\n\r\n", 5);
        if (err != ESP_OK) goto close_connection;
        report_ci_stage(request, "UPLOAD_COMPLETE", NULL, ESP_OK);
        report_voice_progress(request, "UPLOADING", "Utterance ended; awaiting ASR and reply");
        if (esp_http_client_fetch_headers(client) < 0) {
            err = ESP_FAIL;
            failure_reason = "HTTP_RESPONSE_HEADERS";
            goto close_connection;
        }
        const int length = esp_http_client_read_response(client, response, VOICE_RESPONSE_BUFFER_SIZE - 1);
        if (length <= 0) {
            err = ESP_FAIL;
            failure_reason = "HTTP_RESPONSE_READ";
            goto close_connection;
        }
        response[length] = '\0';
        const int status = esp_http_client_get_status_code(client);
        const bool parsed = parse_pipeline_response(response, status, &playback);
        err = status >= 200 && status < 300 && parsed ? ESP_OK : ESP_FAIL;
        if (err != ESP_OK) failure_reason = status < 200 || status >= 300
            ? "HTTP_RESPONSE_STATUS" : "HTTP_RESPONSE_PARSE";
        if (err == ESP_OK) {
            snprintf(playback.test_session_id, sizeof(playback.test_session_id), "%s",
                     request->test_session_id);
            report_reply_playback(&playback, "REPLY_RECEIVED", NULL, ESP_OK,
                                  esp_timer_get_time(), 0,
                                  request->ci_auto_session ? request->ci_wake_sequence : -1);
        }
        if (s_ci_local_generation != ci_local_generation) {
            err = ESP_ERR_NOT_FOUND;
            failure_reason = "CI_LOCAL_SUPERSEDED";
        }
        ESP_LOGI(TAG, "Continuous utterance: bytes=%u level=%" PRIu32 " threshold=%" PRIu32 " HTTP=%d",
                 (unsigned)total_bytes, level, threshold, status);
        goto close_connection;
    }
    err = ESP_ERR_INVALID_STATE;

close_connection:
    if (capture_started && !capture_joined) {
        capture.stop = true;
        xSemaphoreTake(capture.finished, portMAX_DELAY);
    }
    if (client != NULL) {
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
    }
cleanup:
    if (capture.lock != NULL) vSemaphoreDelete(capture.lock);
    if (capture.finished != NULL) vSemaphoreDelete(capture.finished);
    if (frames_owned) free(frames);
    else s_ci_preroll_count = s_ci_preroll_index = 0;
    snprintf(playback.test_session_id, sizeof(playback.test_session_id), "%s", request->test_session_id);
    if (err == ESP_OK && !s_cancel_requested && !s_ci_wake_pending &&
        s_ci_local_generation == ci_local_generation) {
        *end_session = playback.end_session;
        if (playback.play_wake_ack && !request->ci_wake_online_fallback) {
            report_voice_progress(request, "PLAYING", "Playing local wake acknowledgement");
            err = play_wake_ack(playback.volume_percent);
        } else if (playback.audio_path[0] != '\0') {
            report_voice_progress(request, "PLAYING", "Playing TTS reply");
            err = download_and_play_pcm(playback.audio_path, playback.volume_percent,
                                        NULL, ci_local_generation, &playback,
                                        request->ci_auto_session ? request->ci_wake_sequence : -1,
                                        &recoverable_playback_failure);
            if (err != ESP_OK) failure_reason = "REPLY_PLAYBACK_FAILED";
        } else if (!request->asr_only && !playback.empty_reply) {
            err = ESP_ERR_INVALID_RESPONSE;
            report_reply_playback(&playback, "PLAYBACK_FAILED", "NO_TTS_AUDIO", err,
                                  esp_timer_get_time(), 0,
                                  request->ci_auto_session ? request->ci_wake_sequence : -1);
        }
    }
    if (err == ESP_OK && request->ci_auto_session) {
        snprintf(request->conversation_id, sizeof(request->conversation_id), "%s", playback.session_id);
        snprintf(request->last_turn_id, sizeof(request->last_turn_id), "%s", playback.turn_id);
        request->allow_idle_followup = playback.allow_idle_followup &&
            playback.audio_path[0] != '\0' && !playback.end_session;
        request->idle_timeout_ms = request->allow_idle_followup
            ? CI_IDLE_FOLLOWUP_MS : DX_CI_DIALOG_IDLE_MS;
        request->idle_silence_ms = 0;
        request->idle_prepare_retries = 0;
    }
    if (request->ci_wake_online_fallback && !s_cancel_requested &&
        s_ci_local_generation != ci_local_generation) {
        *end_session = false;
        err = ESP_ERR_NOT_FOUND;
        failure_reason = "CI_LOCAL_SUPERSEDED";
    }
    if (err == ESP_OK && s_ci_wake_pending) {
        err = ESP_ERR_NOT_FOUND;
        failure_reason = "NEW_CI_WAKE";
    }
    if (err == ESP_ERR_TIMEOUT) {
        if (request->ci_auto_session && capture_started) {
            const dx_voice_diagnostic_t levels = {
                .stage = "CAPTURE_IDLE_LEVEL",
                .reason = capture.guard_opened ? "POST_GUARD_PEAK" : "GUARD_NOT_OPEN",
                .wake_sequence = request->ci_wake_sequence,
                .has_wake_sequence = true,
                .voice_peak = capture.peak,
                .voice_threshold = capture.effective_threshold,
                .has_voice_levels = true,
            };
            (void)mqtt_agent_report_voice_diagnostic(&levels);
        }
        report_ci_stage(request, "IDLE_TIMEOUT", NULL, ESP_OK);
    } else if (err == ESP_ERR_NOT_FOUND && failure_reason != NULL) {
        report_ci_stage(request, "VOICE_FAILED", failure_reason, err);
    } else if (err != ESP_OK && err != ESP_ERR_NOT_FOUND) {
        report_ci_stage(request, "VOICE_FAILED", failure_reason == NULL ? diagnostic_error_name(err) : failure_reason, err);
    }
    if (recoverable_playback_failure && wifi_manager_is_connected() &&
        !s_cancel_requested && s_ci_local_generation == ci_local_generation) {
        ESP_LOGW(TAG, "Reply transport failed; keeping voice session open for the next utterance");
        return ESP_OK;
    }
    return err;
}

static esp_err_t capture_and_upload(
    const char *test_session_id,
    bool asr_only,
    bool ci_wake_online_fallback
)
{
    const uint32_t ci_local_generation = s_ci_local_generation;
    const bool remote_test = test_session_id != NULL && test_session_id[0] != '\0';
    voice_test_request_t diagnostic_request = {0};
    if (remote_test) snprintf(diagnostic_request.test_session_id,
                              sizeof(diagnostic_request.test_session_id), "%s", test_session_id);
    const char *failure_reason = NULL;
    report_ci_stage(&diagnostic_request, "CAPTURE_START", "FIXED_WINDOW", ESP_OK);
    if (!wifi_manager_wait_connected(DX_WIFI_CONNECT_TIMEOUT_SECONDS * 1000)) {
        ESP_LOGE(TAG, "Recording cancelled: WiFi is not connected");
        report_ci_stage(&diagnostic_request, "VOICE_FAILED", "WIFI_DISCONNECTED", ESP_ERR_INVALID_STATE);
        return ESP_ERR_INVALID_STATE;
    }

    uint8_t *audio_buffer = s_ci_preroll;
    const bool buffer_owned = audio_buffer == NULL;
    if (buffer_owned) audio_buffer = malloc(VOICE_RESPONSE_BUFFER_SIZE);
    if (audio_buffer == NULL) {
        log_voice_allocation_failure("Voice PCM buffer allocation failed");
        report_ci_stage(&diagnostic_request, "VOICE_FAILED", "CAPTURE_RING_NO_MEM", ESP_ERR_NO_MEM);
        return ESP_ERR_NO_MEM;
    }
    char *response_buffer = (char *)audio_buffer;

    const esp_http_client_config_t http_config = {
        .url = asr_only
            ? DX_VOICE_PCM_ASR_ONLY_URL
            : (ci_wake_online_fallback
                ? DX_VOICE_PCM_CI_WAKE_FALLBACK_URL
                : DX_VOICE_PCM_URL),
        .method = HTTP_METHOD_POST,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .event_handler = log_voice_http_event,
        .timeout_ms = DX_VOICE_HTTP_TIMEOUT_MS,
        .buffer_size = 2048,
        .buffer_size_tx = 2048,
        .keep_alive_enable = true,
    };
    esp_http_client_handle_t client = esp_http_client_init(&http_config);
    if (client == NULL) {
        log_voice_allocation_failure("Voice HTTP client allocation failed");
        report_ci_stage(&diagnostic_request, "VOICE_FAILED", "HTTP_CLIENT_NO_MEM", ESP_ERR_NO_MEM);
        if (buffer_owned) free(audio_buffer);
        else s_ci_preroll_count = s_ci_preroll_index = 0;
        return ESP_ERR_NO_MEM;
    }

    esp_http_client_set_header(client, "Content-Type", "application/octet-stream");
    esp_http_client_set_header(client, "X-Device-Id", DX_DEVICE_ID);
    esp_http_client_set_header(client, "Authorization", "Bearer " DX_DEVICE_HTTP_SECRET);
    set_stm32_revision_header(client);
    if (remote_test) {
        esp_http_client_set_header(client, "X-Voice-Test-Session-Id", test_session_id);
    }

    size_t discarded = 0;
    while (i2s_channel_read(s_rx_channel, audio_buffer, VOICE_IO_BUFFER_SIZE, &discarded, 0) == ESP_OK &&
           discarded > 0) {
    }

    ESP_LOGI(TAG, "Preparing silent recording; speak after a short pause");
    esp_err_t err = ESP_OK;
    pipeline_playback_t playback = {0};
    if (s_cancel_requested || s_ci_wake_pending) {
        err = ESP_ERR_INVALID_STATE;
        goto cleanup;
    }
    err = esp_http_client_open(client, VOICE_TOTAL_BYTES);
    if (err != ESP_OK) {
        log_voice_connection_failure("Voice HTTP connection failed", err);
        failure_reason = "HTTP_OPEN_FAILED";
        goto cleanup;
    }

    ESP_LOGI(
        TAG,
        "Silent recording started: %d seconds, %s",
        DX_VOICE_RECORD_SECONDS,
        ci_wake_online_fallback
            ? "CI wake is simulated; say only the command or question"
            : "say wake word and request now"
    );
    if (remote_test) {
        mqtt_agent_report_voice_test(
            test_session_id,
            "RECORDING",
            "Microphone capture started; amplifier remains muted"
        );
    }

    size_t total_bytes = 0;
    uint64_t magnitude_sum = 0;
    uint32_t peak = 0;
    uint32_t sample_count = 0;

    while (total_bytes < VOICE_TOTAL_BYTES) {
        if (s_cancel_requested || s_ci_wake_pending) {
            err = ESP_ERR_INVALID_STATE;
            ESP_LOGW(TAG, "Voice capture cancelled by CI wake or development console");
            goto close_connection;
        }
        const size_t bytes_to_read = (VOICE_TOTAL_BYTES - total_bytes) < VOICE_IO_BUFFER_SIZE
            ? (VOICE_TOTAL_BYTES - total_bytes)
            : VOICE_IO_BUFFER_SIZE;
        size_t bytes_read = 0;
        err = i2s_channel_read(
            s_rx_channel,
            audio_buffer,
            bytes_to_read,
            &bytes_read,
            1000
        );
        if (err != ESP_OK || bytes_read == 0) {
            ESP_LOGE(TAG, "I2S read failed after %u bytes: %s", (unsigned)total_bytes, esp_err_to_name(err));
            goto close_connection;
        }
        if (s_ci_local_generation != ci_local_generation) {
            err = ESP_ERR_NOT_FOUND;
            failure_reason = "CI_LOCAL_SUPERSEDED";
            goto close_connection;
        }

        const int16_t *samples = (const int16_t *)audio_buffer;
        const size_t samples_in_buffer = bytes_read / sizeof(int16_t);
        for (size_t index = 0; index < samples_in_buffer; index++) {
            const int32_t sample = samples[index];
            const uint32_t magnitude = sample < 0 ? (uint32_t)(-sample) : (uint32_t)sample;
            magnitude_sum += magnitude;
            if (magnitude > peak) {
                peak = magnitude;
            }
        }
        sample_count += (uint32_t)samples_in_buffer;

        err = write_all(client, audio_buffer, bytes_read);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "PCM upload failed after %u bytes", (unsigned)total_bytes);
            goto close_connection;
        }
        total_bytes += bytes_read;
    }

    ESP_LOGI(
        TAG,
        "Silent recording complete: bytes=%u avg_level=%" PRIu32 " peak=%" PRIu32,
        (unsigned)total_bytes,
        sample_count == 0 ? 0 : (uint32_t)(magnitude_sum / sample_count),
        peak
    );
    if (remote_test) {
        mqtt_agent_report_voice_test(
            test_session_id,
            "UPLOADING",
            "PCM capture complete; waiting for server response"
        );
    }

    if (s_cancel_requested || s_ci_wake_pending ||
        s_ci_local_generation != ci_local_generation) {
        err = s_cancel_requested ? ESP_ERR_INVALID_STATE : ESP_ERR_NOT_FOUND;
        if (err == ESP_ERR_NOT_FOUND) failure_reason = s_ci_wake_pending
            ? "NEW_CI_WAKE" : "CI_LOCAL_SUPERSEDED";
        goto close_connection;
    }

    report_ci_stage(&diagnostic_request, "UPLOAD_COMPLETE", NULL, ESP_OK);

    if (esp_http_client_fetch_headers(client) < 0) {
        err = ESP_FAIL;
        failure_reason = "HTTP_RESPONSE_HEADERS";
        ESP_LOGE(TAG, "Failed to read voice HTTP response headers");
        goto close_connection;
    }

    const int response_length = esp_http_client_read_response(
        client,
        response_buffer,
        VOICE_RESPONSE_BUFFER_SIZE - 1
    );
    if (response_length <= 0) {
        err = ESP_FAIL;
        failure_reason = "HTTP_RESPONSE_READ";
        ESP_LOGE(TAG, "Failed to read voice HTTP response body");
        goto close_connection;
    }
    response_buffer[response_length] = '\0';

    if (s_ci_wake_pending || s_ci_local_generation != ci_local_generation) {
        err = ESP_ERR_NOT_FOUND;
        failure_reason = s_ci_wake_pending ? "NEW_CI_WAKE" : "CI_LOCAL_SUPERSEDED";
        goto close_connection;
    }

    const int status_code = esp_http_client_get_status_code(client);
    ESP_LOGI(TAG, "Voice pipeline HTTP status: %d, response bytes=%d", status_code, response_length);
    const bool parsed = parse_pipeline_response(response_buffer, status_code, &playback);
    err = status_code >= 200 && status_code < 300 && parsed ? ESP_OK : ESP_FAIL;
    if (err != ESP_OK) failure_reason = status_code < 200 || status_code >= 300
        ? "HTTP_RESPONSE_STATUS" : "HTTP_RESPONSE_PARSE";
    else {
        snprintf(playback.test_session_id, sizeof(playback.test_session_id), "%s",
                 diagnostic_request.test_session_id);
        report_reply_playback(&playback, "REPLY_RECEIVED", NULL, ESP_OK,
                              esp_timer_get_time(), 0, -1);
    }

close_connection:
    esp_http_client_close(client);
cleanup:
    esp_http_client_cleanup(client);
    if (buffer_owned) free(audio_buffer);
    else s_ci_preroll_count = s_ci_preroll_index = 0;
    snprintf(playback.test_session_id, sizeof(playback.test_session_id), "%s",
             diagnostic_request.test_session_id);
    if (err == ESP_OK && playback.play_wake_ack && !ci_wake_online_fallback &&
        !s_cancel_requested && !s_ci_wake_pending) {
        err = play_wake_ack(playback.volume_percent);
    } else if (err == ESP_OK && playback.audio_path[0] != '\0' &&
               !s_cancel_requested && !s_ci_wake_pending) {
        err = download_and_play_pcm(
            playback.audio_path,
            playback.volume_percent,
            NULL,
            ci_local_generation,
            &playback,
            -1,
            NULL
        );
    } else if (err == ESP_OK && !asr_only && !playback.empty_reply &&
               !s_cancel_requested && !s_ci_wake_pending) {
        err = ESP_ERR_INVALID_RESPONSE;
        report_reply_playback(&playback, "PLAYBACK_FAILED", "NO_TTS_AUDIO", err,
                              esp_timer_get_time(), 0, -1);
    }
    if (err == ESP_OK && s_ci_wake_pending) {
        err = ESP_ERR_NOT_FOUND;
        failure_reason = "NEW_CI_WAKE";
    }
    if (err != ESP_OK) {
        report_ci_stage(&diagnostic_request, "VOICE_FAILED",
                        failure_reason == NULL ? diagnostic_error_name(err) : failure_reason, err);
    }
    return err;
}

static void voice_capture_task(void *argument)
{
    (void)argument;
    int previous_level = 1;

    ESP_LOGI(TAG, "Press GPIO%d once to open a %d-second silent recording window",
             DX_LICHUANG_RECORD_BUTTON_GPIO, DX_VOICE_RECORD_SECONDS);
    while (true) {
        if (s_ci_wake_pending) {
            audio_test_request_t queued_audio;
            if (s_audio_test_queue != NULL &&
                xQueueReceive(s_audio_test_queue, &queued_audio, 0) == pdTRUE) {
                s_playback_pending = false;
                s_playback_cancel_requested = false;
                s_active_audio_test_id[0] = '\0';
                mqtt_agent_report_audio_test(queued_audio.test_id, "CANCELLED",
                                             "Physical CI wake superseded queued playback");
            }
            voice_test_request_t queued_voice;
            if (s_voice_request_queue != NULL &&
                xQueueReceive(s_voice_request_queue, &queued_voice, 0) == pdTRUE) {
                s_capture_pending = false;
                s_cancel_requested = false;
                s_active_test_id[0] = '\0';
                mqtt_agent_report_voice_test(queued_voice.test_session_id, "CANCELLED",
                                             "Physical CI wake superseded queued voice test");
            }
        }
        audio_test_request_t audio_request;
        if (!s_ci_wake_pending && s_audio_test_queue != NULL &&
            xQueueReceive(s_audio_test_queue, &audio_request, 0) == pdTRUE) {
            if (audio_request.ci_wake_generation != s_ci_wake_generation ||
                s_ci_wake_pending) {
                s_playback_pending = false;
                s_active_audio_test_id[0] = '\0';
                mqtt_agent_report_audio_test(audio_request.test_id, "CANCELLED",
                                             "Physical CI wake superseded queued playback");
                continue;
            }
            s_playback_active = true;
            s_playback_pending = false;
            strncpy(s_active_audio_test_id, audio_request.test_id, sizeof(s_active_audio_test_id) - 1);
            s_active_audio_test_id[sizeof(s_active_audio_test_id) - 1] = '\0';
            esp_err_t playback_err = s_playback_cancel_requested
                ? ESP_ERR_INVALID_STATE
                : download_and_play_pcm(
                    audio_request.audio_path,
                    audio_request.volume_percent,
                    audio_request.test_id,
                    s_ci_local_generation,
                    NULL,
                    -1,
                    NULL
                );
            s_cancel_requested = false;
            const bool listen_after_playback = playback_err == ESP_OK &&
                !s_playback_cancel_requested && !s_ci_wake_pending &&
                audio_request.listen_after_playback &&
                wifi_manager_is_connected();
            if (listen_after_playback) s_capture_active = true;
            if (s_playback_cancel_requested) {
                mqtt_agent_report_audio_test(audio_request.test_id, "CANCELLED", "Playback cancelled");
            } else if (listen_after_playback) {
                mqtt_agent_report_audio_test(audio_request.test_id, "LISTENING", "Waiting for one spoken answer");
            } else if (playback_err == ESP_OK) {
                mqtt_agent_report_audio_test(audio_request.test_id, "COMPLETED", "Playback completed");
            } else {
                char message[96];
                snprintf(message, sizeof(message), "Playback failed: %s", esp_err_to_name(playback_err));
                mqtt_agent_report_audio_test(audio_request.test_id, "FAILED", message);
            }
            s_playback_active = false;
            if (listen_after_playback) {
                voice_test_request_t answer_request = {0};
                answer_request.ci_wake_online_fallback = true;
                answer_request.continuous = true;
                answer_request.endpoint_silence_ms = 1200;
                answer_request.idle_timeout_ms = 12000;
                answer_request.max_utterance_seconds = 12;
                answer_request.voice_threshold = 350;
                answer_request.noise_multiplier_tenths = 35;
                bool end_answer = false;
                esp_err_t answer_error = ESP_ERR_INVALID_STATE;
                if (!s_playback_cancel_requested) {
                    do {
                        const uint32_t turn_ci_generation = s_ci_local_generation;
                        answer_error = capture_continuous_turn(
                            &answer_request, false, false, turn_ci_generation, &end_answer);
                        if (answer_error == ESP_ERR_NOT_FOUND &&
                            s_ci_local_generation != turn_ci_generation) {
                            vTaskDelay(pdMS_TO_TICKS(DX_CI_FIXED_COMMAND_GRACE_MS));
                        }
                    } while ((answer_error == ESP_OK || answer_error == ESP_ERR_NOT_FOUND) &&
                             !end_answer && !s_cancel_requested && !s_playback_cancel_requested &&
                             !s_ci_wake_pending);
                }
                if (s_playback_cancel_requested || s_cancel_requested || answer_error == ESP_ERR_INVALID_STATE) {
                    mqtt_agent_report_audio_test(audio_request.test_id, "CANCELLED", "Answer capture cancelled");
                } else if (answer_error == ESP_OK || answer_error == ESP_ERR_TIMEOUT ||
                           answer_error == ESP_ERR_NOT_FOUND) {
                    mqtt_agent_report_audio_test(audio_request.test_id, "COMPLETED", "Answer capture ended");
                } else {
                    mqtt_agent_report_audio_test(audio_request.test_id, "FAILED", "Answer capture failed");
                }
                s_capture_active = false;
                if (answer_error != ESP_OK && answer_error != ESP_ERR_TIMEOUT) {
                    ESP_LOGW(TAG, "Proactive answer capture ended: %s", esp_err_to_name(answer_error));
                }
            }
            s_playback_cancel_requested = false;
            s_active_audio_test_id[0] = '\0';
        }

        voice_test_request_t request;
        if (!s_ci_wake_pending && s_voice_request_queue != NULL &&
            xQueueReceive(s_voice_request_queue, &request, 0) == pdTRUE) {
            if (request.ci_wake_generation != s_ci_wake_generation ||
                s_ci_wake_pending) {
                s_capture_pending = false;
                s_active_test_id[0] = '\0';
                mqtt_agent_report_voice_test(request.test_session_id, "CANCELLED",
                                             "Physical CI wake superseded queued voice test");
                continue;
            }
            s_capture_active = true;
            s_capture_pending = false;
            if (s_cancel_requested) {
                mqtt_agent_report_voice_test(
                    request.test_session_id,
                    "CANCELLED",
                    "Voice test cancelled before recording started"
                );
            } else {
                esp_err_t err = ESP_OK;
                bool end_session = false;
                s_wake_ack_failed = false;
                do {
                    if (request.continuous) {
                        err = capture_continuous_turn(
                            &request,
                            !request.asr_only && !request.ci_wake_online_fallback,
                            false,
                            s_ci_local_generation,
                            &end_session
                        );
                        if (err == ESP_ERR_NOT_FOUND && !s_ci_wake_pending) continue;
                    } else {
                        err = capture_and_upload(
                            request.test_session_id,
                            request.asr_only,
                            request.ci_wake_online_fallback
                        );
                    }
                } while (request.continuous && (err == ESP_OK || err == ESP_ERR_NOT_FOUND) &&
                         !end_session && !s_cancel_requested && !s_ci_wake_pending);
                if (s_cancel_requested) {
                    mqtt_agent_report_voice_test(
                        request.test_session_id,
                        "CANCELLED",
                        "Voice recording cancelled"
                    );
                } else if (err == ESP_ERR_NOT_FOUND && !request.continuous) {
                    mqtt_agent_report_voice_test(request.test_session_id, "CANCELLED",
                        "Local CI1302 command superseded this online utterance");
                } else if (request.continuous && (err == ESP_OK || err == ESP_ERR_TIMEOUT)) {
                    mqtt_agent_report_voice_test(
                        request.test_session_id, "COMPLETED",
                        end_session ? "Conversation ended by voice" : "Conversation idle timeout"
                    );
                } else if (err != ESP_OK) {
                    char message[96];
                    snprintf(message, sizeof(message), "%s: %s",
                             s_wake_ack_failed ? "Wake acknowledgement playback failed" : "Voice capture failed",
                             esp_err_to_name(err));
                    mqtt_agent_report_voice_test(request.test_session_id, "FAILED", message);
                    ESP_LOGE(TAG, "%s", message);
                }
            }
            s_capture_active = false;
            s_cancel_requested = false;
            s_active_test_id[0] = '\0';
        }

        bool claimed_ci_wake = false;
        TickType_t wake_tick = 0;
        uint8_t wake_sequence = 0;
        uint32_t wake_local_generation = 0;
        if (s_ci_wake_pending && !s_capture_active && !s_playback_active) {
            taskENTER_CRITICAL(&s_ci_wake_lock);
            if (s_ci_wake_pending && !s_capture_active && !s_playback_active) {
                wake_tick = s_ci_wake_tick;
                wake_sequence = s_ci_wake_sequence;
                wake_local_generation = s_ci_local_generation;
                s_capture_active = true;
                s_ci_wake_pending = false;
                claimed_ci_wake = true;
            }
            taskEXIT_CRITICAL(&s_ci_wake_lock);
        }
        if (claimed_ci_wake) {
            if (wifi_manager_is_connected()) {
                voice_test_request_t ci_request = {0};
                ci_request.ci_wake_online_fallback = true;
                ci_request.ci_hardware_triggered = true;
                ci_request.ci_auto_session = true;
                ci_request.ci_conversation_start = true;
                ci_request.ci_wake_sequence = wake_sequence;
                ci_request.ci_wake_tick = wake_tick;
                ci_request.continuous = true;
                ci_request.endpoint_silence_ms = 1200;
                ci_request.idle_timeout_ms = DX_CI_DIALOG_IDLE_MS;
                ci_request.max_utterance_seconds = 12;
                ci_request.voice_threshold = 350;
                ci_request.noise_multiplier_tenths = 35;
                const uint32_t wake_delay_ms = (uint32_t)pdTICKS_TO_MS(
                    (TickType_t)(xTaskGetTickCount() - wake_tick));
                report_ci_stage(&ci_request, "CI_WAKE_STARTED",
                                wake_delay_ms > 3000U ? "DELAYED_BY_PRIOR_IO" : NULL, ESP_OK);
                s_cancel_requested = false;
                bool end_session = false;
                esp_err_t ci_error;
                unsigned transient_failures = 0;
                uint32_t turn_ci_generation = wake_local_generation;
                do {
                    ci_error = capture_continuous_turn(&ci_request, false,
                                                      ci_request.ci_conversation_start,
                                                      turn_ci_generation, &end_session);
                    ci_request.ci_hardware_triggered = false;
                    if (ci_error == ESP_OK) {
                        ci_request.ci_conversation_start = false;
                        transient_failures = 0;
                    }
                    if (ci_error == ESP_ERR_TIMEOUT && ci_request.allow_idle_followup &&
                        !end_session && !s_ci_wake_pending &&
                        s_ci_local_generation == turn_ci_generation) {
                        bool prompted = false;
                        bool preparing = false;
                        ci_request.idle_silence_ms += ci_request.idle_timeout_ms;
                        const esp_err_t idle_err = request_ci_idle_followup(
                            &ci_request, turn_ci_generation, &prompted, &preparing);
                        if (idle_err == ESP_OK && (prompted || preparing)) {
                            ci_error = ESP_OK;
                            transient_failures = 0;
                        } else if (idle_err != ESP_OK && idle_err != ESP_ERR_NOT_FOUND &&
                                   wifi_manager_is_connected()) {
                            ci_request.allow_idle_followup = false;
                            ci_request.idle_timeout_ms = DX_CI_DIALOG_IDLE_MS;
                            ci_error = ESP_OK;
                        }
                    }
                    if (ci_error == ESP_ERR_NOT_FOUND &&
                        s_ci_local_generation != turn_ci_generation) {
                        ci_request.allow_idle_followup = false;
                        vTaskDelay(pdMS_TO_TICKS(DX_CI_FIXED_COMMAND_GRACE_MS));
                    }
                    turn_ci_generation = s_ci_local_generation;
                    if (ci_error != ESP_OK && ci_error != ESP_ERR_NOT_FOUND &&
                        ci_error != ESP_ERR_TIMEOUT && ci_error != ESP_ERR_INVALID_STATE &&
                        !s_ci_wake_pending && !s_cancel_requested && wifi_manager_is_connected() &&
                        transient_failures < 2) {
                        transient_failures++;
                        report_ci_stage(&ci_request, "VOICE_FAILED", "RETRYING_TRANSIENT", ci_error);
                        vTaskDelay(pdMS_TO_TICKS(300 * transient_failures));
                        ci_error = ESP_OK;
                    }
                } while ((ci_error == ESP_OK || ci_error == ESP_ERR_NOT_FOUND) &&
                         !end_session && !s_cancel_requested && !s_ci_wake_pending);
                if (ci_error != ESP_OK && ci_error != ESP_ERR_TIMEOUT &&
                    ci_error != ESP_ERR_INVALID_STATE) {
                    ESP_LOGW(TAG, "CI online fallback ended: %s", esp_err_to_name(ci_error));
                }
            } else {
                const dx_voice_diagnostic_t report = {
                    .stage = "CI_WAKE_SKIPPED",
                    .reason = "WIFI_DISCONNECTED",
                    .wake_sequence = wake_sequence,
                    .has_wake_sequence = true,
                };
                (void)mqtt_agent_report_voice_diagnostic(&report);
            }
            s_capture_active = false;
        }

        const int current_level = gpio_get_level((gpio_num_t)DX_LICHUANG_RECORD_BUTTON_GPIO);
        if (!s_capture_active && !s_capture_pending && !s_playback_active && !s_playback_pending &&
            previous_level == 1 && current_level == 0) {
            vTaskDelay(pdMS_TO_TICKS(40));
            if (gpio_get_level((gpio_num_t)DX_LICHUANG_RECORD_BUTTON_GPIO) == 0) {
                s_capture_active = true;
                s_cancel_requested = false;
                esp_err_t err = capture_and_upload(NULL, false, false);
                s_capture_active = false;
                if (err != ESP_OK) {
                    ESP_LOGE(TAG, "Voice capture request failed: %s", esp_err_to_name(err));
                }
                while (gpio_get_level((gpio_num_t)DX_LICHUANG_RECORD_BUTTON_GPIO) == 0) {
                    vTaskDelay(pdMS_TO_TICKS(20));
                }
            }
        }
        previous_level = current_level;
        const bool monitor_ci_audio = s_ci_preroll != NULL && !s_capture_active &&
            !s_capture_pending && !s_playback_active && !s_playback_pending;
        if (monitor_ci_audio) {
            size_t preroll_bytes = 0;
            uint8_t *slot = s_ci_preroll + s_ci_preroll_index * CI_PREROLL_FRAME_BYTES;
            if (i2s_channel_read(s_rx_channel, slot, CI_PREROLL_FRAME_BYTES,
                                 &preroll_bytes, 20) == ESP_OK &&
                preroll_bytes == CI_PREROLL_FRAME_BYTES) {
                s_ci_preroll_index = (s_ci_preroll_index + 1U) % CI_PREROLL_FRAMES;
                if (s_ci_preroll_count < CI_PREROLL_FRAMES) s_ci_preroll_count++;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(monitor_ci_audio ? 1 : 20));
    }
}

#endif

void voice_engine_on_ci_event(uint8_t event_type, uint8_t sequence)
{
#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    if (event_type == DX_STM32_CI_EVENT_WAKE) {
        taskENTER_CRITICAL(&s_ci_wake_lock);
        s_ci_wake_tick = xTaskGetTickCount();
        s_ci_wake_sequence = sequence;
        s_ci_wake_generation++;
        s_ci_wake_pending = true;
        if (s_capture_active || s_playback_active) s_cancel_requested = true;
        taskEXIT_CRITICAL(&s_ci_wake_lock);
        const dx_voice_diagnostic_t report = {
            .stage = "CI_WAKE_QUEUED",
            .wake_sequence = sequence,
            .has_wake_sequence = true,
        };
        (void)mqtt_agent_report_voice_diagnostic(&report);
    } else if (event_type == DX_STM32_CI_EVENT_LOCAL_APPLIED) {
        bool stale_event = false;
        taskENTER_CRITICAL(&s_ci_wake_lock);
        const uint8_t sequence_after_wake = (uint8_t)(sequence - s_ci_wake_sequence);
        if (s_ci_wake_generation == 0U ||
            (sequence_after_wake != 0U && sequence_after_wake < 128U)) {
            s_ci_local_generation++;
            s_ci_wake_pending = false;
        } else {
            stale_event = true;
        }
        taskEXIT_CRITICAL(&s_ci_wake_lock);
        if (stale_event) {
            ESP_LOGW(TAG, "Ignoring stale CI local event: sequence=%u latest_wake=%u",
                     (unsigned)sequence, (unsigned)s_ci_wake_sequence);
        }
    }
#else
    (void)event_type;
    (void)sequence;
#endif
}

esp_err_t voice_engine_start_test(
    const char *test_session_id,
    bool asr_only,
    bool ci_wake_online_fallback,
    bool continuous,
    int endpoint_silence_ms,
    int idle_timeout_ms,
    int max_utterance_seconds,
    int voice_threshold,
    int noise_multiplier_tenths
)
{
#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    if (test_session_id == NULL || test_session_id[0] == '\0' ||
        strlen(test_session_id) >= VOICE_TEST_SESSION_ID_SIZE ||
        endpoint_silence_ms < 400 || endpoint_silence_ms > 2000 ||
        idle_timeout_ms < 10000 || idle_timeout_ms > 120000 ||
        max_utterance_seconds < 3 || max_utterance_seconds > 12 ||
        voice_threshold < 100 || voice_threshold > 3000 ||
        noise_multiplier_tenths < 20 || noise_multiplier_tenths > 80) {
        return ESP_ERR_INVALID_ARG;
    }
    if (s_voice_request_queue == NULL) {
        return ESP_ERR_INVALID_STATE;
    }
    const uint32_t ci_wake_generation = s_ci_wake_generation;
    if (s_ci_wake_pending || s_capture_active || s_capture_pending ||
        s_playback_active || s_playback_pending) {
        return ESP_ERR_INVALID_STATE;
    }

    voice_test_request_t request = {0};
    strncpy(request.test_session_id, test_session_id, sizeof(request.test_session_id) - 1);
    request.asr_only = asr_only;
    request.ci_wake_generation = ci_wake_generation;
    request.ci_wake_online_fallback = ci_wake_online_fallback;
    request.continuous = continuous;
    request.endpoint_silence_ms = endpoint_silence_ms;
    request.idle_timeout_ms = idle_timeout_ms;
    request.max_utterance_seconds = max_utterance_seconds;
    request.voice_threshold = voice_threshold;
    request.noise_multiplier_tenths = noise_multiplier_tenths;
    s_cancel_requested = false;
    s_capture_pending = true;
    strncpy(s_active_test_id, test_session_id, sizeof(s_active_test_id) - 1);
    if (xQueueSend(s_voice_request_queue, &request, 0) != pdTRUE) {
        s_capture_pending = false;
        s_active_test_id[0] = '\0';
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "Voice test queued from development console: %s", test_session_id);
    return ESP_OK;
#else
    (void)test_session_id;
    (void)asr_only;
    (void)ci_wake_online_fallback;
    (void)continuous;
    (void)endpoint_silence_ms;
    (void)idle_timeout_ms;
    (void)max_utterance_seconds;
    (void)voice_threshold;
    (void)noise_multiplier_tenths;
    return ESP_ERR_NOT_SUPPORTED;
#endif
}

esp_err_t voice_engine_stop_test(const char *test_session_id)
{
#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    if (test_session_id == NULL || test_session_id[0] == '\0') {
        return ESP_ERR_INVALID_ARG;
    }
    if ((!s_capture_active && !s_capture_pending) ||
        strcmp(test_session_id, s_active_test_id) != 0) {
        return ESP_ERR_INVALID_STATE;
    }
    s_cancel_requested = true;
    ESP_LOGI(TAG, "Voice test stop requested: %s", test_session_id);
    return ESP_OK;
#else
    (void)test_session_id;
    return ESP_ERR_NOT_SUPPORTED;
#endif
}

esp_err_t voice_engine_start_audio_test(
    const char *test_id,
    const char *audio_path,
    int volume_percent,
    bool listen_after_playback
)
{
#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    if (test_id == NULL || audio_path == NULL || test_id[0] == '\0' || audio_path[0] == '\0' ||
        strlen(test_id) >= AUDIO_TEST_ID_SIZE || strlen(audio_path) >= AUDIO_TEST_PATH_SIZE ||
        volume_percent < DX_LICHUANG_PLAYBACK_MIN_VOLUME ||
        volume_percent > DX_LICHUANG_PLAYBACK_MAX_VOLUME) {
        return ESP_ERR_INVALID_ARG;
    }
    const uint32_t ci_wake_generation = s_ci_wake_generation;
    if (s_audio_test_queue == NULL || s_ci_wake_pending ||
        s_playback_active || s_playback_pending ||
        s_capture_active || s_capture_pending) {
        return ESP_ERR_INVALID_STATE;
    }
    audio_test_request_t request = {0};
    request.ci_wake_generation = ci_wake_generation;
    strncpy(request.test_id, test_id, sizeof(request.test_id) - 1);
    strncpy(request.audio_path, audio_path, sizeof(request.audio_path) - 1);
    request.volume_percent = volume_percent;
    request.listen_after_playback = listen_after_playback;
    strncpy(s_active_audio_test_id, test_id, sizeof(s_active_audio_test_id) - 1);
    s_active_audio_test_id[sizeof(s_active_audio_test_id) - 1] = '\0';
    s_playback_cancel_requested = false;
    s_playback_pending = true;
    if (xQueueSend(s_audio_test_queue, &request, 0) != pdTRUE) {
        s_playback_pending = false;
        s_active_audio_test_id[0] = '\0';
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "Audio test queued from development console: %s volume=%d%%",
             test_id, volume_percent);
    return ESP_OK;
#else
    (void)test_id;
    (void)audio_path;
    (void)volume_percent;
    (void)listen_after_playback;
    return ESP_ERR_NOT_SUPPORTED;
#endif
}

esp_err_t voice_engine_stop_audio_test(const char *test_id)
{
#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    if (test_id == NULL || test_id[0] == '\0') {
        return ESP_ERR_INVALID_ARG;
    }
    if (!s_playback_active && !s_playback_pending && !s_capture_active) {
        return ESP_ERR_INVALID_STATE;
    }
    if (s_active_audio_test_id[0] == '\0' || strcmp(test_id, s_active_audio_test_id) != 0) {
        return ESP_ERR_INVALID_STATE;
    }
    s_playback_cancel_requested = true;
    if (s_capture_active) s_cancel_requested = true;
    ESP_LOGI(TAG, "Audio test stop requested: %s", test_id);
    return ESP_OK;
#else
    (void)test_id;
    return ESP_ERR_NOT_SUPPORTED;
#endif
}

void voice_engine_preinit(void)
{
#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    gpio_set_level((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, 0);
    gpio_set_direction((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, GPIO_MODE_OUTPUT);
    gpio_set_level((gpio_num_t)DX_LICHUANG_PA_ENABLE_GPIO, 0);
#endif
}

void voice_engine_init(void)
{
    const dx_board_profile_t *board = dx_board_profile_get();
    ESP_LOGI(TAG, "Voice engine board=%s audio=%s", board->name, board->has_audio ? "yes" : "no");

#if DX_TARGET_BOARD == DX_BOARD_C3_LICHUANG_AUDIO
    voice_engine_preinit();

    esp_err_t err = configure_i2s();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "I2S microphone init failed: %s", esp_err_to_name(err));
        return;
    }
    if ((err = configure_i2c()) != ESP_OK) {
        ESP_LOGE(TAG, "ES8311 I2C init failed: %s", esp_err_to_name(err));
        return;
    }
    if ((err = configure_codec()) != ESP_OK) {
        ESP_LOGE(TAG, "ES8311 codec init failed: %s", esp_err_to_name(err));
        return;
    }
    if ((err = configure_button()) != ESP_OK) {
        ESP_LOGE(TAG, "Record button init failed: %s", esp_err_to_name(err));
        return;
    }

    s_voice_request_queue = xQueueCreate(
        VOICE_REQUEST_QUEUE_DEPTH,
        sizeof(voice_test_request_t)
    );
    if (s_voice_request_queue == NULL) {
        ESP_LOGE(TAG, "Failed to create voice test request queue");
        return;
    }
    s_audio_test_queue = xQueueCreate(
        VOICE_REQUEST_QUEUE_DEPTH,
        sizeof(audio_test_request_t)
    );
    if (s_audio_test_queue == NULL) {
        vQueueDelete(s_voice_request_queue);
        s_voice_request_queue = NULL;
        ESP_LOGE(TAG, "Failed to create audio test request queue");
        return;
    }

    s_ci_preroll = malloc(CI_PREROLL_FRAME_BYTES * CI_PREROLL_FRAMES);
    if (s_ci_preroll == NULL) {
        ESP_LOGW(TAG, "CI pre-roll unavailable; wake may lose initial speech");
    }

    BaseType_t task_result = xTaskCreate(
        voice_capture_task,
        "voice_capture",
        VOICE_TASK_STACK_SIZE,
        NULL,
        VOICE_TASK_PRIORITY,
        NULL
    );
    if (task_result != pdPASS) {
        vQueueDelete(s_voice_request_queue);
        vQueueDelete(s_audio_test_queue);
        free(s_ci_preroll);
        s_ci_preroll = NULL;
        s_voice_request_queue = NULL;
        s_audio_test_queue = NULL;
        ESP_LOGE(TAG, "Failed to create voice capture task");
        return;
    }

    ESP_LOGI(TAG, "Voice test mode ready; amplifier GPIO%d stays low until explicit playback",
             DX_LICHUANG_PA_ENABLE_GPIO);
#else
    ESP_LOGI(TAG, "CI1302 voice adapter is not enabled for this board profile");
#endif
}

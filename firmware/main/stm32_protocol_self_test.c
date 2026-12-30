#include "stm32_protocol_self_test.h"

#include <string.h>

#include "stm32_protocol.h"

bool dx_stm32_protocol_self_test(void)
{
    static const uint8_t captured_status_frame[DX_STM32_FRAME_SIZE] = {
        0x02, 0xCA, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x1E, 0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x1A, 0x0B, 0x04,
    };

    dx_stm32_status_t status;
    if (!dx_stm32_decode_status_frame(
            captured_status_frame,
            sizeof(captured_status_frame),
            &status
        ) ||
        status.command != DX_STM32_COMMAND_STATUS ||
        status.temperature_celsius != 30U ||
        status.raw_status != 0U ||
        !status.network_control_enabled ||
        status.mode_active || status.sensor_extension_valid ||
        status.occupancy_edge_event) {
        return false;
    }

    uint8_t ci_event_frame[DX_STM32_FRAME_SIZE];
    memcpy(ci_event_frame, captured_status_frame, sizeof(ci_event_frame));
    ci_event_frame[3] = DX_STM32_CI_EVENT_COMMAND;
    ci_event_frame[4] = DX_STM32_CI_EVENT_WAKE;
    ci_event_frame[13] = 0xC1U;
    ci_event_frame[14] = DX_STM32_CI_EVENT_WAKE;
    ci_event_frame[15] = 1U;
    ci_event_frame[16] = 7U;
    ci_event_frame[17] = 42U;
    ci_event_frame[29] = dx_stm32_frame_checksum(ci_event_frame);
    if (!dx_stm32_decode_status_frame(ci_event_frame, sizeof(ci_event_frame), &status) ||
        status.ci_event_type != DX_STM32_CI_EVENT_WAKE ||
        status.ci_semantic_id != 1U || status.ci_event_sequence != 7U ||
        status.control_revision != 42U) {
        return false;
    }

    dx_stm32_stream_parser_t ci_parser;
    dx_stm32_stream_parser_init(&ci_parser);
    uint8_t ci_parsed_frame[DX_STM32_FRAME_SIZE];
    for (size_t index = 0; index < sizeof(ci_event_frame); index++) {
        const dx_stm32_feed_result_t result = dx_stm32_stream_parser_feed(
            &ci_parser, ci_event_frame[index], ci_parsed_frame
        );
        if (result == DX_STM32_FEED_FRAME_REJECTED ||
            (index + 1U == sizeof(ci_event_frame) && result != DX_STM32_FEED_FRAME_READY)) {
            return false;
        }
    }
    if (memcmp(ci_parsed_frame, ci_event_frame, sizeof(ci_event_frame)) != 0) {
        return false;
    }

    /* A valid checksum alone must not turn a local action into a wake. */
    ci_event_frame[4] = DX_STM32_CI_EVENT_LOCAL_APPLIED;
    ci_event_frame[29] = dx_stm32_frame_checksum(ci_event_frame);
    if (!dx_stm32_decode_status_frame(ci_event_frame, sizeof(ci_event_frame), &status) ||
        status.ci_event_type != DX_STM32_CI_EVENT_NONE) {
        return false;
    }

    ci_event_frame[4] = DX_STM32_CI_EVENT_LOCAL_APPLIED;
    ci_event_frame[14] = DX_STM32_CI_EVENT_LOCAL_APPLIED;
    ci_event_frame[15] = 2U;
    ci_event_frame[16] = 8U;
    ci_event_frame[17] = 43U;
    ci_event_frame[29] = dx_stm32_frame_checksum(ci_event_frame);
    if (!dx_stm32_decode_status_frame(ci_event_frame, sizeof(ci_event_frame), &status) ||
        status.ci_event_type != DX_STM32_CI_EVENT_LOCAL_APPLIED ||
        status.ci_semantic_id != 2U || status.ci_event_sequence != 8U ||
        status.control_revision != 43U) {
        return false;
    }

    ci_event_frame[15] = 8U;
    ci_event_frame[29] = dx_stm32_frame_checksum(ci_event_frame);
    if (!dx_stm32_decode_status_frame(ci_event_frame, sizeof(ci_event_frame), &status) ||
        status.ci_semantic_id != 8U ||
        status.ci_event_type != DX_STM32_CI_EVENT_LOCAL_APPLIED) {
        return false;
    }
    ci_event_frame[15] = 11U;
    ci_event_frame[29] = dx_stm32_frame_checksum(ci_event_frame);
    if (!dx_stm32_decode_status_frame(ci_event_frame, sizeof(ci_event_frame), &status) ||
        status.ci_semantic_id != 11U ||
        status.ci_event_type != DX_STM32_CI_EVENT_LOCAL_APPLIED) {
        return false;
    }

    /* A future unverified semantic ID must not be interpreted as a control. */
    ci_event_frame[15] = 4U;
    ci_event_frame[29] = dx_stm32_frame_checksum(ci_event_frame);
    if (!dx_stm32_decode_status_frame(ci_event_frame, sizeof(ci_event_frame), &status) ||
        status.ci_event_type != DX_STM32_CI_EVENT_NONE) {
        return false;
    }

    uint8_t wifi_setup_frame[DX_STM32_FRAME_SIZE];
    memcpy(wifi_setup_frame, captured_status_frame, sizeof(wifi_setup_frame));
    wifi_setup_frame[3] = DX_STM32_WIFI_SETUP_EVENT_COMMAND;
    wifi_setup_frame[4] = 1U;
    wifi_setup_frame[13] = 0xC3U;
    wifi_setup_frame[14] = 1U;
    wifi_setup_frame[16] = 9U;
    wifi_setup_frame[29] = dx_stm32_frame_checksum(wifi_setup_frame);
    if (!dx_stm32_decode_status_frame(wifi_setup_frame, sizeof(wifi_setup_frame), &status) ||
        !status.wifi_setup_requested || status.wifi_setup_sequence != 9U) {
        return false;
    }
    wifi_setup_frame[13] = 0U;
    wifi_setup_frame[29] = dx_stm32_frame_checksum(wifi_setup_frame);
    if (!dx_stm32_decode_status_frame(wifi_setup_frame, sizeof(wifi_setup_frame), &status) ||
        status.wifi_setup_requested) {
        return false;
    }

    uint8_t sensor_frame[DX_STM32_FRAME_SIZE];
    memcpy(sensor_frame, captured_status_frame, sizeof(sensor_frame));
    sensor_frame[8] = 24U;
    sensor_frame[18] = 0x53U;
    sensor_frame[19] = 1U;
    sensor_frame[20] = 0x0FU;
    sensor_frame[21] = 65U;
    sensor_frame[22] = 0U;
    sensor_frame[23] = 4U;
    sensor_frame[24] = 0x07U;
    sensor_frame[25] = 0U;
    sensor_frame[26] = 60U;
    sensor_frame[27] = 0U;
    sensor_frame[29] = dx_stm32_frame_checksum(sensor_frame);
    if (!dx_stm32_decode_status_frame(sensor_frame, sizeof(sensor_frame), &status) ||
        !status.sensor_extension_valid || !status.temperature_valid ||
        !status.humidity_valid || !status.occupancy_valid ||
        !status.running_minutes_valid || status.occupancy_edge_event ||
        status.has_occupancy || status.humidity_percent != 65U ||
        status.running_minutes != 60U) {
        return false;
    }

    sensor_frame[3] = DX_STM32_OCCUPANCY_EVENT_COMMAND;
    sensor_frame[4] = 1U;
    sensor_frame[22] = 1U;
    sensor_frame[23] = 5U;
    sensor_frame[29] = dx_stm32_frame_checksum(sensor_frame);
    if (!dx_stm32_decode_status_frame(sensor_frame, sizeof(sensor_frame), &status) ||
        !status.occupancy_edge_event || !status.has_occupancy ||
        status.occupancy_sequence != 5U || status.wifi_setup_requested) {
        return false;
    }
    sensor_frame[4] = 0U;
    sensor_frame[29] = dx_stm32_frame_checksum(sensor_frame);
    if (!dx_stm32_decode_status_frame(sensor_frame, sizeof(sensor_frame), &status) ||
        status.occupancy_edge_event) {
        return false;
    }
    sensor_frame[4] = 1U;
    sensor_frame[25] = 0x04U;
    sensor_frame[29] = dx_stm32_frame_checksum(sensor_frame);
    if (!dx_stm32_decode_status_frame(sensor_frame, sizeof(sensor_frame), &status) ||
        status.occupancy_valid || status.occupancy_edge_event) {
        return false;
    }
    sensor_frame[25] = 0U;
    sensor_frame[19] = 2U;
    sensor_frame[29] = dx_stm32_frame_checksum(sensor_frame);
    if (!dx_stm32_decode_status_frame(sensor_frame, sizeof(sensor_frame), &status) ||
        status.sensor_extension_valid || status.occupancy_edge_event) {
        return false;
    }

    uint8_t damaged_frame[DX_STM32_FRAME_SIZE];
    memcpy(damaged_frame, captured_status_frame, sizeof(damaged_frame));
    damaged_frame[10] ^= 0x01U;
    if (dx_stm32_validate_status_frame(damaged_frame, sizeof(damaged_frame))) {
        return false;
    }

    const dx_stm32_command_request_t light_on = {
        .command = DX_STM32_COMMAND_LIGHT,
        .value = 1,
    };
    uint8_t command_frame[DX_STM32_FRAME_SIZE];
    if (!dx_stm32_build_command_frame(&light_on, command_frame) ||
        command_frame[0] != 0x02U || command_frame[1] != 0xCFU ||
        command_frame[3] != DX_STM32_COMMAND_LIGHT || command_frame[4] != 1U ||
        command_frame[29] != 0x07U || command_frame[30] != 0x0FU ||
        command_frame[31] != 0x04U) {
        return false;
    }

    dx_stm32_command_request_t timer = {
        .command = DX_STM32_COMMAND_TIMER,
        .value = 0U,
    };
    if (dx_stm32_build_command_frame(&timer, command_frame)) {
        return false;
    }
    timer.value = 1U;
    if (!dx_stm32_build_command_frame(&timer, command_frame) ||
        command_frame[3] != DX_STM32_COMMAND_TIMER || command_frame[4] != 1U) {
        return false;
    }
    timer.value = 120U;
    if (!dx_stm32_build_command_frame(&timer, command_frame) || command_frame[4] != 120U) {
        return false;
    }
    timer.value = 121U;
    if (dx_stm32_build_command_frame(&timer, command_frame)) {
        return false;
    }

    dx_stm32_stream_parser_t parser;
    dx_stm32_stream_parser_init(&parser);
    uint8_t parsed_frame[DX_STM32_FRAME_SIZE];
    const uint8_t noise[] = {0x55, 0x02, 0x11, 0x7E};
    for (size_t index = 0; index < sizeof(noise); index++) {
        if (dx_stm32_stream_parser_feed(&parser, noise[index], parsed_frame) ==
            DX_STM32_FEED_FRAME_READY) {
            return false;
        }
    }
    for (size_t index = 0; index < sizeof(captured_status_frame); index++) {
        dx_stm32_feed_result_t result = dx_stm32_stream_parser_feed(
            &parser,
            captured_status_frame[index],
            parsed_frame
        );
        if (index + 1U < sizeof(captured_status_frame) &&
            result == DX_STM32_FEED_FRAME_READY) {
            return false;
        }
        if (index + 1U == sizeof(captured_status_frame) &&
            result != DX_STM32_FEED_FRAME_READY) {
            return false;
        }
    }
    if (memcmp(parsed_frame, captured_status_frame, sizeof(parsed_frame)) != 0) {
        return false;
    }

    uint8_t boundary_frame[DX_STM32_FRAME_SIZE];
    memset(boundary_frame, 0x55, sizeof(boundary_frame));
    boundary_frame[0] = 0x02U;
    boundary_frame[1] = 0xCAU;
    boundary_frame[DX_STM32_FRAME_SIZE - 1U] = 0x02U;
    for (size_t index = 0; index < sizeof(boundary_frame); index++) {
        (void)dx_stm32_stream_parser_feed(&parser, boundary_frame[index], parsed_frame);
    }
    if (parser.length != 1U) {
        return false;
    }
    for (size_t index = 1; index < sizeof(captured_status_frame); index++) {
        dx_stm32_feed_result_t result = dx_stm32_stream_parser_feed(
            &parser,
            captured_status_frame[index],
            parsed_frame
        );
        if (index + 1U == sizeof(captured_status_frame) &&
            result != DX_STM32_FEED_FRAME_READY) {
            return false;
        }
    }
    return memcmp(parsed_frame, captured_status_frame, sizeof(parsed_frame)) == 0;
}

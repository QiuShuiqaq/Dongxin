#include "ci_adpcm.h"

static const int step_table[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130,
    143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408,
    449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166,
    1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845,
    8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500,
    20350, 22385, 24623, 27086, 29794, 32767,
};

static const int index_delta[8] = {-1, -1, -1, -1, 2, 4, 6, 8};

static int clamp(int value, int low, int high)
{
    return value < low ? low : value > high ? high : value;
}

static int apply_nibble(int nibble, int *predictor, int *index)
{
    const int step = step_table[*index];
    int difference = step >> 3;
    if (nibble & 4) difference += step;
    if (nibble & 2) difference += step >> 1;
    if (nibble & 1) difference += step >> 2;
    *predictor = clamp(*predictor + ((nibble & 8) ? -difference : difference),
                       -32768, 32767);
    *index = clamp(*index + index_delta[nibble & 7], 0, 88);
    return *predictor;
}

void dx_ci_adpcm_encode(const int16_t pcm[DX_CI_ADPCM_SAMPLES],
                        uint8_t block[DX_CI_ADPCM_BLOCK_BYTES])
{
    int predictor = pcm[0];
    int index = 0;
    block[0] = (uint8_t)(predictor & 0xff);
    block[1] = (uint8_t)((uint16_t)predictor >> 8);
    block[2] = 0;
    block[3] = 0;
    for (size_t i = 1; i < DX_CI_ADPCM_SAMPLES; i++) {
        const int step = step_table[index];
        int difference = (int)pcm[i] - predictor;
        int nibble = 0;
        if (difference < 0) {
            nibble = 8;
            difference = -difference;
        }
        if (difference >= step) {
            nibble |= 4;
            difference -= step;
        }
        if (difference >= (step >> 1)) {
            nibble |= 2;
            difference -= step >> 1;
        }
        if (difference >= (step >> 2)) nibble |= 1;
        (void)apply_nibble(nibble, &predictor, &index);
        const size_t byte_index = 4 + (i - 1) / 2;
        if (i & 1) block[byte_index] = (uint8_t)nibble;
        else block[byte_index] |= (uint8_t)(nibble << 4);
    }
}

void dx_ci_adpcm_decode(const uint8_t block[DX_CI_ADPCM_BLOCK_BYTES],
                        int16_t pcm[DX_CI_ADPCM_SAMPLES])
{
    int predictor = (int16_t)((uint16_t)block[0] | ((uint16_t)block[1] << 8));
    int index = clamp(block[2], 0, 88);
    pcm[0] = (int16_t)predictor;
    for (size_t i = 1; i < DX_CI_ADPCM_SAMPLES; i++) {
        const uint8_t packed = block[4 + (i - 1) / 2];
        const int nibble = (i & 1) ? packed & 15 : packed >> 4;
        pcm[i] = (int16_t)apply_nibble(nibble, &predictor, &index);
    }
}

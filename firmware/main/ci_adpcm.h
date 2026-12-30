#ifndef DX_CI_ADPCM_H
#define DX_CI_ADPCM_H

#include <stddef.h>
#include <stdint.h>

// One independent 32 ms block: predictor (LE), step index, reserved, 511 nibbles.
#define DX_CI_ADPCM_SAMPLES 512U
#define DX_CI_ADPCM_BLOCK_BYTES 260U

void dx_ci_adpcm_encode(const int16_t pcm[DX_CI_ADPCM_SAMPLES],
                        uint8_t block[DX_CI_ADPCM_BLOCK_BYTES]);
void dx_ci_adpcm_decode(const uint8_t block[DX_CI_ADPCM_BLOCK_BYTES],
                        int16_t pcm[DX_CI_ADPCM_SAMPLES]);

#endif

import type { ModelProvider } from '@dongxin/shared';

export const DASH_SCOPE_TTS_URL = 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer';

export type TtsVoiceOption = { value: string; label: string };

const voiceCatalog: Record<string, TtsVoiceOption[]> = {
  'cosyvoice-v3-flash': [
    { value: 'longxiaochun_v3', label: '龙小淳' },
    { value: 'longxiaoxia_v3', label: '龙小夏' },
    { value: 'longanwen_v3', label: '龙安温' },
    { value: 'longanlang_v3', label: '龙安朗' },
    { value: 'longshu_v3', label: '龙书' },
    { value: 'longwan_v3', label: '龙婉' },
  ],
  'qwen-audio-3.0-tts-flash': [
    { value: 'longanfengyue', label: '龙安风悦' },
    { value: 'longanlingxi', label: '龙安灵犀' },
    { value: 'longanxiaoxin', label: '龙安小昕' },
    { value: 'longanhuan_v3.6', label: '龙安欢' },
    { value: 'longjielidou_v3.6', label: '龙杰力豆' },
    { value: 'longchuanshu_v3.6', label: '龙川叔' },
  ],
};

export function listSupportedTtsVoices(provider: ModelProvider): TtsVoiceOption[] {
  if (provider.serviceType !== 'TTS' || provider.apiKeyEnv !== 'DASHSCOPE_API_KEY' ||
      provider.baseUrl !== DASH_SCOPE_TTS_URL) return [];
  return voiceCatalog[provider.model] ?? [];
}

export function isSupportedTtsVoice(provider: ModelProvider, voice: string): boolean {
  return listSupportedTtsVoices(provider).some((option) => option.value === voice);
}

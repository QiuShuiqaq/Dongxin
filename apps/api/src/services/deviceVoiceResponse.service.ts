import type { VoicePipelineResponse } from '@dongxin/shared';
import { isConversationEnd } from './conversation.service.js';
import { getDeviceCompanionStatus } from './companionConversation.service.js';

// The C3 has a 16 KiB JSON receive buffer. Full stages remain in server-side history.
export function toDeviceVoiceResponse(result: VoicePipelineResponse, volumePercent: number, deviceId: string) {
  const companion = getDeviceCompanionStatus(deviceId, result.conversationId);
  return {
    sessionId: result.sessionId,
    conversationId: result.conversationId,
    transcript: result.transcript?.slice(0, 1000) ?? null,
    replyText: result.replyText.slice(0, 1000),
    route: result.route,
    aiResult: {
      resultType: result.aiResult.resultType,
      intent: result.aiResult.intent,
    },
    safetyResult: {
      decision: result.safetyResult.decision,
      reason: result.safetyResult.reason.slice(0, 240),
    },
    ttsAudioPath: result.ttsAudioPath,
    endSession: isConversationEnd(result.transcript || ''),
    volumePercent,
    ...companion,
  };
}

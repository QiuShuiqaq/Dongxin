import {
  AudioOutlined,
  DeleteOutlined,
  DownloadOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  StopOutlined,
  UsbOutlined,
} from '@ant-design/icons';
import type { DeviceProfile, VoiceModuleTestMode, VoicePipelineStage, VoiceTestSession, VoiceTestSettings } from '@dongxin/shared';
import { Alert, App, Button, Empty, Input, InputNumber, Popconfirm, Segmented, Select, Slider, Space, Switch, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import {
  clearOperationsDeviceVoiceMemory,
  exportOperationsVoiceTest,
  getOperationsAiServices,
  getOperationsDeviceVoiceMemory,
  getOperationsDeviceVoicePreferences,
  getOperationsDeviceVoiceTimeline,
  getOperationsDeviceTtsPlaybackTest,
  getOperationsTtsVoices,
  getOperationsVoiceTest,
  getOperationsVoiceHistory,
  listOperationsVoiceTests,
  previewOperationsTts,
  startOperationsVoiceTest,
  startOperationsDeviceTtsPlaybackTest,
  stopOperationsDeviceTtsPlaybackTest,
  stopOperationsVoiceTest,
  updateOperationsDeviceVoicePreferences,
} from './api';
import type { OperationsAiServiceConfiguration, OperationsDeviceTtsPlaybackTest, OperationsDeviceVoiceMemory, OperationsDeviceVoicePreferences,
  OperationsDeviceVoiceTimeline, OperationsReplyStyle, OperationsTtsPreview, OperationsVoiceHistoryItem } from './api';
import { VoiceTimeline } from './OperationsDeviceSupport';
import OperationsCompanionPreview from './OperationsCompanionPreview';

interface Props {
  devices: DeviceProfile[];
  canManage: boolean;
  onOpenFlash?: (deviceId: string) => void;
}

type NumericSetting =
  | 'endpointSilenceMs' | 'idleTimeoutMs' | 'maxUtteranceSeconds'
  | 'voiceThreshold' | 'noiseMultiplier' | 'llmTemperature'
  | 'llmMaxOutputTokens' | 'llmHistoryTurns';

const defaultSettings: VoiceTestSettings = {
  endpointSilenceMs: 1200,
  idleTimeoutMs: 30000,
  maxUtteranceSeconds: 12,
  voiceThreshold: 350,
  noiseMultiplier: 3,
  llmTemperature: 0,
  llmMaxOutputTokens: 512,
  llmHistoryTurns: 6,
};

const terminalStatuses = new Set<VoiceTestSession['status']>(['COMPLETED', 'CANCELLED', 'FAILED']);
const terminalPlaybackStatuses = new Set<OperationsDeviceTtsPlaybackTest['status']>(['COMPLETED', 'CANCELLED', 'FAILED']);
const replyStyleOptions: Array<{ value: OperationsReplyStyle; label: string }> = [
  { value: 'NATURAL', label: '自然' }, { value: 'WARM', label: '温暖' },
  { value: 'CONCISE', label: '简洁' }, { value: 'LIVELY', label: '活泼' },
];
const statusLabels: Record<VoiceTestSession['status'], string> = {
  CREATED: '已创建', COMMAND_SENT: '等待设备', WAITING: '等待说话', RECORDING: '正在录音',
  UPLOADING: '正在上传', PROCESSING: 'AI 处理中', PLAYING: '正在播报', STOPPING: '正在停止',
  COMPLETED: '已完成', CANCELLED: '已停止', FAILED: '失败',
};

type StageLatencies = { ASR: number | null; LLM: number | null; TTS: number | null };
type DeliveryStage =
  | 'CLOUD_RESPONSE_READY' | 'REPLY_RECEIVED' | 'PLAYBACK_FETCH_STARTED'
  | 'REPLY_AUDIO_DOWNLOADED' | 'PLAYBACK_STARTED' | 'PLAYBACK_COMPLETED'
  | 'PLAYBACK_FAILED' | 'VOICE_FAILED' | 'NO_AUDIO' | 'NOT_REPORTED';

export default function OperationsVoiceValidation({ devices, canManage, onOpenFlash }: Props) {
  const { message, modal } = App.useApp();
  const [deviceId, setDeviceId] = useState('');
  const [view, setView] = useState<'observe' | 'test' | 'companion'>('observe');
  const [mode, setMode] = useState<VoiceModuleTestMode>('CI_WAKE_ONLINE_FALLBACK');
  const [allowDeviceControl, setAllowDeviceControl] = useState(false);
  const [settings, setSettings] = useState<VoiceTestSettings>(defaultSettings);
  const [services, setServices] = useState<OperationsAiServiceConfiguration | null>(null);
  const [ttsVoices, setTtsVoices] = useState<Array<{ value: string; label: string }>>([]);
  const [voicePreferences, setVoicePreferences] = useState<OperationsDeviceVoicePreferences | null>(null);
  const [voiceMemory, setVoiceMemory] = useState<OperationsDeviceVoiceMemory | null>(null);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [savingPreference, setSavingPreference] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState('你好，我是小东，今天想和你聊点什么？');
  const [previewRate, setPreviewRate] = useState(1);
  const [preview, setPreview] = useState<OperationsTtsPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [devicePlaybackTest, setDevicePlaybackTest] = useState<OperationsDeviceTtsPlaybackTest | null>(null);
  const [devicePlaybackError, setDevicePlaybackError] = useState<string | null>(null);
  const [devicePlaybackBusy, setDevicePlaybackBusy] = useState(false);
  const [devicePlaybackStopping, setDevicePlaybackStopping] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const selectedDeviceRef = useRef(deviceId);
  selectedDeviceRef.current = deviceId;
  const [sessions, setSessions] = useState<VoiceTestSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [observed, setObserved] = useState<OperationsVoiceHistoryItem[]>([]);
  const [timeline, setTimeline] = useState<OperationsDeviceVoiceTimeline | null>(null);
  const [observedTotal, setObservedTotal] = useState(0);
  const [lastObservedAt, setLastObservedAt] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [observeError, setObserveError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'start' | 'stop' | 'export' | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (devices.some((device) => device.id === deviceId)) return;
    setDeviceId(devices.find((device) => device.status === 'ONLINE' && device.capabilities?.voiceTestControl)?.id
      ?? devices[0]?.id ?? '');
  }, [deviceId, devices]);

  useEffect(() => {
    let disposed = false;
    void getOperationsAiServices()
      .then((value) => { if (!disposed) setServices(value); })
      .catch(() => { if (!disposed) setServices(null); });
    return () => { disposed = true; };
  }, []);

  const ttsProviderId = services?.defaults.TTS || '';
  useEffect(() => {
    if (!ttsProviderId) { setTtsVoices([]); return; }
    let disposed = false;
    void getOperationsTtsVoices(ttsProviderId)
      .then((value) => { if (!disposed) setTtsVoices(value.voices); })
      .catch(() => { if (!disposed) setTtsVoices([]); });
    return () => { disposed = true; };
  }, [ttsProviderId]);

  useEffect(() => {
    setSessions([]);
    setSelectedSessionId('');
    setTestError(null);
    setAllowDeviceControl(false);
    setPreview(null);
    setDevicePlaybackTest(null);
    setDevicePlaybackError(null);
    setDevicePlaybackBusy(false);
    setDevicePlaybackStopping(false);
    setSavingPreference(null);
  }, [deviceId]);

  useEffect(() => {
    if (!deviceId) { setVoicePreferences(null); setVoiceMemory(null); return; }
    let disposed = false;
    setVoicePreferences(null);
    setVoiceMemory(null);
    setPreferenceError(null);
    void Promise.allSettled([
      getOperationsDeviceVoicePreferences(deviceId), getOperationsDeviceVoiceMemory(deviceId),
    ]).then(([preferences, memory]) => {
      if (disposed) return;
      if (preferences.status === 'fulfilled') {
        setVoicePreferences(preferences.value);
        setSettings((current) => ({ ...current, ttsVoice: preferences.value.ttsVoice ?? undefined }));
      } else setPreferenceError(errorText(preferences.reason));
      if (memory.status === 'fulfilled') setVoiceMemory(memory.value);
    });
    return () => { disposed = true; };
  }, [deviceId]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = previewRate;
  }, [previewRate, preview]);

  useEffect(() => {
    if (!deviceId || !devicePlaybackTest || terminalPlaybackStatuses.has(devicePlaybackTest.status)) return;
    const testId = devicePlaybackTest.id;
    let disposed = false;
    let inFlight = false;
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await getOperationsDeviceTtsPlaybackTest(deviceId, testId);
        if (!disposed) {
          setDevicePlaybackTest((current) => current?.id !== next.id || terminalPlaybackStatuses.has(current.status)
            || current.updatedAt > next.updatedAt ? current : next);
          setDevicePlaybackError(null);
        }
      } catch (error) {
        if (!disposed) setDevicePlaybackError(errorText(error));
      } finally {
        inFlight = false;
      }
    }
    const timer = window.setInterval(() => void load(), 1500);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [deviceId, devicePlaybackTest?.id, devicePlaybackTest?.status]);

  useEffect(() => {
    if (!deviceId) { setSessions([]); return; }
    let disposed = false;
    let inFlight = false;
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await listOperationsVoiceTests(deviceId);
        if (disposed) return;
        setSessions((current) => next.map((item) => {
          const previous = current.find((candidate) => candidate.id === item.id);
          return previous && previous.updatedAt > item.updatedAt ? previous : item;
        }));
        setSelectedSessionId((current) => next.some((item) => item.id === current) ? current : next[0]?.id ?? '');
        setTestError(null);
      } catch (error) {
        if (!disposed) setTestError(errorText(error));
      } finally {
        inFlight = false;
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 10000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [deviceId, refreshKey]);

  const activeSessionId = sessions.find((item) => !terminalStatuses.has(item.status))?.id;
  useEffect(() => {
    if (!activeSessionId) return;
    const sessionId = activeSessionId;
    let disposed = false;
    let inFlight = false;
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await getOperationsVoiceTest(sessionId);
        if (!disposed) setSessions((current) => current.map((item) => item.id === next.id ? next : item));
      } catch (error) {
        if (!disposed) setTestError(errorText(error));
      } finally {
        inFlight = false;
      }
    }
    const timer = window.setInterval(() => void load(), 2000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [activeSessionId]);

  useEffect(() => {
    if (!deviceId) { setObserved([]); setObservedTotal(0); return; }
    let disposed = false;
    let inFlight = false;
    setObserved([]);
    setObservedTotal(0);
    setLastObservedAt(null);
    setObserveError(null);
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const page = await getOperationsVoiceHistory({ deviceId, page: '1', pageSize: '12' });
        if (disposed) return;
        setObserved(page.items);
        setObservedTotal(page.total);
        setLastObservedAt(new Date().toISOString());
        setObserveError(null);
      } catch (error) {
        if (!disposed) setObserveError(errorText(error));
      } finally {
        inFlight = false;
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [deviceId, refreshKey]);

  useEffect(() => {
    if (!deviceId) { setTimeline(null); return; }
    let disposed = false;
    let inFlight = false;
    setTimeline(null);
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await getOperationsDeviceVoiceTimeline(deviceId, undefined, 100);
        if (!disposed) setTimeline(next);
      } catch {
        if (!disposed) setTimeline(null);
      } finally {
        inFlight = false;
      }
    }
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [deviceId, refreshKey]);

  const device = devices.find((item) => item.id === deviceId);
  const session = sessions.find((item) => item.id === selectedSessionId) ?? null;
  const activeSession = sessions.find((item) => !terminalStatuses.has(item.status)) ?? null;
  const testSupported = Boolean(device?.model.includes('LICHUANG-AUDIO')) && device?.capabilities?.voiceTestControl !== false;
  const playbackActive = Boolean(devicePlaybackTest && !terminalPlaybackStatuses.has(devicePlaybackTest.status));
  const canStart = canManage && device?.status === 'ONLINE' && device.protocol === 'MQTT'
    && testSupported && !activeSession && !busy && !playbackActive && !devicePlaybackBusy;
  const canTestDevicePlayback = canManage && device?.status === 'ONLINE' && device.protocol === 'MQTT'
    && device.capabilities?.audioPlayback === true && Boolean(voicePreferences) && Boolean(ttsProviderId)
    && !activeSession && !playbackActive && !devicePlaybackBusy && !devicePlaybackStopping
    && !savingPreference && Boolean(previewText.trim());
  const turns = session?.turns.length ? session.turns : session?.result ? [{
    id: session.result.sessionId,
    at: session.updatedAt,
    durationMs: 0,
    result: session.result,
  }] : [];

  function setNumber(key: NumericSetting, value: number | null) {
    if (value !== null) setSettings((current) => ({ ...current, [key]: value }));
  }

  async function savePreference(patch: Partial<Omit<OperationsDeviceVoicePreferences, 'deviceId'>>, field: string) {
    if (!deviceId || !canManage) return;
    const targetDeviceId = deviceId;
    setSavingPreference(field);
    try {
      const saved = await updateOperationsDeviceVoicePreferences(targetDeviceId, patch);
      if (selectedDeviceRef.current !== targetDeviceId) return;
      setVoicePreferences((current) => current ? { ...current, ...patch } : saved);
      if (patch.ttsVoice !== undefined) setSettings((current) => ({ ...current, ttsVoice: saved.ttsVoice ?? undefined }));
      if (patch.memoryEnabled !== undefined) setVoiceMemory((current) => current ? { ...current, memoryEnabled: saved.memoryEnabled } : current);
      setPreferenceError(null);
      message.success(field === 'volume' ? '音量已保存，下轮设备回复生效' : '已保存，下次对话生效');
    } catch (error) {
      if (selectedDeviceRef.current !== targetDeviceId) return;
      setPreferenceError(errorText(error));
      message.error(errorText(error));
      void getOperationsDeviceVoicePreferences(targetDeviceId)
        .then((value) => { if (selectedDeviceRef.current === targetDeviceId) setVoicePreferences(value); })
        .catch(() => undefined);
    } finally {
      if (selectedDeviceRef.current === targetDeviceId) setSavingPreference(null);
    }
  }

  async function synthesizePreview() {
    if (!ttsProviderId || !previewText.trim()) return;
    setPreviewBusy(true);
    setPreview(null);
    try {
      setPreview(await previewOperationsTts({
        providerId: ttsProviderId, text: previewText.trim(),
        voice: settings.ttsVoice || undefined,
      }));
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function testDevicePlayback() {
    if (!deviceId || !voicePreferences || !canTestDevicePlayback) return;
    const targetDeviceId = deviceId;
    setDevicePlaybackBusy(true);
    setDevicePlaybackTest(null);
    setDevicePlaybackError(null);
    try {
      const next = await startOperationsDeviceTtsPlaybackTest(targetDeviceId, {
        text: previewText.trim(),
        voice: voicePreferences.ttsVoice || undefined,
        volumePercent: voicePreferences.volumePercent,
      });
      if (selectedDeviceRef.current === targetDeviceId) setDevicePlaybackTest(next);
    } catch (error) {
      if (selectedDeviceRef.current === targetDeviceId) setDevicePlaybackError(errorText(error));
    } finally {
      if (selectedDeviceRef.current === targetDeviceId) setDevicePlaybackBusy(false);
    }
  }

  async function stopDevicePlayback() {
    if (!deviceId || !devicePlaybackTest || !playbackActive || devicePlaybackStopping) return;
    const targetDeviceId = deviceId;
    const testId = devicePlaybackTest.id;
    setDevicePlaybackStopping(true);
    try {
      const next = await stopOperationsDeviceTtsPlaybackTest(targetDeviceId, testId);
      if (selectedDeviceRef.current === targetDeviceId) {
        setDevicePlaybackTest((current) => current?.id === next.id ? next : current);
        setDevicePlaybackError(null);
      }
    } catch (error) {
      if (selectedDeviceRef.current === targetDeviceId) setDevicePlaybackError(errorText(error));
    } finally {
      if (selectedDeviceRef.current === targetDeviceId) setDevicePlaybackStopping(false);
    }
  }

  async function clearMemory() {
    if (!deviceId || !canManage) return;
    try {
      setVoiceMemory(await clearOperationsDeviceVoiceMemory(deviceId));
      message.success('设备共享兴趣已清空');
    } catch (error) {
      message.error(errorText(error));
    }
  }

  async function start() {
    if (!deviceId || !canStart) return;
    setBusy('start');
    try {
      const next = await startOperationsVoiceTest({
        deviceId, mode, continuous: mode !== 'ASR_ONLY',
        settings: {
          ...settings,
          ttsVoice: settings.ttsProviderId && settings.ttsProviderId !== ttsProviderId ? undefined : settings.ttsVoice,
        },
        allowDeviceControl,
        ...(allowDeviceControl ? { operatorConfirmedOnsite: true as const } : {}),
      });
      setSessions((current) => [next, ...current.filter((item) => item.id !== next.id)]);
      setSelectedSessionId(next.id);
      setTestError(null);
      setView('test');
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(null);
    }
  }

  function confirmStart() {
    if (!canStart) return;
    if (!allowDeviceControl) { void start(); return; }
    modal.confirm({
      title: '确认允许在线 AI 控制样机',
      content: '测试中的语音可能触发取暖等真实设备动作。请确认你在样机现场，且当前可以安全操作。',
      okText: '现场确认，开始测试',
      cancelText: '取消',
      onOk: start,
    });
  }

  async function stop() {
    if (!activeSession) return;
    setBusy('stop');
    try {
      const next = await stopOperationsVoiceTest(activeSession.id);
      setSessions((current) => current.map((item) => item.id === next.id ? next : item));
      setSelectedSessionId(next.id);
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(null);
    }
  }

  async function exportSession() {
    if (!session) return;
    setBusy('export');
    try { await exportOperationsVoiceTest(session.id); }
    catch (error) { message.error(errorText(error)); }
    finally { setBusy(null); }
  }

  function numberSetting(label: string, key: NumericSetting, min: number, max: number, step = 1, unit?: string) {
    return <label key={key}><span>{label}</span><InputNumber aria-label={label} min={min} max={max} step={step}
      value={settings[key]} addonAfter={unit} disabled={Boolean(activeSession)} onChange={(value) => setNumber(key, value)} /></label>;
  }

  function providerSetting(label: string, serviceType: 'ASR' | 'LLM' | 'TTS', key: 'asrProviderId' | 'llmProviderId' | 'ttsProviderId') {
    return <label key={key}><span>{label}</span><Select aria-label={label} value={settings[key] || ''}
      disabled={Boolean(activeSession)} onChange={(value) => setSettings((current) => ({
        ...current, [key]: value || undefined,
      }))}
      options={[{ value: '', label: '系统默认' }, ...(services?.providers ?? [])
        .filter((item) => item.serviceType === serviceType && item.enabled)
        .map((item) => ({ value: item.id, label: `${item.name} · ${item.model}` }))]} /></label>;
  }

  return <div className="ops-stack ops-voice-validation">
    <section className="ops-panel">
      <div className="panel-title"><h2>语音验证</h2><Tag color={device?.status === 'ONLINE' ? 'green' : 'default'}>{device?.status === 'ONLINE' ? '设备在线' : '设备未在线'}</Tag></div>
      <div className="ops-voice-topbar">
        <label><span>测试设备</span><Select aria-label="选择语音验证设备" showSearch optionFilterProp="label"
          value={deviceId || undefined} placeholder="选择设备" onChange={setDeviceId}
          options={devices.map((item) => ({ value: item.id, label: `${item.name} · ${item.id}` }))} /></label>
        <Segmented aria-label="语音验证视图" value={view} onChange={setView}
          options={[{ label: '日常语音观察', value: 'observe' }, { label: '实板连续测试', value: 'test' },
            { label: '陪伴体验', value: 'companion' }]} />
        <Button icon={<ReloadOutlined />} aria-label="刷新语音数据" onClick={() => setRefreshKey((value) => value + 1)} />
        {onOpenFlash && deviceId ? <Button icon={<UsbOutlined />} onClick={() => onOpenFlash(deviceId)}>固件烧录</Button> : null}
      </div>
    </section>

    {view === 'companion' ? <OperationsCompanionPreview key={deviceId} deviceId={deviceId} canManage={canManage} /> : null}
    {view === 'observe' && deviceId ? <section className="ops-panel">
      <VoiceTimeline deviceId={deviceId} refreshKey={refreshKey} />
    </section> : null}
    {view === 'observe' ? <section className="ops-panel">
      <div className="panel-title"><h2>线上对话</h2><span className="ops-section-count">{observedTotal} 轮记录{lastObservedAt ? ` · 更新于 ${formatTime(lastObservedAt)}` : ''}</span></div>
      {observeError ? <Alert type="error" showIcon title="线上记录暂不可用" description={observeError} /> : null}
      {!observeError && observed.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该设备暂无线上语音记录" /> : null}
      <div className="ops-voice-observe-list" role="log" aria-label="线上语音记录">
        {observed.map((item) => <article className="ops-voice-turn" key={item.id}>
          <div className="ops-voice-turn-meta"><time>{formatDate(item.createdAt)}</time><Tag color={item.result === 'COMPLETED' ? 'green' : 'red'}>{item.result === 'COMPLETED' ? '完成' : '失败'}</Tag><span>{item.route}</span></div>
          <div className="ops-voice-bubble user"><span>用户</span><p>{item.inputText || '未获得识别文本'}</p></div>
          <div className="ops-voice-bubble assistant"><span>小东</span><p>{item.replyText || '无回复文本'}</p></div>
          <StageMetrics latencies={item.stageLatencies} totalMs={item.latencyMs} queueMs={item.queueLatencyMs} />
          <div className="ops-voice-turn-metrics">
            <PlaybackEvidence {...deliveryForTurn(timeline?.diagnostics ?? [],
              timeline?.serverTurns.find((turn) => turn.id === item.id)?.turnId,
              item.result === 'COMPLETED', Boolean(item.replyText))} />
            <span>{item.costCny !== null ? `费用估算 ¥${item.costCny.toFixed(4)}` : '费用未记录'}{item.commandStatus ? ` · 控制回执 ${item.commandStatus}` : ''}</span>
          </div>
          {item.error ? <Alert type="error" showIcon title={item.error} /> : null}
        </article>)}
      </div>
    </section> : view === 'test' ? <>
      <section className="ops-panel">
        <div className="panel-title"><h2>实板连续测试</h2><span className="ops-section-count">{activeSession ? statusLabels[activeSession.status] : '待开始'}</span></div>
        <div className="ops-voice-topbar">
          <label><span>采音方式</span><Select aria-label="实板采音方式" value={mode} disabled={Boolean(activeSession)} onChange={setMode}
            options={[{ value: 'CI_WAKE_ONLINE_FALLBACK', label: '模拟 CI 唤醒，直接说话' },
              { value: 'FULL_PIPELINE', label: 'C3 收音，云端校验唤醒词' },
              { value: 'ASR_ONLY', label: '仅 ASR 识别' }]} /></label>
          <label className="ops-voice-control-setting"><span>允许在线 AI 控制样机</span><Switch aria-label="允许在线 AI 控制样机" checked={allowDeviceControl}
            disabled={Boolean(activeSession) || !canManage} onChange={setAllowDeviceControl} /></label>
          <Button type="primary" icon={<AudioOutlined />} disabled={!canStart} loading={busy === 'start'} onClick={confirmStart}>开始测试</Button>
          <Button danger icon={<StopOutlined />} disabled={!activeSession || !canManage} loading={busy === 'stop'} onClick={() => void stop()}>停止</Button>
        </div>
        <div className="ops-voice-sound-settings">
          <div className="ops-voice-sound-title"><h3>声音调试</h3><span>设置仅影响 C3 在线回复；CI1302 离线播报由独立固件控制</span></div>
          {preferenceError ? <Alert type="warning" showIcon title="声音设置暂不可用" description={preferenceError} /> : null}
          <div className="ops-voice-sound-grid">
            <label className="ops-voice-volume"><span>C3 回复音量 · {voicePreferences?.volumePercent ?? '--'}%</span>
              <Slider aria-label="C3 在线回复音量" min={5} max={80} step={5} value={voicePreferences?.volumePercent ?? 80}
                disabled={!canManage || !voicePreferences || savingPreference === 'volume'}
                onChange={(value) => setVoicePreferences((current) => current ? { ...current, volumePercent: value } : current)}
                onChangeComplete={(value) => void savePreference({ volumePercent: value }, 'volume')} />
            </label>
            <label><span>TTS 音色</span><Select aria-label="设备在线回复音色" value={settings.ttsVoice || ''}
              disabled={!canManage || !voicePreferences || Boolean(activeSession) || savingPreference === 'voice' || !ttsVoices.length}
              onChange={(value) => void savePreference({ ttsVoice: value || null }, 'voice')}
              options={[{ value: '', label: '服务默认' }, ...ttsVoices]} /></label>
            <label><span>回复风格</span><Select aria-label="设备在线回复风格" value={voicePreferences?.replyStyle ?? 'NATURAL'}
              disabled={!canManage || !voicePreferences || Boolean(activeSession) || savingPreference === 'style'}
              onChange={(value: OperationsReplyStyle) => void savePreference({ replyStyle: value }, 'style')}
              options={replyStyleOptions} /></label>
          </div>
          <div className="ops-voice-preview-row">
            <Input aria-label="浏览器试听文本" maxLength={100} value={previewText} disabled={!canManage || previewBusy}
              onChange={(event) => setPreviewText(event.target.value)} />
            <Select aria-label="浏览器试听语速" value={previewRate} onChange={setPreviewRate}
              options={[{ value: 0.85, label: '试听 0.85×' }, { value: 1, label: '试听 1×' }, { value: 1.15, label: '试听 1.15×' }]} />
            <Button icon={<PlayCircleOutlined />} loading={previewBusy} disabled={!canManage || !ttsProviderId || !previewText.trim()}
              onClick={() => void synthesizePreview()}>浏览器试听</Button>
            <Button type="primary" icon={<AudioOutlined />} loading={devicePlaybackBusy} disabled={!canTestDevicePlayback}
              title={device?.capabilities?.audioPlayback !== true ? '设备未上报扬声器播放能力' : '在 C3 扬声器上试听当前音量和音色'}
              onClick={() => void testDevicePlayback()}>设备试听</Button>
            {playbackActive ? <Button danger icon={<StopOutlined />} loading={devicePlaybackStopping}
              disabled={!canManage} onClick={() => void stopDevicePlayback()}>停止试听</Button> : null}
          </div>
          {devicePlaybackError ? <Alert className="ops-voice-playback-result" type="error" showIcon
            title="设备试听未完成" description={devicePlaybackError} /> : null}
          {devicePlaybackTest ? <Alert className="ops-voice-playback-result" showIcon
            type={devicePlaybackTest.status === 'COMPLETED' ? 'success' : devicePlaybackTest.status === 'FAILED' ? 'error'
              : devicePlaybackTest.status === 'CANCELLED' ? 'warning' : 'info'}
            title={devicePlaybackTest.status === 'COMPLETED' ? '设备回报播放完成，请现场确认声音'
              : devicePlaybackTest.status === 'FAILED' ? '设备试听失败'
                : devicePlaybackTest.status === 'CANCELLED' ? '设备试听已停止'
                : devicePlaybackTest.status === 'PLAYING' ? '设备回报正在播放'
                  : devicePlaybackTest.status === 'COMMAND_SENT' ? '播放命令已发送，等待设备回报'
                    : devicePlaybackTest.message}
            description={`音量 ${devicePlaybackTest.volumePercent}% · TTS ${devicePlaybackTest.latencyMs} ms · 音频 ${devicePlaybackTest.durationMs} ms · 费用估算 ¥${devicePlaybackTest.costCny.toFixed(4)}${devicePlaybackTest.status === 'FAILED' ? ` · ${devicePlaybackTest.message}` : ''}`} /> : null}
          {preview ? <div className="ops-voice-preview-audio">
            <audio ref={audioRef} controls preload="none" aria-label="在线 TTS 浏览器试听"
              onLoadedMetadata={(event) => { event.currentTarget.playbackRate = previewRate; }}
              src={`data:${preview.audioMimeType};base64,${preview.audioBase64}`} />
            <span>TTS {preview.latencyMs} ms · 费用估算 ¥{preview.costCny.toFixed(4)} · 语速仅改变浏览器试听</span>
          </div> : null}
          <details className="ops-voice-memory"><summary>设备共享记忆</summary>
            <div className="ops-voice-memory-head"><span>同一台设备共用，不识别家庭成员</span>
              <Switch aria-label="启用设备共享兴趣记忆" checked={voicePreferences?.memoryEnabled ?? false}
                disabled={!canManage || !voicePreferences || savingPreference === 'memory'}
                onChange={(value) => void savePreference({ memoryEnabled: value }, 'memory')} /></div>
            <div className="ops-voice-memory-topics">
              {voiceMemory?.topics.length ? voiceMemory.topics.map((item) => <Tag key={item.topic}>{item.topic}</Tag>) : <span>尚无已保存的兴趣主题</span>}
            </div>
            <Popconfirm title="清空这台设备的共享兴趣？" okText="清空" cancelText="取消"
              onConfirm={() => void clearMemory()} disabled={!canManage || !voiceMemory?.topics.length}>
              <Button size="small" danger icon={<DeleteOutlined />} disabled={!canManage || !voiceMemory?.topics.length}>清空记忆</Button>
            </Popconfirm>
          </details>
        </div>
        {allowDeviceControl ? <Alert type="warning" showIcon title="本次测试允许在线 AI 下发设备动作；开始前需确认现场安全。离线固定词仍可能由 STM32 直接执行。" /> : <div className="ops-voice-mode-note">不下发在线 AI 控制；CI1302 固定词仍可能由 STM32 本地执行，请避免说控制词。模拟 CI 唤醒模式下直接提问，无需再说唤醒词。</div>}
        {device && (!testSupported || device.protocol !== 'MQTT') ? <Alert type="warning" showIcon title="当前设备不支持云端实板语音测试" /> : null}
        {device && testSupported && device.capabilities?.voiceTestControl === undefined ? <Alert type="info" showIcon title="设备未上报语音测试能力；若启动后无响应，请检查固件版本。" /> : null}
        {testError ? <Alert type="error" showIcon title="测试会话暂不可用" description={testError} /> : null}
        <details className="ops-voice-parameters"><summary>高级参数</summary>
          <div className="ops-voice-parameter-grid">
            {numberSetting('一句结束静音', 'endpointSilenceMs', 400, 2000, 100, 'ms')}
            {numberSetting('无声结束会话', 'idleTimeoutMs', 10000, 120000, 5000, 'ms')}
            {numberSetting('最长一句', 'maxUtteranceSeconds', 3, 12, 1, '秒')}
            {numberSetting('语音阈值', 'voiceThreshold', 100, 3000, 50)}
            {numberSetting('噪声倍率', 'noiseMultiplier', 2, 8, 0.5)}
            {providerSetting('ASR 服务', 'ASR', 'asrProviderId')}
            {providerSetting('LLM 服务', 'LLM', 'llmProviderId')}
            {numberSetting('模型温度', 'llmTemperature', 0, 1, 0.1)}
            {numberSetting('上下文轮数', 'llmHistoryTurns', 0, 12)}
            {numberSetting('最大输出 Token', 'llmMaxOutputTokens', 256, 2048, 128)}
            {providerSetting('TTS 服务', 'TTS', 'ttsProviderId')}
          </div>
        </details>
      </section>

      <div className="ops-voice-test-layout">
        <section className="ops-panel ops-voice-conversation">
          <div className="panel-title"><h2>{activeSession && activeSession.id !== session?.id ? '历史测试对话' : '当前测试对话'}</h2><Space size={8}><span className="ops-section-count">{turns.length} 轮</span>{activeSession && activeSession.id !== session?.id ? <Button size="small" onClick={() => setSelectedSessionId(activeSession.id)}>查看进行中</Button> : null}{session ? <Button size="small" icon={<DownloadOutlined />}
            loading={busy === 'export'} onClick={() => void exportSession()}>导出 CSV</Button> : null}</Space></div>
          {session ? <div className="ops-voice-session-status"><Tag color={session.status === 'FAILED' ? 'red' : terminalStatuses.has(session.status) ? 'default' : 'blue'}>{statusLabels[session.status]}</Tag><span>{session.message}</span>{session.allowDeviceControl ? <Tag color="orange">允许在线 AI 控制</Tag> : <Tag>未下发在线 AI 控制</Tag>}</div> : null}
          {!session ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无实板测试会话" /> : null}
          {session && turns.length === 0 && !terminalStatuses.has(session.status) ? <div className="ops-voice-waiting">{session.mode === 'CI_WAKE_ONLINE_FALLBACK' ? '设备就绪后直接说话' : session.mode === 'FULL_PIPELINE' ? '等待板端唤醒与录音' : '等待语音识别'}</div> : null}
          {turns.map((turn, index) => <article className="ops-voice-turn" key={turn.id}>
            <div className="ops-voice-turn-meta"><span>第 {index + 1} 轮</span><time>{formatDate(turn.at)}</time><Tag>{turn.result.route}</Tag>
              {turn.durationMs > 0 ? <span>录音 {turn.durationMs} ms</span> : null}</div>
            <div className="ops-voice-bubble user"><span>ASR 原文</span><p>{turn.result.transcript || '未获得识别文本'}</p></div>
            {session?.mode !== 'ASR_ONLY' ? <div className="ops-voice-bubble assistant"><span>小东</span><p>{turn.result.replyText || '无回复文本'}</p></div> : null}
            <StageMetrics latencies={stageDurations(turn.result.stages)} totalMs={turn.result.totalLatencyMs}
              skipped={new Set(turn.result.stages.filter((stage) => stage.status === 'SKIPPED').map((stage) => stage.key))} />
            <div className="ops-voice-turn-metrics">
              <PlaybackEvidence {...deliveryForTurn(timeline?.diagnostics ?? [], turn.result.sessionId,
                Boolean(turn.result.ttsAudioPath), Boolean(turn.result.ttsAudioPath))} />
              <span>费用估算 ¥{turn.result.cost.totalCny.toFixed(4)}{turn.result.commandRecord ? ` · 控制回执 ${turn.result.commandRecord.status}` : ''}</span>
            </div>
            <details className="ops-voice-stage-list"><summary>处理步骤</summary><ol>{turn.result.stages.map((stage, stageIndex) => <li key={`${stage.key}-${stageIndex}`}>
              <span>{stage.label}</span><Tag color={stage.status === 'FAILED' ? 'red' : stage.status === 'MATCHED' ? 'green' : undefined}>{stage.status}</Tag><span>{stage.latencyMs} ms</span><span>{stage.result || stage.error || ''}</span>
            </li>)}</ol></details>
          </article>)}
        </section>
        <section className="ops-panel ops-voice-session-list"><div className="panel-title"><h2>测试历史</h2><span className="ops-section-count">最近 {sessions.length} 次</span></div>
          {sessions.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无测试记录" /> : null}
          {sessions.map((item) => <button className={item.id === selectedSessionId ? 'selected' : ''} type="button" key={item.id}
            onClick={() => setSelectedSessionId(item.id)} aria-current={item.id === selectedSessionId ? 'true' : undefined}>
            <span><strong>{formatDate(item.requestedAt)}</strong><Tag color={item.status === 'FAILED' ? 'red' : terminalStatuses.has(item.status) ? 'default' : 'blue'}>{statusLabels[item.status]}</Tag></span>
            <small>{item.mode === 'ASR_ONLY' ? '仅 ASR' : item.mode === 'CI_WAKE_ONLINE_FALLBACK' ? '模拟 CI 唤醒' : '板端唤醒词'} · {item.turns.length} 轮</small>
          </button>)}
        </section>
      </div>
    </> : null}
  </div>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

function stageDurations(stages: VoicePipelineStage[]): StageLatencies {
  const duration = (key: keyof StageLatencies) => {
    const stage = stages.find((item) => item.key === key);
    return stage && stage.status !== 'SKIPPED' ? stage.latencyMs : null;
  };
  return { ASR: duration('ASR'), LLM: duration('LLM'), TTS: duration('TTS') };
}

function StageMetrics({ latencies, totalMs, queueMs, skipped }: {
  latencies?: StageLatencies | null;
  totalMs?: number | null;
  queueMs?: number | null;
  skipped?: Set<string>;
}) {
  return <div className="ops-voice-stage-metrics" aria-label="语音各阶段耗时">
    {(['ASR', 'LLM', 'TTS'] as const).map((stage) => <span key={stage}>
      <strong>{stage}</strong> {skipped?.has(stage) ? '跳过' : latencies?.[stage] == null ? '未记录' : `${latencies[stage]} ms`}
    </span>)}
    {queueMs != null ? <span><strong>排队</strong> {queueMs} ms</span> : null}
    <span><strong>云端处理</strong> {totalMs == null ? '未记录' : `${totalMs} ms`}</span>
  </div>;
}

function deliveryForTurn(diagnostics: OperationsDeviceVoiceTimeline['diagnostics'], turnId: string | null | undefined,
  cloudReady: boolean, audioExpected: boolean): { stage: DeliveryStage; error?: string | null } {
  const events = turnId ? diagnostics.filter((item) => item.turnId === turnId) : [];
  const terminal = events.filter((item) => item.stage === 'PLAYBACK_COMPLETED' || item.stage === 'PLAYBACK_FAILED')
    .sort((a, b) => {
    if (a.uptimeMs !== undefined && b.uptimeMs !== undefined && a.uptimeMs !== b.uptimeMs) {
      return a.uptimeMs - b.uptimeMs;
    }
    return a.createdAt.localeCompare(b.createdAt);
  });
  const last = terminal.at(-1);
  if (last?.stage === 'PLAYBACK_COMPLETED') return { stage: 'PLAYBACK_COMPLETED' };
  if (last?.stage === 'PLAYBACK_FAILED') return { stage: 'PLAYBACK_FAILED', error: last.reason };
  const voiceFailure = events.find((item) => item.stage === 'VOICE_FAILED');
  if (voiceFailure) return { stage: 'VOICE_FAILED', error: voiceFailure.reason };
  if (!audioExpected) return { stage: 'NO_AUDIO' };
  const progress: DeliveryStage[] = ['PLAYBACK_STARTED', 'REPLY_AUDIO_DOWNLOADED',
    'PLAYBACK_FETCH_STARTED', 'REPLY_RECEIVED', 'CLOUD_RESPONSE_READY'];
  const stage = progress.find((candidate) => events.some((item) => item.stage === candidate));
  return { stage: stage ?? (cloudReady ? 'CLOUD_RESPONSE_READY' : 'NOT_REPORTED') };
}

function PlaybackEvidence({ stage, error }: {
  stage: DeliveryStage;
  error?: string | null;
}) {
  const labels: Record<DeliveryStage, string> = {
    CLOUD_RESPONSE_READY: '云端回复已生成 · 待设备接收',
    REPLY_RECEIVED: '设备已收到回复 · 待取音',
    PLAYBACK_FETCH_STARTED: '设备正在获取音频',
    REPLY_AUDIO_DOWNLOADED: '设备已获取音频 · 播放未回报',
    PLAYBACK_STARTED: '设备回报开始播放',
    PLAYBACK_COMPLETED: '设备回报播放完成',
    PLAYBACK_FAILED: '设备回报播放失败',
    VOICE_FAILED: '设备回报语音链路失败',
    NO_AUDIO: '本轮无回复音频',
    NOT_REPORTED: '暂无回复或播放回报',
  };
  return <Tag color={stage === 'PLAYBACK_COMPLETED' ? 'green'
    : stage === 'PLAYBACK_FAILED' || stage === 'VOICE_FAILED' ? 'red'
      : stage === 'PLAYBACK_STARTED' ? 'blue' : 'default'}
    title={error ?? undefined}>{labels[stage]}{error ? `：${error}` : ''}</Tag>;
}

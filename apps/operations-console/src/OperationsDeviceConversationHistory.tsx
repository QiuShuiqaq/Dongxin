import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { Alert, App, Button, Empty, Pagination, Select, Skeleton, Tag, Tooltip } from 'antd';
import { useEffect, useState } from 'react';
import { getOperationsDeviceVoiceHistory, getOperationsDeviceVoiceTimeline } from './api';
import type { OperationsVoiceHistoryItem, OperationsVoiceHistoryPage, OperationsVoiceServerTurn } from './api';

type Filters = { result: string; from: string; to: string };
const emptyFilters: Filters = { result: '', from: '', to: '' };
const emptyPage: OperationsVoiceHistoryPage = { items: [], total: 0, page: 1, pageSize: 20 };
const stages = [
  { key: 'ASR', label: 'ASR 识别', costKey: 'asrCny' },
  { key: 'LLM', label: 'LLM 对话', costKey: 'llmCny' },
  { key: 'TTS', label: 'TTS 合成', costKey: 'ttsCny' },
] as const;

export default function OperationsDeviceConversationHistory({ deviceId, refreshKey }: { deviceId: string; refreshKey: number }) {
  const { message } = App.useApp();
  const [draft, setDraft] = useState<Filters>(emptyFilters);
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OperationsVoiceHistoryPage>(emptyPage);
  const [playbackByTurnId, setPlaybackByTurnId] = useState<Record<string, OperationsVoiceServerTurn>>({});
  const [playbackLookup, setPlaybackLookup] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let active = true;
    let requestVersion = 0;
    const query: Record<string, string> = { page: String(page), pageSize: '20' };
    if (filters.result) query.result = filters.result;
    if (filters.from) query.from = new Date(`${filters.from}T00:00:00`).toISOString();
    if (filters.to) query.to = new Date(`${filters.to}T23:59:59.999`).toISOString();

    async function load(showLoading: boolean) {
      const version = ++requestVersion;
      if (showLoading) setLoading(true);
      try {
        const value = await getOperationsDeviceVoiceHistory(deviceId, query);
        if (active && version === requestVersion) {
          setResult(value);
          setError(null);
          setPlaybackLookup(value.items.length ? 'loading' : 'ready');
          setPlaybackByTurnId({});
        }
        const oldest = value.items.at(-1)?.createdAt;
        if (oldest && active && version === requestVersion) {
          const since = new Date(Math.max(0, Date.parse(oldest) - 1_000)).toISOString();
          void getOperationsDeviceVoiceTimeline(deviceId, since, 100).then((timeline) => {
            if (!active || version !== requestVersion) return;
            const turnIds = new Set(value.items.map((item) => item.turnId).filter((id): id is string => Boolean(id)));
            setPlaybackByTurnId(Object.fromEntries(timeline.serverTurns
              .filter((turn) => turn.turnId && turnIds.has(turn.turnId))
              .map((turn) => [turn.turnId!, turn])));
            setPlaybackLookup('ready');
          }).catch(() => {
            if (active && version === requestVersion) setPlaybackLookup('error');
          });
        }
      } catch (cause) {
        if (active && version === requestVersion) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (active && version === requestVersion) setLoading(false);
      }
    }

    void load(true);
    const timer = window.setInterval(() => {
      if (page === 1 && !document.hidden) void load(false);
    }, 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [deviceId, filters, page, refresh, refreshKey]);

  function applyFilters() {
    if (draft.from && draft.to && draft.from > draft.to) {
      message.warning('开始日期不能晚于结束日期');
      return;
    }
    setPage(1);
    setFilters({ ...draft });
    setRefresh((value) => value + 1);
  }

  return <section className="ops-device-conversations" aria-label="真实设备对话记录">
    <div className="ops-device-support-head">
      <div className="ops-device-conversations-title"><strong>真实对话记录</strong><span>{loading ? '读取中' : `${result.total} 轮`}</span></div>
      <Tooltip title="刷新记录"><Button icon={<ReloadOutlined />} aria-label="刷新对话记录" size="small" loading={loading} onClick={() => setRefresh((value) => value + 1)} /></Tooltip>
    </div>
    <div className="ops-device-conversation-filters">
      <Select aria-label="筛选对话结果" value={draft.result || undefined} placeholder="全部结果" allowClear
        options={[{ value: 'COMPLETED', label: '云端完成' }, { value: 'FAILED', label: '云端失败' }]}
        onChange={(value) => setDraft((current) => ({ ...current, result: value || '' }))} />
      <label><span>开始</span><input aria-label="对话开始日期" type="date" value={draft.from}
        onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))} /></label>
      <label><span>结束</span><input aria-label="对话结束日期" type="date" value={draft.to}
        onChange={(event) => setDraft((current) => ({ ...current, to: event.target.value }))} /></label>
      <Button icon={<SearchOutlined />} onClick={applyFilters}>查询</Button>
    </div>
    {error ? <Alert type="error" showIcon message="对话记录加载失败" description={error}
      action={<Button size="small" onClick={() => setRefresh((value) => value + 1)}>重试</Button>} /> : null}
    {loading && !result.items.length && !error ? <Skeleton active paragraph={{ rows: 8 }} /> : null}
    {!loading && !error && result.items.length === 0 ? <Empty description="当前条件下没有真实设备对话记录" /> : null}
    {!error && result.items.length > 0 ? <div className="ops-device-conversation-list" aria-busy={loading}>
      {result.items.map((item) => <ConversationTurn key={item.id} item={item}
        playback={item.turnId ? playbackByTurnId[item.turnId] : undefined} playbackLookup={playbackLookup} />)}
    </div> : null}
    {!error && result.total > 20 ? <Pagination className="ops-device-conversation-pages" current={page} pageSize={20}
      total={result.total} showSizeChanger={false} onChange={setPage} /> : null}
  </section>;
}

function ConversationTurn({ item, playback, playbackLookup }: {
  item: OperationsVoiceHistoryItem;
  playback?: OperationsVoiceServerTurn;
  playbackLookup: 'loading' | 'ready' | 'error';
}) {
  return <article className="ops-device-conversation-turn">
    <div className="ops-device-conversation-meta">
      <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time>
      <Tag color={item.result === 'COMPLETED' ? 'green' : 'red'}>{item.result === 'COMPLETED' ? '云端完成' : '云端失败'}</Tag>
      <Tooltip title={playback?.playbackError || undefined}><Tag color={playbackColor(playback)}>{playbackLabel(playback, playbackLookup)}</Tag></Tooltip>
      <span>{routeLabel(item.route)}</span>
      <Tooltip title={item.sessionId}><code>会话 {item.sessionId.slice(0, 8)}</code></Tooltip>
    </div>
    <div className="ops-device-conversation-line"><strong>用户</strong><p>{item.inputText || '未识别到文字'}</p></div>
    <div className="ops-device-conversation-line"><strong>小东</strong><p>{item.replyText || '未生成回复'}</p></div>
    {item.error ? <Alert type="error" showIcon message={item.error} /> : null}
    <div className="ops-device-conversation-stages">
      {stages.map((stage) => <div key={stage.key}>
        <span>{stage.label}</span>
        <strong>{stageLatency(item, stage.key)}</strong>
        <small>{stageCost(item, stage.key, stage.costKey)}</small>
      </div>)}
    </div>
    <div className="ops-device-conversation-foot">
      <span>云端总耗时 {item.latencyMs == null ? '未记录' : `${item.latencyMs} ms`}</span>
      {item.queueLatencyMs != null ? <span>排队 {item.queueLatencyMs} ms</span> : null}
      <span>该轮估算费用 {item.costCny == null ? '未记录' : formatCost(item.costCny)}{item.costIncomplete ? '（未完全统计）' : ''}</span>
      <span>{item.inputSource === 'DEVICE_AUDIO' ? '设备录音' : '设备文本'}</span>
      {playback?.playbackEvidence === 'DEVICE_REPORTED' && playback.playbackDurationMs != null
        ? <span>设备播放 {playback.playbackDurationMs} ms</span> : null}
      {item.commandStatus ? <span>控制结果 {item.commandStatus}</span> : null}
    </div>
  </article>;
}

function stageLatency(item: OperationsVoiceHistoryItem, stage: 'ASR' | 'LLM' | 'TTS') {
  const duration = item.stageLatencies?.[stage];
  return duration != null ? `${duration} ms` : item.stageRequests?.[stage] === false ? '未调用' : '未记录';
}

function stageCost(item: OperationsVoiceHistoryItem, stage: 'ASR' | 'LLM' | 'TTS', costKey: 'asrCny' | 'llmCny' | 'ttsCny') {
  if (item.stageRequests?.[stage] === false) return '估算费用 未调用';
  const cost = item.costBreakdown?.[costKey];
  return `估算费用 ${cost == null ? '未记录' : formatCost(cost)}`;
}

function formatCost(value: number) {
  return `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 4, maximumFractionDigits: 6 })}`;
}

function routeLabel(route: string) {
  return ({ LLM: '模型对话', ONLINE_RULE: '规则处理', KNOWLEDGE: '知识库' } as Record<string, string>)[route] ?? route;
}

function playbackColor(playback?: OperationsVoiceServerTurn) {
  if (playback?.playbackEvidence !== 'DEVICE_REPORTED') return 'default';
  return playback.playback === 'COMPLETED' ? 'green' : playback.playback === 'FAILED' ? 'red' : 'blue';
}

function playbackLabel(playback: OperationsVoiceServerTurn | undefined, lookup: 'loading' | 'ready' | 'error') {
  if (lookup === 'loading') return '播放回报核对中';
  if (lookup === 'error') return '播放回报暂不可用';
  if (playback?.playbackEvidence !== 'DEVICE_REPORTED') return '未检索到播放回报';
  if (playback.playback === 'COMPLETED') return '设备播报完成';
  if (playback.playback === 'FAILED') return '设备播报失败';
  return '设备开始播报，未见结束';
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

import { BulbOutlined, ClockCircleOutlined, DisconnectOutlined, FireOutlined, PoweroffOutlined, ReloadOutlined, SyncOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { Alert, App, Button, Empty, Input, InputNumber, Segmented, Skeleton, Tag, Tooltip } from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
import {
  getOperationsDeviceDiagnostics,
  getOperationsDeviceVoiceTimeline,
  getOperationsDeviceUsage,
  disconnectOperationsDevice,
  sendOperationsDeviceCommand,
  OperationsApiError,
} from './api';
import type {
  OperationsDeviceCommandIntent,
  OperationsDeviceDiagnostics,
  OperationsDeviceUsage,
  OperationsDeviceVoiceTimeline,
} from './api';

type TestAction = { value: OperationsDeviceCommandIntent; label: string; unavailableHint?: string; confirm?: boolean };
type TestGroup = { title: string; icon: ReactNode; stateField?: string; stateFormat?: (value: unknown) => string | null; actions: TestAction[] };

const commandGroups: TestGroup[] = [
  { title: '照明', icon: <BulbOutlined />, stateField: 'light', stateFormat: formatSwitch, actions: [
    { value: 'LIGHT_ON', label: '打开照明' }, { value: 'LIGHT_OFF', label: '关闭照明' },
  ] },
  { title: '吹风', icon: <SyncOutlined />, stateField: 'fan', stateFormat: formatSwitch, actions: [
    { value: 'FAN_ON', label: '打开吹风' }, { value: 'FAN_OFF', label: '关闭吹风' },
  ] },
  { title: '换气', icon: <SyncOutlined />, stateField: 'ventilation', stateFormat: formatSwitch, actions: [
    { value: 'VENTILATION_ON', label: '打开换气' }, { value: 'VENTILATION_OFF', label: '关闭换气' },
  ] },
  { title: '摆叶', icon: <SyncOutlined />, stateField: 'swing', stateFormat: formatSwitch, actions: [
    { value: 'SWING_ON', label: '打开摆叶' }, { value: 'SWING_OFF', label: '关闭摆叶' },
  ] },
  { title: '取暖', icon: <FireOutlined />, stateField: 'heater', stateFormat: formatHeater, actions: [
    { value: 'HEAT_WEAK_ON', label: '开启弱暖', unavailableHint: '热保护与风机联锁待核验', confirm: true },
    { value: 'HEAT_STRONG_ON', label: '开启强暖', unavailableHint: '热保护与风机联锁待核验', confirm: true },
    { value: 'HEAT_WEAK_OFF', label: '关闭取暖' },
  ] },
  { title: '除湿', icon: <ThunderboltOutlined />, stateField: 'dry', stateFormat: formatSwitch, actions: [
    { value: 'DRY_ON', label: '打开除湿', unavailableHint: '热保护与风机联锁待核验', confirm: true },
    { value: 'DRY_OFF', label: '关闭除湿' },
  ] },
  { title: '定时', icon: <ClockCircleOutlined />, stateField: 'remainingMinutes', stateFormat: formatMinutes, actions: [
    { value: 'SET_TIMER', label: '设置定时', unavailableHint: '定时执行回报待核验' },
  ] },
  { title: '停止', icon: <PoweroffOutlined />, actions: [
    { value: 'STANDBY', label: '停止负载（灯不变）' },
  ] },
];

export default function OperationsDeviceSupport({
  deviceId,
  mode,
  canManage,
  refreshKey,
}: {
  deviceId: string;
  mode: 'diagnostics' | 'usage';
  canManage: boolean;
  refreshKey: number;
}) {
  return mode === 'diagnostics'
    ? <DeviceDiagnostics key={deviceId} deviceId={deviceId} canManage={canManage} refreshKey={refreshKey} />
    : <DeviceUsage key={deviceId} deviceId={deviceId} refreshKey={refreshKey} />;
}

function DeviceDiagnostics({ deviceId, canManage, refreshKey }: { deviceId: string; canManage: boolean; refreshKey: number }) {
  const { message, modal } = App.useApp();
  const [data, setData] = useState<OperationsDeviceDiagnostics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [confirmId, setConfirmId] = useState('');
  const [reason, setReason] = useState('');
  const [timerMinutes, setTimerMinutes] = useState<number | null>(30);
  const [sending, setSending] = useState(false);
  const [sendingIntent, setSendingIntent] = useState<OperationsDeviceCommandIntent | null>(null);
  const [pending, setPending] = useState<{ id: string; intent: OperationsDeviceCommandIntent; published: boolean } | null>(null);
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [serverPending, setServerPending] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectResult, setDisconnectResult] = useState<{ requestId: string; requested: boolean } | null>(null);
  const pendingRecord = pending && data?.recentCommands.find((item) => item.id === pending.id);
  const awaitingDeviceResult = Boolean(pending && !['APPLIED', 'REJECTED', 'FAILED'].includes(pendingRecord?.status ?? 'QUEUED'));
  const pollIntervalMs = awaitingDeviceResult ? 2_000 : 15_000;

  useEffect(() => {
    let active = true;
    async function load(first: boolean) {
      if (first) setLoading(true);
      try {
        const value = await getOperationsDeviceDiagnostics(deviceId);
        if (active) { setData(value); setError(null); }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (active) setLoading(false);
      }
    }
    void load(true);
    const timer = window.setInterval(() => { if (!document.hidden) void load(false); }, pollIntervalMs);
    return () => { active = false; window.clearInterval(timer); };
  }, [deviceId, refreshKey, refresh, pollIntervalMs]);

  async function submit(intent: OperationsDeviceCommandIntent, confirmedOnsite = false) {
    if (loading || error || sending || disconnecting || outcomeUnknown || awaitingDeviceResult || serverPending || !canManage || !data?.connection.canSendCommand || data.connection.protocol !== 'MQTT'
      || data.connection.status !== 'ONLINE' || !data.connection.commandCapabilities[intent]
      || (intent === 'SET_TIMER' && (timerMinutes === null || timerMinutes < 1 || timerMinutes > 120))) return;
    setSending(true);
    setSendingIntent(intent);
    try {
      const result = await sendOperationsDeviceCommand(deviceId, {
        intent,
        ...(intent === 'SET_TIMER' ? { slots: { durationMinutes: timerMinutes! } } : {}),
        ...(confirmedOnsite ? { operatorConfirmedOnsite: true as const } : {}),
      });
      setPending({ id: result.command.id, intent, published: result.published });
      setOutcomeUnknown(!result.published);
      setServerPending(false);
      if (result.published) message.info('命令已发布，等待设备执行回报');
      else message.warning('发布状态未确认，请等待设备回报并核对命令记录，勿重复下发');
      setRefresh((value) => value + 1);
    } catch (cause) {
      const knownPending = cause instanceof OperationsApiError && cause.code === 'DEVICE_COMMAND_PENDING';
      const knownRejection = cause instanceof OperationsApiError && cause.status >= 400 && cause.status < 500;
      if (knownPending) setServerPending(true);
      else if (!knownRejection) setOutcomeUnknown(true);
      setRefresh((value) => value + 1);
      if (knownPending) message.warning('设备已有待回报命令，本次未下发新命令');
      else if (knownRejection) message.warning(`命令未下发：${cause.message}`);
      else message.error(`请求结果未确认：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setSending(false);
      setSendingIntent(null);
    }
  }

  function confirmSubmit(intent: OperationsDeviceCommandIntent) {
    if (loading || error || sending || disconnecting || outcomeUnknown || awaitingDeviceResult || serverPending || !data?.connection.canSendCommand || !data.connection.commandCapabilities[intent]) return;
    if (commandGroups.some((group) => group.actions.some((action) => action.value === intent && action.confirm))) {
      modal.confirm({
        title: `确认${commandLabel(intent)}`,
        content: `设备 ${deviceId} 将立即执行发热动作，请确认现场安全。`,
        okText: '确认执行',
        cancelText: '取消',
        onOk: () => submit(intent, true),
      });
      return;
    }
    void submit(intent);
  }

  async function refreshServerPending() {
    setLoading(true);
    try {
      const value = await getOperationsDeviceDiagnostics(deviceId);
      setData(value);
      setError(null);
      const queued = value.recentCommands.some((item) => item.status === 'QUEUED' && item.slots.delivery === 'operations'
        && Date.now() - Date.parse(item.createdAt) < 60_000);
      if (!queued) setServerPending(false);
      else message.info('上一条远程命令仍在等待设备回报');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }

  async function submitDisconnect() {
    if (!canManage || !data || data.connection.protocol !== 'MQTT' || data.connection.status !== 'ONLINE' ||
      disconnecting || sending || outcomeUnknown || awaitingDeviceResult || serverPending || confirmId !== deviceId || reason.trim().length < 5) return;
    setDisconnecting(true);
    try {
      const result = await disconnectOperationsDevice(deviceId, { confirmDeviceId: confirmId, reason: reason.trim() });
      setDisconnectResult({ requestId: result.requestId, requested: result.requested });
      setRefresh((value) => value + 1);
      if (result.requested) message.info('已请求断开当前 MQTT 会话；设备可能自动重连');
      else message.warning('断开请求的送达状态不明确，请先核对连接状态');
    } catch (cause) {
      message.error(`断开请求失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setDisconnecting(false);
    }
  }

  function confirmDisconnect() {
    if (!data || data.connection.protocol !== 'MQTT' || data.connection.status !== 'ONLINE' ||
      disconnecting || sending || outcomeUnknown || awaitingDeviceResult || serverPending || confirmId !== deviceId || reason.trim().length < 5) return;
    modal.confirm({
      title: '断开当前 MQTT 会话？',
      content: <div className="ops-device-confirm"><p>设备：<code>{deviceId}</code></p><p>原因：{reason.trim()}</p><p>设备可能立即自动重连。本操作不会停用设备凭据，也不会删除数据。</p></div>,
      okText: '确认断开',
      cancelText: '取消',
      onOk: submitDisconnect,
    });
  }

  if (loading && !data) return <Skeleton active paragraph={{ rows: 8 }} />;
  return <div className="ops-device-support">
    <div className="ops-device-support-head">
      <strong>云端设备联调</strong>
      <Button icon={<ReloadOutlined />} aria-label="刷新设备诊断" size="small" loading={loading} onClick={() => setRefresh((value) => value + 1)} />
    </div>
    {error ? <Alert type="error" showIcon message="设备诊断暂不可用" description={error} /> : null}
    {data ? <>
      <div className="ops-device-connection">
        <Tag color={data.connection.status === 'ONLINE' ? 'green' : data.connection.status === 'FAULT' ? 'red' : 'default'}>{statusLabel(data.connection.status)}</Tag>
        <span>{data.connection.protocol} 通道</span>
        <span>最近 20 条设备事件</span>
      </div>
      {data.connection.status !== 'ONLINE' ? <Alert type="warning" showIcon message="当前没有可确认的在线连接，远程命令不可下发" /> : null}
      {canManage ? <div className="ops-device-block">
        <h3>远程联调操作</h3>
        <Alert type="warning" showIcon message="远程操作会直接控制样机，请先确认现场安全；执行结果以设备回报为准。" />
        {!Object.values(data.connection.commandCapabilities).some(Boolean) ? <Alert type="info" showIcon message="当前设备尚未开放远程控制"
          description="设备固件未声明远程控制能力，可继续查看状态与历史回报。" /> : null}
        {data.connection.status === 'ONLINE' && Object.values(data.connection.commandCapabilities).some(Boolean) && !data.connection.canSendCommand
          ? <Alert type="warning" showIcon message="云端命令通道暂不可用，请检查 MQTT 连接状态" /> : null}
        <div className="ops-device-quick-actions" aria-label="远程快捷联调">
          {commandGroups.map((group) => <div className="ops-device-quick-group" key={group.title}>
            <div className="ops-device-quick-group-title">{group.icon}<strong>{group.title}</strong>
              <span className="ops-device-quick-group-state">{group.stateField && group.stateFormat
                ? (reportedValue(data, group.stateField, group.stateFormat) ?? '近期未上报') : null}</span></div>
            <div className="ops-device-quick-buttons">
              {group.title === '定时' ? <InputNumber aria-label="定时分钟数" min={1} max={120} step={5} addonAfter="分钟"
                value={timerMinutes} onChange={setTimerMinutes} disabled={!data.connection.commandCapabilities.SET_TIMER || sending} /> : null}
              {group.actions.map((action) => <Tooltip key={action.value} title={!data.connection.commandCapabilities[action.value]
                ? (action.unavailableHint ?? '当前固件未开放') : undefined}>
                <span className="ops-device-action-wrap"><Button
                  loading={sending && sendingIntent === action.value}
                  disabled={loading || Boolean(error) || sending || disconnecting || outcomeUnknown || awaitingDeviceResult || serverPending || !data.connection.canSendCommand || data.connection.protocol !== 'MQTT'
                    || data.connection.status !== 'ONLINE' || !data.connection.commandCapabilities[action.value]
                    || (action.value === 'SET_TIMER' && (timerMinutes === null || timerMinutes < 1 || timerMinutes > 120))}
                  onClick={() => confirmSubmit(action.value)}>{action.label}</Button></span>
              </Tooltip>)}
            </div>
            {group.actions.some((action) => !data.connection.commandCapabilities[action.value] && action.unavailableHint)
              ? <span className="ops-device-quick-hint">{group.actions.find((action) => !data.connection.commandCapabilities[action.value] && action.unavailableHint)?.unavailableHint}</span> : null}
          </div>)}
        </div>
        <details className="ops-device-connect-tools"><summary>连接排障</summary>
          <p>断开当前 MQTT 会话后，设备可能自动重连。</p>
          <div className="ops-device-command-form">
            <label>设备编号确认<Input aria-label="输入设备编号以确认断开连接" value={confirmId} placeholder={deviceId} autoComplete="off" onChange={(event) => setConfirmId(event.target.value)} disabled={disconnecting} /></label>
            <label>操作原因<Input.TextArea aria-label="断开连接原因" value={reason} rows={2} maxLength={200} placeholder="填写售后工单或排障原因（至少 5 字）" onChange={(event) => setReason(event.target.value)} disabled={disconnecting} /></label>
          </div>
          <Button icon={<DisconnectOutlined />} loading={disconnecting}
            disabled={loading || Boolean(error) || sending || disconnecting || outcomeUnknown || awaitingDeviceResult || serverPending || data.connection.protocol !== 'MQTT' || data.connection.status !== 'ONLINE' || confirmId !== deviceId || reason.trim().length < 5}
            onClick={confirmDisconnect}>断开当前连接</Button>
        </details>
      </div> : null}
      {pending ? <Alert type={pendingRecord?.status === 'APPLIED' ? 'success' : !pending.published || ['REJECTED', 'FAILED', 'NEEDS_CONFIRMATION'].includes(pendingRecord?.status ?? '') ? 'warning' : 'info'} showIcon message={commandResult(data, pending)}
        description={`命令编号：${pending.id}`}
        action={awaitingDeviceResult && !outcomeUnknown ? <Button size="small" icon={<ReloadOutlined />} onClick={() => setRefresh((value) => value + 1)}>刷新回报</Button> : null} /> : null}
      {awaitingDeviceResult && !outcomeUnknown ? <Alert type="warning" showIcon message="上一条命令尚未收到最终回报，已暂停新的控制命令"
        action={<Button size="small" onClick={() => modal.confirm({
          title: '确认现场状态和命令记录',
          content: '仅在已与现场核对设备实际状态，并确认命令记录没有新的执行回报后继续。不要仅凭命令已发布判断执行成功。',
          okText: '已核对，继续联调',
          cancelText: '取消',
          onOk: () => setPending(null),
        })}>已核对</Button>} /> : null}
      {serverPending ? <Alert type="warning" showIcon message="设备已有待回报的远程联调命令，本次未下发新命令"
        action={<Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void refreshServerPending()}>刷新回报</Button>} /> : null}
      {disconnectResult ? <Alert type={disconnectResult.requested ? 'info' : 'warning'} showIcon
        message={disconnectResult.requested ? '断开请求已发布，实际连接状态请以下方上报为准' : '断开请求送达状态未确认，请先核对连接状态'}
        description={`请求编号：${disconnectResult.requestId}。设备可能立即自动重连；本操作不禁用设备。`} /> : null}
      {outcomeUnknown ? <Alert type="warning" showIcon message="上次请求结果未确认，暂不能重复下发"
        description="请先与现场核对设备状态，并检查下方命令记录。"
        action={<Button size="small" onClick={() => modal.confirm({
          title: '确认已核对',
          content: '请确认已与现场核对设备状态并检查命令记录，然后才能继续操作。',
          okText: '已核对',
          cancelText: '取消',
          onOk: () => { setOutcomeUnknown(false); setPending(null); },
        })}>已核对</Button>} /> : null}
      <div className="ops-device-block"><h3>设备状态</h3>
        <dl className="ops-device-facts">
          <ReportedFact label="设备故障" data={data} field="faultCode" format={formatFault} verifiedOnly missingText="故障回报未核验" />
          <ReportedFact label="照明状态" data={data} field="light" format={formatSwitch} />
          <ReportedFact label="换气状态" data={data} field="ventilation" format={formatSwitch} />
          <ReportedFact label="吹风状态" data={data} field="fan" format={formatSwitch} />
          <ReportedFact label="摆叶状态" data={data} field="swing" format={formatSwitch} />
          <ReportedFact label="取暖状态" data={data} field="heater" format={formatHeater} />
          <ReportedFact label="除湿状态" data={data} field="dry" format={formatSwitch} />
          <ReportedFact label="定时剩余" data={data} field="remainingMinutes" format={formatMinutes} />
          <ReportedFact label="网络控制" data={data} field="networkControlEnabled" format={formatNetworkControl} />
          <ReportedFact label="环境温度" data={data} field="ambientTemperature" format={(value) => formatMeasurement(value, '°C')} />
          <ReportedFact label="目标温度" data={data} field="targetTemperature" format={(value) => formatMeasurement(value, '°C')} verifiedOnly missingText="目标温度未核验" />
          <ReportedFact label="环境湿度" data={data} field="humidity" format={(value) => formatMeasurement(value, '%')} verifiedOnly missingText="湿度传感器未核验" />
          <ReportedFact label="人感信号" data={data} field="hasOccupancy" format={formatOccupancy} verifiedOnly missingText="人感传感器未核验" />
        </dl>
      </div>
      <div className="ops-device-block">
        <VoiceTimeline deviceId={deviceId} refreshKey={refreshKey + refresh} />
      </div>
      <div className="ops-device-block">
        <h3>最近命令回报</h3>
        {data.recentCommands.length ? <ul className="ops-device-timeline">{data.recentCommands.slice(0, 6).map((item) =>
          <li key={item.id}><span>{commandLabel(item.intent)}</span><Tag color={commandColor(item.status)}>{item.status}</Tag><time>{formatDate(item.completedAt || item.createdAt)}</time></li>)}</ul> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无命令回报" />}
      </div>
      <div className="ops-device-block">
        <h3>最近上报事件</h3>
        {data.recentEvents.length ? <ul className="ops-device-timeline">{data.recentEvents.slice(0, 6).map((item) =>
          <li key={item.id}><span>{item.type}</span><time>{formatDate(item.createdAt)}</time></li>)}</ul> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无上报事件" />}
      </div>
    </> : null}
  </div>;
}

export function VoiceTimeline({ deviceId, refreshKey }: { deviceId: string; refreshKey: number }) {
  const [data, setData] = useState<OperationsDeviceVoiceTimeline | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hours, setHours] = useState<24 | 168>(24);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true);
    async function load() {
      try {
        const value = await getOperationsDeviceVoiceTimeline(
          deviceId, new Date(Date.now() - hours * 60 * 60_000).toISOString(), hours === 24 ? 50 : 100,
        );
        if (active) { setData(value); setError(null); }
      } catch (cause) {
        if (active) { setData(null); setError(cause instanceof Error ? cause.message : String(cause)); }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [deviceId, refreshKey, hours]);

  const entries = data ? [
    ...data.diagnostics.map((item) => ({
      id: `diagnostic-${item.id}`,
      at: item.createdAt,
      kind: 'DEVICE' as const,
      label: voiceStageLabel(item.stage),
      detail: [
        item.wakeSequence === undefined ? '' : `唤醒 #${item.wakeSequence}`,
        item.reason ?? '',
        item.errorCode === undefined ? '' : `错误码 ${item.errorCode}`,
        item.tlsError === undefined || item.tlsError === 0 ? '' : `TLS ${item.tlsError}`,
        item.volumePercent === undefined ? '' : `音量 ${item.volumePercent}%`,
        item.durationMs === undefined ? '' : `音频 ${item.durationMs} ms`,
        item.stage === 'UART_SUMMARY' ? `串口 ${item.uartBytes ?? 0} 字节 / 有效 ${item.validFrames ?? 0} 帧 / 唤醒 ${item.ciWakeFrames ?? 0} 帧` : '',
      ].filter(Boolean).join(' · '),
      failed: item.stage === 'HTTP_OPEN_FAILED' || item.stage === 'VOICE_FAILED'
        || item.stage === 'PLAYBACK_FAILED' || item.stage === 'CLOUD_PROCESSING_FAILED',
    })),
    ...data.serverTurns.map((item) => ({
      id: `turn-${item.id}`,
      at: item.createdAt,
      kind: 'CLOUD' as const,
      label: item.result === 'COMPLETED' ? '云端语音处理完成' : '云端语音处理失败',
      detail: [
        item.error ?? '',
        ...(['ASR', 'LLM', 'TTS'] as const).map((stage) => item.stageLatencies?.[stage] == null
          ? '' : `${stage} ${item.stageLatencies[stage]} ms`),
        item.queueLatencyMs == null ? '' : `排队 ${item.queueLatencyMs} ms`,
        item.latencyMs == null ? '' : `总处理 ${item.latencyMs} ms`,
        item.volumePercent == null ? '' : `播报音量 ${item.volumePercent}%`,
        item.playbackDurationMs == null ? '' : `播放 ${item.playbackDurationMs} ms`,
        item.audioDownloaded && item.playback === 'NOT_REPORTED' ? '已下载音频' : '',
        playbackLabel(item.playback, item.playbackError),
      ].filter(Boolean).join(' · '),
      failed: item.result === 'FAILED',
    })),
  ].sort((a, b) => b.at.localeCompare(a.at)) : [];
  const visibleEntries = expanded ? entries : entries.slice(0, 20);

  return <>
    <div className="ops-device-support-head"><strong>语音链路</strong>
      <Segmented size="small" value={hours} onChange={(value) => { setHours(value as 24 | 168); setExpanded(false); }}
        options={[{ label: '24 小时', value: 24 }, { label: '7 天', value: 168 }]} />
    </div>
    {loading ? <Skeleton active paragraph={{ rows: 3 }} /> : null}
    {error ? <Alert type="warning" showIcon message="语音链路记录暂不可用" description={error} /> : null}
    {!loading && !error && !entries.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无设备语音阶段记录" /> : null}
    {entries.length ? <ul className="ops-device-timeline">{visibleEntries.map((item) =>
      <li key={item.id}><Tag color={item.failed ? 'red' : item.kind === 'CLOUD' ? 'blue' : 'default'}>{item.kind === 'CLOUD' ? '云端' : '设备'}</Tag>
        <span>{item.label}{item.detail ? ` · ${item.detail}` : ''}</span><time>{formatDate(item.at)}</time></li>)}
    </ul> : null}
    {entries.length > 20 ? <Button type="link" onClick={() => setExpanded((value) => !value)}>
      {expanded ? '收起记录' : `展开全部 ${entries.length} 条`}
    </Button> : null}
  </>;
}

function voiceStageLabel(stage: string): string {
  const labels: Record<string, string> = {
    UART_SUMMARY: '串口接收统计', CI_WAKE_RX: '收到 CI 唤醒帧', CI_WAKE_QUEUED: '唤醒已排队',
    CI_WAKE_STARTED: '唤醒会话已启动', CI_WAKE_SKIPPED: '唤醒未启动', CAPTURE_START: '开始采音',
    SPEECH_DETECTED: '检测到说话', HTTP_OPEN_FAILED: '云端连接失败', UPLOAD_COMPLETE: '音频上传完成',
    REPLY_RECEIVED: '云端回复已到达', REPLY_AUDIO_DOWNLOADED: '设备已下载回复音频',
    PLAYBACK_STARTED: '开始播报', PLAYBACK_COMPLETED: '播报完成', PLAYBACK_FAILED: '播报失败',
    VOICE_FAILED: '语音链路失败', IDLE_TIMEOUT: '会话等待超时',
    CLOUD_UPLOAD_RECEIVED: '云端收到音频', CLOUD_RESPONSE_READY: '云端回复已生成',
    CLOUD_PROCESSING_FAILED: '云端处理失败',
  };
  return labels[stage] ?? stage;
}

function playbackLabel(status: OperationsDeviceVoiceTimeline['serverTurns'][number]['playback'], error?: string | null): string {
  if (status === 'COMPLETED') return '设备回报播报完成';
  if (status === 'FAILED') return `设备回报播报失败${error ? `：${error}` : ''}`;
  if (status === 'STARTED') return '设备回报开始播报，完成未确认';
  return '设备播放未回报';
}

function DeviceUsage({ deviceId, refreshKey }: { deviceId: string; refreshKey: number }) {
  const [days, setDays] = useState(7);
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<OperationsDeviceUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setLoading(true);
    const { from, to } = utcDateRange(days);
    void getOperationsDeviceUsage(deviceId, from, to)
      .then((value) => { if (active) { setData(value); setError(null); } })
      .catch((cause: unknown) => { if (active) { setData(null); setError(cause instanceof Error ? cause.message : String(cause)); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [deviceId, days, refreshKey, refresh]);

  return <div className="ops-device-support">
    <div className="ops-device-support-head"><strong>单设备 AI 费用</strong>
      <Button size="small" icon={<ReloadOutlined />} aria-label="刷新设备费用" loading={loading} onClick={() => setRefresh((value) => value + 1)} />
    </div>
    <Segmented aria-label="费用统计范围" value={days} onChange={setDays} options={[{ label: '近 7 天', value: 7 }, { label: '近 30 天', value: 30 }]} />
    {loading ? <Skeleton active paragraph={{ rows: 4 }} /> : null}
    {error ? <Alert type="error" showIcon message="费用统计暂不可用" description={error} /> : null}
    {data && !loading ? <>
      <div className="ops-device-usage-total"><span>已记录费用估算</span><strong>{data.turns ? `¥${data.totalEstimatedCostCny.toFixed(4)}` : '无记录'}</strong><small>{data.turns} 轮语音 · {data.from} 至 {data.to}（UTC 日期）</small></div>
      <div className="ops-device-usage-stages">{(['ASR', 'LLM', 'TTS'] as const).map((stage) => {
        const row = data.byStage.find((item) => item.stage === stage);
        return <div key={stage}><span>{stage}</span><strong>{row && data.turns ? `¥${row.estimatedCostCny.toFixed(4)}` : '无记录'}</strong><small>{row ? `已记录 ${row.requests} 次调用` : '调用次数未知'}</small></div>;
      })}</div>
      {data.unattributedEstimatedCostCny > 0 ? <p className="ops-device-usage-note">其中 ¥{data.unattributedEstimatedCostCny.toFixed(4)} 为旧记录未分项估算，已计入总额，未重复相加。</p> : null}
      {data.unpricedTurns > 0 ? <Alert type="warning" showIcon message={`${data.unpricedTurns} 轮缺少费用记录，合计不含其未知费用`} /> : null}
      <Alert type="info" showIcon message="仅统计已记录数据；历史记录可能缺少分项或调用次数，零不代表未调用或免费。费用为平台估算，结算以服务商账单为准。" />
    </> : null}
  </div>;
}

function ReportedFact({ label, data, field, format, verifiedOnly = false, missingText = '近期未上报' }: {
  label: string;
  data: OperationsDeviceDiagnostics;
  field: string;
  format: (value: unknown) => string | null;
  verifiedOnly?: boolean;
  missingText?: string;
}) {
  const reported = latestReportedFact(data, field, format, verifiedOnly);
  return <div><dt>{label}</dt><dd>{reported
    ? <>{reported.text}<small>{formatDate(reported.createdAt)}</small></> : missingText}</dd></div>;
}

function reportedValue(data: OperationsDeviceDiagnostics, field: string, format: (value: unknown) => string | null) {
  return latestReportedFact(data, field, format)?.text ?? null;
}

function latestReportedFact(data: OperationsDeviceDiagnostics, field: string, format: (value: unknown) => string | null, verifiedOnly = false) {
  for (const event of data.recentEvents) {
    if (!['STATE_REPORT', 'OCCUPANCY', 'RADAR', 'FAULT', 'PROTOCOL_TRACE'].includes(event.type)) continue;
    if (event.type === 'PROTOCOL_TRACE' && (event.payload.direction !== 'RX' || event.payload.valid !== true)) continue;
    if (verifiedOnly && event.type === 'STATE_REPORT' && event.payload.verified !== true) continue;
    const state = event.payload.state;
    const nestedState = state && typeof state === 'object' && !Array.isArray(state)
      ? state as Record<string, unknown> : null;
    const reported = Object.hasOwn(event.payload, field) ? event.payload : nestedState;
    if (!reported || !Object.hasOwn(reported, field)) continue;
    const text = format(reported[field]);
    if (text !== null) return { text, createdAt: event.createdAt };
  }
  return null;
}

function formatFault(value: unknown): string | null {
  if (value === null) return '已上报无故障';
  return typeof value === 'string' && value ? value : null;
}

function formatSwitch(value: unknown): string | null {
  return value === 'on' || value === true ? '开启' : value === 'off' || value === false ? '关闭' : null;
}

function formatHeater(value: unknown): string | null {
  return value === 'off' ? '关闭' : value === 'weak' ? '弱暖' : value === 'strong' ? '强暖' : null;
}

function formatMinutes(value: unknown): string | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? `${value} 分钟` : null;
}

function formatMeasurement(value: unknown, suffix: string): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}${suffix}` : null;
}

function formatOccupancy(value: unknown): string | null {
  return typeof value === 'boolean' ? value ? '检测到有人' : '未检测到有人' : null;
}

function formatNetworkControl(value: unknown): string | null {
  return typeof value === 'boolean' ? value ? '允许' : '未允许' : null;
}

function utcDateRange(days: number) {
  const to = new Date();
  const from = new Date(to);
  from.setUTCDate(from.getUTCDate() - days + 1);
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

function commandLabel(intent: string): string {
  return commandGroups.flatMap((group) => group.actions).find((action) => action.value === intent)?.label ?? intent;
}

function commandResult(data: OperationsDeviceDiagnostics, pending: { id: string; intent: OperationsDeviceCommandIntent; published: boolean }): string {
  const label = commandLabel(pending.intent);
  const record = data.recentCommands.find((item) => item.id === pending.id);
  if (!record || record.status === 'QUEUED') return pending.published
    ? `${label}已提交，等待设备执行回报。发布到消息通道不代表设备已执行。`
    : `${label}发送状态未确认，请核对设备回报和命令记录，勿重复下发。`;
  if (record.status === 'APPLIED') return `${label}：设备已回报命令执行成功。`;
  return `${label}：设备命令结果 ${record.status}。请结合最近上报事件排查。`;
}

function commandColor(status: string) {
  return status === 'APPLIED' ? 'green' : status === 'QUEUED' ? 'blue' : 'red';
}

function statusLabel(status: string) {
  return status === 'ONLINE' ? '在线' : status === 'OFFLINE' ? '离线' : status === 'FAULT' ? '故障' : '待确认';
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

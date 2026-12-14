import { ReloadOutlined, StopOutlined, ThunderboltOutlined, UsbOutlined } from '@ant-design/icons';
import { Alert, App, Button, Checkbox, Input, Select, Tag } from 'antd';
import { useEffect, useState } from 'react';

type FlashAction = 'CLOUD_BUILD_FLASH' | 'PROVISION_BUILD_FLASH' | 'CLOUD_DIAGNOSTIC_BUILD_FLASH';
const flashLabels: Record<FlashAction, string> = {
  CLOUD_BUILD_FLASH: '云试点固件（只读）',
  PROVISION_BUILD_FLASH: '云端配网固件（只读）',
  CLOUD_DIAGNOSTIC_BUILD_FLASH: '云端联调固件（可控制受限负载）',
};
type LocalPort = { path: string; manufacturer: string | null; serialNumber: string | null };
type FlashConfig = {
  deviceId: string | null;
  model: string | null;
  privateHeaderPresent: boolean;
  boardId: 'lichuang-c3-audio';
  gateway: string;
  mqtt: string;
  controlStage: number;
  profiles: FlashAction[];
  profileControlStages?: Partial<Record<FlashAction, number>>;
};
type FlashJob = {
  id: string;
  action: FlashAction;
  boardId: string;
  port: string | null;
  status: 'RUNNING' | 'STOPPING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  startedAt: string;
  logs: Array<{ at: string; stream: string; text: string }>;
};

const agentUrl = 'http://127.0.0.1:3066';

async function localRequest<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${agentUrl}${path}`, {
      ...init,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init?.headers },
    });
  } catch {
    throw new Error('本机烧录助手不可访问。请确认助手已在插板电脑运行，并允许浏览器访问本地网络。');
  }
  const body = await response.json() as T & { message?: string };
  if (!response.ok) throw new Error(body.message || `本机烧录助手 HTTP ${response.status}`);
  return body;
}

export default function OperationsFirmwareFlash({ deviceId }: { deviceId: string }) {
  const { message, modal } = App.useApp();
  const [token, setToken] = useState('');
  const [paired, setPaired] = useState(false);
  const [config, setConfig] = useState<FlashConfig | null>(null);
  const [ports, setPorts] = useState<LocalPort[]>([]);
  const [port, setPort] = useState<string>();
  const [action, setAction] = useState<FlashAction>();
  const [job, setJob] = useState<FlashJob | null>(null);
  const [working, setWorking] = useState(false);
  const [confirmedId, setConfirmedId] = useState('');
  const [onsite, setOnsite] = useState(false);

  useEffect(() => {
    if (!paired || (job?.status !== 'RUNNING' && job?.status !== 'STOPPING')) return;
    const timer = window.setInterval(() => {
      void localRequest<FlashJob | null>(token, '/api/jobs/current')
        .then(setJob)
        .catch(() => setPaired(false));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [paired, token, job?.id, job?.status]);

  async function pair() {
    if (!/^[0-9a-f]{64}$/.test(token.trim())) {
      message.warning('请输入助手终端显示的 64 位配对令牌');
      return;
    }
    setWorking(true);
    try {
      const key = token.trim();
      const [nextConfig, nextJob] = await Promise.all([
        localRequest<FlashConfig>(key, '/api/flash/config'),
        localRequest<FlashJob | null>(key, '/api/jobs/current'),
      ]);
      setConfig(nextConfig);
      setJob(nextJob);
      setToken(key);
      setPaired(true);
      message.success('本机烧录助手已配对');
    } catch (error) {
      setPaired(false);
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  }

  async function detectPorts() {
    setWorking(true);
    try {
      const next = await localRequest<LocalPort[]>(token, '/api/ports');
      setPorts(next);
      setPort((current) => next.some((item) => item.path === current) ? current : undefined);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  }

  async function flash() {
    if (!config || !action || !config.profiles.includes(action) || !port || confirmedId !== deviceId || !onsite) return;
    setWorking(true);
    try {
      const next = await localRequest<FlashJob>(token, '/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          action, boardId: config.boardId, port,
          confirmDeviceId: confirmedId, confirmPort: port, operatorConfirmedOnsite: true,
        }),
      });
      setJob(next);
      setConfirmedId('');
      setOnsite(false);
      message.info('本机烧录任务已启动');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  }

  function confirmFlash() {
    if (!config || !action || !config.profiles.includes(action) || !port || confirmedId !== deviceId || !onsite) return;
    modal.confirm({
      title: '确认写入当前电脑连接的开发板',
      content: <div className="ops-flash-confirm">
        <p>设备编号：<code>{config.deviceId}</code></p>
        <p>串口：<code>{port}</code></p>
        <p>固件：{flashLabels[action]}</p>
        <p>烧录会覆盖板上当前程序，执行后以本机任务日志和设备重新上线记录核对结果。</p>
      </div>,
      okText: '确认烧录',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: flash,
    });
  }

  async function stop() {
    if (!job || job.status !== 'RUNNING') return;
    setWorking(true);
    try {
      setJob(await localRequest<FlashJob>(token, `/api/jobs/${encodeURIComponent(job.id)}/stop`, {
        method: 'POST', body: '{}',
      }));
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  }

  const identityMatches = config?.deviceId === deviceId
    && config?.model === 'DX-AI-BATH-C3-LICHUANG-AUDIO';
  const canFlash = paired && identityMatches && Boolean(config?.privateHeaderPresent) && Boolean(port)
    && Boolean(action && config?.profiles.includes(action))
    && job?.status !== 'RUNNING' && job?.status !== 'STOPPING' && !working && confirmedId === deviceId && onsite;

  return <div className="ops-device-support ops-flash">
    <div className="ops-device-support-head"><strong>本机固件烧录</strong><Tag color={paired ? 'green' : 'default'}>{paired ? '已配对' : '未配对'}</Tag></div>
    <Alert type="info" showIcon message="烧录仅在插有开发板的当前电脑执行；云服务器不访问 COM 口。" />
    {!paired ? <div className="ops-device-block ops-flash-pair">
      <label>本机配对令牌<Input.Password aria-label="本机配对令牌" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="off" placeholder="输入本机助手终端显示的令牌" /></label>
      <Button type="primary" loading={working} disabled={!token.trim()} onClick={() => void pair()}>配对本机助手</Button>
    </div> : null}
    {paired && config ? <>
      {!identityMatches ? <Alert type="error" showIcon message="本机固件身份与所选云端设备不一致，已禁止烧录。" /> : null}
      {!config.privateHeaderPresent ? <Alert type="warning" showIcon message="本机缺少有效的单设备云固件配置。" /> : null}
      <dl className="ops-device-facts">
        <div><dt>固件设备编号</dt><dd><code>{config.deviceId || '未配置'}</code></dd></div>
        <div><dt>开发板</dt><dd>立创 ESP32-C3 音频板</dd></div>
        <div><dt>型号</dt><dd>{config.model || '未配置'}</dd></div>
        <div><dt>设备 API</dt><dd>{config.gateway}</dd></div>
        <div><dt>消息通道</dt><dd>{config.mqtt}</dd></div>
        <div><dt>STM32 控制阶段</dt><dd>{action ? (config.profileControlStages?.[action] ?? config.controlStage) : '选择固件后显示'}</dd></div>
      </dl>
      {action === 'CLOUD_DIAGNOSTIC_BUILD_FLASH' ? <Alert type="warning" showIcon message="联调固件可执行受限设备动作；烧录前确认样机负载安全。" /> : null}
      <div className="ops-device-block ops-flash-controls">
        <div className="ops-flash-fields">
          <label>固件类型<Select aria-label="固件类型" value={action} placeholder="选择要写入的固件" onChange={setAction} disabled={working || job?.status === 'RUNNING' || job?.status === 'STOPPING'} options={config.profiles.map((value) => ({ value, label: flashLabels[value] }))} /></label>
          <label>当前电脑串口<Select aria-label="当前电脑串口" value={port} placeholder="先检测串口" onChange={setPort} disabled={working || job?.status === 'RUNNING' || job?.status === 'STOPPING'} options={ports.map((item) => ({ value: item.path, label: `${item.path}${item.manufacturer ? ` · ${item.manufacturer}` : ''}` }))} /></label>
          <Button icon={<UsbOutlined />} loading={working} onClick={() => void detectPorts()}>检测串口</Button>
        </div>
        <label>输入设备编号确认<Input aria-label="输入设备编号确认烧录" value={confirmedId} onChange={(event) => setConfirmedId(event.target.value)} autoComplete="off" placeholder={deviceId} disabled={working || job?.status === 'RUNNING' || job?.status === 'STOPPING'} /></label>
        <Checkbox checked={onsite} onChange={(event) => setOnsite(event.target.checked)} disabled={working || job?.status === 'RUNNING' || job?.status === 'STOPPING'}>已在现场确认开发板、供电和负载安全</Checkbox>
        <div className="ops-flash-actions">
          <Button type="primary" danger icon={<ThunderboltOutlined />} disabled={!canFlash} onClick={confirmFlash}>构建并烧录</Button>
          <Button icon={<StopOutlined />} disabled={working || job?.status !== 'RUNNING'} onClick={() => void stop()}>停止任务</Button>
          <Button icon={<ReloadOutlined />} disabled={working} onClick={() => void pair()}>刷新状态</Button>
        </div>
      </div>
      <div className="ops-device-block">
        <h3>本机任务 {job ? <Tag color={job.status === 'SUCCEEDED' ? 'green' : job.status === 'FAILED' ? 'red' : 'blue'}>{job.status}</Tag> : null}</h3>
        <div className="ops-flash-log" role="log" aria-label="本机烧录日志">
          {job?.logs.length ? job.logs.map((entry, index) => <div key={`${entry.at}-${index}`}><time>{new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })}</time><span>{entry.text}</span></div>) : '尚无烧录任务'}
        </div>
      </div>
    </> : null}
  </div>;
}

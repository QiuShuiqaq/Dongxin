import type { AsrDataset, BatchTestKind, BatchTestRun, DeviceProfile, ModelProvider, TestSetSummary } from '@dongxin/shared';
import { DeleteOutlined, PlusOutlined, ReloadOutlined, UploadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Drawer, Empty, Input, InputNumber, Popconfirm, Segmented, Select, Space, Table, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { getOperationsAiTestSets, previewOperationsAi } from './api';
import type { OperationsAiPreview } from './api';
import {
  addOperationsAsrAudio, createOperationsAsrDataset, deleteOperationsAsrDataset,
  deleteOperationsBatchRun, exportOperationsBatchRun, getOperationsBatchRun,
  listOperationsAsrDatasets, listOperationsBatchRuns, loadOperationsBatchAudio,
  retryOperationsBatchRun, startOperationsBatchRun, stopOperationsBatchRun,
} from './operationsBatchApi';
import OperationsTestSetManager from './OperationsTestSetManager';

interface Props {
  providers: ModelProvider[];
  devices: DeviceProfile[];
  canManage: boolean;
}

const labels: Record<BatchTestKind, string> = {
  PIPELINE: '文本完整链路', LLM: '仅 LLM', ASR: 'ASR 音频识别', TTS: 'TTS 语音生成',
};
const active = (run: BatchTestRun) => run.status === 'QUEUED' || run.status === 'RUNNING';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export default function OperationsAiValidation({ providers, devices, canManage }: Props) {
  const { message, modal } = App.useApp();
  const [view, setView] = useState<'single' | 'batch'>('batch');
  const [singleMode, setSingleMode] = useState<'PIPELINE' | 'LLM'>('PIPELINE');
  const [batchKind, setBatchKind] = useState<BatchTestKind>('PIPELINE');
  const [singleProviderId, setSingleProviderId] = useState('');
  const [batchProviderId, setBatchProviderId] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<OperationsAiPreview | null>(null);
  const [testSets, setTestSets] = useState<TestSetSummary[]>([]);
  const [testSetId, setTestSetId] = useState('');
  const [datasets, setDatasets] = useState<AsrDataset[]>([]);
  const [datasetId, setDatasetId] = useState('');
  const [runName, setRunName] = useState('云端回归测试');
  const [maxCases, setMaxCases] = useState(10);
  const [maxCostCny, setMaxCostCny] = useState(1);
  const [runs, setRuns] = useState<BatchTestRun[]>([]);
  const [selectedRun, setSelectedRun] = useState<BatchTestRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [textManagerOpen, setTextManagerOpen] = useState(false);
  const [audioManagerOpen, setAudioManagerOpen] = useState(false);
  const [newDatasetName, setNewDatasetName] = useState('');
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [expectedText, setExpectedText] = useState('');
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  const llmProviders = providers.filter((item) => item.enabled && item.serviceType === 'LLM');
  const batchProviders = providers.filter((item) => item.enabled && item.serviceType === (batchKind === 'PIPELINE' ? 'LLM' : batchKind));
  const selectedDataset = datasets.find((item) => item.id === datasetId);
  const sourceCount = batchKind === 'ASR' ? selectedDataset?.items.length ?? 0
    : testSets.find((item) => item.id === testSetId)?.caseCount ?? 0;

  async function refreshSources() {
    try {
      const [sets, audio] = await Promise.all([getOperationsAiTestSets(), listOperationsAsrDatasets()]);
      setTestSets(sets);
      setDatasets(audio);
      setTestSetId((current) => sets.some((item) => item.id === current) ? current : '');
      setDatasetId((current) => audio.some((item) => item.id === current) ? current : '');
    } catch (error) { message.error(errorText(error)); }
  }

  async function refreshRuns() {
    try {
      const recent = await listOperationsBatchRuns();
      setRuns(recent);
      setSelectedRun((current) => current ? recent.find((item) => item.id === current.id) ?? current : null);
    } catch (error) { message.error(errorText(error)); }
  }

  useEffect(() => {
    if (!llmProviders.some((item) => item.id === singleProviderId)) setSingleProviderId(llmProviders[0]?.id ?? '');
  }, [providers]);
  useEffect(() => {
    if (!batchProviders.some((item) => item.id === batchProviderId)) setBatchProviderId(batchProviders[0]?.id ?? '');
  }, [providers, batchKind]);
  useEffect(() => { void Promise.all([refreshSources(), refreshRuns()]); }, []);
  useEffect(() => {
    if (!runs.some(active)) return;
    const timer = window.setInterval(() => { void refreshRuns(); }, 3000);
    return () => window.clearInterval(timer);
  }, [runs]);
  useEffect(() => () => { if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current); }, []);

  function confirmSingle() {
    if (!text.trim() || !singleProviderId || !canManage) return;
    modal.confirm({
      title: '运行单条验证？',
      content: '可能产生少量模型费用；仅预览结果，不下发设备命令或播放语音。',
      okText: '运行',
      onOk: async () => {
        setBusy(true);
        setPreview(null);
        try {
          setPreview(await previewOperationsAi({ text: text.trim(), providerId: singleProviderId,
            deviceId: deviceId || undefined, mode: singleMode }));
        } catch (error) { message.error(errorText(error)); }
        finally { setBusy(false); }
      },
    });
  }

  function confirmBatch() {
    if (!canManage || !batchProviderId || !sourceCount) return;
    const count = Math.min(sourceCount, maxCases);
    modal.confirm({
      title: `启动 ${count} 条${labels[batchKind]}测试？`,
      content: `费用阈值 ¥${maxCostCny.toFixed(2)} 是估算值，单次调用可能越过阈值。任务不会向设备下发控制或自动播放音频。`,
      okText: '启动',
      onOk: async () => {
        setBusy(true);
        try {
          const run = await startOperationsBatchRun({
            name: runName.trim() || '云端回归测试', mode: batchKind, providerId: batchProviderId,
            testSetId: batchKind === 'ASR' ? undefined : testSetId,
            asrDatasetId: batchKind === 'ASR' ? datasetId : undefined,
            deviceId: batchKind === 'LLM' || batchKind === 'PIPELINE' ? deviceId || undefined : undefined,
            maxCases, maxCostCny,
          });
          setRuns((current) => [run, ...current]);
          setSelectedRun(run);
          if (run.auditRecorded) message.success('批量任务已启动');
          else message.warning('任务已启动，但审计记录写入失败');
        } catch (error) { message.error(errorText(error)); }
        finally { setBusy(false); }
      },
    });
  }

  async function playAudio(value: string) {
    try {
      const next = await loadOperationsBatchAudio(value);
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = next;
      setAudioUrl(next);
    } catch (error) { message.error(errorText(error)); }
  }

  async function addAudio() {
    if (!datasetId || !audioFile || !expectedText.trim()) return;
    setBusy(true);
    try {
      const updated = await addOperationsAsrAudio(datasetId, audioFile, expectedText.trim());
      setDatasets((current) => current.map((item) => item.id === updated.id ? updated : item));
      setAudioFile(null);
      setExpectedText('');
      message.success('音频已加入测试集');
    } catch (error) { message.error(errorText(error)); }
    finally { setBusy(false); }
  }

  return <div className="ops-stack">
    <div className="ops-workbar">
      <Segmented aria-label="AI 验证类型" value={view} onChange={(value) => setView(value as 'single' | 'batch')}
        options={[{ label: '批量测试', value: 'batch' }, { label: '单条文本', value: 'single' }]} />
      <span style={{ color: '#66788a', fontSize: 12 }}>云端验证 · 不下发设备指令</span>
    </div>
    <section className="ops-panel ops-ai-validation">
      {view === 'single' ? <>
        <div className="ops-ai-fields">
          <label>范围<Select aria-label="AI 验证范围" value={singleMode} onChange={setSingleMode}
            options={[{ value: 'PIPELINE', label: '文本完整链路' }, { value: 'LLM', label: '仅 LLM' }]} /></label>
          <label>LLM 模型<Select aria-label="验证模型" value={singleProviderId || undefined} onChange={setSingleProviderId}
            placeholder="选择模型" options={llmProviders.map((item) => ({ value: item.id, label: `${item.name} · ${item.model}` }))} /></label>
          <label>设备上下文<Select aria-label="验证设备上下文" value={deviceId} onChange={setDeviceId}
            options={[{ value: '', label: '虚拟测试设备' }, ...devices.map((item) => ({ value: item.id, label: `${item.name} · ${item.id}` }))]} /></label>
        </div>
        <label className="ops-ai-text-label">输入语料<Input.TextArea aria-label="单条测试语料" value={text}
          onChange={(event) => setText(event.target.value)} maxLength={500} rows={3} /></label>
        <Button type="primary" disabled={!canManage || !singleProviderId || !text.trim()} loading={busy} onClick={confirmSingle}>运行验证</Button>
        {preview ? <div className="ops-ai-result">
          <Space wrap><Tag color="blue">{preview.aiResult.resultType}</Tag><Tag>{preview.aiResult.intent ?? '无控制意图'}</Tag>
            <Tag color={preview.safetyResult.decision === 'APPROVED' ? 'green' : 'orange'}>{preview.safetyResult.decision}</Tag></Space>
          {preview.mode === 'LLM' && preview.error ? <Alert type="error" title={preview.error} /> : null}
          {preview.mode === 'PIPELINE' && preview.stages.some((stage) => stage.status === 'FAILED')
            ? <Alert type="error" title={preview.stages.find((stage) => stage.status === 'FAILED')?.error || '处理失败'} /> : null}
          {!preview.auditRecorded ? <Alert type="warning" title="审计记录写入失败，结果不宜用于正式报告" /> : null}
          <p>{preview.mode === 'PIPELINE' ? preview.replyText || '没有回复文本' : preview.aiResult.speak || '没有回复文本'}</p>
          <small>耗时 {preview.mode === 'PIPELINE' ? preview.totalLatencyMs : preview.latencyMs} ms · 费用估算 ¥
            {(preview.mode === 'PIPELINE' ? preview.cost.totalCny : preview.usage.costCny ?? 0).toFixed(4)}</small>
          {preview.mode === 'PIPELINE' ? <details><summary>处理步骤</summary><Table rowKey="key" size="small" pagination={false}
            dataSource={preview.stages} columns={[{ title: '步骤', dataIndex: 'key' }, { title: '状态', dataIndex: 'status' },
              { title: '结果', dataIndex: 'result' }, { title: '耗时 ms', dataIndex: 'latencyMs' }]} /></details> : null}
        </div> : null}
      </> : <>
        <div className="ops-ai-fields">
          <label>测试类型<Select aria-label="批量测试类型" value={batchKind} onChange={setBatchKind}
            options={Object.entries(labels).map(([value, label]) => ({ value, label }))} /></label>
          <label>模型<Select aria-label="批量测试模型" value={batchProviderId || undefined} onChange={setBatchProviderId}
            placeholder="选择模型" options={batchProviders.map((item) => ({ value: item.id, label: `${item.name} · ${item.model}` }))} /></label>
          {batchKind === 'ASR' ? <label>音频测试集<Select aria-label="音频测试集" value={datasetId || undefined} onChange={setDatasetId}
            placeholder="选择音频测试集" options={datasets.map((item) => ({ value: item.id, label: `${item.name} · ${item.items.length} 条` }))} /></label>
            : <label>文本测试集<Select aria-label="批量测试集" value={testSetId || undefined} onChange={setTestSetId}
              placeholder="选择文本测试集" options={testSets.map((item) => ({ value: item.id, label: `${item.name} · ${item.caseCount} 条` }))} /></label>}
          <label>最多条数<InputNumber aria-label="批量测试条数" min={1} max={20} value={maxCases}
            onChange={(value) => setMaxCases(value ?? 10)} /></label>
          <label>估算费用阈值（元）<InputNumber aria-label="批量测试费用阈值" min={0.01} max={10} step={0.1}
            precision={2} value={maxCostCny} onChange={(value) => setMaxCostCny(value ?? 1)} /></label>
        </div>
        <label className="ops-ai-text-label">任务名称<Input aria-label="批量任务名称" value={runName}
          maxLength={100} onChange={(event) => setRunName(event.target.value)} /></label>
        <Space wrap>
          <Button type="primary" disabled={!canManage || !batchProviderId || !sourceCount} loading={busy} onClick={confirmBatch}>启动批量测试</Button>
          {canManage ? <Button onClick={() => batchKind === 'ASR' ? setAudioManagerOpen(true) : setTextManagerOpen(true)}>
            {batchKind === 'ASR' ? '管理音频集' : '管理文本集'}</Button> : null}
          <Button icon={<ReloadOutlined />} aria-label="刷新批量任务" onClick={() => void refreshRuns()}>刷新</Button>
        </Space>
      </>}
    </section>
    {view === 'batch' ? <section className="ops-panel"><h3>任务记录</h3>
      <Table rowKey="id" size="small" scroll={{ x: 1040 }} dataSource={runs} pagination={{ pageSize: 10 }}
        locale={{ emptyText: '暂无批量任务' }} columns={[
          { title: '任务', dataIndex: 'name', ellipsis: true },
          { title: '类型', dataIndex: 'kind', width: 120, render: (value: BatchTestKind) => labels[value] },
          { title: '状态', dataIndex: 'status', width: 100, render: (value: string) => <Tag>{value}</Tag> },
          { title: '通过/完成', width: 110, render: (_, row: BatchTestRun) => `${row.summary.passed}/${row.summary.completed}` },
          { title: '费用估算', width: 120, render: (_, row: BatchTestRun) => `¥${row.summary.totalCostCny.toFixed(4)}` },
          { title: '操作', width: 320, render: (_, row: BatchTestRun) => <Space size="small">
            <Button size="small" onClick={() => void getOperationsBatchRun(row.id).then(setSelectedRun).catch((error) => message.error(errorText(error)))}>明细</Button>
            <Button size="small" onClick={() => void exportOperationsBatchRun(row.id, 'csv').catch((error) => message.error(errorText(error)))}>CSV</Button>
            {canManage && !active(row) && row.summary.failed > 0 && row.maxCostCny && row.maxCostCny <= 10 && row.maxCases <= 20
              ? <Button size="small" onClick={() => void retryOperationsBatchRun(row.id).then((retry) => { setSelectedRun(retry); void refreshRuns(); }).catch((error) => message.error(errorText(error)))}>重试失败项</Button> : null}
            {canManage && active(row) ? <Button size="small" danger onClick={() => void stopOperationsBatchRun(row.id).then(() => refreshRuns()).catch((error) => message.error(errorText(error)))}>停止</Button> : null}
            {canManage && !active(row) ? <Popconfirm title="删除任务记录及关联 TTS 音频？" onConfirm={() => void deleteOperationsBatchRun(row.id).then(() => { if (selectedRun?.id === row.id) setSelectedRun(null); void refreshRuns(); }).catch((error) => message.error(errorText(error)))}>
              <Button size="small" danger icon={<DeleteOutlined />} aria-label={`删除任务 ${row.name}`} /></Popconfirm> : null}
          </Space> },
        ]} />
    </section> : null}
    {view === 'batch' && selectedRun ? <section className="ops-panel">
      <Space wrap><h3>{selectedRun.name} · 明细</h3><Button size="small" icon={<ReloadOutlined />}
        onClick={() => void getOperationsBatchRun(selectedRun.id).then(setSelectedRun).catch((error) => message.error(errorText(error)))}>刷新</Button>
        <Button size="small" onClick={() => void exportOperationsBatchRun(selectedRun.id, 'json').catch((error) => message.error(errorText(error)))}>JSON</Button>
        <Button size="small" onClick={() => void exportOperationsBatchRun(selectedRun.id, 'html').catch((error) => message.error(errorText(error)))}>报告</Button>
        <Button size="small" onClick={() => setSelectedRun(null)}>收起</Button></Space>
      {selectedRun.error ? <Alert type="warning" title={selectedRun.error} /> : null}
      <Space wrap><Tag>{selectedRun.summary.completed}/{selectedRun.summary.total} 已完成</Tag>
        <Tag>{(selectedRun.summary.passRate * 100).toFixed(1)}% 通过</Tag>
        <Tag>¥{selectedRun.summary.totalCostCny.toFixed(4)} / ¥{selectedRun.maxCostCny?.toFixed(2) ?? '未设置'}</Tag>
        {selectedRun.kind === 'ASR' && selectedRun.summary.averageCharacterErrorRate !== null
          ? <Tag>平均 CER {(selectedRun.summary.averageCharacterErrorRate * 100).toFixed(1)}%</Tag> : null}</Space>
      {selectedRun.items.length ? <Table rowKey="id" size="small" scroll={{ x: 1100 }} dataSource={selectedRun.items}
        pagination={{ pageSize: 20 }} columns={[
          { title: '#', dataIndex: 'sequence', width: 50 },
          { title: '输入/文件', dataIndex: 'inputText', width: 180, ellipsis: true },
          { title: '期望', width: 170, ellipsis: true, render: (_, item) => item.expectedText ?? item.expectedIntent ?? '-' },
          { title: '实际', width: 200, ellipsis: true, render: (_, item) => item.actualText ?? item.actualIntent ?? '-' },
          { title: '判定', dataIndex: 'passed', width: 80, render: (value: boolean) => <Tag color={value ? 'green' : 'red'}>{value ? '通过' : '未通过'}</Tag> },
          { title: '耗时', dataIndex: 'latencyMs', width: 90, render: (value: number) => `${value} ms` },
          { title: '费用', dataIndex: 'costCny', width: 90, render: (value: number) => `¥${value.toFixed(4)}` },
          { title: '说明', width: 200, ellipsis: true, render: (_, item) => item.failureReason || item.error || '-' },
          { title: '音频', width: 75, render: (_, item) => item.audioUrl ? <Button size="small" onClick={() => void playAudio(item.audioUrl!)}>试听</Button> : null },
        ]} /> : <Empty description="任务尚无结果" />}
      {audioUrl ? <audio key={audioUrl} src={audioUrl} controls autoPlay aria-label="批量测试音频试听" /> : null}
    </section> : null}
    {canManage ? <OperationsTestSetManager open={textManagerOpen} onClose={() => setTextManagerOpen(false)} onChanged={() => void refreshSources()} /> : null}
    <Drawer title="ASR 音频测试集" open={audioManagerOpen} size="min(560px, 100vw)" onClose={() => setAudioManagerOpen(false)}>
      <Space.Compact style={{ width: '100%' }}><Input aria-label="新音频测试集名称" value={newDatasetName}
        onChange={(event) => setNewDatasetName(event.target.value)} placeholder="测试集名称" maxLength={100} />
        <Button icon={<PlusOutlined />} disabled={!canManage || !newDatasetName.trim() || datasets.length >= 10}
          onClick={() => void createOperationsAsrDataset(newDatasetName.trim()).then((created) => {
            setDatasets((current) => [created, ...current]); setDatasetId(created.id); setNewDatasetName('');
          }).catch((error) => message.error(errorText(error)))}>新建</Button></Space.Compact>
      <Space wrap style={{ margin: '16px 0' }}><Select aria-label="选择音频测试集" style={{ minWidth: 240 }}
        value={datasetId || undefined} onChange={setDatasetId} placeholder="选择测试集"
        options={datasets.map((item) => ({ value: item.id, label: `${item.name} · ${item.items.length} 条` }))} />
        {selectedDataset && canManage ? <Popconfirm title="删除整个音频测试集及录音？" onConfirm={() => void deleteOperationsAsrDataset(datasetId).then(() => refreshSources()).catch((error) => message.error(errorText(error)))}>
          <Button danger icon={<DeleteOutlined />} aria-label="删除音频测试集" /></Popconfirm> : null}</Space>
      {selectedDataset ? <>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input aria-label="期望识别文本" value={expectedText} maxLength={500}
            onChange={(event) => setExpectedText(event.target.value)} placeholder="这段音频的期望识别文本" />
          <input aria-label="选择测试录音" type="file" accept=".wav,.mp3,.m4a,.webm,.ogg"
            onChange={(event) => setAudioFile(event.target.files?.[0] ?? null)} />
          <Button icon={<UploadOutlined />} disabled={!canManage || !audioFile || !expectedText.trim() || selectedDataset.items.length >= 50}
            loading={busy} onClick={() => void addAudio()}>上传音频</Button>
        </Space>
        <Table rowKey="id" size="small" style={{ marginTop: 16 }} dataSource={selectedDataset.items} pagination={{ pageSize: 10 }}
          columns={[{ title: '文件', dataIndex: 'fileName', ellipsis: true }, { title: '期望文本', dataIndex: 'expectedText', ellipsis: true },
            { title: '大小', dataIndex: 'byteLength', width: 90, render: (value: number) => `${(value / 1024).toFixed(0)} KB` },
            { title: '音频', width: 75, render: (_, item) => <Button size="small" onClick={() => void playAudio(item.audioUrl)}>试听</Button> }]} />
        {audioUrl ? <audio key={audioUrl} src={audioUrl} controls autoPlay aria-label="ASR 测试音频试听" /> : null}
      </> : <Empty description="选择或新建音频测试集" />}
    </Drawer>
  </div>;
}

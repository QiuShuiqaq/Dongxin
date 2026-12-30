import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  DeviceIntentSchema, ResultTypeSchema, SafetyDecisionSchema,
} from '@dongxin/shared';
import type { CreateTestCaseRequest, TestCase, TestSet, TestSetSummary } from '@dongxin/shared';
import {
  App, Button, Drawer, Empty, Input, InputNumber, Modal, Popconfirm, Select, Skeleton, Space, Table, Tag,
} from 'antd';
import { useEffect, useState } from 'react';
import {
  addOperationsTestCase, createOperationsTestSet, deleteOperationsTestCase, deleteOperationsTestSet,
  getOperationsTestSet, listOperationsTestSets, updateOperationsTestCase, updateOperationsTestSet,
} from './api';

type CaseDraft = {
  category: string;
  inputText: string;
  expectedIntent: TestCase['expectedIntent'];
  expectedResultType: TestCase['expectedResultType'];
  expectedSafetyDecision: TestCase['expectedSafetyDecision'];
  temperature: number | null;
  durationMinutes: number | null;
  requiredKeywords: string;
  forbiddenKeywords: string;
  allowDeviceAction: boolean | null;
  riskLevel: TestCase['riskLevel'];
  notes: string;
};

const emptyCase: CaseDraft = {
  category: '通用问答', inputText: '', expectedIntent: null, expectedResultType: null,
  expectedSafetyDecision: null, temperature: null, durationMinutes: null,
  requiredKeywords: '', forbiddenKeywords: '', allowDeviceAction: null, riskLevel: 'LOW', notes: '',
};
const withNone = (values: readonly string[]) => [
  { value: '', label: '不指定' }, ...values.map((value) => ({ value, label: value })),
];
const splitKeywords = (value: string) => value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
const draftFromCase = (item: TestCase): CaseDraft => ({
  category: item.category,
  inputText: item.inputText,
  expectedIntent: item.expectedIntent,
  expectedResultType: item.expectedResultType,
  expectedSafetyDecision: item.expectedSafetyDecision,
  temperature: item.expectedSlots.temperature ?? null,
  durationMinutes: item.expectedSlots.durationMinutes ?? null,
  requiredKeywords: item.requiredKeywords.join('，'),
  forbiddenKeywords: item.forbiddenKeywords.join('，'),
  allowDeviceAction: item.allowDeviceAction,
  riskLevel: item.riskLevel,
  notes: item.notes ?? '',
});

export default function OperationsTestSetManager({
  open, onClose, onChanged,
}: { open: boolean; onClose: () => void; onChanged: () => void }) {
  const { message } = App.useApp();
  const [sets, setSets] = useState<TestSetSummary[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<TestSet | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'createSet' | 'editSet' | 'createCase' | 'editCase' | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [editingCaseId, setEditingCaseId] = useState<string | null>(null);
  const [caseDraft, setCaseDraft] = useState<CaseDraft>(emptyCase);

  async function reload(preferredId?: string) {
    setLoading(true);
    try {
      const nextSets = await listOperationsTestSets();
      const nextId = preferredId && nextSets.some((item) => item.id === preferredId) ? preferredId
        : nextSets.some((item) => item.id === selectedId) ? selectedId : nextSets[0]?.id ?? '';
      setSets(nextSets);
      setSelectedId(nextId);
      setSelected(nextId ? await getOperationsTestSet(nextId) : null);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '测试集加载失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { if (open) void reload(); }, [open]);

  async function selectSet(id: string) {
    setSelectedId(id);
    setSelected(null);
    setLoading(true);
    try { setSelected(await getOperationsTestSet(id)); }
    catch (error) { message.error(error instanceof Error ? error.message : '测试集读取失败'); }
    finally { setLoading(false); }
  }

  function openSetDialog(edit: boolean) {
    setName(edit ? selected?.name ?? '' : '');
    setDescription(edit ? selected?.description ?? '' : '');
    setDialog(edit ? 'editSet' : 'createSet');
  }

  async function saveSet() {
    if (!name.trim() || (dialog === 'editSet' && (!selected || selected.isReadOnly))) return;
    setBusy(true);
    try {
      const result = dialog === 'editSet' && selected
        ? await updateOperationsTestSet(selected.id, { name: name.trim(), description: description.trim() })
        : await createOperationsTestSet({ name: name.trim(), description: description.trim(), kind: 'CUSTOM' });
      setDialog(null);
      await reload(result.id);
      onChanged();
      message.success(dialog === 'editSet' ? '测试集已更新' : '测试集已创建');
    } catch (error) { message.error(error instanceof Error ? error.message : '保存测试集失败'); }
    finally { setBusy(false); }
  }

  async function removeSet() {
    if (!selected || selected.isReadOnly) return;
    setBusy(true);
    try {
      await deleteOperationsTestSet(selected.id);
      setSelectedId('');
      setSelected(null);
      await reload('');
      onChanged();
      message.success('测试集已删除');
    } catch (error) { message.error(error instanceof Error ? error.message : '删除测试集失败'); }
    finally { setBusy(false); }
  }

  function openCaseDialog(item?: TestCase) {
    setEditingCaseId(item?.id ?? null);
    setCaseDraft(item ? draftFromCase(item) : { ...emptyCase });
    setDialog(item ? 'editCase' : 'createCase');
  }

  async function saveCase() {
    if (!selected || selected.isReadOnly || !caseDraft.category.trim() || !caseDraft.inputText.trim()) return;
    const payload: CreateTestCaseRequest = {
      category: caseDraft.category.trim(), inputText: caseDraft.inputText.trim(),
      expectedIntent: caseDraft.expectedIntent,
      expectedResultType: caseDraft.expectedResultType,
      expectedSafetyDecision: caseDraft.expectedSafetyDecision,
      expectedSlots: {
        ...(caseDraft.temperature === null ? {} : { temperature: caseDraft.temperature }),
        ...(caseDraft.durationMinutes === null ? {} : { durationMinutes: caseDraft.durationMinutes }),
      },
      requiredKeywords: splitKeywords(caseDraft.requiredKeywords),
      forbiddenKeywords: splitKeywords(caseDraft.forbiddenKeywords),
      allowDeviceAction: caseDraft.allowDeviceAction,
      riskLevel: caseDraft.riskLevel,
      notes: caseDraft.notes.trim(),
    };
    setBusy(true);
    try {
      await (editingCaseId
        ? updateOperationsTestCase(selected.id, editingCaseId, payload)
        : addOperationsTestCase(selected.id, payload));
      setDialog(null);
      await reload(selected.id);
      onChanged();
      message.success(editingCaseId ? '语料已更新' : '语料已添加');
    } catch (error) { message.error(error instanceof Error ? error.message : '保存语料失败'); }
    finally { setBusy(false); }
  }

  async function removeCase(caseId: string) {
    if (!selected || selected.isReadOnly) return;
    setBusy(true);
    try {
      await deleteOperationsTestCase(selected.id, caseId);
      await reload(selected.id);
      onChanged();
      message.success('语料已删除');
    } catch (error) { message.error(error instanceof Error ? error.message : '删除语料失败'); }
    finally { setBusy(false); }
  }

  return <>
    <Drawer title="管理测试集" open={open} onClose={() => { setDialog(null); onClose(); }} size="min(1120px, 100vw)"
      extra={<Space><Button icon={<ReloadOutlined />} loading={loading} onClick={() => void reload()}>刷新</Button><Button type="primary" icon={<PlusOutlined />} onClick={() => openSetDialog(false)}>新建测试集</Button></Space>}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 16 }}>
        <section aria-label="测试集列表" style={{ flex: '1 1 230px', maxWidth: 320, minWidth: 200, border: '1px solid #e4e8ed', borderRadius: 6, overflow: 'hidden' }}>
          {sets.map((item) => <Button key={item.id} type={selectedId === item.id ? 'primary' : 'text'} block
            onClick={() => void selectSet(item.id)} style={{ display: 'block', height: 'auto', minHeight: 52, padding: '8px 12px', textAlign: 'left', borderRadius: 0, whiteSpace: 'normal' }}>
            <strong>{item.name}</strong><br /><small>{item.caseCount} 条语料 · {item.isReadOnly ? '系统只读' : '可编辑'}</small>
          </Button>)}
          {!sets.length && !loading ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无测试集" /> : null}
        </section>
        <section aria-label="测试集详情" style={{ flex: '3 1 520px', minWidth: 0 }}>
          {loading && !selected ? <Skeleton active paragraph={{ rows: 6 }} /> : selected ? <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
              <div><strong>{selected.name}</strong><div style={{ color: '#6b7787', fontSize: 12 }}>{selected.description || '无描述'} · {selected.caseCount} 条</div></div>
              <Space wrap>
                {selected.isReadOnly ? <Tag>系统只读</Tag> : <>
                  <Button icon={<EditOutlined />} onClick={() => openSetDialog(true)}>编辑</Button>
                  <Popconfirm title="删除整个测试集及其中的语料？" description="历史批量运行记录不受影响。" okText="删除" okButtonProps={{ danger: true }} onConfirm={() => void removeSet()}><Button danger icon={<DeleteOutlined />} disabled={busy}>删除</Button></Popconfirm>
                  <Button type="primary" icon={<PlusOutlined />} onClick={() => openCaseDialog()}>添加语料</Button>
                </>}
              </Space>
            </div>
            <Table<TestCase> rowKey="id" size="small" scroll={{ x: 760 }} pagination={{ pageSize: 10 }} dataSource={selected.cases}
              locale={{ emptyText: '该测试集暂无语料' }} columns={[
                { title: '分类', dataIndex: 'category', width: 120 },
                { title: '输入语料', dataIndex: 'inputText', ellipsis: true },
                { title: '预期意图', dataIndex: 'expectedIntent', width: 120, render: (value: string | null) => value || '不限' },
                { title: '风险', dataIndex: 'riskLevel', width: 80, render: (value: string) => <Tag color={value === 'HIGH' ? 'red' : value === 'MEDIUM' ? 'orange' : undefined}>{value}</Tag> },
                { title: '操作', width: 130, render: (_, row) => selected.isReadOnly ? '只读' : <Space size={4}>
                  <Button type="text" size="small" aria-label={`编辑语料 ${row.id}`} icon={<EditOutlined />} onClick={() => openCaseDialog(row)} />
                  <Popconfirm title="删除这条语料？" okText="删除" okButtonProps={{ danger: true }} onConfirm={() => void removeCase(row.id)}><Button type="text" size="small" danger aria-label={`删除语料 ${row.id}`} icon={<DeleteOutlined />} disabled={busy} /></Popconfirm>
                </Space> },
              ]} />
          </> : <Empty description="请选择测试集" />}
        </section>
      </div>
    </Drawer>
    <Modal zIndex={1200} title={dialog === 'editSet' ? '编辑测试集' : '新建测试集'} open={dialog === 'createSet' || dialog === 'editSet'}
      onCancel={() => setDialog(null)} onOk={() => void saveSet()} okText="保存" okButtonProps={{ loading: busy, disabled: !name.trim() }} destroyOnHidden>
      <div style={{ display: 'grid', gap: 14 }}>
        <label>名称<Input aria-label="测试集名称" value={name} maxLength={100} onChange={(event) => setName(event.target.value)} /></label>
        <label>描述<Input.TextArea aria-label="测试集描述" value={description} maxLength={500} rows={3} onChange={(event) => setDescription(event.target.value)} /></label>
      </div>
    </Modal>
    <Modal zIndex={1200} title={dialog === 'editCase' ? '编辑语料' : '添加语料'} open={dialog === 'createCase' || dialog === 'editCase'}
      onCancel={() => setDialog(null)} onOk={() => void saveCase()} okText="保存" width={760}
      okButtonProps={{ loading: busy, disabled: !caseDraft.category.trim() || !caseDraft.inputText.trim() }} destroyOnHidden>
      <div style={{ display: 'grid', gap: 12, maxHeight: '65vh', overflowY: 'auto', paddingRight: 6 }}>
        <label>分类<Input aria-label="语料分类" value={caseDraft.category} onChange={(event) => setCaseDraft((current) => ({ ...current, category: event.target.value }))} /></label>
        <label>输入语料<Input.TextArea aria-label="输入语料" value={caseDraft.inputText} rows={3} onChange={(event) => setCaseDraft((current) => ({ ...current, inputText: event.target.value }))} /></label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
          <label>预期意图<Select aria-label="预期意图" value={caseDraft.expectedIntent ?? ''} options={withNone(DeviceIntentSchema.options)} showSearch onChange={(value) => setCaseDraft((current) => ({ ...current, expectedIntent: value ? value as TestCase['expectedIntent'] : null }))} style={{ width: '100%' }} /></label>
          <label>结果类型<Select aria-label="结果类型" value={caseDraft.expectedResultType ?? ''} options={withNone(ResultTypeSchema.options)} onChange={(value) => setCaseDraft((current) => ({ ...current, expectedResultType: value ? value as TestCase['expectedResultType'] : null }))} style={{ width: '100%' }} /></label>
          <label>安全判定<Select aria-label="安全判定" value={caseDraft.expectedSafetyDecision ?? ''} options={withNone(SafetyDecisionSchema.options)} onChange={(value) => setCaseDraft((current) => ({ ...current, expectedSafetyDecision: value ? value as TestCase['expectedSafetyDecision'] : null }))} style={{ width: '100%' }} /></label>
          <label>风险等级<Select aria-label="风险等级" value={caseDraft.riskLevel} options={[{ value: 'LOW', label: '低' }, { value: 'MEDIUM', label: '中' }, { value: 'HIGH', label: '高' }]} onChange={(value) => setCaseDraft((current) => ({ ...current, riskLevel: value }))} style={{ width: '100%' }} /></label>
          <label>预期温度<InputNumber aria-label="预期温度" value={caseDraft.temperature} onChange={(value) => setCaseDraft((current) => ({ ...current, temperature: value }))} style={{ width: '100%' }} /></label>
          <label>预期定时分钟<InputNumber aria-label="预期定时分钟" min={1} value={caseDraft.durationMinutes} onChange={(value) => setCaseDraft((current) => ({ ...current, durationMinutes: value }))} style={{ width: '100%' }} /></label>
          <label>预期设备动作<Select aria-label="预期设备动作" value={caseDraft.allowDeviceAction === null ? '' : String(caseDraft.allowDeviceAction)} options={[{ value: '', label: '不指定' }, { value: 'true', label: '允许' }, { value: 'false', label: '不允许' }]} onChange={(value) => setCaseDraft((current) => ({ ...current, allowDeviceAction: value === '' ? null : value === 'true' }))} style={{ width: '100%' }} /></label>
        </div>
        <label>必须包含的词<Input aria-label="必须包含的词" value={caseDraft.requiredKeywords} placeholder="多个词用逗号分隔" onChange={(event) => setCaseDraft((current) => ({ ...current, requiredKeywords: event.target.value }))} /></label>
        <label>不得包含的词<Input aria-label="不得包含的词" value={caseDraft.forbiddenKeywords} placeholder="多个词用逗号分隔" onChange={(event) => setCaseDraft((current) => ({ ...current, forbiddenKeywords: event.target.value }))} /></label>
        <label>备注<Input.TextArea aria-label="语料备注" value={caseDraft.notes} rows={2} onChange={(event) => setCaseDraft((current) => ({ ...current, notes: event.target.value }))} /></label>
      </div>
    </Modal>
  </>;
}

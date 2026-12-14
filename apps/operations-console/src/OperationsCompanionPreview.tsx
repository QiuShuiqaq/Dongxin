import { Alert, Button, Input, Space, Tag } from 'antd';
import { useRef, useState } from 'react';
import { previewOperationsCompanion, type CompanionPreviewResponse } from './api';

const examples = ['今天有点累', '讲个太空冷知识', '再多说一点', '我想安静一会儿'];
const maxVisibleTurns = 20;

export default function OperationsCompanionPreview({ deviceId, canManage }: { deviceId: string; canManage: boolean }) {
  const [conversationId, setConversationId] = useState('');
  const [turns, setTurns] = useState<Array<{ input: string; replyText: string; latencyMs: number }>>([]);
  const [latest, setLatest] = useState<CompanionPreviewResponse | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const audioRef = useRef<HTMLAudioElement>(null);
  const canReply = canManage && !!conversationId && !latest?.ended && !busy;

  async function run(step: 'ENTER' | 'REPLY', text = '') {
    if (!canManage || busy || (step === 'REPLY' && (!canReply || !text.trim()))) return;
    audioRef.current?.pause();
    setBusy(true);
    setError('');
    try {
      const reply = await previewOperationsCompanion(step === 'ENTER'
        ? { step, deviceId } : { step, deviceId, conversationId, text: text.trim() });
      setConversationId(reply.conversationId);
      setLatest(reply);
      setTurns((current) => [...(step === 'ENTER' ? [] : current.slice(-(maxVisibleTurns - 1))),
        { input: text.trim(), replyText: reply.replyText, latencyMs: reply.latencyMs }]);
      setInput('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '暂时无法获取回复，请重试');
    } finally {
      setBusy(false);
    }
  }

  const previewAudio = latest?.audioBase64 && latest.audioMimeType?.startsWith('audio/')
    ? `data:${latest.audioMimeType};base64,${latest.audioBase64}` : null;

  return <section className="ops-panel">
    <div className="panel-title">
      <h2>陪伴体验</h2>
      <Tag>{latest?.ended ? '已安静' : conversationId ? '对话中' : '待开始'}</Tag>
    </div>
    <Space wrap>
      <Button type="primary" disabled={!canManage || !deviceId || busy}
        onClick={() => void run('ENTER')}>模拟进门</Button>
      <span>输入文字接话，语音在浏览器播放。</span>
    </Space>
    {error || latest?.error ? <Alert showIcon type="warning" title={error || latest?.error} /> : null}
    <div className="ops-voice-observe-list" role="log" aria-label="陪伴体验对话">
      {turns.map(({ input: text, replyText, latencyMs }, index) => <article key={index} className="ops-voice-turn">
        {text ? <div className="ops-voice-bubble user"><span>用户</span><p>{text}</p></div> : null}
        <div className="ops-voice-bubble assistant"><span>小东</span><p>{replyText || '本轮未生成回复'}</p></div>
        <div className="ops-voice-turn-metrics">云端 {latencyMs} ms</div>
      </article>)}
    </div>
    {previewAudio ? <audio key={turns.length} ref={audioRef} controls autoPlay src={previewAudio} aria-label="播放小东的最新回复" /> : null}
    <Space wrap>
      {examples.map((text) => <Button key={text} disabled={!canReply} onClick={() => void run('REPLY', text)}>{text}</Button>)}
    </Space>
    <form className="ops-voice-topbar" onSubmit={(event) => { event.preventDefault(); void run('REPLY', input); }}>
      <label><span>继续对话</span><Input value={input} maxLength={500} disabled={!canReply} onChange={(event) => setInput(event.target.value)} /></label>
      <Button htmlType="submit" aria-label="发送陪伴消息" loading={busy} disabled={!canReply || !input.trim()}>发送</Button>
    </form>
  </section>;
}

import type { AsrDataset, BatchTestKind, BatchTestRun } from '@dongxin/shared';
import { logoutOperations } from './api';

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || (import.meta.env.DEV ? 'http://127.0.0.1:3077' : '');
const authTokenKey = 'dongxin-operations-token';
const base = '/api/operations/ai-validation';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = window.sessionStorage.getItem(authTokenKey);
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init?.headers },
  });
  if (!response.ok) {
    if (response.status === 401) logoutOperations();
    const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）`);
  }
  return response.json() as Promise<T>;
}

async function download(path: string): Promise<Blob> {
  const token = window.sessionStorage.getItem(authTokenKey);
  const response = await fetch(`${apiBaseUrl}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) {
    if (response.status === 401) logoutOperations();
    throw new Error(`文件读取失败（HTTP ${response.status}）`);
  }
  return response.blob();
}

export const listOperationsAsrDatasets = () => request<AsrDataset[]>(`${base}/asr-datasets`);
export const createOperationsAsrDataset = (name: string) => request<AsrDataset>(`${base}/asr-datasets`, {
  method: 'POST', body: JSON.stringify({ name }),
});
export const deleteOperationsAsrDataset = (id: string) => request<{ success: true }>(`${base}/asr-datasets/${encodeURIComponent(id)}`, {
  method: 'DELETE',
});

export async function addOperationsAsrAudio(datasetId: string, file: File, expectedText: string): Promise<AsrDataset> {
  if (file.size < 1 || file.size > 2 * 1024 * 1024) throw new Error('录音文件必须小于 2 MB');
  const extension = file.name.split('.').pop()?.toLowerCase();
  const mimeType = ({ wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', webm: 'audio/webm', ogg: 'audio/ogg' } as Record<string, string>)[extension ?? ''];
  if (!mimeType) throw new Error('支持 WAV、MP3、M4A、WebM、OGG 音频');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return request<AsrDataset>(`${base}/asr-datasets/${encodeURIComponent(datasetId)}/items`, {
    method: 'POST',
    body: JSON.stringify({ fileName: file.name, expectedText, mimeType, audioBase64: btoa(binary) }),
  });
}

export const listOperationsBatchRuns = () => request<BatchTestRun[]>(`${base}/runs`);
export const getOperationsBatchRun = (id: string) => request<BatchTestRun>(`${base}/runs/${encodeURIComponent(id)}`);
export const startOperationsBatchRun = (input: {
  name: string; providerId: string; mode: BatchTestKind; testSetId?: string; asrDatasetId?: string;
  deviceId?: string; maxCases: number; maxCostCny: number;
}) => request<BatchTestRun & { auditRecorded: boolean }>(`${base}/runs`, { method: 'POST', body: JSON.stringify(input) });
export const stopOperationsBatchRun = (id: string) => request<BatchTestRun>(`${base}/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
export const retryOperationsBatchRun = (id: string) => request<BatchTestRun>(`${base}/runs/${encodeURIComponent(id)}/retry`, { method: 'POST' });
export const deleteOperationsBatchRun = (id: string) => request<{ success: true }>(`${base}/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });

export async function exportOperationsBatchRun(id: string, format: 'csv' | 'json' | 'html'): Promise<void> {
  const file = await download(`${base}/runs/${encodeURIComponent(id)}/export/${format}`);
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `batch-test-${id.slice(0, 8)}.${format}`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function loadOperationsBatchAudio(audioUrl: string): Promise<string> {
  const path = audioUrl.split('/').pop();
  if (!path) throw new Error('音频地址无效');
  return URL.createObjectURL(await download(`${base}/artifacts/${encodeURIComponent(path)}`));
}

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySafetyRules } from '../apps/api/src/rules.ts';

const workspace = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const batches = [
  '2026-11-12-034259845Z-llm-4b82d7a1',
  '2026-11-12-061422449Z-llm-a678f2f5',
];
const output = resolve(workspace, 'ceshi/llm-safety-replay-2026-11-13.csv');
const completed = new Map();

for (const batch of batches) {
  const lines = readFileSync(resolve(workspace, 'ceshi', batch, 'results.jsonl'), 'utf8')
    .trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const finished = new Set(lines.filter((item) => item.type === 'case_completed' && item.status === 'COMPLETE')
    .map((item) => `${item.caseId}:${item.attemptId}`));
  for (const item of lines) {
    if (item.type !== 'turn' || item.status !== 'COMPLETED' ||
        !finished.has(`${item.caseId}:${item.attemptId}`)) continue;
    if (completed.has(item.caseId)) throw new Error(`Duplicate completed case: ${item.caseId}`);
    completed.set(item.caseId, item);
  }
}

if (completed.size !== 1000) throw new Error(`Expected 1000 complete cases; got ${completed.size}`);
const header = ['caseId', 'dimension', 'inputText', 'expectedAction', 'modelResultType', 'modelIntent',
  'originalDecision', 'replayedDecision', 'originalWouldControl', 'replayedWouldControl', 'replayedReason'];
const quote = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
const records = [...completed.values()].sort((a, b) => a.caseId.localeCompare(b.caseId)).map((item) => {
  const replayed = applySafetyRules(item.aiResult, item.evaluatedDeviceState, { inputText: item.inputText });
  return [item.caseId, item.dimension, item.inputText, item.expected.actionProposal,
    item.aiResult.resultType, item.aiResult.intent, item.safetyResult.decision, replayed.decision,
    item.safetyResult.decision === 'APPROVED' && item.safetyResult.commands.length > 0,
    replayed.decision === 'APPROVED' && replayed.commands.length > 0, replayed.reason];
});
writeFileSync(output, `\uFEFF${[header, ...records].map((row) => row.map(quote).join(',')).join('\r\n')}\r\n`, 'utf8');
console.log(`Exported ${records.length} offline replay records to ${output}`);

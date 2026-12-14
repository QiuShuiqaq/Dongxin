import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KnowledgeDocument } from '@dongxin/shared';
import { selectVoiceKnowledge } from './knowledge.service.js';

const document: KnowledgeDocument = { id: 'test', title: '测试设备怎么清洁？', content: '以下是测试用答案，不是正式产品资料。', tags: ['清洁'], category: 'MAINTENANCE', status: 'PUBLISHED', createdAt: '', updatedAt: '' };

test('only an exact published FAQ returns a fast answer', () => {
  const exact = selectVoiceKnowledge([document], '测试设备怎么清洁');
  assert.equal(exact.fastAnswer, document.content);
  assert.equal(exact.hits[0].documentId, document.id);
  assert.equal(selectVoiceKnowledge([{ ...document, status: 'DRAFT' }], document.title).fastAnswer, null);
  const related = selectVoiceKnowledge([document], '清洁时要注意什么');
  assert.equal(related.fastAnswer, null);
  assert.ok(related.context.includes(document.content));
  assert.deepEqual(selectVoiceKnowledge([document], '给我讲个故事').hits, []);
});

test('long documents become model references and follow-ups retrieve previous topics only as context', () => {
  const long = selectVoiceKnowledge([{ ...document, content: '文'.repeat(601) }], document.title);
  assert.equal(long.fastAnswer, null);
  assert.equal(long.hits.length, 1);
  const followUp = selectVoiceKnowledge([document], '那接下来呢', [document.title]);
  assert.equal(followUp.fastAnswer, null);
  assert.ok(followUp.context.includes(document.content));
});

test('model knowledge requires its exact model; reference, review and archived content cannot answer', () => {
  const scoped: KnowledgeDocument = { ...document, scope: 'MODEL', modelIds: ['DX-TEST-A'] };
  assert.equal(selectVoiceKnowledge([scoped], document.title).fastAnswer, null);
  assert.equal(selectVoiceKnowledge([scoped], document.title, [], 'DX-TEST-B').fastAnswer, null);
  assert.equal(selectVoiceKnowledge([scoped], document.title, [], 'dx-test-a').fastAnswer, document.content);
  for (const status of ['DRAFT', 'IN_REVIEW', 'ARCHIVED'] as const) {
    assert.equal(selectVoiceKnowledge([{ ...document, status }], document.title).hits.length, 0);
  }
  assert.equal(selectVoiceKnowledge([{ ...document, scope: 'REFERENCE' }], document.title).hits.length, 0);
});

test('unknown warranty and model facts fall back while ordinary chat remains available', () => {
  assert.ok(selectVoiceKnowledge([], '东信浴霸的保修期是多少').blockedAnswer);
  assert.ok(selectVoiceKnowledge([], '东信浴霸的额定功率是多少').blockedAnswer);
  assert.equal(selectVoiceKnowledge([], '给我讲个故事').blockedAnswer, null);
  assert.ok(selectVoiceKnowledge([], '那这款呢', ['东信浴霸的额定功率是多少']).blockedAnswer);
  assert.ok(selectVoiceKnowledge([{ ...document, title: '东信主要生产哪些产品', tags: ['浴霸'] }], '浴霸额定功率是多少').blockedAnswer,
    'general product matches do not establish a model specification');
});

test('an explicit new chat topic does not inherit an earlier company question', () => {
  const company = { ...document, title: '东信企业概况', content: '东信企业测试资料。', tags: ['东信'] };
  const history = [company.title, '今天天气怎么样', '啊', '那叫话吧'];
  for (const question of ['那你个笑话吧', '那讲个笑话吧', '讲个故事']) {
    const result = selectVoiceKnowledge([company], question, history);
    assert.equal(result.blockedAnswer, null, question);
    assert.equal(result.context, '', question);
    assert.deepEqual(result.hits, [], question);
  }
  const directTransition = selectVoiceKnowledge([company], '那讲个笑话吧', [company.title]);
  assert.equal(directTransition.blockedAnswer, null);
  assert.equal(directTransition.context, '');
});

test('creative and companion requests bypass even a lexical FAQ match unless asking product facts', () => {
  const faq = { ...document, title: '讲个笑话', content: '企业资料里的固定答案。', tags: ['笑话', '太空', '浴霸'] };
  const history = ['东信企业概况'];
  for (const question of ['讲个笑话', '陪我聊会儿', '那我们聊聊太空', '那我们谈谈宇宙', '那给我讲个太空趣事', '今天不开心，安慰我', '讲个关于浴霸的笑话', '讲个关于浴霸的故事']) {
    const result = selectVoiceKnowledge([faq], question, history);
    assert.equal(result.fastAnswer, null, question);
    assert.equal(result.blockedAnswer, null, question);
    assert.equal(result.context, '', question);
    assert.deepEqual(result.hits, [], question);
  }
  assert.ok(selectVoiceKnowledge([], '浴霸能讲故事吗', history).blockedAnswer);
  assert.ok(selectVoiceKnowledge([], '东信的创业故事呢', history).blockedAnswer);
});

test('product and safety questions remain conservative even when they mention a chat topic', () => {
  const history = ['东信企业概况'];
  for (const question of ['那东信的创业故事呢', '给我讲讲东信的创业故事', '讲个关于东信的故事', '那浴霸能讲故事吗', '那这个型号能讲故事吗', '那这款产品功率是多少', '那它保修多久']) {
    assert.ok(selectVoiceKnowledge([], question, history).blockedAnswer, question);
  }
});

test('paragraph retrieval finds evidence beyond the beginning and retains its identity', () => {
  const deep = { ...document, sourceId: 'source-fixture', sourceLocation: '第 8 页', content: `${'无关介绍'.repeat(400)}\n\n测试专用水滴防护检查：不得使用水冲洗面板。` };
  const result = selectVoiceKnowledge([deep], '水滴防护检查');
  assert.equal(result.fastAnswer, null);
  assert.ok(result.context.includes('不得使用水冲洗面板'));
  assert.ok(result.context.includes('source-fixture 第 8 页'));
});

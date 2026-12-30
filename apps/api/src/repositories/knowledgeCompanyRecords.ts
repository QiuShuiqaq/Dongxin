import type { KnowledgeDocument } from '@dongxin/shared';

// Only entries without an expired, abandoned or missing-certificate note are
// included. A title in the supplied register is not proof of a product feature.
type RegisterItem = [id: string, name: string, location: string];

const inventions: RegisterItem[] = [
  ['temperature-control', '一种智能温控型浴霸', '工作表“发明” · 第 4 行'],
  ['quiet-ceiling-heater', '一种静音式吊顶取暖器设备', '工作表“发明” · 第 5 行'],
];

const utilityModels: RegisterItem[] = [
  ['warm-towel-rack', '一种暖风毛巾架', '工作表“实用新型” · 第 3 行'],
  ['fresh-air-outlet', '一种用于新风系统的出风装置', '工作表“实用新型” · 第 4 行'],
  ['led-lamp', '一种直下式LED照明灯具', '工作表“实用新型” · 第 5 行'],
  ['movable-lamp-panel', '暖风照明类吊顶电器灯板移动装置', '工作表“实用新型” · 第 6 行'],
  ['ceiling-warm-air', '吸顶式暖风机', '工作表“实用新型” · 第 7 行'],
  ['skirting-heater', '一种可踩踏的脚踢线取暖器', '工作表“实用新型” · 第 10 行'],
  ['ceiling-installation', '一种集成吊顶电器安装结构', '工作表“实用新型” · 第 11 行'],
  ['portable-warm-air', '一种方便移动的台式风暖装置', '工作表“实用新型” · 第 12 行'],
  ['multifunction-heater', '一种多功能取暖器', '工作表“实用新型” · 第 13 行'],
  ['liftable-ceiling', '一种可智能升降的电器吊顶', '工作表“实用新型” · 第 14 行'],
  ['wall-assembly', '一种便于装配的集成墙面', '工作表“实用新型” · 第 15 行'],
  ['multifunction-panel', '多功能吊顶电器面板', '工作表“实用新型” · 第 16 行'],
  ['alarm-module', '一种报警电子模组', '工作表“实用新型” · 第 17 行'],
  ['opening-heater', '一种具有开合结构的取暖器', '工作表“实用新型” · 第 18 行'],
  ['anti-fall-panel', '一种一体式面板防脱机构', '工作表“实用新型” · 第 19 行'],
  ['heater-air-chamber', '一种取暖器的风腔结构', '工作表“实用新型” · 第 20 行'],
  ['integrated-outlet', '取暖器的一体化出风装置', '工作表“实用新型” · 第 21 行'],
];

const copyrights: RegisterItem[] = [
  ['ceiling-control-v1', '东信集成吊顶智能运行系统软件V1.0', '工作表“软著” · 第 3 行'],
  ['ceiling-design-3d', '东信集成吊顶3D设计编辑软件V1.0', '工作表“软著” · 第 4 行'],
  ['bath-controller', '东信03S浴霸控制器软件V1.1', '工作表“软著” · 第 5 行'],
];

type Honor = [id: string, name: string, location: string, period: string];
const honors: Honor[] = [
  ['high-tech', '国家高新技术企业', '工作表“Sheet1” · 第 2 行', '清单记载的期限为 2025 年 12 月至 2028 年 12 月'],
  ['provincial-research', '省级企业研发中心', '工作表“Sheet1” · 第 3 行', '清单记载于 2023 年 10 月取得'],
  ['contract-credit', 'AA级浙江省“重合同守信用”企业', '工作表“Sheet1” · 第 5 行', '清单记载的期限为 2025 年 10 月至 2027 年 10 月'],
  ['specialized-sme', '浙江省专精特新中小企业', '工作表“Sheet1” · 第 6 行', '清单记载的期限为 2023 年 12 月至 2026 年 12 月'],
];

function document(id: string, title: string, content: string, sourceId: string, sourceLocation: string, tags: string[], questionVariants: string[]): KnowledgeDocument {
  const at = '2026-11-13T00:00:00.000Z';
  return {
    id, title, content, sourceId, sourceLocation, tags, questionVariants,
    category: 'OTHER', scope: 'COMPANY', modelIds: [], status: 'PUBLISHED',
    revision: 1, version: 1, updatedBy: 'initial-curation', reviewedBy: 'initial-curation',
    reviewedAt: at, publishedAt: at, createdAt: at, updatedAt: at,
  };
}

const patentDocuments = [...inventions.map((item) => ({ item, kind: '发明专利' })), ...utilityModels.map((item) => ({ item, kind: '实用新型专利' }))]
  .map(({ item: [id, name, location], kind }) => document(
    `dx-ip-public-${id}`, `东信知识产权清单中有《${name}》吗？`,
    `东信提供的知识产权清单收录了《${name}》，类别为${kind}。这是企业知识产权记录，不表示某一款浴霸具有该技术；当前法律状态以官方登记为准。`,
    'dx-ip-public', location, ['东信', '知识产权', '专利', name], [`东信有没有${name}专利？`],
  ));

const copyrightDocuments = copyrights.map(([id, name, location]) => document(
  `dx-ip-public-${id}`, `东信登记过《${name}》吗？`,
  `东信提供的知识产权清单收录了《${name}》的软件著作权。登记记录不表示现售产品提供该软件的全部功能。`,
  'dx-ip-public', location, ['东信', '软件著作权', name], [`东信有《${name}》的软件著作权吗？`],
));

const honorDocuments = honors.map(([id, name, location, period]) => document(
  `dx-award-public-${id}`, `东信资料是否列有“${name}”？`,
  `东信提供的荣誉清单列有“${name}”，${period}。具体认定和有效状态以对应证书及主管部门公示为准。`,
  'dx-award-public', location, ['东信', '企业荣誉', name], [`东信有${name}荣誉吗？`],
));

export const companyRecordKnowledgeDocuments: KnowledgeDocument[] = [
  document('dx-ip-public-overview', '东信的知识产权资料涉及哪些方向？',
    '东信提供的知识产权清单涉及浴霸温控、吊顶取暖、照明、出风结构和智能控制软件等方向。清单中的专利名称不等于具体在售产品功能，法律状态应以官方登记为准。',
    'dx-ip-public', '工作表“发明”“实用新型”“软著”', ['东信', '知识产权', '专利', '软件著作权'], ['东信有哪些专利和软件著作权？']),
  ...patentDocuments,
  ...copyrightDocuments,
  document('dx-award-public-overview', '东信的荣誉清单包含哪些类别？',
    '东信提供的荣誉清单列有高新技术企业、研发中心、专精特新中小企业及重合同守信用等类别。各项认定的有效期和当前状态应以证书或主管部门公示为准。',
    'dx-award-public', '工作表“Sheet1” · 第 2–8 行', ['东信', '企业荣誉', '资质'], ['东信有哪些企业荣誉？']),
  ...honorDocuments,
];

import type { KnowledgeDocument } from '@dongxin/shared';

type Fact = {
  id: string;
  title: string;
  content: string;
  sourceId: 'dx-company-new' | 'dx-company-20260917' | 'dx-company-publicity';
  sourceLocation: string;
  tags: string[];
  questions: string[];
  category?: KnowledgeDocument['category'];
};

// Company-level answers describe the supplied materials, not a particular retail model.
const facts: Fact[] = [
  {
    id: 'street-address', title: '东信公司的详细地址是什么？',
    content: '企业介绍提供的联系地址是浙江省嘉兴市秀洲区王店镇友谊路 176 号。前往拜访或寄送材料前，建议向企业确认最新地址。',
    sourceId: 'dx-company-new', sourceLocation: '第 16 页“公司地址”',
    tags: ['地址', '友谊路', '嘉兴'], questions: ['东信在王店的具体地址是什么', '东信公司在友谊路哪里', '去东信公司怎么找地址'],
  },
  {
    id: 'standardization', title: '东信参与过家电标准化工作吗？',
    content: '企业介绍将东信列为国家标准起草参与单位，并列有全国家电标准化技术委员会相关委员身份。具体参与的标准和现行委员资格，应以正式标准文件及委员会信息为准。',
    sourceId: 'dx-company-new', sourceLocation: '第 4 页“国家标准起草单位、全国家电标准化技术委员会”',
    tags: ['标准化', '国家标准', '家电'], questions: ['东信参与国家标准吗', '东信有没有参与家电标准制定', '东信做过标准起草吗'],
  },
  {
    id: 'zhejiang-manufacturing', title: '东信企业资料提到哪些浙江制造认证？',
    content: '企业介绍将东信列为“品字标浙江制造”认证企业。这是企业层面的资质介绍，不能推断某款浴霸已经获得相同认证；应以对应证书的范围和有效期为准。',
    sourceId: 'dx-company-new', sourceLocation: '第 4 页“浙江制造”',
    tags: ['浙江制造', '品字标', '认证'], questions: ['东信有浙江制造认证吗', '东信提到品字标浙江制造吗'],
  },
  {
    id: 'management-systems', title: '东信介绍了哪些管理体系认证？',
    content: '企业介绍提及 ISO 9001 质量管理体系和 ISO 45001 职业健康安全管理体系认证。认证的现行状态、适用范围和有效期，应以企业提供的证书为准。',
    sourceId: 'dx-company-new', sourceLocation: '第 9 页“质量管理体系”',
    tags: ['ISO 9001', 'ISO 45001', '管理体系'], questions: ['东信有ISO认证吗', '东信有哪些管理体系', '东信有职业健康安全认证吗'],
  },
  {
    id: 'smart-product-history', title: '东信什么时候开始推出智能浴霸？',
    content: '企业介绍记载，东信在 2019 年推出首款智能浴霸，并将智能控制浴霸列为研发与量产成果。这里描述的是企业发展历程，不代表当前所有型号都支持智能功能。',
    sourceId: 'dx-company-new', sourceLocation: '第 7 页“创新成果”',
    tags: ['智能浴霸', '2019', '发展历程'], questions: ['东信哪年开始做智能浴霸', '东信什么时候上市智能浴霸', '东信智能浴霸的发展历史是什么'],
    category: 'PRODUCT',
  },
  {
    id: 'research-facilities', title: '东信研发平台配有哪些设施？',
    content: '企业介绍记载，研发场地配有科研设备，并列有消音室、积分球等设施。它们用于研发和检测；具体型号的噪声、照明数据仍需查该型号资料。',
    sourceId: 'dx-company-new', sourceLocation: '第 8 页“研发平台与产学研合作”',
    tags: ['研发平台', '科研设备', '消音室'], questions: ['东信研发实验室有什么设施', '东信研发场地有什么', '东信的研发平台怎样配置'],
  },
  {
    id: 'quality-response', title: '东信企业资料如何描述质量问题响应？',
    content: '企业介绍提出质量问题 8 小时内响应、12 小时内提供临时方案、72 小时内闭环的内部目标。该目标不是面向消费者的上门时效、保修或赔付承诺。',
    sourceId: 'dx-company-new', sourceLocation: '第 9 页“问题快速响应”',
    tags: ['质量问题', '响应目标', '内部流程'], questions: ['东信质量问题响应机制是什么', '东信质量异常多久响应', '东信企业资料有哪些质量响应目标'],
  },
  {
    id: 'aging-inspection', title: '东信企业资料如何介绍产品老化测试？',
    content: '企业介绍将老化测试列为生产检测环节，并记载了每台产品进行 2 小时老化测试的安排。具体型号实际执行的测试项目及记录，应以该产品的检验文件为准。',
    sourceId: 'dx-company-new', sourceLocation: '第 10 页“检测与实验能力”',
    tags: ['老化测试', '生产检测', '检验'], questions: ['东信会做老化测试吗', '东信浴霸测试多久', '东信资料怎么介绍老化测试'],
  },
  {
    id: 'dry-run-inspection', title: '东信为什么在检测中提到干烧测试？',
    content: '企业介绍将干烧测试列为生产检测项目，用于检验相关产品的安全性能。这不表示用户可以让浴霸空载或在异常条件下持续运行，实际使用应遵循对应型号说明书。',
    sourceId: 'dx-company-new', sourceLocation: '第 10 页“检测与实验能力”',
    tags: ['干烧测试', '安全检测', '使用安全'], questions: ['东信有干烧测试吗', '干烧测试是让用户干烧吗', '东信资料为何提干烧测试'],
  },
  {
    id: 'product-generations', title: '浴霸产品经历了哪些发展阶段？',
    content: '东信企业资料按四灯浴霸、纯平浴霸、智能浴霸和 AI 浴霸介绍产品演进。这是产品类别和发展阶段的概括，不能据此判断正在使用的浴霸属于哪一代或具有什么功能。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 11 页“发展阶段”',
    tags: ['四灯浴霸', '纯平浴霸', '智能浴霸', 'AI浴霸'], questions: ['浴霸发展有哪几个阶段', '东信资料怎么介绍浴霸迭代', '浴霸从四灯到智能是怎么发展的'],
    category: 'PRODUCT',
  },
  {
    id: 'flat-bath-heater', title: '纯平浴霸与早期四灯浴霸有什么区别？',
    content: '企业资料将早期四灯浴霸描述为以灯暖为主，将纯平浴霸描述为灯暖与风暖结合，并集合照明、取暖和换气等功能。不同型号配置不同，不能只凭“纯平”判断具体功能。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 11 页“第一阶段、第二阶段”',
    tags: ['纯平浴霸', '四灯浴霸', '风暖', '灯暖'], questions: ['纯平浴霸是什么', '四灯浴霸和纯平浴霸有什么差别', '纯平浴霸都有哪些功能'],
    category: 'PRODUCT',
  },
  {
    id: 'ptc-heaters', title: '东信的室内取暖器资料提到 PTC 吗？',
    content: '企业产品介绍在室内取暖器品类中提到 PTC 加热，并列有踢脚线取暖器等形态。具体某款产品是否采用 PTC、功率和使用条件，需要核对该型号说明书。',
    sourceId: 'dx-company-new', sourceLocation: '第 14 页“主营产品：室内取暖器”',
    tags: ['PTC', '室内取暖器', '踢脚线取暖器'], questions: ['东信有PTC取暖器吗', '东信取暖器采用什么加热方式', '东信室内取暖器有没有PTC'],
    category: 'PRODUCT',
  },
  {
    id: 'ventilation-products', title: '东信的业务包括换气扇吗？',
    content: '企业介绍将换气扇列在改善厨卫空气的小家电服务方向中。具体换气扇型号、风量、安装要求和售后规则，需以该产品正式资料为准。',
    sourceId: 'dx-company-new', sourceLocation: '第 4 页“服务模式”',
    tags: ['换气扇', '厨卫空气', '产品方向'], questions: ['东信做换气扇吗', '东信有没有厨卫换气产品', '东信是否提供换气扇业务'],
    category: 'PRODUCT',
  },
  {
    id: 'erp-introduction', title: '东信何时引入 ERP 物料管理系统？',
    content: '企业资料记载，东信于 2019 年 3 月导入 ERP 物料控制系统，用于管理生产物料采购、到库和发料。这里是系统引入时间，不提供实时库存信息。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 20 页“制造水平－产能”第 3 点',
    tags: ['ERP', '物料管理', '2019'], questions: ['东信哪年开始用ERP', '东信ERP是什么时候导入的', '东信ERP管理什么'],
  },
  {
    id: 'visualization-introduction', title: '东信何时引入生产数据可视化系统？',
    content: '企业资料记载，东信于 2020 年 3 月导入电子显示可视化系统，用于展示工单的产量和质量数据。这里不包含当前工厂的实时数据。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 20 页“制造水平－产能”第 4 点',
    tags: ['生产可视化', '电子显示', '2020'], questions: ['东信什么时候开始生产数据可视化', '东信电子显示系统是什么时候导入的', '东信生产看板何时开始使用'],
  },
  {
    id: 'mes-introduction', title: '东信何时引入 MES 生产管理系统？',
    content: '企业资料记载，东信于 2020 年 7 月导入 MES 生产管理系统，用于关键元器件和产品质量追溯。具体某台产品的记录需要在企业业务系统中查询。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 20 页“制造水平－产能”第 5 点',
    tags: ['MES', '质量追溯', '2020'], questions: ['东信MES是什么时候导入的', '东信哪年开始用MES', '东信MES追溯什么'],
  },
  {
    id: 'production-video-record', title: '东信生产追溯资料是否提到工位录像？',
    content: '企业介绍记载，工位扫码记录与录像用于辅助追溯生产批次、质量数据和责任环节。是否能查询某件产品的录像及保留期限，应由企业按实际记录确认。',
    sourceId: 'dx-company-new', sourceLocation: '第 12 页“MES 系统实录”',
    tags: ['工位录像', '扫码', '质量追溯'], questions: ['东信生产线有录像追溯吗', '东信MES会记录工位录像吗', '东信产品生产过程有视频记录吗'],
  },
  {
    id: 'test-center', title: '东信什么时候建立检测中心？',
    content: '企业资料记载，东信检测中心建于 2017 年，配有电参数、光电、环境、噪声和老化等试验检测设备。各型号的检测结果仍需查询对应报告。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 23 页“可靠的质量保证能力”',
    tags: ['检测中心', '2017', '实验室'], questions: ['东信检测中心哪年建的', '东信什么时候有检测中心', '东信检测中心主要测什么'],
  },
  {
    id: 'employee-housing', title: '东信资料中的“温馨之家”是什么？',
    content: '企业资料将“温馨之家”描述为员工宿舍建设项目，属于员工福利安排，与浴霸产品功能无关。',
    sourceId: 'dx-company-20260917', sourceLocation: '第 22 页“职工保障－温馨之家”',
    tags: ['温馨之家', '员工宿舍', '员工福利'], questions: ['东信温馨之家是什么', '东信有员工宿舍项目吗', '东信员工福利有哪些介绍'],
  },
  {
    id: 'veteran-founder', title: '东信为什么被称为军创企业？',
    content: '企业宣传文稿介绍，东信由退役军人柏建荣于 2003 年创办，因此将其称为军创企业。',
    sourceId: 'dx-company-publicity', sourceLocation: '正文第 1 段“军创东信”',
    tags: ['军创企业', '退役军人', '柏建荣'], questions: ['东信是军创企业吗', '东信和退役军人有什么关系', '为什么说东信有军人背景'],
  },
  {
    id: 'veteran-employment', title: '东信如何支持退役军人就业？',
    content: '企业宣传文稿介绍了吸纳退役军人就业、提供技能培训和成长平台等做法。具体岗位及招聘安排应以企业当前信息为准。',
    sourceId: 'dx-company-publicity', sourceLocation: '正文第 4 段“军旅情怀”',
    tags: ['退役军人', '就业', '技能培训'], questions: ['东信招退役军人吗', '东信如何支持退伍军人', '东信有军人就业培训吗'],
  },
  {
    id: 'commercial-scenarios', title: '东信产品资料提到哪些商用场景？',
    content: '企业宣传文稿提到，东信的相关产品除家庭使用外，也面向酒店、公寓等商用场景。某型号是否适合具体场所，仍需根据产品说明书及安装条件判断。',
    sourceId: 'dx-company-publicity', sourceLocation: '正文第 3 段“技术创新”',
    tags: ['商用场景', '酒店', '公寓'], questions: ['东信产品能用在酒店吗', '东信产品适合公寓吗', '东信产品有哪些商用应用'],
    category: 'PRODUCT',
  },
];

const createdAt = '2026-11-13T00:00:00.000Z';

export const companyAdditionalKnowledgeDocuments: KnowledgeDocument[] = facts.map((fact) => ({
  id: `dx-company-extra-${fact.id}`,
  title: fact.title,
  content: fact.content,
  category: fact.category ?? 'OTHER',
  tags: ['东信', ...fact.tags],
  status: 'PUBLISHED',
  scope: 'COMPANY',
  modelIds: [],
  questionVariants: fact.questions,
  sourceId: fact.sourceId,
  sourceLocation: fact.sourceLocation,
  revision: 1,
  version: 1,
  updatedBy: 'initial-curation',
  reviewedBy: 'initial-curation',
  reviewedAt: createdAt,
  publishedAt: createdAt,
  createdAt,
  updatedAt: createdAt,
}));

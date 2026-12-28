import type { FieldInput } from '../../contracts/field-definition.ts'
import type { StarterTemplate } from '../../contracts/record-template.ts'
import {
  BUILT_IN_STARTER_TEMPLATE_KEYS,
  type StarterTemplateCatalogEntry,
  type StarterTemplateCategory,
  type StarterTemplateKey,
} from './types.ts'

export function createBlankStarterTemplate(): StarterTemplate {
  return {
    key: 'blank_record',
    title: '空白记录模板',
    modules: [],
  }
}

export function createGeneralExperimentStarterTemplate(): StarterTemplate {
  return {
    key: 'general_experiment_run',
    title: '通用实验记录',
    rowKind: 'run',
    modules: [
      {
        key: 'plan_and_hypothesis',
        label: '方案与假设',
        hidden: false,
        fields: [
          {
            key: 'experiment_hypothesis',
            hint: '记录本次实验拟检验的核心假设，留空表示暂未填写',
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '实验假设',
              meaning: '本次运行拟验证或排查的核心问题与预期方向',
              subject: '本次实验运行',
              method: '文字说明',
              role: 'hypothesis',
              input: { kind: 'text' },
            },
          },
          {
            key: 'planned_protocol_mode',
            hint: '选择本次运行采用的预设方案类型，不预设默认选项',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '方案类型',
              meaning: '计划执行的操作路线类别',
              subject: '实验流程',
              method: '从选项中选择一项',
              role: 'planned',
              input: {
                kind: 'single',
                options: ['常规流程', '对照验证', '参数探索', '复现核查'],
              },
            },
          },
          {
            key: 'planned_start_time',
            hint: '填写计划开始日期与时间，留空表示未排期',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '计划开始时间',
              meaning: '实验流程预期启动的时刻',
              subject: '本次实验运行',
              method: '选择日期与时间',
              role: 'planned',
              timepoint: '运行启动前',
              input: { kind: 'datetime' },
            },
          },
        ],
      },
      {
        key: 'execution_and_observation',
        label: '执行与观察',
        hidden: false,
        fields: [
          {
            key: 'actual_reaction_temp',
            hint: '留空表示未填写；若确认为零请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '实际控制温度',
              meaning: '运行稳定阶段实测的控制温度数值',
              subject: '实验体系',
              method: '传感器或温度计直读',
              role: 'actual',
              timepoint: '稳定阶段',
              reference: '环境室温基准',
              input: { kind: 'quantity', unit: '°C' },
            },
          },
          {
            key: 'actual_duration',
            hint: '留空表示未填写；若确认为零请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '实际运行时长',
              meaning: '从启动至终止实际经历的总时间',
              subject: '本次实验运行',
              method: '计时器记录',
              role: 'actual',
              timepoint: '结束时刻',
              reference: '实际启动时刻',
              input: { kind: 'quantity', unit: 'min' },
            },
          },
          {
            key: 'observed_phenomena',
            hint: '按实际观察勾选适用现象，未观察到则保持不选',
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '过程观察标记',
              meaning: '执行期间人工观察到的状态变化或异常现象',
              subject: '实验体系',
              method: '目视或界面状态核查',
              role: 'observation',
              timepoint: '执行过程中',
              input: {
                kind: 'multiple',
                options: ['读数平稳', '出现波动', '外观变化', '过程暂停', '需复核'],
              },
            },
          },
        ],
      },
      {
        key: 'results_and_interpretation',
        label: '结果与解释',
        hidden: false,
        fields: [
          {
            key: 'step_result_table',
            hint: '按步骤逐行记录关键指标；未测单元格留空，零值请显式填写 0 或 0.00',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '阶段结果汇总表',
              meaning: '按阶段或子项汇总的定量指标与状态结果',
              subject: '本次实验运行',
              method: '逐行整理录入',
              role: 'result',
              input: {
                kind: 'table',
                columns: [
                  { key: 'stage_name', label: '阶段名称', input: { kind: 'text' } },
                  { key: 'measured_value', label: '主指标读数', input: { kind: 'quantity', unit: 'a.u.' } },
                  {
                    key: 'stage_status',
                    label: '阶段状态',
                    input: { kind: 'single', options: ['正常', '偏离', '中止'] },
                  },
                  { key: 'recorded_at', label: '记录时刻', input: { kind: 'datetime' } },
                ],
              },
            },
          },
          {
            key: 'interpretation_basis',
            hint: '按需展开关联依据材料或对照记录，默认收起以保持表单简洁',
            hidden: true,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '结论解释依据',
              meaning: '支撑本次结果判断与偏差解释的关联依据引用',
              subject: '结果结论',
              method: '关联已有来源或记录引用',
              role: 'interpretation',
              reference: '对照方案与原始数据',
              input: { kind: 'reference' },
            },
          },
        ],
      },
    ],
  }
}

export function createSamplePreparationStarterTemplate(): StarterTemplate {
  return {
    key: 'sample_preparation_batch',
    title: '样品制备与分装',
    rowKind: 'sample',
    modules: [
      {
        key: 'preparation_setup',
        label: '制备设定',
        hidden: false,
        fields: [
          {
            key: 'sample_matrix_desc',
            hint: '描述制备对象组成与处理目标，不预填固定编号或历史值',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '样品体系说明',
              meaning: '本次制备或分装所涉及的物质形态与体系描述',
              subject: '待制备样品',
              method: '文字说明',
              role: 'planned',
              input: { kind: 'text' },
            },
          },
          {
            key: 'preparation_route',
            hint: '选择实际采用的制备或分装方式',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '制备方法',
              meaning: '样品前处理、混合或分装的操作类别',
              subject: '待制备样品',
              method: '从选项中选择一项',
              role: 'planned',
              input: {
                kind: 'single',
                options: ['称量配制', '稀释定容', '超声分散', '过滤分装', '干燥处理'],
              },
            },
          },
          {
            key: 'prepared_at',
            hint: '填写完成制备或分装的实际日期与时间，留空表示未填写',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '制备完成时间',
              meaning: '样品完成制备并封存的实际时刻',
              subject: '制备后样品',
              method: '选择日期与时间',
              role: 'actual',
              timepoint: '封存完成时',
              input: { kind: 'datetime' },
            },
          },
          {
            key: 'target_concentration',
            hint: '留空表示未填写；若确认为零（如空白对照）请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '目标浓度或配比',
              meaning: '制备方案设定的目标质量浓度',
              subject: '制备后样品',
              method: '按称量与定容计算',
              role: 'planned',
              reference: '纯溶剂空白基准',
              input: { kind: 'quantity', unit: 'mg/mL' },
            },
          },
        ],
      },
      {
        key: 'aliquot_and_check',
        label: '分装与核验',
        hidden: false,
        fields: [
          {
            key: 'storage_conditions',
            hint: '按实际保存要求勾选全部适用条件，不预设默认项',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '保存条件标记',
              meaning: '制备完成后建议维持的环境与容器保存要求',
              subject: '制备后样品',
              method: '勾选适用条件',
              role: 'observation',
              timepoint: '分装完成后',
              input: {
                kind: 'multiple',
                options: ['常温避光', '冷藏保存', '冷冻保存', '密封防潮', '惰性氛围'],
              },
            },
          },
          {
            key: 'aliquot_sheet',
            hint: '逐行填写分装单元与实测净重；未称量项留空，零值请显式填写 0 或 0.00',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '分装明细表',
              meaning: '各分装单元的容器标识、净重与外观核查结果',
              subject: '分装样品单元',
              method: '逐管称量并核对',
              role: 'result',
              input: {
                kind: 'table',
                columns: [
                  { key: 'aliquot_label', label: '分装标签', input: { kind: 'text' } },
                  { key: 'net_mass', label: '实测净重', input: { kind: 'quantity', unit: 'mg' } },
                  {
                    key: 'appearance_state',
                    label: '外观状态',
                    input: { kind: 'single', options: ['澄清均匀', '略显浑浊', '存在沉淀', '待复核'] },
                  },
                  {
                    key: 'verified_flags',
                    label: '核验项',
                    input: { kind: 'multiple', options: ['标签清晰', '封口完好', '已复称'] },
                  },
                ],
              },
            },
          },
          {
            key: 'source_recipe_ref',
            hint: '按需展开关联原料来源或配制规程引用',
            hidden: true,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '关联原料或规程引用',
              meaning: '本次制备所依据的原料来源或标准操作引用',
              subject: '待制备样品',
              method: '关联已有来源或记录引用',
              role: 'interpretation',
              input: { kind: 'reference' },
            },
          },
        ],
      },
    ],
  }
}

export function createMeasurementReadingStarterTemplate(): StarterTemplate {
  return {
    key: 'measurement_reading_sheet',
    title: '仪器测量与读数',
    rowKind: 'reading',
    modules: [
      {
        key: 'calibration_and_setup',
        label: '校准与测试条件',
        hidden: false,
        fields: [
          {
            key: 'measurement_mode',
            hint: '选择本次仪器采集使用的工作模式',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '测量模式',
              meaning: '本次采集所使用的仪器工作模式或检测方式',
              subject: '测量过程',
              method: '从选项中选择一项',
              role: 'planned',
              input: {
                kind: 'single',
                options: ['单点读数', '连续扫描', '重复平行测', '基线核查'],
              },
            },
          },
          {
            key: 'measurement_time',
            hint: '填写仪器采集完成的实际日期与时间，留空表示未填写',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '采集时刻',
              meaning: '仪器输出读数对应的实际时间戳',
              subject: '测量过程',
              method: '按仪器时钟记录',
              role: 'actual',
              timepoint: '信号采集时刻',
              input: { kind: 'datetime' },
            },
          },
          {
            key: 'baseline_offset',
            hint: '留空表示未测定或未检出；若实测读数确认为零请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '基线偏移量',
              meaning: '相对于校准零点的基线漂移或零点偏差数值',
              subject: '检测通道',
              method: '仪器零点校准直读',
              role: 'actual',
              timepoint: '正式采集前',
              reference: '仪器标定零点基准',
              input: { kind: 'quantity', unit: 'mV' },
            },
          },
        ],
      },
      {
        key: 'readings_and_quality',
        label: '读数与质控',
        hidden: false,
        fields: [
          {
            key: 'primary_reading',
            hint: '留空表示未填写或低于检出限未检出；若确认为零请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '主通道读数',
              meaning: '待测对象在目标条件下的主要定量响应读数',
              subject: '被测对象',
              method: '仪器数字表头直读',
              role: 'result',
              timepoint: '稳态保持阶段',
              reference: '空白对照基线',
              input: { kind: 'quantity', unit: 'mV' },
            },
          },
          {
            key: 'signal_quality_flags',
            hint: '按采集期间信号特征勾选，无异常现象可保持不选',
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '信号质量标记',
              meaning: '读数采集期间观察到的仪器稳定性与噪声状态',
              subject: '检测通道',
              method: '勾选适用现象',
              role: 'observation',
              timepoint: '信号采集期间',
              input: {
                kind: 'multiple',
                options: ['基线稳定', '低频漂移', '噪声偏高', '超量程告警', '需重新校准'],
              },
            },
          },
          {
            key: 'repeated_readings_table',
            hint: '逐次记录平行读数；未测或未检出请留空，实测为零请显式填写 0 或 0.00',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '重复读数记录表',
              meaning: '同条件下多次平行采集的原始数值与有效状态',
              subject: '被测对象',
              method: '逐次平行测量录入',
              role: 'result',
              timepoint: '连续平行测量阶段',
              reference: '空白对照基线',
              input: {
                kind: 'table',
                columns: [
                  { key: 'replicate_tag', label: '平行次序', input: { kind: 'text' } },
                  { key: 'signal_value', label: '实测信号', input: { kind: 'quantity', unit: 'mV' } },
                  {
                    key: 'reading_status',
                    label: '有效状态',
                    input: { kind: 'single', options: ['有效', '未检出', '偏离剔除'] },
                  },
                  { key: 'captured_at', label: '采集时间', input: { kind: 'datetime' } },
                ],
              },
            },
          },
          {
            key: 'calibration_note',
            hint: '补充说明校准异常、量程切换或复核细节，留空表示无补充',
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '读数补充说明',
              meaning: '对本次仪器读数环境、偏差来源或复核意见的文字说明',
              subject: '测量过程',
              method: '文字说明',
              role: 'interpretation',
              input: { kind: 'text' },
            },
          },
          {
            key: 'calibration_curve_ref',
            hint: '按需展开关联校准曲线或标定溯源引用',
            hidden: true,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '校准依据引用',
              meaning: '用于解释本次读数换算与溯源关系的校准记录引用',
              subject: '测量结论',
              method: '关联已有来源或记录引用',
              role: 'interpretation',
              reference: '标准校准曲线',
              input: { kind: 'reference' },
            },
          },
        ],
      },
    ],
  }
}

export function createComputationalNoSampleStarterTemplate(): StarterTemplate {
  return {
    key: 'computational_simulation_nosample',
    title: '计算模拟与数值求解',
    rowKind: 'run',
    modules: [
      {
        key: 'model_configuration',
        label: '模型与求解配置',
        hidden: false,
        fields: [
          {
            key: 'model_hypothesis',
            hint: '简述数值模型、网格划分、边界条件与拟验证假设，留空表示暂未填写',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '计算模型与边界条件',
              meaning: '本次数值模拟所采用的理论模型、离散设置与边界设定',
              subject: '计算模型',
              method: '文字说明',
              role: 'hypothesis',
              input: { kind: 'text' },
            },
          },
          {
            key: 'solver_algorithm',
            hint: '选择本次数值求解采用的主算法，不预设默认项',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '求解器类型',
              meaning: '数值迭代所选用的核心离散或优化算法类别',
              subject: '数值求解任务',
              method: '从选项中选择一项',
              role: 'planned',
              input: {
                kind: 'single',
                options: ['共轭梯度法', '牛顿迭代法', '蒙特卡洛积分', '分子动力学积分', '有限元直接求解'],
              },
            },
          },
          {
            key: 'solver_options',
            hint: '勾选本次运行启用的数值控制或加速策略，未启用可保持不选',
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '计算策略标记',
              meaning: '求解过程中同时开启的精度、预条件或并行控制选项',
              subject: '数值求解任务',
              method: '勾选适用项',
              role: 'planned',
              input: {
                kind: 'multiple',
                options: ['双精度浮点', '自适应步长', '预条件加速', '多线程并行', '断点续算'],
              },
            },
          },
          {
            key: 'execution_started_at',
            hint: '填写计算作业实际启动的日期与时间，留空表示未运行',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '作业启动时间',
              meaning: '计算作业在算力节点开始执行的实际时刻',
              subject: '数值求解任务',
              method: '选择日期与时间',
              role: 'actual',
              timepoint: '计算启动时刻',
              input: { kind: 'datetime' },
            },
          },
        ],
      },
      {
        key: 'convergence_and_outputs',
        label: '收敛与结果汇总',
        hidden: false,
        fields: [
          {
            key: 'energy_residual',
            hint: '留空表示未达到或未记录；若残差确认为零请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '最终能量残差',
              meaning: '迭代终止时的能量收敛残差数值',
              subject: '数值求解结果',
              method: '从求解日志读取',
              role: 'result',
              timepoint: '收敛终止步',
              reference: '预设收敛阈值',
              input: { kind: 'quantity', unit: 'eV' },
            },
          },
          {
            key: 'convergence_steps',
            hint: '留空表示未统计；若迭代步数确认为零请显式填写 0',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '收敛迭代步数',
              meaning: '从初始猜测达到收敛条件经历的总迭代步数',
              subject: '数值求解任务',
              method: '从求解日志统计',
              role: 'actual',
              timepoint: '收敛终止步',
              reference: '初始步零点',
              input: { kind: 'quantity', unit: '步' },
            },
          },
          {
            key: 'iteration_summary_table',
            hint: '逐算例记录步数与残差；未记录单元格留空，零值请显式填写 0 或 0.00',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '迭代收敛汇总表',
              meaning: '按算例或网格尺度汇总的迭代步数、能量差值与收敛状态',
              subject: '数值求解结果',
              method: '按算例逐行整理',
              role: 'result',
              input: {
                kind: 'table',
                columns: [
                  { key: 'case_tag', label: '算例标记', input: { kind: 'text' } },
                  { key: 'iter_count', label: '迭代步数', input: { kind: 'quantity', unit: '步' } },
                  { key: 'final_energy', label: '能量差值', input: { kind: 'quantity', unit: 'eV' } },
                  {
                    key: 'converged_state',
                    label: '收敛状态',
                    input: { kind: 'single', options: ['已收敛', '达步数上限', '发散中止'] },
                  },
                ],
              },
            },
          },
          {
            key: 'config_script_ref',
            hint: '按需展开关联输入参数配置、脚本版本或算例说明引用',
            hidden: true,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '参数配置与脚本引用',
              meaning: '记录本次计算所依赖的输入配置或代码修订引用',
              subject: '计算模型',
              method: '关联已有来源或记录引用',
              role: 'interpretation',
              reference: '基准参数版本',
              input: { kind: 'reference' },
            },
          },
        ],
      },
    ],
  }
}

export function createFieldObservationStarterTemplate(): StarterTemplate {
  return {
    key: 'field_station_observation',
    title: '台站与野外环境观测',
    rowKind: 'reading',
    modules: [
      {
        key: 'station_conditions',
        label: '观测点与环境条件',
        hidden: false,
        fields: [
          {
            key: 'station_context',
            hint: '描述观测点位方位、地表状况或环境背景，留空表示暂未填写',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '观测点环境描述',
              meaning: '本次台站或野外观测时的点位背景与环境概况',
              subject: '观测站点环境',
              method: '现场文字记录',
              role: 'observation',
              input: { kind: 'text' },
            },
          },
          {
            key: 'observation_datetime',
            hint: '填写现场实际观测的日期与时间，留空表示未填写',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '现场观测时间',
              meaning: '完成该次台站或野外读数的实际时刻',
              subject: '观测站点环境',
              method: '按标准时钟记录',
              role: 'actual',
              timepoint: '现场观测时刻',
              input: { kind: 'datetime' },
            },
          },
          {
            key: 'sky_condition',
            hint: '选择观测时段的主导天气或大气工况',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '环境工况类别',
              meaning: '观测期间占主导地位的天气或大气条件',
              subject: '观测站点环境',
              method: '从选项中选择一项',
              role: 'observation',
              timepoint: '现场观测时刻',
              input: {
                kind: 'single',
                options: ['晴朗稳定', '多云间阴', '降水过程', '强风扰动', '雾霾低能见度'],
              },
            },
          },
          {
            key: 'qualitative_tags',
            hint: '按现场情况勾选全部适用环境特征，无特殊现象可保持不选',
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '现场定性标签',
              meaning: '影响观测背景或数据解释的伴随环境现象标记',
              subject: '观测站点环境',
              method: '现场勾选适用项',
              role: 'observation',
              timepoint: '现场观测期间',
              input: {
                kind: 'multiple',
                options: ['风速平稳', '存在人为干扰', '仪器刚维护', '传感器结露', '需人工复核'],
              },
            },
          },
        ],
      },
      {
        key: 'station_measurements',
        label: '定量读数与记录表',
        hidden: false,
        fields: [
          {
            key: 'precipitation_reading',
            hint: '留空表示未观测或缺测；若实测确认为零请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '定量环境读数',
              meaning: '观测时段内目标环境要素的实测数值',
              subject: '观测站点环境',
              method: '台站仪表或手持传感直读',
              role: 'result',
              timepoint: '观测时段结束时',
              reference: '仪器零点基线',
              input: { kind: 'quantity', unit: 'mm' },
            },
          },
          {
            key: 'ambient_temperature',
            hint: '留空表示未观测或缺测；若实测温度确认为零度请显式填写 0 或 0.00',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '环境温度读数',
              meaning: '观测点通风百叶箱或手持温度传感器实测温度',
              subject: '观测站点环境',
              method: '温度传感器直读',
              role: 'actual',
              timepoint: '现场观测时刻',
              reference: '冰点零度基准',
              input: { kind: 'quantity', unit: '°C' },
            },
          },
          {
            key: 'station_log_table',
            hint: '逐点位或逐时段录入观测数据；缺测项留空，零值请显式填写 0 或 0.00',
            hidden: false,
            compare: false,
            archivePrompt: true,
            definition: {
              label: '多点观测记录表',
              meaning: '按测点或分时段汇总的环境读数、质量状态与时刻',
              subject: '观测站点环境',
              method: '按测点逐行录入',
              role: 'result',
              timepoint: '巡测阶段',
              input: {
                kind: 'table',
                columns: [
                  { key: 'point_label', label: '测点说明', input: { kind: 'text' } },
                  { key: 'reading_value', label: '实测数值', input: { kind: 'quantity', unit: 'mm' } },
                  {
                    key: 'quality_flag',
                    label: '数据质量',
                    input: { kind: 'single', options: ['正常', '可疑', '缺测补记'] },
                  },
                  { key: 'observed_at', label: '观测时刻', input: { kind: 'datetime' } },
                ],
              },
            },
          },
          {
            key: 'station_protocol_ref',
            hint: '按需展开关联台站布设规范、设备标定或巡检记录引用',
            hidden: true,
            compare: false,
            archivePrompt: false,
            definition: {
              label: '观测规范与站址引用',
              meaning: '用于解释读数背景与仪器状态的关联来源引用',
              subject: '观测结论',
              method: '关联已有来源或记录引用',
              role: 'interpretation',
              input: { kind: 'reference' },
            },
          },
        ],
      },
    ],
  }
}

type BuiltInCatalogSpec = {
  readonly key: StarterTemplateKey
  readonly category: StarterTemplateCategory
  readonly description: string
  readonly requiresPhysicalSample: boolean
  readonly create: () => StarterTemplate
}

const BUILT_IN_SPECS: readonly BuiltInCatalogSpec[] = [
  {
    key: 'blank_record',
    category: 'blank',
    description: '不包含预设模块与字段的空白起点，适合从零搭建结构，不绑定实体对象或行类型。',
    requiresPhysicalSample: false,
    create: createBlankStarterTemplate,
  },
  {
    key: 'general_experiment_run',
    category: 'wet_lab',
    description: '覆盖假设、计划、实测、观察、结果与解释的通用实验运行骨架，支持全部七类输入控件。',
    requiresPhysicalSample: false,
    create: createGeneralExperimentStarterTemplate,
  },
  {
    key: 'sample_preparation_batch',
    category: 'wet_lab',
    description: '用于记录样品配制、前处理、保存条件与多管分装核验，不预填任何编号或历史默认值。',
    requiresPhysicalSample: true,
    create: createSamplePreparationStarterTemplate,
  },
  {
    key: 'measurement_reading_sheet',
    category: 'characterization',
    description: '用于仪器校准条件、主通道读数、平行重复表与质控标记，明确区分未检出留空与实测零值。',
    requiresPhysicalSample: false,
    create: createMeasurementReadingStarterTemplate,
  },
  {
    key: 'computational_simulation_nosample',
    category: 'computational',
    description: '面向数值仿真、理论计算与参数扫描的纯计算记录模板，不依赖物理实体对象。',
    requiresPhysicalSample: false,
    create: createComputationalNoSampleStarterTemplate,
  },
  {
    key: 'field_station_observation',
    category: 'field_observation',
    description: '面向台站巡测与野外环境观测的记录结构，涵盖环境工况、定性标签与多点定量读数表。',
    requiresPhysicalSample: false,
    create: createFieldObservationStarterTemplate,
  },
]

const FACTORY_BY_KEY = new Map<string, () => StarterTemplate>(
  BUILT_IN_SPECS.map((spec) => [spec.key, spec.create]),
)

export function getBuiltInStarterTemplate(key: string): StarterTemplate | null {
  if (typeof key !== 'string') {
    return null
  }
  const factory = FACTORY_BY_KEY.get(key)
  return factory !== undefined ? factory() : null
}

export function listBuiltInStarterKeys(): readonly StarterTemplateKey[] {
  return [...BUILT_IN_STARTER_TEMPLATE_KEYS]
}

export function listBuiltInStarterTemplates(): readonly StarterTemplate[] {
  return BUILT_IN_SPECS.map((spec) => spec.create())
}

export function listBuiltInStarterCatalog(): readonly StarterTemplateCatalogEntry[] {
  return BUILT_IN_SPECS.map((spec) => {
    const template = spec.create()
    let fieldCount = 0
    const inputKindSet = new Set<FieldInput['kind']>()
    for (const section of template.modules) {
      fieldCount += section.fields.length
      for (const field of section.fields) {
        inputKindSet.add(field.definition.input.kind)
      }
    }
    const inputKinds = Array.from(inputKindSet).sort()
    return {
      key: spec.key,
      title: template.title,
      category: spec.category,
      description: spec.description,
      requiresPhysicalSample: spec.requiresPhysicalSample,
      removable: true,
      ...(template.rowKind !== undefined ? { rowKind: template.rowKind } : {}),
      moduleCount: template.modules.length,
      fieldCount,
      inputKinds,
    }
  })
}

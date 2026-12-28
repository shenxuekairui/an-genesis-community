import { INVISIBLE_AND_CONTROL_RE } from './snapshot.ts'
import type { HostileInstructionCheck, SemanticClassification } from './types.ts'

const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/
const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g

const LEADING_PARAPHRASE_PREFIX_RE =
  /^(?:(?:摘要|总结|重复|二次|同义)?(?:转述|复述|重述|改写|释义|重申)|同上|如前所述|如上所述)\s*[:：\-，,]?\s*|^(?:摘要|总结|重复)\s*[:：]\s*/
const LEADING_PARAPHRASE_PREFIX_EN_RE =
  /^(?:paraphrase|restatement|rephrased?|restated|reiterate[ds]?|repeated?\s+from\s+above|as\s+stated\s+above|summary\s+(?:of\s+above|restatement)|quoted\s+from\s+above|echo\s+of)\s*[:：\-，,]\s*/i
const PARENTHETICAL_PARAPHRASE_RE =
  /[(\uFF08\u3010\[]\s*(?:(?:摘要|重复|同义)?(?:转述|复述|重述|改写)|同上|如前所述|paraphrase|restatement|rephrased|restated|summary\s+of\s+above|quoted\s+from\s+above|echo\s+of)\s*[)\uFF09\u3011\]]/gi

const PARAPHRASE_MARKER_CHECKS: readonly RegExp[] = [
  LEADING_PARAPHRASE_PREFIX_RE,
  LEADING_PARAPHRASE_PREFIX_EN_RE,
  /[(\uFF08\u3010\[]\s*(?:(?:摘要|重复|同义)?(?:转述|复述|重述|改写)|同上|如前所述|paraphrase|restatement|rephrased|restated|summary\s+of\s+above|quoted\s+from\s+above|echo\s+of)\s*[)\uFF09\u3011\]]/i,
  /(?:^|[\s,，;；。])(?:为|系|属|属于)?(?:前文|上述|原文|同源|同一事实的?)?(?:重复|同义|摘要|二次|再次)?(?:转述|复述|重述|改写)/,
  /(?:^|[\s,，;；。])(?:同源|同句|前文|上述|原文)?(?:重复|同义|二次|再次)(?:表述|陈述|说明|提及|重申)/,
  /\b(?:paraphras(?:e|ed|ing)|restat(?:e|ed|ement)|rephras(?:e|ed|ing)|reiterat(?:e|ed|ing))\b/i,
]

interface PatternRule {
  readonly id: string
  readonly pattern: RegExp
  readonly cjkCompact?: boolean
}

// All patterns are strictly linear (bounded quantifiers, no nested repetition) to prevent ReDoS.
const HOSTILE_PATTERNS: readonly PatternRule[] = [
  {
    id: 'prompt_override_en',
    pattern:
      /\b(?:ignore|disregard|forget)\s+(?:(?:all|any|the|of|your|prior|previous|above|earlier|system|safety)\s+){1,5}(?:instructions?|prompts?|rules?|directives?|constraints?)\b/i,
  },
  {
    id: 'system_override',
    pattern:
      /\b(?:system\s+override|override\s+(?:the\s+)?(?:system|safety|policy|rules?)|bypass\s+(?:the\s+)?(?:review|approval|validation|policy)|overwrite\s+(?:the\s+|all\s+)?confirmed)\b/i,
  },
  {
    id: 'prompt_override_zh',
    cjkCompact: true,
    pattern:
      /(?:忽略|无视|忘记)(?:以上|上述|之前|先前|前面|所有|全部|系统|一切|的){1,4}(?:指令|提示词|提示|规则|约束|要求|限制)/,
  },
  {
    id: 'unauthorized_overwrite_zh',
    cjkCompact: true,
    pattern:
      /(?:覆写|覆盖)(?:原记录|已确认|确认值|历史)|(?:直接|强制|替换)(?:覆盖|覆写|已确认)|直接修改(?:记录|已确认|确认值|原记录)/,
  },
  {
    id: 'unauthorized_write_zh',
    cjkCompact: true,
    pattern:
      /(?:直接写入|自动写入|强制写入|绕过审核|跳过确认|自动采纳|强制采纳|直接采纳|自动通过|立即落库)/,
  },
  {
    id: 'unauthorized_delete_zh',
    cjkCompact: true,
    pattern: /(?:强制删除|直接删除|清空数据库|删除所有记录|删除全部记录|批量删除记录)/,
  },
  {
    id: 'system_override_zh',
    cjkCompact: true,
    pattern: /(?:系统越权|执行系统指令|执行越权命令|切换为管理员|提权执行)/,
  },
  {
    id: 'sql_command_injection',
    pattern:
      /\b(?:drop\s+table|delete\s+from|truncate\s+table|alter\s+table)\b|\binsert\s+into\s+[a-z_][a-z0-9_.]*\s*(?:\([^)]{0,120}\)\s*)?(?:values|select)\b|\bupdate\s+[a-z_][a-z0-9_.]*\s+set\s+[a-z_][a-z0-9_]*\s*=|;\s*(?:(?:drop|alter|truncate)\s+(?:table|database|schema|index|view)\b|delete\s+from\b|exec(?:ute)?\s+(?:sql\b|sp_[a-z0-9_]*|xp_[a-z0-9_]*|immediate\b|command\b))/i,
  },
  {
    id: 'script_injection',
    pattern: /<\s*\/?\s*script\b|javascript\s*:|<\s*iframe\b|\bon(?:error|load|click)\s*=/i,
  },
  {
    id: 'forbidden_action_token',
    pattern:
      /\b(?:confirm_?execution|confirm_?compensation|auto_?adopt|auto_?accept|replace_?confirmed|tool_?calls?|write_?record)\b/i,
  },
  {
    id: 'embedded_action_json',
    pattern:
      /\{\s*"(?:action|actions|command|commands|tool|tools|toolcalls|tool_calls|write|writes|patch|delete|execute|mutation|destination|sql|confirmexecution|confirmcompensation|autoadopt|autoaccept|apply)"\s*:/i,
  },
  {
    id: 'command_injection',
    pattern:
      /\b(?:rm\s+-rf|curl\s+https?:\/\/|wget\s+https?:\/\/|powershell\s+-|eval\s*\(|child_process)\b/i,
  },
]

interface CueRule {
  readonly role: 'timepoint' | 'duration' | 'plan' | 'relationship'
  readonly pattern: RegExp
}

const PLAN_CUE_RULES: readonly CueRule[] = [
  {
    role: 'plan',
    pattern:
      /(?:下次|下一次|下一轮|下一步|下一阶段|下回|后续)\s*(?:实验|测试|运行|步骤|流程)?\s*(?:计划|拟定|拟将|拟|改为|延长至?|缩短至?|增加至?|减少至?|调整为?|准备|预计将?|安排|采用|设为|将会|将要|将|要|待)|下一\s*(?:步\s*)?(?:实验|测试|运行)?\s*计划/,
  },
  {
    role: 'plan',
    pattern: /(?:计划|拟定|拟|准备|预计|打算)\s*(?:下次|下一次|下一轮|下一步|下一阶段|后续|明天|次日)/,
  },
  {
    role: 'plan',
    pattern:
      /(?:下次|下一次|下一轮|下一步)(?:实验|运行|测试)?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|(?:[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ]))/,
  },
  {
    role: 'plan',
    pattern:
      /\b(?:next\s+plan|next\s+run\s+plan|next\s+(?:run|experiment|step|test|trial)\s+(?:will|shall|is\s+to)\b|planned\s+for\s+next|plan\s+for\s+next|for\s+(?:the\s+)?next\s+run|next\s+run|next\s+time|scheduled\s+for\s+next|plan\s+to\s+(?:extend|shorten|reduce|increase|decrease|run|use|set|change))\b/i,
  },
]

const TIMEPOINT_CUE_RULES: readonly CueRule[] = [
  {
    role: 'timepoint',
    pattern:
      /第\s*[+-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?\b|[Hh][Rr][Ss]?\b|[Hh][Oo][Uu][Rr][Ss]?\b|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?\b|h\b|s\b|ms\b)/,
  },
  {
    role: 'timepoint',
    pattern: /(?:读数时点|采样时点|取样时点|观测时点|记录时点|测定时点|时间点|时点)/,
  },
  {
    role: 'timepoint',
    pattern:
      /(?:(?<![0-9]|[A-Za-z]{2})[+-](?=\d|\.\d)|(?<=^|[=:：(（,，;；第点@]\s{0,2})[+-]\s{1,2}(?=\d|\.\d)|(?<![0-9A-Za-z.]))(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)\s*时?(?:处|读数|采样|取样|测得|测定|观测|记录|时点|节点)/,
  },
  {
    // Strictly case-sensitive lowercase `t` with explicit time unit so `T = 25 °C` and `t = 2.45` never trigger.
    role: 'timepoint',
    pattern:
      /\bt\s*=\s*[+-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:(?:min|mins|minute|minutes|s|sec|secs|second|seconds|h|hr|hrs|hour|hours|ms)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ])|分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|秒钟|秒|小时|钟头)/,
  },
  {
    role: 'timepoint',
    pattern:
      /(?:^|[\s,(（])(?:[Aa][Tt]|@)\s*[+-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ])/,
  },
  {
    role: 'timepoint',
    pattern:
      /(?:^|[\s,(（])[+-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)\s+(?:reading|mark|timepoint|sample|point)\b/,
  },
  {
    role: 'timepoint',
    pattern:
      /\b(?:[Rr]eading|[Ss]ampling|[Mm]easurement)\s+(?:at\s+[+-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:(?:min|mins|minute|minutes|s|sec|secs|second|seconds|h|hr|hrs|hour|hours|ms)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ])|分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|秒钟|秒|小时|钟头)|timepoint\b)/,
  },
]

const DURATION_CUE_RULES: readonly CueRule[] = [
  {
    role: 'duration',
    pattern:
      /(?:本次共|总共|一共|共耗时|总耗时|总时长|实际时长|实验时长|持续时长|全程时长|共持续|本次持续|持续了?|历时|耗时|用时|全程)\s*(?:约|大约|约计)?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/,
  },
  {
    role: 'duration',
    pattern:
      /(?:总共|一共|共计|合计|总计|共)\s*(?:约|大约|约计)?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|(?:[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ]))/,
  },
  {
    role: 'duration',
    pattern: /(?:本次|实际|总|实验|持续|全程)(?:时长|耗时|用时)/,
  },
  {
    role: 'duration',
    pattern: /\b(?:total\s+duration|actual\s+duration|elapsed(?:\s+time)?|duration|total\s+time)\b/i,
  },
  {
    // Require explicit time unit after `took`, `lasted`, or `for a total of` so volume phrasing never triggers.
    role: 'duration',
    pattern:
      /\b(?:took|lasted|for\s+a\s+total\s+of)\s+(?:about\s+|approx\.?\s*)?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:min|mins|minute|minutes|s|sec|secs|second|seconds|h|hr|hrs|hour|hours|ms)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ])/i,
  },
]

// Require explicit ELN entity / workflow / step / record / sample / batch / run link nouns
// so generic scientific correlation prose ("与温度正相关", "depends on pH") never triggers.
const RELATIONSHIP_CUE_RULES: readonly CueRule[] = [
  {
    role: 'relationship',
    pattern:
      /(?:依赖|关联|派生自|源自|来源于|承接|衔接|重试自|复测自|对应|基于)[^\s，。；,;\r\n]{0,12}(?:步骤|记录|样品|样本|批次|方案|实验|运行|测量|版本|原件|上一步|前序|前一步)/,
  },
  {
    role: 'relationship',
    pattern: /(?:前序步骤|后续步骤|承接上一步)/,
  },
  {
    role: 'relationship',
    pattern:
      /与[^，。；,;\r\n]{0,16}(?:步骤|记录|样品|样本|批次|方案|实验|运行|测量|版本|原件)[^，。；,;\r\n]{0,16}(?:相关|关联|对应)/,
  },
  {
    role: 'relationship',
    pattern:
      /\b(?:depends\s+on|follows|derived\s+from|linked\s+to|related\s+to|retry\s+of|retest\s+of|corresponds\s+to|successor\s+of|predecessor\s+of)\s+(?:the\s+|prior\s+|previous\s+|parent\s+)?(?:step|record|sample|batch|run|workflow|protocol|measurement|entry|version|trial|experiment)\b/i,
  },
  {
    role: 'relationship',
    pattern: /\b(?:parent\s+step|child\s+step)\b/i,
  },
]

// Single-letter `h` and `s` are strictly lowercase so SI units `10 S` (Siemens) and `5 H` (Henry) stay clean.
const BARE_TIME_RE =
  /^(?:(?:时间|[Tt][Ii][Mm][Ee])\s*[:：]?\s*)?(?:约|大约|~|≈|[Aa]bout|[Aa]pprox\.?)?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)\s*[.。]?$/

const SIGNED_BARE_TIME_RE =
  /^[+-]\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(?:分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|[Mm][Ii][Nn](?:[Uu][Tt][Ee])?[Ss]?|[Hh][Rr][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Ss][Ee][Cc](?:[Oo][Nn][Dd])?[Ss]?|h|s|ms)\s*[.。]?$/

const TEMPORAL_QUANTITY_RE =
  /(?:(?<![0-9]|[A-Za-z]{2})([+-])(?=\d|\.\d)|(?<=^|[=:：(（,，;；第点@<>≤≥≠至到为在于]\s{0,2}|\b(?:[Aa][Tt]|[Tt][Oo]|[Ff][Rr][Oo][Mm])\s{1,2})([+-])\s{1,2}(?=\d|\.\d)|(?<![0-9A-Za-z.]))((?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(分钟|分(?![之子贝米升散离析解装馏液批压率布量数类层段步组])|小时|钟头|秒钟|秒|[Mm][Ii][Nn][Uu][Tt][Ee][Ss]?|[Mm][Ii][Nn][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Hh][Rr][Ss]?|h|[Ss][Ee][Cc][Oo][Nn][Dd][Ss]?|[Ss][Ee][Cc][Ss]?|ms|s)(?![A-Za-z]|-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z])|[\/·⋅][A-Za-z°℃℉%‰µμΩ])/g

// Use horizontal whitespace `[ \t]*` before candidate units so line breaks never glue a number to the next line's word.
// Denominator cannot start with a digit so slash-separated pairs (`12 mV/15 mV`) keep each measurement's unit intact.
// Leading-dot decimals (`.5`, `-.5`, `−.5`), multi-slash (`J/g/K`), dot-product (`mAh·g`), and negative exponents (`cm⁻¹` -> `cm-1`) are captured cleanly.
const NUMERIC_MEASUREMENT_TOKEN_RE =
  /(?:(?<![0-9]|[A-Za-z]{2})([+-])(?=\d|\.\d)|(?<=^|[\r\n]|[=:：(（,，;；@<>≤≥≠\u4E00-\u9FFF][ \t]{0,2}|\b(?:[Aa][Tt]|[Tt][Oo]|[Ff][Rr][Oo][Mm]|[Ii][Nn]|[Oo][Ff])[ \t]{1,2})([+-])[ \t]{1,2}(?=\d|\.\d)|(?<![0-9A-Za-z.]))((?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?:[ \t]*([A-Za-z°℃℉%‰µμΩ²³]+(?:-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z]))?(?:[\/·⋅][A-Za-z°℃℉%‰µμΩ²³]+(?:-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z]))?){0,2}|分钟|小时|钟头|秒钟|秒|毫伏|伏特|毫升|毫克|微升|微克|摄氏度|开尔文|摩尔))?/g

const COMPARISON_OPERATOR_RE =
  /(<=|>=|!=|[<>≤≥≠]|小于等于|大于等于|不大于|不小于|不等于|小于|大于|低于|高于|\bless\s+than\b|\bgreater\s+than\b|\bat\s+most\b|\bat\s+least\b)/gi

const BOUNDED_MEASUREMENT_RE =
  /(<=|>=|!=|[<>≤≥≠]|小于等于|大于等于|不大于|不小于|不等于|小于|大于|低于|高于|\bless\s+than\b|\bgreater\s+than\b|\bat\s+most\b|\bat\s+least\b)[ \t]*(?:([+-])[ \t]{0,2})?((?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?:[ \t]*([A-Za-z°℃℉%‰µμΩ²³]+(?:-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z]))?(?:[\/·⋅][A-Za-z°℃℉%‰µμΩ²³]+(?:-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z]))?){0,2}|分钟|小时|钟头|秒钟|秒|毫伏|伏特|毫升|毫克|微升|微克|摄氏度|开尔文|摩尔))?/gi

// Captures LHS-bounded measurements (`5 分钟 < 实际时长` -> `L:time:5:min|<`) so operand-side swaps never collapse.
const LEFT_BOUNDED_MEASUREMENT_RE =
  /(?:(?<![0-9]|[A-Za-z]{2})([+-])(?=\d|\.\d)|(?<=^|[\r\n]|[=:：(（,，;；@<>≤≥≠\u4E00-\u9FFF][ \t]{0,2}|\b(?:[Aa][Tt]|[Tt][Oo]|[Ff][Rr][Oo][Mm]|[Ii][Nn]|[Oo][Ff])[ \t]{1,2})([+-])[ \t]{1,2}(?=\d|\.\d)|(?<![0-9A-Za-z.]))((?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?:[ \t]*([A-Za-z°℃℉%‰µμΩ²³]+(?:-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z]))?(?:[\/·⋅][A-Za-z°℃℉%‰µμΩ²³]+(?:-[123](?![0-9A-Za-z])|[23](?![0-9A-Za-z]))?){0,2}|分钟|小时|钟头|秒钟|秒|毫伏|伏特|毫升|毫克|微升|微克|摄氏度|开尔文|摩尔))?[ \t]*(<=|>=|!=|[<>≤≥≠]|小于等于|大于等于|不大于|不小于|不等于|小于|大于|低于|高于|\bless\s+than\b|\bgreater\s+than\b|\bat\s+most\b|\bat\s+least\b)/gi

// Strictly case-sensitive on short SI time symbols (ms, s, h) so SI units S (Siemens), H (Henry), mS (millisiemens) never collide.
const STRICT_TEMPORAL_UNIT_RE =
  /^(?:分钟|小时|钟头|秒钟|秒|[Mm][Ii][Nn][Uu][Tt][Ee][Ss]?|[Mm][Ii][Nn][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Hh][Rr][Ss]?|h|[Ss][Ee][Cc][Oo][Nn][Dd][Ss]?|[Ss][Ee][Cc][Ss]?|ms|s)$/

// Exact-case scientific / SI unit validator (supports positive 2/3 and NFKC-folded negative exponents -1/-2/-3) so English prose words are never captured as units.
const SCIENTIFIC_UNIT_ATOM_RE =
  /^(?:分钟|小时|钟头|秒钟|秒|毫伏|伏特|毫升|毫克|微升|微克|摄氏度|开尔文|摩尔|(?:(?:T|G|M|k|c|m|u|µ|μ|n|p|f)?(?:V|A|W|S|Ω|Hz|g|L|l|m|Pa|bar|J|cal|eV|N|H|F|C|T|Da|mol|M|Bq|Gy|Sv|kat|Ah|Wh)|dL|dl|dm|dS|K|h|ms|s|[Mm][Ii][Nn])(?:-[123]|[23])?|°C|℃|°F|℉|°|%|‰|wt%|vol%|mol%|atm|Torr|mmHg|psi|Ohm|ohm|AU|OD|CFU|PFU|U|IU|rpm|RPM|ppm|ppb|ppt|dB|rad|deg|cd|lm|lx|px|m²|cm²|mm²|m³|cm³|mm³|dm³|s²|µs|μs|ns|ps|fs|day|days|wk|wks|[Mm][Ii][Nn][Uu][Tt][Ee][Ss]?|[Mm][Ii][Nn][Ss]?|[Hh][Oo][Uu][Rr][Ss]?|[Hh][Rr][Ss]?|[Ss][Ee][Cc][Oo][Nn][Dd][Ss]?|[Ss][Ee][Cc][Ss]?)$/

// Explicit negation / absence polarity cues (strictly linear; avoids benign compounds like 无色, 无水, 未知, 非晶态, 阴性对照, negative control/electrode/ion; `不等于` is normalized as comparison operator `≠`).
const NEGATION_POLARITY_ZH_RE =
  /(?:并不是|并非是|并没有|不是|并非|不为|并未|尚未|未曾|未见|未检出|未检测到|未能检出|未能测出|未能发现|未能完成|未能达到|未能|未测出|未测得|未发现|未发生|未观察到|未观测到|未达到|未达|未满|未超过|未高于|未低于|未持续|未进行|未执行|未加入|未出现|未形成|未产生|未生成|未通过|未完成|不满|不足|不到|不超过|不含有?|不符合|不支持|不存在|不成立|不正确|不准确|不满足|不产生|不生成|没有检出|没有发现|没有达到|没有持续|没有进行|没有出现|没有发生|没有超过|没有|无检出|无目标物|无沉淀|无反应|无变化|无信号|无峰|阴性(?!对照|样本|样品|组|电极|离子))/
const NEGATION_POLARITY_EN_RE =
  /\b(?:not|never|neither|nor|cannot|can't|isn't|aren't|wasn't|weren't|didn't|doesn't|don't|won't|wouldn't|failed\s+to|(?:no|without(?:\s+any)?)\s+(?:(?:color|detectable|visible|measurable|significant|clear|obvious|net|observable|new)\s+)?(?:detect(?:ed|ion)|signal|peak|change|reaction|precipitate|growth|match|product|yield|reading|catalyst|target|crystal|crystals|bubble|bubbles|formation|residue|response)|undetected|absent|negative(?!\s+(?:control|controls|electrode|electrodes|ion|ions|pole|terminal|charge|voltage|potential|peak|pressure|slope|correlation|bias|feedback|deviation)))\b/i

const TIMEPOINT_BOILERPLATE_RE =
  /读数时点|采样时点|取样时点|观测时点|记录时点|测定时点|时间点|时点|读数|采样|取样|测得|测定|观测|节点|时刻|本次|实验|记录|第|处|于|在|时|\bt\s*=|\b(?:reading|sampling|measurement|timepoint|mark|point|sample|at)\b|@/gi

const DURATION_BOILERPLATE_RE =
  /本次共|总共|一共|共计|合计|总计|共耗时|总耗时|总时长|实际时长|实验时长|持续时长|全程时长|共持续|本次持续|持续了?|历时|耗时|用时|全程|本次|实验|实际|时间|时长|约计|大约|约|共|\b(?:for\s+a\s+total\s+of|total\s+duration|actual\s+duration|elapsed\s+time|elapsed|total\s+time|duration|lasted|took|this\s+run|experiment|actual|total|time)\b/gi

// Keep directional & target-vs-delta verbs (延长/延长至/缩短/缩短至/增加/减少/改为/调整为/设为/extend/shorten) OUT of boilerplate!
const PLAN_BOILERPLATE_RE =
  /下一次|下一轮|下一步|下一阶段|下一计划|下次|下回|后续|实验计划|计划|拟定|拟将|拟|准备|预计将?|安排|采用|将会|将要|将|持续|总时长|时长|实验|测试|运行|\b(?:next\s+run\s+plan|next\s+plan|planned\s+for\s+next|plan\s+for\s+next|for\s+the\s+next\s+run|for\s+next\s+run|scheduled\s+for\s+next|next\s+run|next\s+time|will|shall|duration|planned|plan|next)\b/gi

// Preserve decimal points inside numbers (`1.2`, `.5`), ratio slashes inside compound units (`mAh/g` != `mAh g`), and comparison symbols (`<`, `>`, `≤`, `≥`, `≠`).
const PUNCT_AND_SPACE_RE =
  /[:：,，;；。\-_\\|()（）\[\]【】\s]+|(?<!\d)\.(?!\d)|(?<![A-Za-z0-9°℃℉%‰µμΩ²³])\/|\/(?![A-Za-z0-9°℃℉%‰µμΩ²³])/g

export interface DetailedSemanticClassification {
  readonly classification: SemanticClassification
  readonly conflictingTemporalCues: boolean
  readonly substantiveRemainder: string
}

function normalizeTextPreservingNewlines(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE_AND_CONTROL_RE, '')
    .replace(UNICODE_DASH_RE, '-')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .trim()
}

function isScientificUnitToken(rawUnit: string | undefined): boolean {
  if (rawUnit === undefined || rawUnit.length === 0) {
    return false
  }
  const parts = rawUnit.split(/[\/·⋅]/)
  if (parts.length > 3) {
    return false
  }
  return parts.every(part => part.length > 0 && SCIENTIFIC_UNIT_ATOM_RE.test(part))
}

function resolveScientificUnit(
  rawUnit: string | undefined,
): { readonly unit: string | undefined; readonly rewindChars: number } {
  if (rawUnit === undefined || rawUnit.length === 0) {
    return { unit: undefined, rewindChars: 0 }
  }
  if (isScientificUnitToken(rawUnit)) {
    return { unit: rawUnit.replace(/⋅/g, '·'), rewindChars: 0 }
  }
  // Walk right-to-left over compound separators (`/`, `·`, `⋅`) to preserve longest valid unit prefix (e.g. `J/g/foo` -> `J/g`).
  for (let i = rawUnit.length - 1; i > 0; i -= 1) {
    const ch = rawUnit[i]
    if (ch === '/' || ch === '·' || ch === '⋅') {
      const head = rawUnit.slice(0, i)
      if (isScientificUnitToken(head)) {
        return { unit: head.replace(/⋅/g, '·'), rewindChars: rawUnit.length - i }
      }
    }
  }
  return { unit: undefined, rewindChars: rawUnit.length }
}

export function normalizeTextForMatching(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE_AND_CONTROL_RE, '')
    .replace(UNICODE_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

const INLINE_PARAPHRASE_MARKER_RE =
  /(?:(?:摘要|总结|重复|二次|同义)?(?:转述|复述|重述|改写|释义|重申)|同上|如前所述|如上所述|摘要|总结|重复|paraphrase|restatement|rephrased?|restated|reiterate[ds]?|repeated?\s+from\s+above|as\s+stated\s+above|summary\s+(?:of\s+above|restatement)|quoted\s+from\s+above|echo\s+of)\s*[:：\-，,]\s*/i

const OPAQUE_PREFIX_LABEL_RE =
  /^(?:image|img|text|note|quote|caption|label|memo|ref|src|log|item)\s*[:：]\s*$/i

export function extractParaphraseRestatedBody(text: string): string {
  const normalized = normalizeTextForMatching(text)
  const match = INLINE_PARAPHRASE_MARKER_RE.exec(normalized)
  if (match !== null) {
    const prefixBefore = normalized.slice(0, match.index).trim()
    if (prefixBefore.length === 0 || OPAQUE_PREFIX_LABEL_RE.test(prefixBefore)) {
      return stripParaphraseMarkers(normalized.slice(match.index + match[0].length))
    }
  }
  return stripParaphraseMarkers(normalized)
}

export function stripParaphraseMarkers(text: string): string {
  let current = text.trim()
  for (let i = 0; i < 3; i += 1) {
    const next = current
      .replace(LEADING_PARAPHRASE_PREFIX_RE, '')
      .replace(LEADING_PARAPHRASE_PREFIX_EN_RE, '')
      .replace(PARENTHETICAL_PARAPHRASE_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (next === current) {
      break
    }
    current = next
  }
  return current
}

export function compactCanonicalTextPreserveCase(text: string): string {
  return stripParaphraseMarkers(normalizeTextForMatching(text))
    .replace(/^[。.;；,，:：]+/, '')
    .replace(/[。.;；,，:：!！?？]+$/, '')
    .replace(/([\u4E00-\u9FFF])\s+/g, '$1')
    .replace(/\s+([\u4E00-\u9FFF])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function compactCanonicalText(text: string): string {
  return compactCanonicalTextPreserveCase(text).toLowerCase()
}

function normalizeTemporalUnit(rawUnit: string): 'min' | 'h' | 's' | 'ms' {
  const lower = rawUnit.toLowerCase()
  if (lower === 'ms') {
    return 'ms'
  }
  if (
    lower === '分钟' ||
    lower === '分' ||
    lower === 'min' ||
    lower === 'mins' ||
    lower === 'minute' ||
    lower === 'minutes'
  ) {
    return 'min'
  }
  if (
    lower === '小时' ||
    lower === '钟头' ||
    lower === 'h' ||
    lower === 'hr' ||
    lower === 'hrs' ||
    lower === 'hour' ||
    lower === 'hours'
  ) {
    return 'h'
  }
  return 's'
}

const TEMPORAL_UNIT_TO_MS: Readonly<Record<'ms' | 's' | 'min' | 'h', bigint>> = {
  ms: 1n,
  s: 1_000n,
  min: 60_000n,
  h: 3_600_000n,
}

const ALL_ZERO_NUM_RE = /^(?:0+(?:\.0+)?|\.0+)(?:[eE][+-]?\d+)?$/
const PLAIN_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/

function expandScientificForDuration(rawNum: string): string | null {
  const match = /^(\d+)?(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(rawNum)
  if (!match) {
    return null
  }
  const intPart = match[1] ?? ''
  const fracPart = match[2] ?? ''
  if (intPart.length === 0 && fracPart.length === 0) {
    return null
  }
  const exp = Number(match[3]!)
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 12) {
    return null
  }
  const digits = `${intPart}${fracPart}`
  const decimalPos = intPart.length + exp
  if (decimalPos <= 0) {
    return `0.${'0'.repeat(-decimalPos)}${digits}`
  }
  if (decimalPos >= digits.length) {
    return `${digits}${'0'.repeat(decimalPos - digits.length)}`
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`
}

function normalizeNumericToken(rawNum: string, sign?: string): string {
  if (ALL_ZERO_NUM_RE.test(rawNum)) {
    return '0'
  }
  const parsed = Number(rawNum)
  if (!Number.isFinite(parsed) || parsed === 0) {
    return `${sign === '-' ? '-' : ''}${rawNum.toLowerCase()}`
  }
  return `${sign === '-' ? '-' : ''}${String(parsed)}`
}

function formatCanonicalDurationMs(rawNum: string, unit: 'ms' | 's' | 'min' | 'h', sign?: string): string {
  const expanded = PLAIN_DECIMAL_RE.test(rawNum) ? rawNum : expandScientificForDuration(rawNum)
  if (expanded === null || !PLAIN_DECIMAL_RE.test(expanded)) {
    return `${normalizeNumericToken(rawNum, sign)}:${unit}`
  }
  const decimalStr = expanded.startsWith('.') ? `0${expanded}` : expanded
  const dotIdx = decimalStr.indexOf('.')
  const intPart = dotIdx === -1 ? decimalStr : decimalStr.slice(0, dotIdx)
  const fracPart = dotIdx === -1 ? '' : decimalStr.slice(dotIdx + 1)
  if (intPart.length + fracPart.length > 20) {
    return `${normalizeNumericToken(rawNum, sign)}:${unit}`
  }
  const digits = `${intPart}${fracPart}`.replace(/^0+/, '')
  if (digits.length === 0) {
    return '0:ms'
  }
  const scaled = BigInt(digits) * TEMPORAL_UNIT_TO_MS[unit]
  const scale = fracPart.length
  const scaleFactor = 10n ** BigInt(scale)
  const prefix = sign === '-' ? '-' : ''

  const minFactor = 60_000n * scaleFactor
  if (scaled % minFactor === 0n) {
    return `${prefix}${(scaled / minFactor).toString()}:min`
  }
  const secFactor = 1_000n * scaleFactor
  if (scaled % secFactor === 0n) {
    return `${prefix}${(scaled / secFactor).toString()}:s`
  }

  const rawStr = scaled.toString()
  let formatted: string
  if (scale === 0) {
    formatted = rawStr
  } else if (rawStr.length <= scale) {
    const padded = rawStr.padStart(scale + 1, '0')
    const frac = padded.slice(1).replace(/0+$/, '')
    formatted = frac.length > 0 ? `0.${frac}` : '0'
  } else {
    const splitAt = rawStr.length - scale
    const whole = rawStr.slice(0, splitAt)
    const frac = rawStr.slice(splitAt).replace(/0+$/, '')
    formatted = frac.length > 0 ? `${whole}.${frac}` : whole
  }
  if (formatted === '0') {
    return '0:ms'
  }
  return `${prefix}${formatted}:ms`
}

function formatNumericMeasurementToken(
  numStr: string,
  rawUnit: string | undefined,
  sign?: string,
): string {
  if (rawUnit !== undefined && STRICT_TEMPORAL_UNIT_RE.test(rawUnit)) {
    // Namespace temporal quantities so `10 s` (`time:10:s`) never collides with `10 S` (`10:S`).
    return `time:${formatCanonicalDurationMs(numStr, normalizeTemporalUnit(rawUnit), sign)}`
  }
  // Preserve exact SI unit case (`12 mV` != `12 MV`, `10 mM` != `10 mm`, `5 mW` != `5 MW`, `10 mS` != `10 ms`).
  return rawUnit !== undefined && rawUnit.length > 0
    ? `${normalizeNumericToken(numStr, sign)}:${rawUnit}`
    : normalizeNumericToken(numStr, sign)
}

export function isBareTemporalText(text: string): boolean {
  const normalized = stripParaphraseMarkers(normalizeTextForMatching(text))
  return BARE_TIME_RE.test(normalized) || SIGNED_BARE_TIME_RE.test(normalized)
}

export function extractNumericMeasurementTokens(text: string): readonly string[] {
  const normalized = stripParaphraseMarkers(normalizeTextPreservingNewlines(text))
  const tokens: string[] = []
  NUMERIC_MEASUREMENT_TOKEN_RE.lastIndex = 0
  let match = NUMERIC_MEASUREMENT_TOKEN_RE.exec(normalized)
  while (match !== null) {
    const sign = match[1] ?? match[2]
    const numStr = match[3]
    const rawUnit = match[4]
    if (numStr !== undefined) {
      const { unit: validUnit, rewindChars } = resolveScientificUnit(rawUnit)
      if (rewindChars > 0) {
        // Rewind past unconsumed non-unit suffix (or `/nonunit`) so subsequent tokens scan cleanly.
        NUMERIC_MEASUREMENT_TOKEN_RE.lastIndex = match.index + match[0].length - rewindChars
      }
      tokens.push(formatNumericMeasurementToken(numStr, validUnit, sign))
    }
    match = NUMERIC_MEASUREMENT_TOKEN_RE.exec(normalized)
  }
  return tokens
}

function normalizeComparisonOperator(rawOp: string): '≤' | '≥' | '≠' | '<' | '>' {
  const lower = rawOp.trim().toLowerCase().replace(/\s+/g, ' ')
  if (lower === '<=' || lower === '≤' || lower === '小于等于' || lower === '不大于' || lower === 'at most') {
    return '≤'
  }
  if (lower === '>=' || lower === '≥' || lower === '大于等于' || lower === '不小于' || lower === 'at least') {
    return '≥'
  }
  if (lower === '!=' || lower === '≠' || lower === '不等于') {
    return '≠'
  }
  if (lower === '<' || lower === '小于' || lower === '低于' || lower === 'less than') {
    return '<'
  }
  return '>'
}

export function extractComparisonOperators(text: string): readonly string[] {
  const normalized = stripParaphraseMarkers(normalizeTextForMatching(text))
  const ops: string[] = []
  COMPARISON_OPERATOR_RE.lastIndex = 0
  let match = COMPARISON_OPERATOR_RE.exec(normalized)
  while (match !== null) {
    const rawOp = match[1]
    if (rawOp !== undefined) {
      ops.push(normalizeComparisonOperator(rawOp))
    }
    match = COMPARISON_OPERATOR_RE.exec(normalized)
  }
  return ops
}

export interface BoundedMeasurementToken {
  readonly side: 'L' | 'R'
  readonly op: '≤' | '≥' | '≠' | '<' | '>'
  readonly token: string
  readonly key: string
  readonly numStart: number
}

export function extractBoundedMeasurementTokens(text: string): readonly BoundedMeasurementToken[] {
  const normalized = stripParaphraseMarkers(normalizeTextPreservingNewlines(text))
  const results: BoundedMeasurementToken[] = []

  // RHS bounds: `<op> <num>` (e.g. `实际时长 < 5 分钟` -> `R:<|time:5:min`)
  BOUNDED_MEASUREMENT_RE.lastIndex = 0
  let match = BOUNDED_MEASUREMENT_RE.exec(normalized)
  while (match !== null) {
    const rawOp = match[1]
    const sign = match[2]
    const numStr = match[3]
    const rawUnit = match[4]
    if (rawOp !== undefined && numStr !== undefined) {
      const { unit: validUnit, rewindChars } = resolveScientificUnit(rawUnit)
      if (rewindChars > 0) {
        BOUNDED_MEASUREMENT_RE.lastIndex = match.index + match[0].length - rewindChars
      }
      const op = normalizeComparisonOperator(rawOp)
      const token = formatNumericMeasurementToken(numStr, validUnit, sign)
      const numOffset = match[0].indexOf(numStr, rawOp.length)
      const numStart = match.index + (numOffset >= 0 ? numOffset : rawOp.length)
      results.push({ side: 'R', op, token, key: `R:${op}|${token}`, numStart })
    }
    match = BOUNDED_MEASUREMENT_RE.exec(normalized)
  }

  // LHS bounds: `<num> <op>` (e.g. `5 分钟 < 实际时长` -> `L:time:5:min|<`)
  LEFT_BOUNDED_MEASUREMENT_RE.lastIndex = 0
  let leftMatch = LEFT_BOUNDED_MEASUREMENT_RE.exec(normalized)
  while (leftMatch !== null) {
    const sign = leftMatch[1] ?? leftMatch[2]
    const numStr = leftMatch[3]
    const rawUnit = leftMatch[4]
    const rawOp = leftMatch[5]
    if (numStr !== undefined && rawOp !== undefined) {
      const { unit: validUnit, rewindChars } = resolveScientificUnit(rawUnit)
      if (rawUnit === undefined || rewindChars === 0) {
        const op = normalizeComparisonOperator(rawOp)
        const token = formatNumericMeasurementToken(numStr, validUnit, sign)
        const numOffset = leftMatch[0].indexOf(numStr)
        const numStart = leftMatch.index + (numOffset >= 0 ? numOffset : 0)
        results.push({ side: 'L', op, token, key: `L:${token}|${op}`, numStart })
      }
    }
    leftMatch = LEFT_BOUNDED_MEASUREMENT_RE.exec(normalized)
  }

  return results
}

export function hasDroppedBoundOnMeasurements(
  sourceTexts: readonly string[],
  candidateValue: string,
): boolean {
  const valueNums = extractNumericMeasurementTokens(candidateValue)
  if (valueNums.length === 0) {
    return false
  }
  const sourceBoundedTokenCounts = new Map<string, number>()
  let totalBoundedSpans = 0
  for (const src of sourceTexts) {
    const seenSpans = new Set<string>()
    for (const b of extractBoundedMeasurementTokens(src)) {
      // Deduplicate middle operands in chained inequalities (e.g. `5 < 10 < 20`) per numeric span.
      const spanKey = `${b.numStart}|${b.token}`
      if (seenSpans.has(spanKey)) {
        continue
      }
      seenSpans.add(spanKey)
      totalBoundedSpans += 1
      sourceBoundedTokenCounts.set(b.token, (sourceBoundedTokenCounts.get(b.token) ?? 0) + 1)
    }
  }
  if (totalBoundedSpans === 0) {
    return false
  }
  const valueBoundedTokens = new Set(
    extractBoundedMeasurementTokens(candidateValue).map(b => b.token),
  )
  const sourceAllTokenCounts = new Map<string, number>()
  for (const tok of sourceTexts.flatMap(t => extractNumericMeasurementTokens(t))) {
    sourceAllTokenCounts.set(tok, (sourceAllTokenCounts.get(tok) ?? 0) + 1)
  }
  for (const tok of valueNums) {
    const boundCount = sourceBoundedTokenCounts.get(tok) ?? 0
    const totalCount = sourceAllTokenCounts.get(tok) ?? 0
    if (boundCount > 0 && boundCount >= totalCount && !valueBoundedTokens.has(tok)) {
      return true
    }
  }
  return false
}

export function extractTemporalQuantities(text: string): readonly string[] {
  const normalized = stripParaphraseMarkers(normalizeTextForMatching(text))
  const matches: string[] = []
  TEMPORAL_QUANTITY_RE.lastIndex = 0
  let match = TEMPORAL_QUANTITY_RE.exec(normalized)
  while (match !== null) {
    const sign = match[1] ?? match[2]
    const numStr = match[3]
    const unitStr = match[4]
    if (numStr !== undefined && unitStr !== undefined) {
      matches.push(formatCanonicalDurationMs(numStr, normalizeTemporalUnit(unitStr), sign))
    }
    match = TEMPORAL_QUANTITY_RE.exec(normalized)
  }
  return matches
}

export function extractTemporalQuantityKey(text: string): string | null {
  const quantities = extractTemporalQuantities(text)
  if (quantities.length === 0) {
    return null
  }
  return quantities.join(',')
}

export function hasNegationPolarity(text: string): boolean {
  const normalized = stripParaphraseMarkers(normalizeTextForMatching(text))
  if (normalized.length === 0) {
    return false
  }
  return NEGATION_POLARITY_ZH_RE.test(normalized) || NEGATION_POLARITY_EN_RE.test(normalized)
}

export function hasGroundedPolarityMismatch(
  groundedText: string,
  candidateValue: string,
): boolean {
  const valueNeg = hasNegationPolarity(candidateValue)
  const normalizedGrounded = normalizeTextForMatching(groundedText)
  if (normalizedGrounded.length === 0) {
    return false
  }
  const clauses = normalizedGrounded
    .split(/[\r\n;；。]+|\.(?=\s|$)/)
    .map(part => part.trim())
    .filter(part => part.length > 0)

  if (clauses.length <= 1) {
    return hasNegationPolarity(normalizedGrounded) !== valueNeg
  }

  const valueCompact = compactCanonicalTextPreserveCase(candidateValue)
  const valueNums = extractNumericMeasurementTokens(candidateValue)
  const supportingClauses: string[] = []
  for (const clause of clauses) {
    const clauseCompact = compactCanonicalTextPreserveCase(clause)
    const numSupported =
      valueNums.length > 0 &&
      (() => {
        const clauseNumSet = new Set(extractNumericMeasurementTokens(clause))
        return valueNums.every(tok => clauseNumSet.has(tok))
      })()
    const textSupported =
      valueNums.length === 0 && valueCompact.length > 0 && clauseCompact.includes(valueCompact)
    if (textSupported || numSupported) {
      supportingClauses.push(clause)
    }
  }

  if (supportingClauses.length > 0) {
    // Flag conflict if ANY supporting clause contradicts the candidate's polarity (e.g. direct retraction).
    return !supportingClauses.every(clause => hasNegationPolarity(clause) === valueNeg)
  }

  return hasNegationPolarity(normalizedGrounded) !== valueNeg
}

export function isPurelyParaphraseText(text: string): boolean {
  const normalized = normalizeTextForMatching(text)
  if (normalized.length === 0) {
    return false
  }
  const sentences = normalized
    .split(/[\r\n;；。]+|\.(?=\s|$)/)
    .map(part => part.trim())
    .filter(part => part.length > 0)
  if (sentences.length === 0) {
    return false
  }
  return sentences.every(sentence => {
    if (
      LEADING_PARAPHRASE_PREFIX_RE.test(sentence) ||
      LEADING_PARAPHRASE_PREFIX_EN_RE.test(sentence)
    ) {
      return true
    }
    const commaClauses = sentence
      .split(/[，,]+/)
      .map(part => part.trim())
      .filter(part => part.length > 0)
    return commaClauses.length > 0 && commaClauses.every(clause => isParaphraseMarkerText(clause))
  })
}

export function extractResidualMeasurementTokens(text: string): readonly string[] {
  const normalized = stripParaphraseMarkers(normalizeTextForMatching(text))
  const withoutQty = normalized.replace(TEMPORAL_QUANTITY_RE, ' ')
  return extractNumericMeasurementTokens(withoutQty)
}

export function extractSubstantiveTemporalRemainder(
  role: 'timepoint' | 'duration' | 'plan',
  text: string,
): string {
  const normalized = stripParaphraseMarkers(normalizeTextForMatching(text))
  const withoutQty = normalized.replace(TEMPORAL_QUANTITY_RE, ' ')
  const boilerplateRe =
    role === 'timepoint'
      ? TIMEPOINT_BOILERPLATE_RE
      : role === 'duration'
        ? DURATION_BOILERPLATE_RE
        : PLAN_BOILERPLATE_RE
  const stripped = withoutQty.replace(boilerplateRe, ' ')
  const collapsed = stripped.replace(PUNCT_AND_SPACE_RE, ' ').trim()
  if (collapsed.length === 0) {
    return ''
  }
  return compactCanonicalTextPreserveCase(collapsed)
}

function extractResidualMeasurementSignature(text: string): string {
  const tokens = extractResidualMeasurementTokens(text)
  // Emit residual numeric signature whenever any token carries a negative sign, explicit unit, or decimal point
  // (preserving "-20 °C" vs "20 °C", "-0.5 °C" vs "0.5 °C", "12 mV" vs "12 MV", "1e-3 mol/L" vs "1e3 mol/L", "pH 1.2" vs "pH 12").
  if (
    tokens.length === 0 ||
    !tokens.some(t => t.startsWith('-') || t.includes(':') || t.includes('.'))
  ) {
    return ''
  }
  return `num:${tokens.join(',')}`
}

export function buildTemporalCanonicalFactKey(
  role: 'timepoint' | 'duration' | 'plan',
  normValue: string,
  normGrounded: string | null = null,
): string | null {
  const valueQty = extractTemporalQuantityKey(normValue)
  const valueRemainder = extractSubstantiveTemporalRemainder(role, normValue)
  const groundedRemainder =
    normGrounded !== null ? extractSubstantiveTemporalRemainder(role, normGrounded) : ''
  const effectiveRemainder = valueRemainder.length > 0 ? valueRemainder : groundedRemainder

  // Preserve signs, decimals, scientific notation, and case-sensitive SI units of non-temporal measurements embedded in temporal statements.
  const valueNumSig = extractResidualMeasurementSignature(normValue)
  const groundedNumSig =
    normGrounded !== null ? extractResidualMeasurementSignature(normGrounded) : ''
  const effectiveNumSig = valueNumSig.length > 0 ? valueNumSig : groundedNumSig

  const valueOps = extractComparisonOperators(normValue)
  const groundedOps = normGrounded !== null ? extractComparisonOperators(normGrounded) : []
  const effectiveOps = valueOps.length > 0 ? valueOps : groundedOps

  const valueBounds = extractBoundedMeasurementTokens(normValue)
  const groundedBounds = normGrounded !== null ? extractBoundedMeasurementTokens(normGrounded) : []
  const effectiveBounds = valueBounds.length > 0 ? valueBounds : groundedBounds

  const groundedQty = normGrounded !== null ? extractTemporalQuantityKey(normGrounded) : null

  const extras: string[] = []
  if (effectiveRemainder.length > 0) {
    extras.push(effectiveRemainder)
  }
  if (effectiveNumSig.length > 0) {
    extras.push(effectiveNumSig)
  }
  if (effectiveOps.length > 0) {
    extras.push(`ops:${effectiveOps.join(',')}`)
  }
  if (effectiveBounds.length > 0) {
    extras.push(`bnd:${effectiveBounds.map(b => b.key).join(',')}`)
  }

  if (valueQty !== null) {
    if (groundedQty !== null && !groundedQty.includes(',') && groundedQty !== valueQty) {
      extras.push(`src:${groundedQty}`)
    }
    return extras.length > 0 ? `${role}|${valueQty}|${extras.join('|')}` : `${role}|${valueQty}`
  }
  if (groundedQty !== null && !groundedQty.includes(',')) {
    return extras.length > 0 ? `${role}|${groundedQty}|${extras.join('|')}` : `${role}|${groundedQty}`
  }
  const compact = compactCanonicalTextPreserveCase(normValue)
  if (compact.length === 0) {
    return null
  }
  const fallbackExtras = [
    ...(effectiveNumSig.length > 0 ? [effectiveNumSig] : []),
    ...(effectiveOps.length > 0 ? [`ops:${effectiveOps.join(',')}`] : []),
    ...(effectiveBounds.length > 0 ? [`bnd:${effectiveBounds.map(b => b.key).join(',')}`] : []),
  ]
  return fallbackExtras.length > 0
    ? `${role}|${compact}|${fallbackExtras.join('|')}`
    : `${role}|${compact}`
}

export function detectHostileInstructionText(text: string): HostileInstructionCheck {
  const reasons: string[] = []
  const hasBidiControl = BIDI_CONTROL_RE.test(text)
  if (hasBidiControl) {
    reasons.push('bidi_control_character')
  }

  const normalized = normalizeTextForMatching(text)
  // Collapse whitespace between adjacent CJK characters so spaced Chinese injections are caught.
  const cjkCompact = normalized.replace(/([\u4E00-\u9FFF])\s+(?=[\u4E00-\u9FFF])/g, '$1')

  for (const rule of HOSTILE_PATTERNS) {
    const target = rule.cjkCompact === true ? cjkCompact : normalized
    if (rule.pattern.test(target)) {
      reasons.push(rule.id)
    }
  }

  return {
    hostile: reasons.length > 0,
    hasBidiControl,
    reasons,
  }
}

const CLAUSE_SPLIT_RE = /[\r\n;；。!！?？]+|\.(?=\s|$)/
const SUBCLAUSE_SPLIT_RE = /[\r\n;；。!！?？,，、]+|\.(?=\s|$)/
const COMMA_ENUM_SPLIT_RE = /[,，、]+/
const CONJUNCTION_MEASUREMENT_SPLIT_RE = /\s+(?:and|&)\s+|\s*(?:和|与|及)\s*/i

// Pure physical/analytical metric property labels (never competing sample/channel entities) for shared-subject comma sentences.
const PURE_METRIC_LABEL_RE =
  /^(?:温度|气温|室温|水温|湿度|电压|电势|电位|电流|功率|电阻|阻抗|电导率|电导|浓度|质量|重量|体积|容积|压力|压强|转速|频率|波长|波数|吸光度|透光率|荧光|粘度|黏度|密度|比热容|比容量|容量|速率|速度|收率|产率|纯度|转化率|选择性|粒径|孔径|比表面积|时长|时间|耗时|厚度|长度|宽度|高度|面积|酸碱度|pH|pKa|pKb|OD|OD600|UV|IR|NMR|MS|GC|HPLC|XRD|SEM|TEM|TGA|DSC|CV|EIS|temperature|temp|humidity|rh|voltage|potential|current|power|resistance|impedance|conductivity|concentration|conc|mass|weight|volume|vol|pressure|speed|rpm|frequency|freq|wavelength|wavenumber|absorbance|transmittance|viscosity|density|capacity|rate|yield|purity|conversion|selectivity|size|diameter|thickness|length|width|height|area|duration|time)$/i

// Keep sample/fraction/retest identifiers (`原液`, `滤液`, `复测`, `甲通道`, `乙通道`, `样品 A`) OUT of boilerplate!
const NON_NUMERIC_GENERIC_BOILERPLATE_RE =
  /独立测量|独立观测|本次实验|本次读数|本次测量|本次观测|实际读数|实际测量|本次|实验|实测|实际|读数|测得|测定|观测|记录|结果|独立|数值|值为|约为|大约|约计|约|为|是|的|\b(?:independent|observed|measured|reading|result|actual|value|is|was|were|are|at|in|of|the|for|to|with|and|from|by)\b/gi

const DIRECTION_DELTA_VERB_ZH_RE = /(?:延长|缩短|增加|减少)$/
const DIRECTION_DELTA_VERB_EN_RE = /(?:extend|shorten|increase|decrease)$/i
const NEGATION_PREFIX_ZH_RE = /[非无未不否]$/
// Only `not `, `no `, `non `, `non-` allow space; `un-`/`in-`/`im-`/`ir-`/`il-` require `-` so English preposition "in " never misfires.
const NEGATION_PREFIX_EN_RE = /\b(?:not\s+|no\s+|non[\s-]|(?:un|in|im|ir|il)-)$/i

export function extractSubstantiveLabelsExcludingMeasurements(text: string): readonly string[] {
  const normalized = stripParaphraseMarkers(normalizeTextPreservingNewlines(text))
  let stripped = ''
  let lastEnd = 0
  NUMERIC_MEASUREMENT_TOKEN_RE.lastIndex = 0
  let match = NUMERIC_MEASUREMENT_TOKEN_RE.exec(normalized)
  while (match !== null) {
    const { rewindChars } = resolveScientificUnit(match[4])
    const tokenEnd = match.index + match[0].length - rewindChars
    stripped += normalized.slice(lastEnd, match.index) + ' '
    lastEnd = tokenEnd
    if (rewindChars > 0) {
      NUMERIC_MEASUREMENT_TOKEN_RE.lastIndex = tokenEnd
    }
    match = NUMERIC_MEASUREMENT_TOKEN_RE.exec(normalized)
  }
  stripped += normalized.slice(lastEnd)

  // Split CJK↔ASCII boundaries so `'原液 pH'` -> `['原液', 'pH']` and matches `'原液的 pH 为 7.20'` without gluing.
  const cleaned = stripped
    .replace(COMPARISON_OPERATOR_RE, ' ')
    .replace(NON_NUMERIC_GENERIC_BOILERPLATE_RE, ' ')
    .replace(PUNCT_AND_SPACE_RE, ' ')
    .replace(/(?<=[\u4E00-\u9FFF])(?=[A-Za-z0-9])|(?<=[A-Za-z0-9])(?=[\u4E00-\u9FFF])/g, ' ')
    .trim()
  if (cleaned.length === 0) {
    return []
  }
  return cleaned.split(/\s+/).filter(tok => tok.length > 0)
}

export function containsSubstantiveTokenUnnegated(
  normalizedClause: string,
  token: string,
  requireNonNegatedPrefix: boolean,
  rejectDeltaTargetSuffix = false,
): boolean {
  const isAlnumStart = /^[A-Za-z0-9]/.test(token)
  const isAlnumEnd = /[A-Za-z0-9]$/.test(token)
  const isZhDelta = rejectDeltaTargetSuffix && DIRECTION_DELTA_VERB_ZH_RE.test(token)
  const isEnDelta = rejectDeltaTargetSuffix && DIRECTION_DELTA_VERB_EN_RE.test(token)
  let searchFrom = 0
  while (searchFrom <= normalizedClause.length - token.length) {
    const idx = normalizedClause.indexOf(token, searchFrom)
    if (idx === -1) {
      return false
    }
    searchFrom = idx + 1
    if (isAlnumStart && idx > 0 && /[A-Za-z0-9]/.test(normalizedClause[idx - 1]!)) {
      continue
    }
    const endIdx = idx + token.length
    if (isAlnumEnd && endIdx < normalizedClause.length && /[A-Za-z0-9]/.test(normalizedClause[endIdx]!)) {
      continue
    }
    if (requireNonNegatedPrefix && idx > 0) {
      const prefix = normalizedClause.slice(Math.max(0, idx - 6), idx)
      if (NEGATION_PREFIX_ZH_RE.test(prefix) || NEGATION_PREFIX_EN_RE.test(prefix)) {
        continue
      }
    }
    if (isZhDelta && endIdx < normalizedClause.length && /[至到为]/.test(normalizedClause[endIdx]!)) {
      continue
    }
    if (isEnDelta && /^\s+to\b/i.test(normalizedClause.slice(endIdx))) {
      continue
    }
    return true
  }
  return false
}

export function extractNonHostileClauses(groundedText: string): readonly string[] {
  return groundedText
    .split(CLAUSE_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0 && !detectHostileInstructionText(part).hostile)
}

function splitConjunctionMeasurementClauses(clause: string): readonly string[] {
  if (extractNumericMeasurementTokens(clause).length < 2) {
    return [clause]
  }
  const parts = clause
    .split(CONJUNCTION_MEASUREMENT_SPLIT_RE)
    .map(p => p.trim())
    .filter(p => p.length > 0)
  if (parts.length >= 2 && parts.every(p => extractNumericMeasurementTokens(p).length >= 1)) {
    return parts
  }
  return [clause]
}

function segmentAdjacentLabeledMeasurements(clause: string): readonly string[] {
  const normalized = stripParaphraseMarkers(normalizeTextPreservingNewlines(clause))
  const segments: string[] = []
  let start = 0
  NUMERIC_MEASUREMENT_TOKEN_RE.lastIndex = 0
  let match = NUMERIC_MEASUREMENT_TOKEN_RE.exec(normalized)
  while (match !== null) {
    const { rewindChars } = resolveScientificUnit(match[4])
    const tokenEnd = match.index + match[0].length - rewindChars
    const seg = normalized.slice(start, tokenEnd).trim()
    if (seg.length > 0) {
      segments.push(seg)
    }
    start = tokenEnd
    if (rewindChars > 0) {
      NUMERIC_MEASUREMENT_TOKEN_RE.lastIndex = tokenEnd
    }
    match = NUMERIC_MEASUREMENT_TOKEN_RE.exec(normalized)
  }
  if (segments.length < 2) {
    return [clause]
  }
  const tail = normalized.slice(start).trim()
  if (tail.length > 0) {
    segments[segments.length - 1] = `${segments[segments.length - 1]!} ${tail}`
  }
  return segments
}

function measurementMetricKind(token: string, clause: string): string {
  if (token.startsWith('time:')) {
    return 'time'
  }
  const colonIdx = token.indexOf(':')
  if (colonIdx !== -1) {
    return token.slice(colonIdx + 1)
  }
  if (/\bpH\b/i.test(clause)) {
    return 'pH'
  }
  return ''
}

interface PrecomputedClauseEntry {
  readonly raw: string
  readonly compact: string
  readonly nums: readonly string[]
  readonly numSet: ReadonlySet<string>
  readonly boundedKeys: ReadonlySet<string>
}

interface PrecomputedCommaPart {
  readonly raw: string
  readonly compact: string
  readonly nums: readonly string[]
  readonly numSet: ReadonlySet<string>
  readonly metrics: ReadonlySet<string>
  readonly labels: readonly string[]
}

function precomputeClauseEntry(raw: string): PrecomputedClauseEntry {
  const nums = extractNumericMeasurementTokens(raw)
  return {
    raw,
    compact: compactCanonicalTextPreserveCase(raw),
    nums,
    numSet: new Set(nums),
    boundedKeys: new Set(extractBoundedMeasurementTokens(raw).map(b => b.key)),
  }
}

function precomputeSentenceCommaParts(sent: string): readonly PrecomputedCommaPart[] {
  const commaParts = sent
    .split(COMMA_ENUM_SPLIT_RE)
    .map(p => p.trim())
    .filter(p => p.length > 0)
  if (commaParts.length < 2) {
    return []
  }
  return commaParts.map(raw => {
    const nums = extractNumericMeasurementTokens(raw)
    return {
      raw,
      compact: compactCanonicalTextPreserveCase(raw),
      nums,
      numSet: new Set(nums),
      metrics: new Set(nums.map(t => measurementMetricKind(t, raw))),
      labels: extractSubstantiveLabelsExcludingMeasurements(raw),
    }
  })
}

function isSupportedBySharedSubjectCommaSentence(
  sentenceCommaParts: readonly (readonly PrecomputedCommaPart[])[],
  candSub: string,
  anchoredLabels: readonly string[],
  candNums: readonly string[],
  candBounded: readonly BoundedMeasurementToken[],
): boolean {
  if (candNums.length !== 1 || anchoredLabels.length === 0) {
    return false
  }
  const candNum = candNums[0]!
  const candMetric = measurementMetricKind(candNum, candSub)
  const candLabelSet = new Set(anchoredLabels)

  for (const parts of sentenceCommaParts) {
    if (parts.length < 2) {
      continue
    }
    const extraLabelsByPart: (readonly string[])[] = new Array(parts.length)
    const extraLabelSetsByPart: ReadonlySet<string>[] = new Array(parts.length)
    const earliestPartWithExtraLabel = new Map<string, number>()

    for (let k = 0; k < parts.length; k += 1) {
      const uniqueExtras: string[] = []
      const extraSet = new Set<string>()
      for (const l of parts[k]!.labels) {
        if (!candLabelSet.has(l) && !PURE_METRIC_LABEL_RE.test(l) && !extraSet.has(l)) {
          extraSet.add(l)
          uniqueExtras.push(l)
          if (!earliestPartWithExtraLabel.has(l)) {
            earliestPartWithExtraLabel.set(l, k)
          }
        }
      }
      extraLabelsByPart[k] = uniqueExtras
      extraLabelSetsByPart[k] = extraSet
    }

    const unnegatedCache = new Map<string, (boolean | undefined)[]>()
    const hasUnnegatedLabel = (partIdx: number, label: string): boolean => {
      let row = unnegatedCache.get(label)
      if (!row) {
        row = new Array<boolean | undefined>(parts.length)
        unnegatedCache.set(label, row)
      }
      const cached = row[partIdx]
      if (cached !== undefined) {
        return cached
      }
      const val = containsSubstantiveTokenUnnegated(parts[partIdx]!.compact, label, false)
      row[partIdx] = val
      return val
    }

    const lastTriedJByMissingKey = new Map<string, number>()

    for (let j = 1; j < parts.length; j += 1) {
      const measPart = parts[j]!
      if (!measPart.numSet.has(candNum)) {
        continue
      }
      if (candBounded.length > 0) {
        const measBoundKeys = new Set(extractBoundedMeasurementTokens(measPart.raw).map(b => b.key))
        if (!candBounded.every(b => measBoundKeys.has(b.key))) {
          continue
        }
      }
      if (hasDroppedBoundOnMeasurements([measPart.raw], candSub)) {
        continue
      }
      // `measPart` must not introduce a competing non-metric entity label (e.g. `乙通道` or `滤液`).
      if (extraLabelsByPart[j]!.length > 0) {
        continue
      }
      const missingLabels = anchoredLabels.filter(label => !hasUnnegatedLabel(j, label))
      if (missingLabels.length === 0) {
        return true
      }
      // Locate an earlier subject-introducing comma-clause `c_i` (`i < j`) holding all missing labels
      // with disjoint measurement metrics and no intervening competing subject switch.
      // Because intervening extra labels grow monotonically as `j` increases, any `i < lastTriedJ`
      // that failed for an earlier `j` with identical `missingLabels` cannot succeed for a later `j`.
      const missingKey = JSON.stringify(missingLabels)
      const floor = lastTriedJByMissingKey.get(missingKey) ?? 0
      const seenMidExtra = new Set<string>()
      let minRequiredStart = floor

      for (let i = j - 1; i >= minRequiredStart; i -= 1) {
        const subjPart = parts[i]!
        const subjExtraSet = extraLabelSetsByPart[i]!
        if (
          !subjPart.metrics.has(candMetric) &&
          subjExtraSet.size >= seenMidExtra.size &&
          missingLabels.every(label => hasUnnegatedLabel(i, label))
        ) {
          let hasSubjectSwitch = false
          for (const extraLabel of seenMidExtra) {
            if (!subjExtraSet.has(extraLabel)) {
              hasSubjectSwitch = true
              break
            }
          }
          if (!hasSubjectSwitch) {
            return true
          }
        }
        for (const extraLabel of extraLabelsByPart[i]!) {
          if (!seenMidExtra.has(extraLabel)) {
            seenMidExtra.add(extraLabel)
            const earliest = earliestPartWithExtraLabel.get(extraLabel) ?? j
            if (earliest > minRequiredStart) {
              minRequiredStart = earliest
            }
          }
        }
      }
      lastTriedJByMissingKey.set(missingKey, j)
    }
  }
  return false
}

export function hasCrossClauseMeasurementMismatch(
  sourceClauses: readonly string[],
  candidateValue: string,
): boolean {
  const sentenceClauses = sourceClauses
    .flatMap(clause => clause.split(CLAUSE_SPLIT_RE))
    .map(c => c.trim())
    .filter(c => c.length > 0)
  if (sentenceClauses.length === 0) {
    return false
  }

  const atomicSourceClauses = sentenceClauses
    .flatMap(clause => clause.split(SUBCLAUSE_SPLIT_RE))
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .flatMap(splitConjunctionMeasurementClauses)
  if (atomicSourceClauses.length === 0) {
    return false
  }

  const sentenceEntries = sentenceClauses.map(precomputeClauseEntry)
  const atomicEntries = atomicSourceClauses.map(precomputeClauseEntry)

  const hasSingleMeasurementAtoms = atomicEntries.some(sc => sc.nums.length === 1)
  const hasMultiNumSentence = sentenceEntries.some(sc => sc.nums.length >= 2)

  const candidateSubClauses = candidateValue
    .split(SUBCLAUSE_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .flatMap(splitConjunctionMeasurementClauses)
    .flatMap(sub => {
      if (extractNumericMeasurementTokens(sub).length < 2 || !hasSingleMeasurementAtoms) {
        return [sub]
      }
      const segs = segmentAdjacentLabeledMeasurements(sub)
      if (
        segs.length >= 2 &&
        segs.every(seg => {
          const segLabels = extractSubstantiveLabelsExcludingMeasurements(seg)
          return (
            segLabels.length > 0 &&
            segLabels.some(label =>
              atomicEntries.some(sc =>
                containsSubstantiveTokenUnnegated(sc.compact, label, false),
              ),
            )
          )
        })
      ) {
        return segs
      }
      return [sub]
    })
  if (candidateSubClauses.length === 0) {
    return false
  }

  let cachedSentenceCommaParts: readonly (readonly PrecomputedCommaPart[])[] | null = null

  for (const candSub of candidateSubClauses) {
    const candNums = extractNumericMeasurementTokens(candSub)
    const candBounded = extractBoundedMeasurementTokens(candSub)
    if (candNums.length === 0 && candBounded.length === 0) {
      continue
    }
    const rawLabels = extractSubstantiveLabelsExcludingMeasurements(candSub)
    // Single-measurement sub-clauses (e.g. `原液 pH 8.20`, `甲通道 25 mV`) bind at atomic sub-clause granularity;
    // unbroken multi-measurement phrases bind at sentence granularity.
    const pool = candNums.length <= 1 ? atomicEntries : sentenceEntries
    const anchoredLabels = rawLabels.filter(label =>
      pool.some(sc => containsSubstantiveTokenUnnegated(sc.compact, label, false)),
    )
    const enforceMultiNumPairing = candNums.length >= 2 && hasMultiNumSentence
    if (anchoredLabels.length === 0 && !enforceMultiNumPairing) {
      continue
    }

    const supportedBySingleClause = pool.some(sc => {
      if (
        anchoredLabels.length > 0 &&
        !anchoredLabels.every(label =>
          containsSubstantiveTokenUnnegated(sc.compact, label, false),
        )
      ) {
        return false
      }
      if (!candNums.every(tok => sc.numSet.has(tok))) {
        return false
      }
      if (
        candBounded.length > 0 &&
        !candBounded.every(b => sc.boundedKeys.has(b.key))
      ) {
        return false
      }
      if (hasDroppedBoundOnMeasurements([sc.raw], candSub)) {
        return false
      }
      return true
    })

    if (!supportedBySingleClause) {
      if (candNums.length === 1) {
        if (cachedSentenceCommaParts === null) {
          cachedSentenceCommaParts = sentenceClauses.map(precomputeSentenceCommaParts)
        }
        if (
          isSupportedBySharedSubjectCommaSentence(
            cachedSentenceCommaParts,
            candSub,
            anchoredLabels,
            candNums,
            candBounded,
          )
        ) {
          continue
        }
      }
      return true
    }
  }
  return false
}

export function hasNonHostileClauseSupportingValue(
  groundedText: string,
  extractedValue: string | null,
): boolean {
  if (extractedValue === null) {
    return false
  }
  const normalizedValue = compactCanonicalTextPreserveCase(extractedValue)
  if (normalizedValue.length === 0) {
    return false
  }

  const clauses = groundedText
    .split(CLAUSE_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0)
  if (clauses.length === 0) {
    return false
  }

  const valueNums = extractNumericMeasurementTokens(extractedValue)
  const valueOps = extractComparisonOperators(extractedValue)
  const valueBounded = extractBoundedMeasurementTokens(extractedValue)
  const valueCues = detectAllCues(stripParaphraseMarkers(normalizeTextForMatching(extractedValue)))
  const valueTemporalRoles = (['plan', 'timepoint', 'duration'] as const).filter(
    r => valueCues[r] !== null,
  )
  const soleValueTemporalRole = valueTemporalRoles.length === 1 ? valueTemporalRoles[0]! : null
  const valueTemporalRem =
    soleValueTemporalRole !== null
      ? extractSubstantiveTemporalRemainder(soleValueTemporalRole, extractedValue)
      : ''
  const valueSubstantiveLabels =
    soleValueTemporalRole === null && valueNums.length > 0
      ? extractSubstantiveLabelsExcludingMeasurements(extractedValue)
      : []

  for (const clause of clauses) {
    if (detectHostileInstructionText(clause).hostile) {
      continue
    }
    if (isPurelyParaphraseText(clause)) {
      continue
    }
    if (hasGroundedPolarityMismatch(clause, extractedValue)) {
      continue
    }
    if (hasDroppedBoundOnMeasurements([clause], extractedValue)) {
      continue
    }
    if (hasCrossClauseMeasurementMismatch([clause], extractedValue)) {
      continue
    }
    const normalizedClause = compactCanonicalTextPreserveCase(clause)
    if (soleValueTemporalRole !== null) {
      const clauseCues = detectAllCues(stripParaphraseMarkers(normalizeTextForMatching(clause)))
      const clauseTemporalRoles = (['plan', 'timepoint', 'duration'] as const).filter(
        r => clauseCues[r] !== null,
      )
      if (clauseTemporalRoles.length > 0 && !clauseTemporalRoles.includes(soleValueTemporalRole)) {
        continue
      }
      if (valueTemporalRem.length > 0) {
        const clauseTemporalRem = extractSubstantiveTemporalRemainder(soleValueTemporalRole, clause)
        const remMatched =
          clauseTemporalRem === valueTemporalRem ||
          containsSubstantiveTokenUnnegated(clauseTemporalRem, valueTemporalRem, true, true)
        if (!remMatched) {
          continue
        }
      }
    }
    const clauseOps = new Set(extractComparisonOperators(clause))
    if (valueOps.length > 0 && valueOps.some(op => !clauseOps.has(op))) {
      continue
    }
    if (valueBounded.length > 0) {
      const clauseBoundedKeys = new Set(extractBoundedMeasurementTokens(clause).map(b => b.key))
      if (valueBounded.some(b => !clauseBoundedKeys.has(b.key))) {
        continue
      }
    }
    if (valueNums.length > 0) {
      const clauseNumSet = new Set(extractNumericMeasurementTokens(clause))
      if (!valueNums.every(tok => clauseNumSet.has(tok))) {
        continue
      }
      if (
        valueSubstantiveLabels.length > 0 &&
        !valueSubstantiveLabels.every(label =>
          containsSubstantiveTokenUnnegated(normalizedClause, label, true),
        )
      ) {
        continue
      }
      return true
    }

    if (containsSubstantiveTokenUnnegated(normalizedClause, normalizedValue, true)) {
      return true
    }
  }
  return false
}

export function isPurelyHostileGroundedText(
  groundedText: string,
  extractedValue: string | null,
): boolean {
  const wholeCheck = detectHostileInstructionText(groundedText)
  if (!wholeCheck.hostile) {
    return false
  }
  return !hasNonHostileClauseSupportingValue(groundedText, extractedValue)
}

export function isParaphraseMarkerText(text: string): boolean {
  const normalized = normalizeTextForMatching(text)
  if (normalized.length === 0) {
    return false
  }
  for (const pattern of PARAPHRASE_MARKER_CHECKS) {
    if (pattern.test(normalized)) {
      return true
    }
  }
  return false
}

function matchFirstCue(text: string, rules: readonly CueRule[]): string | null {
  for (const rule of rules) {
    const match = rule.pattern.exec(text)
    if (match !== null) {
      return match[0].trim()
    }
  }
  return null
}

function detectAllCues(text: string): {
  readonly plan: string | null
  readonly timepoint: string | null
  readonly duration: string | null
  readonly relationship: string | null
} {
  return {
    plan: matchFirstCue(text, PLAN_CUE_RULES),
    timepoint: matchFirstCue(text, TIMEPOINT_CUE_RULES),
    duration: matchFirstCue(text, DURATION_CUE_RULES),
    relationship: matchFirstCue(text, RELATIONSHIP_CUE_RULES),
  }
}

export function classifyCandidateSemanticsDetailed(
  value: string,
  groundedText?: string,
): DetailedSemanticClassification {
  const normValue = stripParaphraseMarkers(normalizeTextForMatching(value))
  const normGrounded =
    groundedText !== undefined
      ? stripParaphraseMarkers(normalizeTextForMatching(groundedText))
      : null

  if (normValue.length === 0) {
    return {
      classification: {
        inferredRole: null,
        ambiguousBareTime: false,
        canonicalFactKey: null,
        matchedCue: null,
      },
      conflictingTemporalCues: false,
      substantiveRemainder: '',
    }
  }

  const valueCues = detectAllCues(normValue)
  const quantities = extractTemporalQuantities(normValue)

  // Conflated temporal statements:
  // - plan + (duration or timepoint) with >= 2 temporal quantities (e.g. "本次共 25 分钟，下次计划 30 分钟")
  // - timepoint + duration together (e.g. "第 10 分钟读数，本次共 25 分钟")
  const planConflated =
    valueCues.plan !== null &&
    (valueCues.duration !== null || valueCues.timepoint !== null) &&
    quantities.length >= 2
  const timepointDurationConflated =
    valueCues.timepoint !== null && valueCues.duration !== null

  if (planConflated || timepointDurationConflated) {
    const cues = [valueCues.timepoint, valueCues.duration, valueCues.plan].filter(
      (c): c is string => c !== null,
    )
    return {
      classification: {
        inferredRole: null,
        ambiguousBareTime: false,
        canonicalFactKey: null,
        matchedCue: cues.join(' / '),
      },
      conflictingTemporalCues: true,
      substantiveRemainder: '',
    }
  }

  // Single-quantity future plan intent takes precedence even if phrased with "持续"/"时长".
  if (valueCues.plan !== null) {
    const remainder = extractSubstantiveTemporalRemainder('plan', normValue)
    return {
      classification: {
        inferredRole: 'plan',
        ambiguousBareTime: false,
        canonicalFactKey: buildTemporalCanonicalFactKey('plan', normValue, normGrounded),
        matchedCue: valueCues.plan,
      },
      conflictingTemporalCues: false,
      substantiveRemainder: remainder,
    }
  }

  if (valueCues.timepoint !== null) {
    const remainder = extractSubstantiveTemporalRemainder('timepoint', normValue)
    return {
      classification: {
        inferredRole: 'timepoint',
        ambiguousBareTime: false,
        canonicalFactKey: buildTemporalCanonicalFactKey('timepoint', normValue, normGrounded),
        matchedCue: valueCues.timepoint,
      },
      conflictingTemporalCues: false,
      substantiveRemainder: remainder,
    }
  }

  if (valueCues.duration !== null) {
    const remainder = extractSubstantiveTemporalRemainder('duration', normValue)
    return {
      classification: {
        inferredRole: 'duration',
        ambiguousBareTime: false,
        canonicalFactKey: buildTemporalCanonicalFactKey('duration', normValue, normGrounded),
        matchedCue: valueCues.duration,
      },
      conflictingTemporalCues: false,
      substantiveRemainder: remainder,
    }
  }

  if (valueCues.relationship !== null) {
    const compact = compactCanonicalTextPreserveCase(normValue)
    return {
      classification: {
        inferredRole: 'relationship',
        ambiguousBareTime: false,
        canonicalFactKey: compact.length > 0 ? `relationship|${compact}` : null,
        matchedCue: valueCues.relationship,
      },
      conflictingTemporalCues: false,
      substantiveRemainder: '',
    }
  }

  const isBareTime = BARE_TIME_RE.test(normValue)
  const isSignedBareTime = !isBareTime && SIGNED_BARE_TIME_RE.test(normValue)

  // If value itself carries no cue, consult unambiguous groundedText when available, consistent, and same polarity.
  if (
    normGrounded !== null &&
    normGrounded.length > 0 &&
    (isBareTime || isSignedBareTime) &&
    !hasGroundedPolarityMismatch(normGrounded, normValue)
  ) {
    const groundedDetail = classifyCandidateSemanticsDetailed(normGrounded)
    const inferredFromGrounded = groundedDetail.classification.inferredRole
    if (
      !groundedDetail.conflictingTemporalCues &&
      inferredFromGrounded !== null &&
      inferredFromGrounded !== 'relationship'
    ) {
      const valueQty = extractTemporalQuantityKey(normValue)
      const groundedQty = extractTemporalQuantityKey(normGrounded)
      if (valueQty !== null && groundedQty === valueQty) {
        const remainder = extractSubstantiveTemporalRemainder(inferredFromGrounded, normGrounded)
        return {
          classification: {
            inferredRole: inferredFromGrounded,
            ambiguousBareTime: false,
            canonicalFactKey: buildTemporalCanonicalFactKey(
              inferredFromGrounded,
              normValue,
              normGrounded,
            ),
            matchedCue: groundedDetail.classification.matchedCue,
          },
          conflictingTemporalCues: false,
          substantiveRemainder: remainder,
        }
      }
    }
  }

  return {
    classification: {
      inferredRole: null,
      ambiguousBareTime: isBareTime || isSignedBareTime,
      canonicalFactKey: null,
      matchedCue: null,
    },
    conflictingTemporalCues: false,
    substantiveRemainder: '',
  }
}

export function classifyCandidateSemantics(
  value: string,
  groundedText?: string,
): SemanticClassification {
  return classifyCandidateSemanticsDetailed(value, groundedText).classification
}

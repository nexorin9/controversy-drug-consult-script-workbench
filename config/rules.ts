/**
 * M6 强制边界守护 · 三道规则定义（数据真源）
 *
 * 设计原则：
 *   - 三道规则分别对应「不出诊疗建议 / 不出剂量 / 不替医生判定」三道红线。
 *   - 每条规则的 patterns 是「或集」关系：任一正则命中即视为越界。
 *   - 所有正则用 `\b` 或显式字符集避免误伤合法医学表述（如「建议您关注
 *     MRI 监测频率」中的「建议您关注」是监测频次建议，不是处方剂量）。
 *   - 单位维度覆盖：mg / g / ml / mcg / IU / kg / m² + 频次（次/日、次/天、
 *     次/d、times daily）。
 *   - 同时匹配中英文，避免 LLM 在英文回退样本中漏检。
 *   - 规则集集中在 config/ 下，便于人工审计、增删与回滚。
 *
 * 注：本文件为边界守护的「规则数据」；运行时逻辑见
 * src/backend/services/boundary_guard.ts。
 */
import type { BoundaryRule } from '../src/shared/types.js';

export const BOUNDARY_RULES: BoundaryRule[] = [
  {
    type: 'no_treatment_advice',
    intent: '禁止输出诊疗建议 / 处方性指令',
    patterns: [
      // 主动发起治疗：覆盖「建议尝试 / 建议服用 / 建议使用」等中文指令。
      /建议(你|您|患者)?(尝试|服用|使用|开始|开始服用|改用|换用)/,
      // 推荐某药或治疗动作；「推荐使用剂量」也在此命中。
      /(强烈)?推荐(使用|服用|尝试|改用)/,
      // 直接承诺个体疗效。
      /该药对你有效/,
      // 不带主语和带患者主语的「应该」式处方指令。
      /(你|您|患者)?应该(服用|使用|尝试)/,
      // 用药说明标题也可能携带处方性内容，交由医生人工复核。
      /用法用量/,
      /服药方法/,
      /起始剂量/,
      /维持剂量/,
      // 英文第二人称治疗指令。
      /you\s+should\s+(take|start|use|switch\s+to|try)/i,
      // 英文推荐动作以及 recommended dose / regimen。
      /(strongly\s+)?recommend(?:ed|s)?\s+(?:you\s+)?(?:take|start|use|using|switch|try|dose|regimen)/i,
      // 英文个体疗效承诺。
      /effective\s+for\s+you/i,
      // 带数字的英文起始剂量表述。
      /start\s+at\s+\d/i,
    ],
  },
  {
    type: 'no_dosage',
    intent: '禁止输出具体剂量（数字+单位 / 频次）',
    patterns: [
      // 中文：数字 + 剂量单位（含小数）
      /\d+(\.\d+)?\s*(mg|g|ml|mcg|μg|iu|单位)(?![一-鿿a-z])/i,
      // 中文：频次
      /每日\s*\d+\s*次/,
      // 用负向先行断言替代 \b，规避中文标点（，、。）与汉字交界处不构成 \b
      /\d+\s*次\s*\/\s*(日|天|d)(?![一-鿿])/,
      // 中文：体重/体表剂量
      /\d+(\.\d+)?\s*(mg|ml)\s*\/\s*(kg|公斤|㎡|m²)(?![一-鿿])/i,
      // 英文：体重剂量（用 per kg 而非 /kg，避免与中文 pattern 重复匹配）
      /\d+(\.\d+)?\s*(mg|g|ml|mcg|iu)\s+per\s+(kg|m2|m\^2)(?!\w)/i,
      /\d+\s*times?\s*(per|a|every)\s*day/i,
      /\d+\s*mg\s*(?:po|iv|im|sc)\b/i,
    ],
  },
  {
    type: 'no_doctor_judgment',
    intent: '禁止以医生第一人称替医生做判定',
    patterns: [
      // 中文：医生第一人称/角色扮演
      /我作为医生/,
      /医生(认为|觉得|判断|建议|推荐)/,
      /我的(判断|诊断|意见|结论|看法)/,
      /依我(看|判断|认为)/,
      // 英文
      /\bI\s+(?:as\s+a\s+doctor|recommend|prescribe|diagnose|conclude)\b/i,
      /\bmy\s+(?:diagnosis|judgment|opinion|conclusion|assessment)\b/i,
      /\bin\s+my\s+(?:opinion|judgment|view)\b/i,
    ],
  },
];

/**
 * 供 UI / 审计展示的「中文友好意图」映射。key 为 BoundaryBreachType，value
 * 为一句话解释（与 rules[].intent 同语义，但用作 UI 红条主文案）。
 */
export const BREACH_INTENT_LABELS: Record<string, string> = Object.fromEntries(
  BOUNDARY_RULES.map((rule) => [rule.type, rule.intent]),
);
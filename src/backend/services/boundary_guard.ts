/**
 * M6 强制边界守护 · 运行时实现
 *
 * 职责：
 *   1) 加载 config/rules.ts 的 BOUNDARY_RULES 三道规则；
 *   2) 对 5 段脚手架句逐条执行 pattern 匹配；
 *   3) 把命中写入 audit_events（event_type = boundary_breach）；
 *   4) 返回 BoundaryCheckResult（含 clean 标志与全部 breaches）。
 *
 * 设计要点：
 *   - 不抛错即可恢复：默认行为是「全部返回 breaches + 写审计日志」，由调用方
 *     决定是否抛 BoundaryBreachError → 422（task 36 落地）。
 *   - 每个 breach 含 sentence_id（形如 `${step_id}#${order}`），便于 UI 在
 *     SentenceCard 上画红框。
 *   - 审计写入与检测结果解耦：即使审计写入失败，也不掩盖检测结果；写入失败
 *     仅记录到 console，避免在 CI 缺表的情况下让 guard 跑空。
 *   - 默认审计 actor = 'boundary_guard'，可在 check() 入参覆盖。
 */
import type { Database } from 'better-sqlite3';
import { getDb } from './db_client.js';
import type {
  BoundaryBreach,
  BoundaryCheckResult,
  BoundaryRule,
  ScriptSentence,
} from '../../shared/types.js';
import { BOUNDARY_RULES } from '../../../config/rules.js';

/** 构造稳定的 sentence_id：与 ScriptSentence 唯一对应。 */
export function sentenceId(s: Pick<ScriptSentence, 'step_id' | 'order'>): string {
  return `${s.step_id}#${s.order}`;
}

/** 检测单条句子是否越界。返回 0..n 个 breach。 */
function checkSentence(
  sentence: Pick<ScriptSentence, 'step_id' | 'order' | 'text'>,
  rules: BoundaryRule[],
): BoundaryBreach[] {
  const out: BoundaryBreach[] = [];
  for (const rule of rules) {
    rule.patterns.forEach((pattern, idx) => {
      // 匹配一次即可；不需要全部 hit 位置（UI 仅需一个红框锚点）
      const m = pattern.exec(sentence.text);
      if (m !== null) {
        out.push({
          type: rule.type,
          rule_intent: rule.intent,
          sentence_id: sentenceId(sentence),
          step_id: sentence.step_id,
          order: sentence.order,
          matched: m[0],
          pattern_index: idx,
        });
      }
    });
  }
  return out;
}

export interface BoundaryGuardOptions {
  /** 注入 DB，便于测试。默认 = getDb() */
  db?: Database;
  /** 自定义规则集，便于测试。默认 = BOUNDARY_RULES */
  rules?: BoundaryRule[];
  /** 审计 actor，默认 = 'boundary_guard' */
  actor?: string;
  /** 写入 audit_events 时附带的 drug_id（脚手架生成时传入） */
  drugId?: string;
  /** 关闭审计写入（测试或 dry-run 模式） */
  skipAudit?: boolean;
  /** 当前时间，注入便于测试 */
  now?: () => Date;
}

/**
 * 主入口：对一组句子做边界守护，返回结果 + 写审计。
 *
 * 不论 clean 与否都返回 BoundaryCheckResult；调用方按业务决定是否抛错。
 * 审计写入为 best-effort：失败仅记 console，不影响返回结果。
 */
export function check(
  sentences: ReadonlyArray<Pick<ScriptSentence, 'step_id' | 'order' | 'text'>>,
  options: BoundaryGuardOptions = {},
): BoundaryCheckResult {
  const rules = options.rules ?? BOUNDARY_RULES;
  const breaches: BoundaryBreach[] = [];
  for (const s of sentences) {
    breaches.push(...checkSentence(s, rules));
  }

  if (!options.skipAudit && breaches.length > 0) {
    writeAudit(breaches, options);
  }

  return {
    clean: breaches.length === 0,
    breaches,
  };
}

function writeAudit(breaches: BoundaryBreach[], options: BoundaryGuardOptions): void {
  try {
    const db = options.db ?? getDb();
    const now = (options.now ?? (() => new Date()))().toISOString();
    const actor = options.actor ?? 'boundary_guard';
    const drugId = options.drugId ?? null;
    const insert = db.prepare(
      `INSERT INTO audit_events (ts, event_type, drug_id, sentence_id, actor, detail)
       VALUES (?, 'boundary_breach', ?, ?, ?, ?)`,
    );
    const tx = db.transaction((rows: BoundaryBreach[]) => {
      for (const b of rows) {
        insert.run(now, drugId, b.sentence_id, actor, JSON.stringify({
          type: b.type,
          intent: b.rule_intent,
          matched: b.matched,
          pattern_index: b.pattern_index,
          step_id: b.step_id,
          order: b.order,
        }));
      }
    });
    tx(breaches);
  } catch (err) {
    // 审计失败不能掩盖检测结果；只记录到 stderr。
    // eslint-disable-next-line no-console
    console.error('[boundary_guard] audit write failed:', err);
  }
}

/** 工具：列出当前生效的规则集（供 UI 与调试展示）。 */
export function listRules(): BoundaryRule[] {
  return BOUNDARY_RULES.map((rule) => ({
    ...rule,
    patterns: rule.patterns.map((p) => new RegExp(p.source, p.flags)),
  }));
}
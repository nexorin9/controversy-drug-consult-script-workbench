/**
 * 极简 i18n 占位（中文优先，英文为 fallback）。
 *
 * 当前阶段只服务 SPA 文案；后续若加入英文 README_EN.md 之外的英文界面，
 * 再扩展为支持 `locale` 切换。当前所有界面文案均内置中文常量。
 */

export type Locale = 'zh-CN';

export const ACTIVE_LOCALE: Locale = 'zh-CN';

/** 在 React 节点中以占位符形式返回中文文案，便于将来切 locale。 */
export function t(text: string, _locale: Locale = ACTIVE_LOCALE): string {
  return text;
}
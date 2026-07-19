/**
 * sm-crypto 是 CommonJS 包，官方没有 .d.ts。这里手写最小声明，
 * 让 export_service.ts 能通过 tsc --noEmit 而不必拉额外类型依赖。
 */
declare module 'sm-crypto' {
  export function sm3(input: string, options?: { outputType?: 'hex' | 'base64' }): string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const _default: any;
  export default _default;
}
/**
 * AI 文档适配层类型定义。
 *
 * 主包不依赖任何 AIGC 协议包，只负责文档值、选区与历史事务；
 * ai-angular 等上层包通过这些接口把流式内容写入编辑器。
 */

/** 文本区间，字符偏移与 textarea.selectionStart/End 保持一致 */
export interface AiDocumentRange {
  start: number;
  end: number;
}

/** 创建 AI 文档会话的配置 */
export interface AiDocumentSessionOptions {
  /**
   * 是否替换当前选区，默认 true。
   * 为 false 时即使存在选区，也只在选区起点插入。
   */
  replaceSelection?: boolean;
}

/**
 * 一次 AI 生成对应的文档事务。
 *
 * 会话开始时固定基线文档与替换区间，后续每次 update 都使用
 * “基线前缀 + 本次完整生成文本 + 基线后缀”，避免增量定位漂移。
 */
export interface AiDocumentSession {
  /** 生成前的完整文档 */
  readonly baseValue: string;
  /** 本次替换的原始区间 */
  readonly range: AiDocumentRange;
  /** 最近一次写入的完整文档 */
  readonly currentValue: string;
  /** 会话是否仍可更新 */
  readonly active: boolean;
  /** 累计生成的正文文本 */
  readonly generatedText: string;

  /** 用截至当前的完整生成文本刷新预览，不写入撤销栈 */
  update(generatedText: string): void;
  /** 接受生成结果，只提交一次撤销记录 */
  commit(): string;
  /** 拒绝生成结果，恢复基线文档与原始选区，不新增历史 */
  restore(): string;
  /** 当前文档是否仍与会话一致（未被外部 value 修改） */
  isCurrent(): boolean;
}

/** 外部修改文档导致会话失效时抛出的错误 */
export class AiDocumentConflictError extends Error {
  constructor(message = '文档已在 AI 生成期间被外部修改，本次会话已失效') {
    super(message);
    this.name = 'AiDocumentConflictError';
  }
}

/** 只读或禁用状态下尝试创建 AI 会话时抛出的错误 */
export class AiDocumentReadonlyError extends Error {
  constructor(message = '只读或禁用状态下不能使用 AI 编辑') {
    super(message);
    this.name = 'AiDocumentReadonlyError';
  }
}

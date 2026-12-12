import type { VNEngine } from './engine';
import type { VariableStore } from '../script/VariableStore';
import type { Interpreter } from '../script/Interpreter';
import type { ExpressionNode } from '../script/ExpressionEvaluator';

export interface Script {
  name: string;
  commands: Command[];
  labels: Map<string, number>;
  metadata: Record<string, string>;
}

export interface Command {
  type: string;
  args: Record<string, unknown>;
  line: number;
}

/** 解释器的条件分支帧，随存档保存 */
export interface IfState {
  hasMatched: boolean;
  /** 本块 @if 指令的下标 */
  ifPc: number;
  /** 本块配对 @endif 的下标 */
  endifPc: number;
}

/** 解释器的调用帧，随存档保存 */
export interface CallFrame {
  returnPc: number;
  /** 调用点的 ifStack 深度，return 时把块栈截断回此深度 */
  ifDepth: number;
}

/** 解释器的控制流状态：分支栈与调用栈 */
export interface ControlState {
  callStack: CallFrame[];
  ifStack: IfState[];
}

export interface ScriptContext {
  engine: VNEngine;
  interpreter: Interpreter;
  store: VariableStore;
}

export interface Choice {
  text: string;
  label: string;
  condition?: ExpressionNode;
  enabled?: boolean;
}

export interface CommandHandler {
  type: string;
  execute(ctx: ScriptContext, args: Record<string, unknown>): void;
  undo?(ctx: ScriptContext): void;
}

/** 脚本错误发生在哪个阶段；解析、加载、运行时的错误共用这套字段 */
export type ScriptErrorPhase = 'parse' | 'load' | 'runtime';

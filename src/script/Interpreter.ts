import type { Command, Script, ScriptContext } from '@/types/script';
import type { VariableStore } from './VariableStore';
import type { CommandRegistry } from './CommandRegistry';
import type { VNEngine } from '@/types/engine';
import type { EngineEvents, EventName } from '@/types/events';
import { evaluateExpression, isTruthy } from './ExpressionEvaluator';
import { VNScriptError } from './errors';

// 由 handleFlowCommand 直接处理的流程指令及其允许的参数键，不经过 CommandRegistry。
const FLOW_ARG_KEYS: Record<string, readonly string[]> = {
  label: ['name'],
  jump: ['0'],
  call: ['0'],
  return: [],
  if: ['expression'],
  elseif: ['expression'],
  else: [],
  endif: [],
  end: [],
};

export const FLOW_COMMANDS = new Set(Object.keys(FLOW_ARG_KEYS));

export function assertValidStartPc(
  startPc: number,
  commandCount: number,
  scriptId: string,
): void {
  if (!Number.isInteger(startPc) || startPc < 0 || startPc > commandCount) {
    throw new VNScriptError(
      `Invalid startPc ${startPc} for script "${scriptId}" ` +
        `(expected an integer in 0..${commandCount}).`,
      { phase: 'load', script: scriptId },
    );
  }
}

export interface IfState {
  hasMatched: boolean;
  /** 本块 @if 指令的下标 */
  ifPc: number;
  /** 本块配对 @endif 的下标 */
  endifPc: number;
}

export interface CallFrame {
  returnPc: number;
  /** 调用点的 ifStack 深度，return 时把块栈截断回此深度 */
  ifDepth: number;
}

export interface ControlState {
  callStack: CallFrame[];
  ifStack: IfState[];
}

interface PendingWait {
  event: EventName;
  cancel: () => void;
}

function findMatchingEndifIn(
  commands: readonly Command[],
  fromPc: number,
): number {
  let depth = 1;
  for (let i = fromPc + 1; i < commands.length; i++) {
    const cmd = commands[i];
    if (cmd.type === 'if') {
      depth++;
    } else if (cmd.type === 'endif') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(
    `Unclosed @if block starting at line ${commands[fromPc].line}.`,
  );
}

export function assertValidControlState(
  control: ControlState,
  script: Script,
  scriptId: string,
): void {
  const bad = (detail: string): VNScriptError =>
    new VNScriptError(`Invalid saved control state: ${detail}`, {
      phase: 'load',
      script: scriptId,
    });
  const { commands } = script;
  const commandCount = commands.length;

  if (!Array.isArray(control.ifStack) || !Array.isArray(control.callStack)) {
    throw bad('missing stacks');
  }

  // Frames are checked individually: an @call can leave the pc outside the
  // lexical range of the caller's @if, so successive frames are not necessarily
  // nested textually.
  for (const frame of control.ifStack) {
    if (
      typeof frame !== 'object' ||
      frame === null ||
      typeof frame.hasMatched !== 'boolean' ||
      !Number.isInteger(frame.ifPc) ||
      !Number.isInteger(frame.endifPc) ||
      frame.ifPc < 0 ||
      frame.endifPc >= commandCount ||
      frame.ifPc >= frame.endifPc ||
      commands[frame.ifPc]?.type !== 'if' ||
      commands[frame.endifPc]?.type !== 'endif'
    ) {
      throw bad('if frame');
    }
    let matchingEndif: number;
    try {
      matchingEndif = findMatchingEndifIn(commands, frame.ifPc);
    } catch {
      throw bad('if frame');
    }
    if (matchingEndif !== frame.endifPc) {
      throw bad('if frame');
    }
  }

  let previousDepth = 0;
  for (const frame of control.callStack) {
    if (
      typeof frame !== 'object' ||
      frame === null ||
      !Number.isInteger(frame.returnPc) ||
      frame.returnPc < 0 ||
      frame.returnPc > commandCount ||
      !Number.isInteger(frame.ifDepth) ||
      frame.ifDepth < 0 ||
      frame.ifDepth > control.ifStack.length ||
      frame.ifDepth < previousDepth
    ) {
      throw bad('call frame');
    }
    previousDepth = frame.ifDepth;
  }
}

class Interpreter {
  private script: Script;
  private store: VariableStore;
  private registry: CommandRegistry;
  private engine: VNEngine;
  private pc: number;
  private callStack: CallFrame[];
  private ifStack: IfState[];
  private state: 'idle' | 'running' | 'waiting';
  private scriptId: string;
  private pendingWait: PendingWait | null;
  private blockedPc: number;

  constructor(
    store: VariableStore,
    registry: CommandRegistry,
    engine: VNEngine,
  ) {
    this.script = { name: '', commands: [], labels: new Map(), metadata: {} };
    this.store = store;
    this.registry = registry;
    this.engine = engine;
    this.pc = 0;
    this.callStack = [];
    this.ifStack = [];
    this.state = 'idle';
    this.scriptId = '';
    this.pendingWait = null;
    this.blockedPc = 0;
  }

  // While waiting the pc already points past the blocking command, so exposing
  // the raw pc would make a save resume *after* the command and skip it. Report
  // the blocking command itself so restoring replays it.
  public getPc(): number {
    return this.state === 'waiting' ? this.blockedPc : this.pc;
  }

  public getBlockedCommandType(): string | null {
    return this.state === 'waiting'
      ? (this.script.commands[this.blockedPc]?.type ?? null)
      : null;
  }

  public getControlState(): ControlState {
    return {
      callStack: this.callStack.map((frame) => ({ ...frame })),
      ifStack: this.ifStack.map((frame) => ({ ...frame })),
    };
  }

  public load(
    script: Script,
    startPc: number = 0,
    scriptId: string = script.name,
    control?: ControlState,
  ): void {
    assertValidStartPc(startPc, script.commands.length, scriptId);
    // Validate and rebuild before touching any interpreter state, so a bad save
    // cannot leave the current run half-replaced.
    let nextCallStack: CallFrame[];
    let nextIfStack: IfState[];
    if (control) {
      assertValidControlState(control, script, scriptId);
      nextCallStack = control.callStack.map((frame) => ({ ...frame }));
      nextIfStack = control.ifStack.map((frame) => ({ ...frame }));
    } else {
      nextCallStack = [];
      nextIfStack = this.rebuildIfStack(script, startPc, scriptId);
    }
    if (this.pendingWait) {
      const pending = this.pendingWait;
      this.pendingWait = null;
      pending.cancel();
    }
    this.script = script;
    this.scriptId = scriptId;
    this.pc = startPc;
    this.blockedPc = startPc;
    this.callStack = nextCallStack;
    this.ifStack = nextIfStack;
    this.state = 'running';
  }

  public step(): void {
    try {
      this.stepInternal();
    } catch (error) {
      this.fail(error, this.script.commands[this.pc]);
    }
  }

  private stepInternal(): void {
    if (this.pc >= this.script.commands.length) {
      if (this.state !== 'idle' && this.state !== 'waiting') {
        this.endScript();
      }
      return;
    }
    if (this.state === 'waiting') {
      return;
    }

    const command = this.script.commands[this.pc];
    // Broadcast every command (flow commands included) before it runs. The args
    // object is shared by reference, so listeners must not mutate it.
    this.engine.eventBus.emit('script:command', {
      cmd: command.type,
      args: command.args,
    });

    if (this.handleFlowCommand(command)) {
      return;
    }

    const ctx: ScriptContext = {
      engine: this.engine,
      interpreter: this,
      store: this.store,
    };
    this.registry.execute(ctx, command);
    this.pc++;
    if (this.pc >= this.script.commands.length && !this.isWaiting()) {
      this.endScript();
    }
  }

  // A command's handler may switch the interpreter into 'waiting' while it runs,
  // so the state must be re-read through a call rather than a narrowed local.
  private isWaiting(): boolean {
    return this.state === 'waiting';
  }

  private assertFlowArgs(command: Command, allowed: readonly string[]): void {
    for (const key of Object.keys(command.args)) {
      if (!allowed.includes(key)) {
        throw new Error(`@${command.type} does not accept argument "${key}".`);
      }
    }
  }

  private handleFlowCommand(command: Command): boolean {
    const allowed = FLOW_ARG_KEYS[command.type];
    if (allowed) {
      this.assertFlowArgs(command, allowed);
    }

    switch (command.type) {
      case 'label':
        this.pc++;
        return true;
      case 'jump': {
        this.jump(command.args['0'] as string);
        return true;
      }
      case 'call': {
        this.call(command.args['0'] as string);
        return true;
      }
      case 'return': {
        this.return();
        return true;
      }
      case 'if': {
        // Scan for the matching @endif up front so an unclosed block is
        // reported whether or not the condition is taken.
        const endifPc = this.findMatchingEndif(this.pc);
        const condition = evaluateExpression(
          command.args.expression,
          this.store,
        );
        const took = isTruthy(condition);
        this.ifStack.push({ hasMatched: took, ifPc: this.pc, endifPc });
        if (took) {
          this.pc++;
        } else {
          this.pc = this.findNextBranchPoint(this.pc, endifPc);
        }
        return true;
      }
      case 'elseif': {
        const top = this.ifStack[this.ifStack.length - 1];
        if (!top) {
          throw new Error('@elseif without matching @if');
        }
        if (top.hasMatched) {
          this.pc = top.endifPc;
        } else {
          const condition = evaluateExpression(
            command.args.expression,
            this.store,
          );
          const took = isTruthy(condition);
          if (took) {
            top.hasMatched = true;
            this.pc++;
          } else {
            this.pc = this.findNextBranchPoint(this.pc, top.endifPc);
          }
        }
        return true;
      }
      case 'else': {
        const top = this.ifStack[this.ifStack.length - 1];
        if (!top) {
          throw new Error('@else without matching @if');
        }
        if (top.hasMatched) {
          this.pc = top.endifPc;
        } else {
          top.hasMatched = true;
          this.pc++;
        }
        return true;
      }
      case 'endif': {
        if (this.ifStack.length === 0) {
          throw new Error('@endif without matching @if');
        }
        this.ifStack.pop();
        this.pc++;
        return true;
      }
      case 'end': {
        this.pc = this.script.commands.length;
        this.endScript();
        return true;
      }
      default:
        return false;
    }
  }

  // Bounded by the block's @endif, so it never throws: with no further branch
  // the caller lands on the @endif, which pops the frame.
  private findNextBranchPoint(fromPc: number, endifPc: number): number {
    let depth = 0;
    const { commands } = this.script;
    for (let i = fromPc + 1; i < endifPc; i++) {
      const cmd = commands[i];
      if (cmd.type === 'if') {
        depth++;
      } else if (cmd.type === 'endif') {
        depth--;
      } else if (
        (cmd.type === 'elseif' || cmd.type === 'else') &&
        depth === 0
      ) {
        return i;
      }
    }
    return endifPc;
  }

  private findMatchingEndif(fromPc: number): number {
    return findMatchingEndifIn(this.script.commands, fromPc);
  }

  // Old saves carry no control state. Executing up to the saved pc implies every
  // still-open @if took its branch, so rebuild those frames from the prefix.
  // An active @call cannot be recovered this way (no return address in the save).
  private rebuildIfStack(
    script: Script,
    startPc: number,
    scriptId: string,
  ): IfState[] {
    const { commands } = script;
    const open: number[] = [];
    for (let i = 0; i < startPc; i++) {
      const type = commands[i].type;
      if (type === 'if') {
        open.push(i);
      } else if (type === 'endif') {
        if (open.length === 0) {
          throw new VNScriptError(
            `Invalid saved position ${startPc} for script "${scriptId}": ` +
              `unexpected @endif at line ${commands[i].line}.`,
            { phase: 'load', script: scriptId },
          );
        }
        open.pop();
      }
    }
    const ifStack = open.map((ifPc) => {
      let endifPc: number;
      try {
        endifPc = findMatchingEndifIn(commands, ifPc);
      } catch (error) {
        throw new VNScriptError(
          error instanceof Error ? error.message : String(error),
          { phase: 'load', script: scriptId },
        );
      }
      return { hasMatched: true, ifPc, endifPc };
    });
    // A pc sitting on @elseif/@else means that branch is about to be evaluated,
    // so the innermost block has not matched yet.
    const positionType = commands[startPc]?.type;
    const innermost = ifStack[ifStack.length - 1];
    if (innermost && (positionType === 'elseif' || positionType === 'else')) {
      innermost.hasMatched = false;
    }
    return ifStack;
  }

  private endScript(): void {
    if (this.state === 'idle') return;
    this.state = 'idle';
    this.engine.eventBus.emit('script:end', {});
  }

  // A command failure must never escape step(): the pixi ticker reschedules the
  // next frame only after update() returns normally, so a throw would silently
  // freeze the whole game loop.
  private fail(error: unknown, command?: Command): void {
    const payload: EngineEvents['script:error'] = {
      message: error instanceof Error ? error.message : String(error),
      phase: 'runtime',
      script: this.scriptId,
      ...(command ? { line: command.line, command: command.type } : {}),
    };
    try {
      this.engine.eventBus.emit('script:error', payload);
    } catch (listenerError) {
      console.error('[VNEngine] script:error listener threw', listenerError);
    }
    this.pc = this.script.commands.length;
    try {
      this.endScript();
    } catch (listenerError) {
      console.error('[VNEngine] script:end listener threw', listenerError);
    }
  }

  private resolveLabel(name: unknown): number {
    if (typeof name !== 'string' || name === '') {
      throw new Error('Flow command is missing a label name.');
    }
    const label = this.script.labels.get(name);
    if (label === undefined) {
      throw new Error(
        `Label "${name}" not found in script "${this.script.name}".`,
      );
    }
    return label;
  }

  // A jump may leave the @if blocks it was nested in. Keep only the blocks that
  // still contain the target, but never pop below the current call frame's floor
  // so a call cannot silently close blocks opened by its caller.
  private exitBlocksFor(targetPc: number): void {
    const floor =
      this.callStack.length > 0
        ? this.callStack[this.callStack.length - 1].ifDepth
        : 0;
    while (this.ifStack.length > floor) {
      const top = this.ifStack[this.ifStack.length - 1];
      if (top.ifPc < targetPc && targetPc <= top.endifPc) break;
      this.ifStack.pop();
    }
  }

  public jump(name: string): void {
    const label = this.resolveLabel(name);
    this.exitBlocksFor(label);
    this.pc = label;
  }

  public call(name: string): void {
    const label = this.resolveLabel(name);
    this.callStack.push({
      returnPc: this.pc + 1,
      ifDepth: this.ifStack.length,
    });
    this.pc = label;
  }

  public return(): void {
    const frame = this.callStack.pop();
    if (frame === undefined) {
      throw new Error('Call stack is empty. Cannot return from function.');
    }
    this.ifStack.length = frame.ifDepth;
    this.pc = frame.returnPc;
  }

  public wait<K extends EventName>(
    event: K,
    handler: (payload: EngineEvents[K]) => void,
    cleanup?: () => void,
  ): void {
    if (this.pendingWait) {
      throw new Error(
        `Cannot wait for "${String(event)}" while already waiting for ` +
          `"${String(this.pendingWait.event)}".`,
      );
    }
    // The pc has not advanced past the blocking command yet, so it identifies
    // both the command a handler failure is reported against and the pc a save
    // resumes from.
    const blockedPc = this.pc;
    const blockedCommand = this.script.commands[blockedPc];
    const onEvent = (payload: EngineEvents[K]): void => {
      this.pendingWait = null;
      this.state = 'running';
      this.runCleanup(cleanup);
      try {
        handler(payload);
      } catch (error) {
        this.fail(error, blockedCommand);
      }
    };
    this.pendingWait = {
      event,
      cancel: () => {
        this.engine.eventBus.off(event, onEvent);
        this.runCleanup(cleanup);
      },
    };
    this.blockedPc = blockedPc;
    this.state = 'waiting';
    this.engine.eventBus.once(event, onEvent);
  }

  private runCleanup(cleanup?: () => void): void {
    if (!cleanup) return;
    try {
      cleanup();
    } catch (error) {
      console.error('[VNEngine] wait cleanup threw', error);
    }
  }
}

export type { Interpreter };
export default Interpreter;

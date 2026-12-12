import type { VNEngine } from '@/types/engine';
import type { Script } from '@/types/script';
import VariableStore from './VariableStore';
import Interpreter, {
  FLOW_COMMANDS,
  assertValidStartPc,
  type ControlState,
} from './Interpreter';
import CommandRegistry from './CommandRegistry';
import { registerBuiltinCommands } from './commands';
import { VNScriptError } from './errors';

class ScriptEngine {
  public readonly commandRegistry: CommandRegistry;
  private interpreter: Interpreter;
  private currentScript: string;

  constructor(engine: VNEngine, variableStore: VariableStore) {
    this.commandRegistry = new CommandRegistry();
    registerBuiltinCommands(this.commandRegistry);
    this.interpreter = new Interpreter(
      variableStore,
      this.commandRegistry,
      engine,
    );
    this.currentScript = '';
  }

  public update(): void {
    this.interpreter.step();
  }

  public load(
    id: string,
    script: Script,
    startPc: number = 0,
    control?: ControlState,
  ): void {
    assertValidStartPc(startPc, script.commands.length, id);
    for (const command of script.commands) {
      if (
        !FLOW_COMMANDS.has(command.type) &&
        !this.commandRegistry.has(command.type)
      ) {
        throw new VNScriptError(
          `Unknown command "@${command.type}" in script "${id}" ` +
            `at line ${command.line}.`,
          {
            phase: 'load',
            script: id,
            line: command.line,
            command: command.type,
          },
        );
      }
    }
    // Assign after interpreter.load so an invalid control state does not leave
    // currentScript pointing at a script that was never loaded.
    this.interpreter.load(script, startPc, id, control);
    this.currentScript = id;
  }

  public getState(): {
    currentScript: string;
    pc: number;
    control: ControlState;
  } {
    return {
      currentScript: this.currentScript,
      pc: this.interpreter.getPc(),
      control: this.interpreter.getControlState(),
    };
  }

  /** 等待中返回阻塞指令的类型（用于存档捕获；其余时候为 null） */
  public getBlockedCommandType(): string | null {
    return this.interpreter.getBlockedCommandType();
  }
}

export default ScriptEngine;

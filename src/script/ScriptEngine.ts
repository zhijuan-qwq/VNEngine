import type { VNEngine } from '@/types/engine';
import type { ControlState, LayeredImageDecl, Script } from '@/types/script';
import VariableStore from './VariableStore';
import Interpreter, { FLOW_COMMANDS, assertValidStartPc } from './Interpreter';
import CommandRegistry from './CommandRegistry';
import { registerBuiltinCommands } from './commands';
import { VNScriptError } from './errors';
import LayeredImageRegistry, {
  type LayeredImageRegistrySnapshot,
} from './LayeredImageRegistry';

class ScriptEngine {
  public readonly commandRegistry: CommandRegistry;
  private readonly layeredImages: LayeredImageRegistry;
  private interpreter: Interpreter;
  private currentScript: string;

  constructor(
    engine: VNEngine,
    variableStore: VariableStore,
    layeredImages: LayeredImageRegistry = new LayeredImageRegistry(),
  ) {
    this.commandRegistry = new CommandRegistry();
    registerBuiltinCommands(this.commandRegistry);
    this.layeredImages = layeredImages;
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
    // 声明冲突要在解释器状态被改写前发现；注册也要等 interpreter.load 成功，
    // 避免非法控制状态留下半加载的声明表。
    this.layeredImages.assertCompatible(id, script.layeredImages);
    // Assign after interpreter.load so an invalid control state does not leave
    // currentScript pointing at a script that was never loaded.
    this.interpreter.load(script, startPc, id, control);
    this.layeredImages.registerScript(id, script.layeredImages);
    this.currentScript = id;
  }

  public getLayeredImage(id: string): LayeredImageDecl | null {
    return this.layeredImages.get(id);
  }

  public getLayeredImageScripts(): string[] {
    return this.layeredImages.scriptIds();
  }

  /** 读档用：只注册声明，不改变解释器当前脚本/pc */
  public registerLayeredImageScript(scriptId: string, script: Script): void {
    this.layeredImages.registerScript(scriptId, script.layeredImages);
  }

  public snapshotLayeredImages(): LayeredImageRegistrySnapshot {
    return this.layeredImages.snapshot();
  }

  public restoreLayeredImages(snapshot: LayeredImageRegistrySnapshot): void {
    this.layeredImages.restore(snapshot);
  }

  public resetLayeredImages(): void {
    this.layeredImages.clear();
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

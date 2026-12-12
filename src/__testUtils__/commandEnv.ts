import EventBus from '@/core/EventBus';
import type { EngineEvents } from '@/types/events';
import CommandRegistry from '@/script/CommandRegistry';
import VariableStore from '@/script/VariableStore';
import type { Interpreter } from '@/script/Interpreter';
import { registerBuiltinCommands } from '@/script/commands';
import type { LayeredImageDecl, ScriptContext } from '@/types/script';
import type { CharacterState, VNEngine } from '@/types/engine';

export interface CommandWaitState {
  event: string | undefined;
  handler: ((payload?: unknown) => void) | undefined;
  cleanup: (() => void) | undefined;
}

export interface CommandEnv {
  ctx: ScriptContext;
  bus: EventBus<EngineEvents>;
  store: VariableStore;
  registry: CommandRegistry;
  wait: CommandWaitState;
  jumps: string[];
}

export interface CommandEnvOptions {
  layeredImages?: Map<string, LayeredImageDecl>;
  characters?: Record<string, CharacterState>;
}

export function makeCommandEnv(options: CommandEnvOptions = {}): CommandEnv {
  const bus = new EventBus<EngineEvents>();
  const layeredImages = options.layeredImages ?? new Map();
  const characters = options.characters ?? {};
  const engine = {
    eventBus: bus,
    script: {
      getLayeredImage: (id: string) => layeredImages.get(id) ?? null,
    },
    renderer: {
      getCharacterState: (id: string) => characters[id] ?? null,
    },
  } as unknown as VNEngine;
  const store = new VariableStore();
  const registry = new CommandRegistry();
  const wait: CommandWaitState = {
    event: undefined,
    handler: undefined,
    cleanup: undefined,
  };
  const jumps: string[] = [];
  const interpreter = {
    wait: vi.fn(
      (
        event: string,
        handler: (payload?: unknown) => void,
        cleanup?: () => void,
      ) => {
        wait.event = event;
        wait.handler = handler;
        wait.cleanup = cleanup;
      },
    ),
    jump: vi.fn((label: string) => {
      jumps.push(label);
    }),
  } as unknown as Interpreter;

  registerBuiltinCommands(registry);

  return {
    ctx: { engine, interpreter, store },
    bus,
    store,
    registry,
    wait,
    jumps,
  };
}

import Interpreter from '../Interpreter';
import { VNScriptError } from '../errors';
import CommandRegistry from '../CommandRegistry';
import VariableStore from '../VariableStore';
import EventBus from '../../core/EventBus';
import type { CommandHandler, ControlState, Script } from '@/types/script';
import type { VNEngine } from '@/types/engine';

function makeCmd(
  type: string,
  args: Record<string, unknown> = {},
  line = 1,
): { type: string; args: Record<string, unknown>; line: number } {
  return { type, args, line };
}

function makeScript(
  commands: Array<{
    type: string;
    args: Record<string, unknown>;
    line: number;
  }>,
  name = 'test',
): Script {
  const labels = new Map<string, number>();
  commands.forEach((cmd, i) => {
    if (cmd.type === 'label' && typeof cmd.args.name === 'string') {
      labels.set(cmd.args.name, i);
    }
  });
  return { name, commands, labels, metadata: {}, layeredImages: new Map() };
}

function makeEngine(bus: EventBus): VNEngine {
  return { eventBus: bus } as unknown as VNEngine;
}

function makeBlockingSay(): CommandHandler {
  return {
    type: 'say',
    execute: (ctx) => {
      ctx.interpreter.wait('input:click', () => {});
    },
  };
}

function roundTrip(control: ControlState): ControlState {
  return JSON.parse(JSON.stringify(control)) as ControlState;
}

function makeSayRecorder(bus: EventBus): {
  errors: ReturnType<typeof vi.fn>;
  sayTexts: string[];
} {
  const errors = vi.fn();
  const sayTexts: string[] = [];
  bus.on('script:error', errors);
  bus.on('script:command', (payload) => {
    const { cmd, args } = payload as {
      cmd: string;
      args: Record<string, unknown>;
    };
    if (cmd === 'say') sayTexts.push(args.text as string);
  });
  return { errors, sayTexts };
}

describe('Interpreter', () => {
  let interpreter: Interpreter;
  let store: VariableStore;
  let registry: CommandRegistry;
  let bus: EventBus;
  let engine: VNEngine;

  beforeEach(() => {
    store = new VariableStore();
    registry = new CommandRegistry();
    bus = new EventBus();
    engine = makeEngine(bus);
    interpreter = new Interpreter(store, registry, engine);
  });

  describe('getPc', () => {
    it('should return 0 after construction', () => {
      expect(interpreter.getPc()).toBe(0);
    });

    it('should return the pc set by load with startPc', () => {
      const script = makeScript([
        { type: 'say', args: {}, line: 1 },
        { type: 'say', args: {}, line: 2 },
      ]);
      interpreter.load(script, 1);
      expect(interpreter.getPc()).toBe(1);
    });

    it('should report the blocked command pc while waiting', () => {
      registry.register({
        type: 'say',
        execute: (ctx) => {
          ctx.interpreter.wait('input:click', () => {});
        },
      });
      const script = makeScript([
        makeCmd('say', { text: 'a' }, 1),
        makeCmd('say', { text: 'b' }, 2),
      ]);
      interpreter.load(script);
      interpreter.step(); // blocks at the first @say
      expect(interpreter.getPc()).toBe(0);

      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // resumes and blocks at the second @say
      expect(interpreter.getPc()).toBe(1);
    });
  });

  describe('getBlockedCommandType', () => {
    it('should return null when not waiting', () => {
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      expect(interpreter.getBlockedCommandType()).toBeNull();
    });

    it('should return the blocked command type while waiting', () => {
      registry.register({
        type: 'say',
        execute: (ctx) => {
          ctx.interpreter.wait('input:click', () => {});
        },
      });
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      interpreter.step();
      expect(interpreter.getBlockedCommandType()).toBe('say');

      bus.emit('input:click', { x: 0, y: 0 });
      expect(interpreter.getBlockedCommandType()).toBeNull();
    });
  });

  describe('load', () => {
    it('should reset pc to 0 by default', () => {
      const script = makeScript([{ type: 'say', args: {}, line: 1 }]);
      interpreter.load(script);
      expect(interpreter.getPc()).toBe(0);
    });

    it('should reset call stack', () => {
      const script = makeScript([
        makeCmd('say', {}, 1),
        makeCmd('label', { name: 'sub' }, 2),
      ]);
      interpreter.load(script);
      interpreter.call('sub');
      interpreter.load(script);
      expect(() => interpreter.return()).toThrow(
        'Call stack is empty. Cannot return from function.',
      );
    });

    it('should accept an optional startPc', () => {
      const script = makeScript([
        { type: 'say', args: {}, line: 1 },
        { type: 'say', args: {}, line: 2 },
        { type: 'say', args: {}, line: 3 },
      ]);
      interpreter.load(script, 2);
      expect(interpreter.getPc()).toBe(2);
    });

    it('should throw on a negative startPc', () => {
      const script = makeScript([{ type: 'say', args: {}, line: 1 }]);
      expect(() => interpreter.load(script, -1)).toThrow(
        'Invalid startPc -1 for script "test" (expected an integer in 0..1).',
      );
    });

    it('should throw when startPc is beyond the last command', () => {
      const script = makeScript([{ type: 'say', args: {}, line: 1 }]);
      expect(() => interpreter.load(script, 2)).toThrow(
        'Invalid startPc 2 for script "test" (expected an integer in 0..1).',
      );
    });

    it('should throw on a non-integer startPc', () => {
      const script = makeScript([{ type: 'say', args: {}, line: 1 }]);
      expect(() => interpreter.load(script, 0.5)).toThrow(/Invalid startPc/);
      expect(() => interpreter.load(script, NaN)).toThrow(/Invalid startPc/);
    });

    it('should accept startPc equal to the command count', () => {
      const script = makeScript([{ type: 'say', args: {}, line: 1 }]);
      expect(() => interpreter.load(script, 1)).not.toThrow();
      expect(interpreter.getPc()).toBe(1);
    });
  });

  describe('step', () => {
    it('should emit script:end for an empty script', () => {
      const handler = vi.fn();
      bus.on('script:end', handler);
      interpreter.load(makeScript([]));
      interpreter.step();
      expect(handler).toHaveBeenCalledWith({});
    });

    it('should emit script:end when pc reaches end of commands', () => {
      const handler = vi.fn();
      bus.on('script:end', handler);
      const script = makeScript([{ type: 'say', args: {}, line: 1 }]);
      registry.register({ type: 'say', execute: vi.fn() });
      interpreter.load(script);
      interpreter.step();
      expect(handler).toHaveBeenCalledWith({});
    });

    it('should skip when state is waiting', () => {
      const execute = vi.fn();
      registry.register({ type: 'say', execute });
      const script = makeScript([
        { type: 'say', args: { speaker: 'Hero' }, line: 1 },
        { type: 'end', args: {}, line: 2 },
      ]);
      interpreter.load(script);
      interpreter.wait('input:click', () => {});
      interpreter.step();
      expect(execute).not.toHaveBeenCalled();
    });

    it('should skip label commands and increment pc', () => {
      const execute = vi.fn();
      registry.register({ type: 'say', execute });
      const script = makeScript([
        { type: 'label', args: { name: 'start' }, line: 1 },
        { type: 'say', args: { speaker: 'Hero' }, line: 2 },
      ]);
      interpreter.load(script);
      interpreter.step();
      expect(interpreter.getPc()).toBe(1);
      expect(execute).not.toHaveBeenCalled();
    });

    it('should dispatch command to registry', () => {
      const execute = vi.fn();
      registry.register({ type: 'say', execute } as CommandHandler);
      const script = makeScript([
        { type: 'say', args: { speaker: 'Hero', text: 'Hi' }, line: 1 },
      ]);
      interpreter.load(script);
      interpreter.step();
      expect(execute).toHaveBeenCalledOnce();
    });

    it('should emit script:command before executing a command', () => {
      const order: string[] = [];
      bus.on('script:command', (payload) =>
        order.push(`cmd:${(payload as { cmd: string }).cmd}`),
      );
      registry.register({
        type: 'say',
        execute: () => order.push('exec:say'),
      });
      interpreter.load(makeScript([makeCmd('say', { text: 'Hi' }, 1)]));
      interpreter.step();
      expect(order).toEqual(['cmd:say', 'exec:say']);
    });

    it('should include the command args in the script:command payload', () => {
      const handler = vi.fn();
      bus.on('script:command', handler);
      registry.register({ type: 'say', execute: vi.fn() });
      interpreter.load(makeScript([makeCmd('say', { text: 'Hi' }, 1)]));
      interpreter.step();
      expect(handler).toHaveBeenCalledWith({
        cmd: 'say',
        args: { text: 'Hi' },
      });
    });

    it('should emit script:command for flow commands too', () => {
      const handler = vi.fn();
      bus.on('script:command', handler);
      interpreter.load(makeScript([makeCmd('label', { name: 'x' }, 1)]));
      interpreter.step();
      expect(handler).toHaveBeenCalledWith({
        cmd: 'label',
        args: { name: 'x' },
      });
    });

    it('should increment pc after executing a command', () => {
      registry.register({ type: 'say', execute: vi.fn() });
      const script = makeScript([
        { type: 'say', args: {}, line: 1 },
        { type: 'end', args: {}, line: 2 },
      ]);
      interpreter.load(script);
      interpreter.step();
      expect(interpreter.getPc()).toBe(1);
    });

    it('should emit script:end only once after completion', () => {
      const handler = vi.fn();
      bus.on('script:end', handler);
      registry.register({ type: 'say', execute: vi.fn() });
      interpreter.load(makeScript([{ type: 'say', args: {}, line: 1 }]));
      interpreter.step();
      expect(handler).toHaveBeenCalledTimes(1);
      interpreter.step();
      interpreter.step();
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('should not end while waiting, and end once the wait resolves', () => {
      const handler = vi.fn();
      bus.on('script:end', handler);
      registry.register({
        type: 'say',
        execute: (ctx) => {
          ctx.interpreter.wait('input:click', () => {});
        },
      });
      interpreter.load(makeScript([{ type: 'say', args: {}, line: 1 }]));
      interpreter.step(); // executes @say -> waiting, pc past the end
      expect(handler).not.toHaveBeenCalled();
      interpreter.step(); // still waiting
      expect(handler).not.toHaveBeenCalled();

      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // wait resolved -> end
      expect(handler).toHaveBeenCalledTimes(1);
      interpreter.step();
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('should emit script:end and stop advancing on @end', () => {
      const handler = vi.fn();
      bus.on('script:end', handler);
      const sayExecute = vi.fn();
      registry.register({ type: 'say', execute: sayExecute });
      const script = makeScript([
        makeCmd('end', {}, 1),
        makeCmd('say', { text: 'after' }, 2),
      ]);
      interpreter.load(script);
      interpreter.step();
      expect(handler).toHaveBeenCalledWith({});
      expect(interpreter.getPc()).toBe(2);
      interpreter.step();
      expect(sayExecute).not.toHaveBeenCalled();
    });
  });

  describe('errors', () => {
    it('should emit script:error and keep running when a handler throws', () => {
      const errorHandler = vi.fn();
      const endHandler = vi.fn();
      bus.on('script:error', errorHandler);
      bus.on('script:end', endHandler);
      registry.register({
        type: 'say',
        execute: () => {
          throw new Error('boom');
        },
      });
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      expect(() => interpreter.step()).not.toThrow();
      expect(errorHandler).toHaveBeenCalledWith({
        message: 'boom',
        phase: 'runtime',
        script: 'test',
        line: 1,
        command: 'say',
      });
      expect(endHandler).toHaveBeenCalledTimes(1);
    });

    it('should include the command type and line in the payload', () => {
      const errorHandler = vi.fn();
      bus.on('script:error', errorHandler);
      registry.register({ type: 'say', execute: vi.fn() });
      registry.register({
        type: 'boom',
        execute: () => {
          throw new Error('nope');
        },
      });
      interpreter.load(
        makeScript([makeCmd('say', {}, 1), makeCmd('boom', {}, 7)]),
      );
      interpreter.step();
      interpreter.step();
      expect(errorHandler).toHaveBeenCalledWith({
        message: 'nope',
        phase: 'runtime',
        script: 'test',
        line: 7,
        command: 'boom',
      });
    });

    it('should not run subsequent commands after a script error', () => {
      registry.register({
        type: 'boom',
        execute: () => {
          throw new Error('boom');
        },
      });
      const sayExecute = vi.fn();
      registry.register({ type: 'say', execute: sayExecute });
      interpreter.load(
        makeScript([makeCmd('boom', {}, 1), makeCmd('say', {}, 2)]),
      );
      interpreter.step();
      expect(interpreter.getPc()).toBe(2);
      interpreter.step();
      expect(sayExecute).not.toHaveBeenCalled();
    });

    it('should emit script:error only once when steps continue', () => {
      const errorHandler = vi.fn();
      bus.on('script:error', errorHandler);
      registry.register({
        type: 'boom',
        execute: () => {
          throw new Error('boom');
        },
      });
      interpreter.load(makeScript([makeCmd('boom', {}, 1)]));
      interpreter.step();
      interpreter.step();
      interpreter.step();
      expect(errorHandler).toHaveBeenCalledTimes(1);
    });

    it('should not let a script:error listener failure escape step', () => {
      const consoleSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const endHandler = vi.fn();
      bus.on('script:error', () => {
        throw new Error('listener boom');
      });
      bus.on('script:end', endHandler);
      registry.register({
        type: 'boom',
        execute: () => {
          throw new Error('boom');
        },
      });
      interpreter.load(makeScript([makeCmd('boom', {}, 1)]));
      expect(() => interpreter.step()).not.toThrow();
      expect(endHandler).toHaveBeenCalledTimes(1);
      consoleSpy.mockRestore();
    });
  });

  describe('jump', () => {
    it('should set pc to the label position', () => {
      const script = makeScript([
        { type: 'label', args: { name: 'start' }, line: 1 },
        { type: 'label', args: { name: 'target' }, line: 2 },
      ]);
      interpreter.load(script);
      interpreter.jump('target');
      expect(interpreter.getPc()).toBe(1);
    });

    it('should throw when label does not exist', () => {
      const script = makeScript([
        { type: 'label', args: { name: 'start' }, line: 1 },
      ]);
      interpreter.load(script);
      expect(() => interpreter.jump('nonexistent')).toThrow(
        'Label "nonexistent" not found in script "test".',
      );
    });

    it('should throw when jump is called without a loaded script', () => {
      expect(() => interpreter.jump('any')).toThrow(
        'Label "any" not found in script "".',
      );
    });
  });

  describe('call and return', () => {
    it('should push pc+1 and jump to label on call', () => {
      const script = makeScript([
        makeCmd('label', { name: 'start' }, 1),
        makeCmd('label', { name: 'sub' }, 2),
      ]);
      interpreter.load(script);
      interpreter.call('sub');
      expect(interpreter.getPc()).toBe(1);
    });

    it('should restore pc from call stack on return', () => {
      const script = makeScript([
        makeCmd('say', {}, 1),
        makeCmd('label', { name: 'sub' }, 2),
      ]);
      interpreter.load(script);
      interpreter.call('sub');
      interpreter.return();
      expect(interpreter.getPc()).toBe(1);
    });

    it('should support nested calls', () => {
      const script = makeScript([
        makeCmd('say', {}, 1),
        makeCmd('label', { name: 'a' }, 2),
        makeCmd('say', {}, 3),
        makeCmd('label', { name: 'b' }, 4),
      ]);
      interpreter.load(script);
      interpreter.call('b');
      expect(interpreter.getPc()).toBe(3);
      interpreter.call('a');
      expect(interpreter.getPc()).toBe(1);
      interpreter.return();
      expect(interpreter.getPc()).toBe(4);
      interpreter.return();
      expect(interpreter.getPc()).toBe(1);
    });

    it('should throw on return with empty call stack', () => {
      const script = makeScript([
        { type: 'label', args: { name: 'start' }, line: 1 },
      ]);
      interpreter.load(script);
      expect(() => interpreter.return()).toThrow(
        'Call stack is empty. Cannot return from function.',
      );
    });

    it('should throw on call to non-existent label', () => {
      const script = makeScript([
        { type: 'label', args: { name: 'start' }, line: 1 },
      ]);
      interpreter.load(script);
      expect(() => interpreter.call('nonexistent')).toThrow(
        'Label "nonexistent" not found in script "test".',
      );
    });
  });

  describe('wait', () => {
    it('should set state to waiting and prevent step execution', () => {
      const execute = vi.fn();
      registry.register({ type: 'say', execute });
      const script = makeScript([
        { type: 'say', args: { speaker: 'Hero' }, line: 1 },
      ]);
      interpreter.load(script);
      interpreter.wait('input:click', () => {});
      interpreter.step();
      expect(execute).not.toHaveBeenCalled();
    });

    it('should call handler and set state to running when event fires', () => {
      const callback = vi.fn();
      const execute = vi.fn();
      registry.register({ type: 'say', execute });
      const script = makeScript([
        { type: 'say', args: { speaker: 'Hero' }, line: 1 },
      ]);
      interpreter.load(script);
      interpreter.wait('input:click', callback);
      bus.emit('input:click', { x: 0, y: 0 });
      expect(callback).toHaveBeenCalledOnce();
      interpreter.step();
      expect(execute).toHaveBeenCalledOnce();
    });
  });

  describe('wait lifecycle', () => {
    it('should cancel a pending wait when a script is loaded', () => {
      const handler = vi.fn();
      const script = makeScript([makeCmd('say', {}, 1)]);
      interpreter.load(script);
      interpreter.wait('input:click', handler);
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      bus.emit('input:click', { x: 0, y: 0 });
      expect(handler).not.toHaveBeenCalled();
    });

    it('should run the wait cleanup when load cancels the wait', () => {
      const cleanup = vi.fn();
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      interpreter.wait('input:click', () => {}, cleanup);
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('should run the wait cleanup after the wait event fires', () => {
      const cleanup = vi.fn();
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      interpreter.wait('input:click', () => {}, cleanup);
      bus.emit('input:click', { x: 0, y: 0 });
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('should throw when wait is called while a wait is pending', () => {
      interpreter.load(makeScript([makeCmd('say', {}, 1)]));
      interpreter.wait('input:click', () => {});
      expect(() => interpreter.wait('script:wait:done', () => {})).toThrow(
        'Cannot wait for "script:wait:done" while already waiting for "input:click".',
      );
    });

    it('should report a handler failure when the wait event fires', () => {
      const errorHandler = vi.fn();
      bus.on('script:error', errorHandler);
      interpreter.load(makeScript([makeCmd('say', {}, 5)]));
      interpreter.wait('input:click', () => {
        throw new Error('handler boom');
      });
      bus.emit('input:click', { x: 0, y: 0 });
      expect(errorHandler).toHaveBeenCalledWith({
        message: 'handler boom',
        phase: 'runtime',
        script: 'test',
        line: 5,
        command: 'say',
      });
    });
  });

  describe('flow commands via step', () => {
    describe('@jump', () => {
      it('should jump to label via step', () => {
        const script = makeScript([
          makeCmd('jump', { '0': 'target' }, 1),
          makeCmd('say', {}, 2),
          makeCmd('label', { name: 'target' }, 3),
          makeCmd('say', {}, 4),
        ]);
        registry.register({ type: 'say', execute: vi.fn() });
        interpreter.load(script);
        interpreter.step();
        expect(interpreter.getPc()).toBe(2);
      });

      it('should report a missing jump label via script:error', () => {
        const errorHandler = vi.fn();
        const endHandler = vi.fn();
        bus.on('script:error', errorHandler);
        bus.on('script:end', endHandler);
        const script = makeScript([makeCmd('jump', { '0': 'missing' }, 1)]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: 'Label "missing" not found in script "test".',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'jump',
        });
        expect(endHandler).toHaveBeenCalledTimes(1);
      });

      it('should report a @jump without a label name', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        interpreter.load(makeScript([makeCmd('jump', {}, 1)]));
        interpreter.step();
        expect(errorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'Flow command is missing a label name.',
            command: 'jump',
          }),
        );
      });

      it('should reject extra args on @jump', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        interpreter.load(
          makeScript([makeCmd('jump', { '0': 'target', '1': 'extra' }, 1)]),
        );
        interpreter.step();
        expect(errorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            message: '@jump does not accept argument "1".',
            command: 'jump',
          }),
        );
      });

      it('should reject extra args on @end', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        interpreter.load(makeScript([makeCmd('end', { '0': 'extra' }, 1)]));
        interpreter.step();
        expect(errorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            message: '@end does not accept argument "0".',
            command: 'end',
          }),
        );
      });
    });

    describe('@call', () => {
      it('should call and push return address via step', () => {
        const script = makeScript([
          makeCmd('call', { '0': 'sub' }, 1),
          makeCmd('end', {}, 2),
          makeCmd('label', { name: 'sub' }, 3),
          makeCmd('say', {}, 4),
        ]);
        registry.register({ type: 'say', execute: vi.fn() });
        interpreter.load(script);
        interpreter.step();
        expect(interpreter.getPc()).toBe(2);
      });

      it('should report a @call without a label name', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        interpreter.load(makeScript([makeCmd('call', {}, 1)]));
        interpreter.step();
        expect(errorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'Flow command is missing a label name.',
            command: 'call',
          }),
        );
      });
    });

    describe('@return', () => {
      it('should return to caller via step', () => {
        const script = makeScript([
          makeCmd('jump', { '0': 'main' }, 1),
          makeCmd('label', { name: 'sub' }, 2),
          makeCmd('say', { text: 'in sub' }, 3),
          makeCmd('return', {}, 4),
          makeCmd('label', { name: 'main' }, 5),
          makeCmd('call', { '0': 'sub' }, 6),
          makeCmd('say', { text: 'after' }, 7),
        ]);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        interpreter.load(script);
        interpreter.step();
        expect(interpreter.getPc()).toBe(4);
        interpreter.step();
        expect(interpreter.getPc()).toBe(5);
        interpreter.step();
        expect(interpreter.getPc()).toBe(1);
        interpreter.step();
        expect(interpreter.getPc()).toBe(2);
        interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'in sub',
        });
        interpreter.step();
        expect(interpreter.getPc()).toBe(6);
        interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(2);
        expect(sayExecute).toHaveBeenLastCalledWith(expect.any(Object), {
          text: 'after',
        });
      });

      it('should report an empty call stack via script:error', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        const script = makeScript([makeCmd('return', {}, 1)]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: 'Call stack is empty. Cannot return from function.',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'return',
        });
      });
    });

    describe('@if / @elseif / @else / @endif', () => {
      it('should execute if-block when condition is true', () => {
        store.set('x', 10);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 5) }, 1),
          makeCmd('say', { text: 'yes' }, 2),
          makeCmd('endif', {}, 3),
        ]);
        interpreter.load(script);
        interpreter.step();
        interpreter.step();
        expect(sayExecute).toHaveBeenCalledOnce();
        expect(interpreter.getPc()).toBe(2);
      });

      it('should skip if-block when condition is false', () => {
        store.set('x', 3);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 5) }, 1),
          makeCmd('say', { text: 'yes' }, 2),
          makeCmd('endif', {}, 3),
          makeCmd('say', { text: 'after' }, 4),
        ]);
        interpreter.load(script);
        interpreter.step();
        expect(interpreter.getPc()).toBe(2);
        interpreter.step();
        expect(interpreter.getPc()).toBe(3);
        interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'after',
        });
      });

      it('should execute elseif when first condition is false and second is true', () => {
        store.set('x', 7);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 10) }, 1),
          makeCmd('say', { text: 'gt10' }, 2),
          makeCmd('elseif', { expression: createGtExpr('x', 5) }, 3),
          makeCmd('say', { text: 'gt5' }, 4),
          makeCmd('endif', {}, 5),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 5; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'gt5',
        });
      });

      it('should execute else when all conditions are false', () => {
        store.set('x', 2);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 10) }, 1),
          makeCmd('say', { text: 'gt10' }, 2),
          makeCmd('else', {}, 3),
          makeCmd('say', { text: 'fallback' }, 4),
          makeCmd('endif', {}, 5),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 5; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'fallback',
        });
      });

      it('should skip else when if condition is true', () => {
        store.set('x', 15);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 10) }, 1),
          makeCmd('say', { text: 'gt10' }, 2),
          makeCmd('else', {}, 3),
          makeCmd('say', { text: 'fallback' }, 4),
          makeCmd('endif', {}, 5),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 5; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'gt10',
        });
      });

      it('should only execute first matching branch', () => {
        store.set('x', 7);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 10) }, 1),
          makeCmd('say', { text: 'gt10' }, 2),
          makeCmd('elseif', { expression: createGtExpr('x', 5) }, 3),
          makeCmd('say', { text: 'gt5' }, 4),
          makeCmd('elseif', { expression: createGtExpr('x', 0) }, 5),
          makeCmd('say', { text: 'gt0' }, 6),
          makeCmd('endif', {}, 7),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 7; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'gt5',
        });
      });

      it('should handle nested if blocks', () => {
        store.set('a', 10);
        store.set('b', 20);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('a', 5) }, 1),
          makeCmd('if', { expression: createGtExpr('b', 15) }, 2),
          makeCmd('say', { text: 'inner' }, 3),
          makeCmd('endif', {}, 4),
          makeCmd('endif', {}, 5),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 5; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'inner',
        });
      });

      it('should skip everything in nested false if', () => {
        store.set('a', 0);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('a', 5) }, 1),
          makeCmd('say', { text: 'outer' }, 2),
          makeCmd('if', { expression: { type: 'var', name: 'b' } }, 3),
          makeCmd('say', { text: 'inner' }, 4),
          makeCmd('endif', {}, 5),
          makeCmd('endif', {}, 6),
          makeCmd('say', { text: 'after' }, 7),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 7; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
        expect(sayExecute).toHaveBeenCalledWith(expect.any(Object), {
          text: 'after',
        });
      });

      it('should report @elseif without @if via script:error', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        const script = makeScript([
          makeCmd('elseif', { expression: createGtExpr('x', 0) }, 1),
        ]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: '@elseif without matching @if',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'elseif',
        });
      });

      it('should report @else without @if via script:error', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        const script = makeScript([makeCmd('else', {}, 1)]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: '@else without matching @if',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'else',
        });
      });

      it('should report @endif without @if via script:error', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        const script = makeScript([makeCmd('endif', {}, 1)]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: '@endif without matching @if',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'endif',
        });
      });

      it('should report an unclosed @if via script:error', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        store.set('x', 0);
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 5) }, 1),
          makeCmd('say', {}, 2),
        ]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: 'Unclosed @if block starting at line 1.',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'if',
        });
      });

      it('should report an unclosed nested @if via script:error', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        store.set('x', 0);
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 5) }, 1),
          makeCmd('if', { expression: createGtExpr('x', 0) }, 2),
          makeCmd('say', {}, 3),
          makeCmd('endif', {}, 4),
        ]);
        interpreter.load(script);
        expect(() => interpreter.step()).not.toThrow();
        expect(errorHandler).toHaveBeenCalledWith({
          message: 'Unclosed @if block starting at line 1.',
          phase: 'runtime',
          script: 'test',
          line: 1,
          command: 'if',
        });
      });

      it('should evaluate flag conditions', () => {
        store.setFlag('seen');
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: { type: 'flag', name: 'seen' } }, 1),
          makeCmd('say', { text: 'flagged' }, 2),
          makeCmd('endif', {}, 3),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 3; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
      });

      it('should evaluate variable condition (non-zero is truthy)', () => {
        store.set('score', 100);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: { type: 'var', name: 'score' } }, 1),
          makeCmd('say', { text: 'has score' }, 2),
          makeCmd('endif', {}, 3),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 3; i++) interpreter.step();
        expect(sayExecute).toHaveBeenCalledTimes(1);
      });
    });

    describe('if block isolation', () => {
      it('should not leak if blocks across a jump out', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        store.set('x', 1);
        registry.register({ type: 'say', execute: vi.fn() });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 0) }, 1),
          makeCmd('jump', { '0': 'end' }, 2),
          makeCmd('endif', {}, 3),
          makeCmd('label', { name: 'end' }, 4),
          makeCmd('endif', {}, 5),
        ]);
        interpreter.load(script);
        interpreter.step(); // @if true -> enters block
        interpreter.step(); // @jump end -> exits the block
        expect(interpreter.getPc()).toBe(3);
        interpreter.step(); // label end -> pc 4
        interpreter.step(); // stray @endif: the block must be gone
        expect(errorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            message: '@endif without matching @if',
            command: 'endif',
          }),
        );
      });

      it('should keep the if stack across a call and return', () => {
        store.set('x', 10);
        const sayExecute = vi.fn();
        registry.register({ type: 'say', execute: sayExecute });
        const script = makeScript([
          makeCmd('if', { expression: createGtExpr('x', 5) }, 1),
          makeCmd('call', { '0': 'sub' }, 2),
          makeCmd('say', { text: 'after' }, 3),
          makeCmd('endif', {}, 4),
          makeCmd('label', { name: 'sub' }, 5),
          makeCmd('say', { text: 'in sub' }, 6),
          makeCmd('return', {}, 7),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 7; i++) interpreter.step();
        // The callee's @return must not pop the caller's @if block, so the
        // @endif still matches and both say commands run.
        expect(sayExecute).toHaveBeenCalledTimes(2);
      });

      it('should truncate if blocks opened inside a call on return', () => {
        const errorHandler = vi.fn();
        bus.on('script:error', errorHandler);
        store.set('x', 1);
        registry.register({ type: 'say', execute: vi.fn() });
        const script = makeScript([
          makeCmd('call', { '0': 'sub' }, 1),
          makeCmd('endif', {}, 2),
          makeCmd('label', { name: 'sub' }, 3),
          makeCmd('if', { expression: createGtExpr('x', 0) }, 4),
          makeCmd('return', {}, 5),
          makeCmd('endif', {}, 6),
        ]);
        interpreter.load(script);
        for (let i = 0; i < 4; i++) interpreter.step();
        // The @if opened inside the callee must be truncated by its @return, so
        // the top-level @endif finds an empty stack.
        interpreter.step();
        expect(errorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            message: '@endif without matching @if',
            command: 'endif',
          }),
        );
      });
    });
  });

  describe('control state', () => {
    it('should return an isolated copy of the stacks', () => {
      const script = makeScript([
        makeCmd('if', { expression: true }, 1),
        makeCmd('say', {}, 2),
        makeCmd('endif', {}, 3),
      ]);
      interpreter.load(script);
      interpreter.step();

      const control = interpreter.getControlState();
      expect(control).toEqual({
        callStack: [],
        ifStack: [{ hasMatched: true, ifPc: 0, endifPc: 2 }],
      });

      control.ifStack[0].hasMatched = false;
      control.callStack.push({ returnPc: 0, ifDepth: 0 });
      expect(interpreter.getControlState()).toEqual({
        callStack: [],
        ifStack: [{ hasMatched: true, ifPc: 0, endifPc: 2 }],
      });
    });

    it('should resume inside an @if block after restore', () => {
      registry.register(makeBlockingSay());
      const { errors, sayTexts } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('if', { expression: true }, 1),
        makeCmd('say', { text: 'inside' }, 2),
        makeCmd('endif', {}, 3),
        makeCmd('say', { text: 'after' }, 4),
      ]);

      interpreter.load(script);
      interpreter.step(); // @if
      interpreter.step(); // blocks at "inside"

      const pc = interpreter.getPc();
      const control = roundTrip(interpreter.getControlState());
      expect(pc).toBe(1);
      expect(control.ifStack).toHaveLength(1);

      interpreter.load(script, pc, 'test', control);
      interpreter.step(); // replays "inside"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // @endif
      interpreter.step(); // "after"

      expect(errors).not.toHaveBeenCalled();
      expect(sayTexts).toEqual(['inside', 'inside', 'after']);
    });

    it('should resume inside nested @if blocks', () => {
      registry.register(makeBlockingSay());
      const { errors } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('if', { expression: true }, 1),
        makeCmd('if', { expression: true }, 2),
        makeCmd('say', { text: 'inner' }, 3),
        makeCmd('endif', {}, 4),
        makeCmd('say', { text: 'outer' }, 5),
        makeCmd('endif', {}, 6),
      ]);

      interpreter.load(script);
      interpreter.step(); // outer @if
      interpreter.step(); // inner @if
      interpreter.step(); // blocks at "inner"

      const control = roundTrip(interpreter.getControlState());
      expect(control.ifStack).toEqual([
        { hasMatched: true, ifPc: 0, endifPc: 5 },
        { hasMatched: true, ifPc: 1, endifPc: 3 },
      ]);

      interpreter.load(script, 2, 'test', control);
      interpreter.step(); // replays "inner"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // inner @endif
      interpreter.step(); // blocks at "outer"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // outer @endif

      expect(errors).not.toHaveBeenCalled();
    });

    it('should resume inside an @elseif branch', () => {
      registry.register(makeBlockingSay());
      const { errors, sayTexts } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('if', { expression: false }, 1),
        makeCmd('say', { text: 'skip' }, 2),
        makeCmd('elseif', { expression: true }, 3),
        makeCmd('say', { text: 'branch' }, 4),
        makeCmd('endif', {}, 5),
        makeCmd('say', { text: 'after' }, 6),
      ]);

      interpreter.load(script);
      interpreter.step(); // @if false -> @elseif
      interpreter.step(); // @elseif true
      interpreter.step(); // blocks at "branch"

      const control = roundTrip(interpreter.getControlState());
      expect(control.ifStack).toEqual([
        { hasMatched: true, ifPc: 0, endifPc: 4 },
      ]);

      interpreter.load(script, 3, 'test', control);
      interpreter.step(); // replays "branch"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // @endif
      interpreter.step(); // "after"

      expect(errors).not.toHaveBeenCalled();
      expect(sayTexts).toEqual(['branch', 'branch', 'after']);
    });

    it('should resume inside an @else branch', () => {
      registry.register(makeBlockingSay());
      const { errors, sayTexts } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('if', { expression: false }, 1),
        makeCmd('elseif', { expression: false }, 2),
        makeCmd('say', { text: 'skip' }, 3),
        makeCmd('else', {}, 4),
        makeCmd('say', { text: 'fallback' }, 5),
        makeCmd('endif', {}, 6),
        makeCmd('say', { text: 'after' }, 7),
      ]);

      interpreter.load(script);
      interpreter.step(); // @if false
      interpreter.step(); // @elseif false -> @else
      interpreter.step(); // @else
      interpreter.step(); // blocks at "fallback"

      const control = roundTrip(interpreter.getControlState());
      expect(control.ifStack).toEqual([
        { hasMatched: true, ifPc: 0, endifPc: 5 },
      ]);

      interpreter.load(script, 4, 'test', control);
      interpreter.step(); // replays "fallback"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // @endif
      interpreter.step(); // "after"

      expect(errors).not.toHaveBeenCalled();
      expect(sayTexts).toEqual(['fallback', 'fallback', 'after']);
    });

    it('should resume inside an @call sub-flow', () => {
      registry.register(makeBlockingSay());
      const { errors, sayTexts } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('label', { name: 'main' }, 1),
        makeCmd('call', { '0': 'sub' }, 2),
        makeCmd('say', { text: 'after' }, 3),
        makeCmd('end', {}, 4),
        makeCmd('label', { name: 'sub' }, 5),
        makeCmd('say', { text: 'inside' }, 6),
        makeCmd('return', {}, 7),
      ]);

      interpreter.load(script);
      interpreter.step(); // @label main
      interpreter.step(); // @call sub
      interpreter.step(); // @label sub
      interpreter.step(); // blocks at "inside"

      const pc = interpreter.getPc();
      const control = roundTrip(interpreter.getControlState());
      expect(control.callStack).toEqual([{ returnPc: 2, ifDepth: 0 }]);

      interpreter.load(script, pc, 'test', control);
      interpreter.step(); // replays "inside"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // @return
      interpreter.step(); // "after"

      expect(errors).not.toHaveBeenCalled();
      expect(sayTexts).toEqual(['inside', 'inside', 'after']);
    });

    it('should resume an @if block opened inside an @call', () => {
      registry.register(makeBlockingSay());
      const { errors } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('if', { expression: true }, 1),
        makeCmd('call', { '0': 'sub' }, 2),
        makeCmd('say', { text: 'after call' }, 3),
        makeCmd('endif', {}, 4),
        makeCmd('end', {}, 5),
        makeCmd('label', { name: 'sub' }, 6),
        makeCmd('if', { expression: true }, 7),
        makeCmd('say', { text: 'inside' }, 8),
        makeCmd('endif', {}, 9),
        makeCmd('return', {}, 10),
      ]);

      interpreter.load(script);
      interpreter.step(); // outer @if
      interpreter.step(); // @call sub
      interpreter.step(); // @label sub
      interpreter.step(); // inner @if
      interpreter.step(); // blocks at "inside"

      const pc = interpreter.getPc();
      const control = roundTrip(interpreter.getControlState());
      expect(control.callStack).toEqual([{ returnPc: 2, ifDepth: 1 }]);
      expect(control.ifStack).toEqual([
        { hasMatched: true, ifPc: 0, endifPc: 3 },
        { hasMatched: true, ifPc: 6, endifPc: 8 },
      ]);

      interpreter.load(script, pc, 'test', control);
      interpreter.step(); // replays "inside"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // inner @endif
      interpreter.step(); // @return
      interpreter.step(); // blocks at "after call"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // outer @endif
      interpreter.step(); // @end

      expect(errors).not.toHaveBeenCalled();
    });

    it('should rebuild the if stack for a legacy save without control', () => {
      registry.register(makeBlockingSay());
      const { errors } = makeSayRecorder(bus);
      const script = makeScript([
        makeCmd('if', { expression: true }, 1),
        makeCmd('say', { text: 'inside' }, 2),
        makeCmd('endif', {}, 3),
        makeCmd('say', { text: 'after' }, 4),
      ]);

      interpreter.load(script);
      interpreter.step(); // @if
      interpreter.step(); // blocks at "inside"

      interpreter.load(script, interpreter.getPc());
      expect(interpreter.getControlState().ifStack).toEqual([
        { hasMatched: true, ifPc: 0, endifPc: 2 },
      ]);

      interpreter.step(); // replays "inside"
      bus.emit('input:click', { x: 0, y: 0 });
      interpreter.step(); // @endif
      interpreter.step(); // "after"

      expect(errors).not.toHaveBeenCalled();
    });

    it('should mark an unreached @elseif as unmatched when rebuilding', () => {
      const sayExecute = vi.fn();
      registry.register({ type: 'say', execute: sayExecute });
      const script = makeScript([
        makeCmd('if', { expression: false }, 1),
        makeCmd('elseif', { expression: true }, 2),
        makeCmd('say', { text: 'branch' }, 3),
        makeCmd('endif', {}, 4),
      ]);

      interpreter.load(script);
      interpreter.step(); // @if false -> pc lands on @elseif

      interpreter.load(script, interpreter.getPc());
      expect(interpreter.getControlState().ifStack).toEqual([
        { hasMatched: false, ifPc: 0, endifPc: 3 },
      ]);

      interpreter.step(); // @elseif true
      interpreter.step(); // @say
      expect(sayExecute).toHaveBeenCalledOnce();
    });

    it('should mark an unreached @else as unmatched when rebuilding', () => {
      const sayExecute = vi.fn();
      registry.register({ type: 'say', execute: sayExecute });
      const script = makeScript([
        makeCmd('if', { expression: false }, 1),
        makeCmd('elseif', { expression: false }, 2),
        makeCmd('say', { text: 'skip' }, 3),
        makeCmd('else', {}, 4),
        makeCmd('say', { text: 'fallback' }, 5),
        makeCmd('endif', {}, 6),
      ]);

      interpreter.load(script);
      interpreter.step(); // @if false
      interpreter.step(); // @elseif false -> pc lands on @else

      interpreter.load(script, interpreter.getPc());
      expect(interpreter.getControlState().ifStack).toEqual([
        { hasMatched: false, ifPc: 0, endifPc: 5 },
      ]);

      interpreter.step(); // @else
      interpreter.step(); // @say fallback
      expect(sayExecute).toHaveBeenCalledOnce();
    });

    it('should reject a corrupted control state without touching the run', () => {
      const script = makeScript([
        makeCmd('if', { expression: true }, 1),
        makeCmd('say', {}, 2),
        makeCmd('endif', {}, 3),
      ]);
      interpreter.load(script);
      interpreter.step();
      const beforePc = interpreter.getPc();
      const beforeControl = interpreter.getControlState();

      const invalid: ControlState[] = [
        {
          callStack: [],
          ifStack: [{ hasMatched: true, ifPc: 0, endifPc: 1 }],
        },
        { callStack: [{ returnPc: 99, ifDepth: 0 }], ifStack: [] },
        { callStack: [{ returnPc: 1, ifDepth: 2 }], ifStack: [] },
        // returnPc must follow a @call, not an @if.
        { callStack: [{ returnPc: 1, ifDepth: 0 }], ifStack: [] },
        {
          callStack: [],
          ifStack: [{ hasMatched: true, ifPc: 0.5, endifPc: 2 }],
        },
      ];

      let thrown: unknown;
      try {
        interpreter.load(script, 1, 'test', invalid[0]);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(VNScriptError);
      expect((thrown as VNScriptError).phase).toBe('load');

      for (const control of invalid) {
        expect(() => interpreter.load(script, 1, 'test', control)).toThrow(
          VNScriptError,
        );
      }
      // A JSON null must not silently fall back to legacy reconstruction.
      expect(() =>
        interpreter.load(script, 1, 'test', null as unknown as ControlState),
      ).toThrow(VNScriptError);
      expect(interpreter.getPc()).toBe(beforePc);
      expect(interpreter.getControlState()).toEqual(beforeControl);
    });
  });
});

function createGtExpr(
  varName: string,
  value: number,
): { type: string; op: string; left: unknown; right: unknown } {
  return {
    type: 'binary',
    op: '>',
    left: { type: 'var', name: varName },
    right: value,
  };
}

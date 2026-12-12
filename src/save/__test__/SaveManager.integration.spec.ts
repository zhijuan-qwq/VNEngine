import EventBus from '@/core/EventBus';
import type { EngineEvents } from '@/types/events';
import type { CharacterState, DialogueEntry, VNEngine } from '@/types/engine';
import type { Script } from '@/types/script';
import VariableStore from '@/script/VariableStore';
import ScriptEngine from '@/script/ScriptEngine';
import Parser from '@/script/Parser';
import { VNScriptError } from '@/script/errors';
import { SaveManager } from '../SaveManager';
import type { StorageProvider } from '../SaveStorage';

class MemoryStorage implements StorageProvider {
  private readonly map = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  public keys(): string[] {
    return [...this.map.keys()];
  }
}

interface Harness {
  engine: VNEngine;
  script: ScriptEngine;
  variableStore: VariableStore;
  rendererSetState: ReturnType<typeof vi.fn>;
}

function makeEngine(
  scripts: Map<string, Script>,
  history: DialogueEntry[] = [],
  characters: CharacterState[] = [],
): Harness {
  const bus = new EventBus<EngineEvents>();
  const variableStore = new VariableStore();
  const rendererSetState = vi.fn();
  const engine = {
    eventBus: bus,
    variableStore,
    resource: {
      loadScript: async (id: string) => {
        const found = scripts.get(id);
        if (!found) {
          throw new Error(`Script with id "${id}" not found in manifest.`);
        }
        return found;
      },
    },
    renderer: {
      getState: () => ({ bgImage: null, characters }),
      setState: rendererSetState,
      getCharacterState: () => null,
    },
    audio: { getState: () => null, setState: () => {} },
    ui: {
      dialogueBox: { currentText: '' },
      history: {
        entries: () => history,
        restore: (entries: DialogueEntry[]) => {
          history.splice(0, history.length, ...entries);
        },
      },
    },
  } as unknown as VNEngine;
  const script = new ScriptEngine(engine, variableStore);
  (engine as unknown as { script: ScriptEngine }).script = script;
  return { engine, script, variableStore, rendererSetState };
}

function makeRecorder(engine: VNEngine): {
  says: string[];
  errors: ReturnType<typeof vi.fn>;
} {
  const says: string[] = [];
  const errors = vi.fn();
  engine.eventBus.on('script:say', (payload) => says.push(payload.text));
  engine.eventBus.on('script:error', errors);
  return { says, errors };
}

describe('SaveManager integration', () => {
  it('should restore a save by reloading the script with its resource id', async () => {
    // Parser leaves Script.name empty, so the id must be tracked by
    // ScriptEngine; otherwise restore reloads "" and throws.
    const parsed = new Parser().parseScript(
      '@set $a 1\n@set $b 2\n@set $c 3\n',
    );
    const scripts = new Map([['chapter1', parsed]]);
    const manager = new SaveManager({ storage: new MemoryStorage() });

    const source = makeEngine(scripts);
    source.script.load('chapter1', parsed);
    source.script.update(); // a = 1
    source.script.update(); // b = 2
    expect(source.script.getState()).toEqual({
      currentScript: 'chapter1',
      pc: 2,
      control: { callStack: [], ifStack: [] },
    });

    await manager.capture(source.engine, 0);

    // A fresh engine (new run) loading the same save must succeed.
    const fresh = makeEngine(scripts);
    await manager.restore(fresh.engine, 0);

    expect(fresh.script.getState()).toEqual({
      currentScript: 'chapter1',
      pc: 2,
      control: { callStack: [], ifStack: [] },
    });
    expect(fresh.variableStore.get('a')).toBe(1);
    expect(fresh.variableStore.get('b')).toBe(2);

    fresh.script.update(); // c = 3
    expect(fresh.variableStore.get('c')).toBe(3);
  });

  it('should replay a blocked @say on restore and trim the duplicated history', async () => {
    const parsed = new Parser().parseScript('Hero "你好"\nHeroine "早上好"\n');
    const scripts = new Map([['dialogue', parsed]]);
    const manager = new SaveManager({ storage: new MemoryStorage() });

    // The blocked line is already in the history (DialogueHistory recorded it
    // when the @say first emitted).
    const recorded: DialogueEntry[] = [
      { speaker: 'Hero', text: '你好', timestamp: 1 },
    ];
    const source = makeEngine(scripts, recorded);
    source.script.load('dialogue', parsed);
    source.script.update();
    expect(source.script.getState().pc).toBe(0);
    expect(source.script.getBlockedCommandType()).toBe('say');

    const data = await manager.capture(source.engine, 0);
    // Dropped from the save: replaying the command records it again.
    expect(data.gameState.history).toEqual([]);

    const fresh = makeEngine(scripts);
    const saySpy = vi.fn();
    fresh.engine.eventBus.on('script:say', saySpy);
    await manager.restore(fresh.engine, 0);

    expect(fresh.script.getState().pc).toBe(0);
    fresh.script.update();
    expect(saySpy).toHaveBeenCalledWith({
      speaker: 'Hero',
      text: '你好',
      mode: 'adv',
    });
  });

  it('should continue at the end of an @if block after restore', async () => {
    const parsed = new Parser().parseScript(
      '@set $x 10\n@if $x > 5\nHero "inside"\n@endif\nHero "after"\n',
    );
    const scripts = new Map([['if-save', parsed]]);
    const manager = new SaveManager({ storage: new MemoryStorage() });

    const source = makeEngine(scripts);
    source.script.load('if-save', parsed);
    source.script.update(); // x = 10
    source.script.update(); // @if
    source.script.update(); // blocks at "inside"
    expect(source.script.getState().pc).toBe(2);

    await manager.capture(source.engine, 0);

    const fresh = makeEngine(scripts);
    const { says, errors } = makeRecorder(fresh.engine);
    await manager.restore(fresh.engine, 0);

    fresh.script.update(); // replays "inside"
    fresh.engine.eventBus.emit('input:click', { x: 0, y: 0 });
    fresh.script.update(); // @endif
    fresh.script.update(); // "after"

    expect(errors).not.toHaveBeenCalled();
    expect(says).toEqual(['inside', 'after']);
  });

  it('should return from an @call after restore', async () => {
    const parsed = new Parser().parseScript(
      '@jump main\n@label sub\nHero "in sub"\n@return\n' +
        '@label main\n@call sub\nHero "after"\n@end\n',
    );
    const scripts = new Map([['call-save', parsed]]);
    const manager = new SaveManager({ storage: new MemoryStorage() });

    const source = makeEngine(scripts);
    source.script.load('call-save', parsed);
    source.script.update(); // @jump main
    source.script.update(); // @label main
    source.script.update(); // @call sub
    source.script.update(); // @label sub
    source.script.update(); // blocks at "in sub"

    await manager.capture(source.engine, 0);

    const fresh = makeEngine(scripts);
    const { says, errors } = makeRecorder(fresh.engine);
    await manager.restore(fresh.engine, 0);

    fresh.script.update(); // replays "in sub"
    fresh.engine.eventBus.emit('input:click', { x: 0, y: 0 });
    fresh.script.update(); // @return
    fresh.script.update(); // "after"

    expect(errors).not.toHaveBeenCalled();
    expect(says).toEqual(['in sub', 'after']);
  });

  it('should restore both an @if block and an active @call', async () => {
    const parsed = new Parser().parseScript(
      '@set $x 10\n@if $x > 5\n@call sub\nHero "after call"\n@endif\n' +
        'Hero "end"\n@label sub\nHero "in sub"\n@return\n',
    );
    const scripts = new Map([['nested-save', parsed]]);
    const manager = new SaveManager({ storage: new MemoryStorage() });

    const source = makeEngine(scripts);
    source.script.load('nested-save', parsed);
    source.script.update(); // x = 10
    source.script.update(); // @if
    source.script.update(); // @call sub
    source.script.update(); // @label sub
    source.script.update(); // blocks at "in sub"

    await manager.capture(source.engine, 0);

    const fresh = makeEngine(scripts);
    const { says, errors } = makeRecorder(fresh.engine);
    await manager.restore(fresh.engine, 0);

    fresh.script.update(); // replays "in sub"
    fresh.engine.eventBus.emit('input:click', { x: 0, y: 0 });
    fresh.script.update(); // @return
    fresh.script.update(); // blocks at "after call"
    fresh.engine.eventBus.emit('input:click', { x: 0, y: 0 });
    fresh.script.update(); // @endif
    fresh.script.update(); // "end"

    expect(errors).not.toHaveBeenCalled();
    expect(says).toEqual(['in sub', 'after call', 'end']);
  });

  it('should not touch other state when the saved control is invalid', async () => {
    const parsed = new Parser().parseScript(
      '@set $x 10\n@if $x > 5\nHero "inside"\n@endif\nHero "after"\n',
    );
    const scripts = new Map([['bad-control', parsed]]);
    const storage = new MemoryStorage();
    const manager = new SaveManager({ storage });

    const source = makeEngine(scripts);
    source.script.load('bad-control', parsed);
    source.script.update(); // x = 10
    source.script.update(); // @if
    source.script.update(); // blocks at "inside"
    await manager.capture(source.engine, 0);

    const raw = JSON.parse(storage.getItem('save_0') as string);
    raw.gameState.control.ifStack[0].endifPc = 99;
    storage.setItem('save_0', JSON.stringify(raw));

    const fresh = makeEngine(scripts);
    fresh.variableStore.set('x', 1);

    await expect(manager.restore(fresh.engine, 0)).rejects.toBeInstanceOf(
      VNScriptError,
    );
    expect(fresh.variableStore.get('x')).toBe(1);
    expect(fresh.script.getState()).toEqual({
      currentScript: '',
      pc: 0,
      control: { callStack: [], ifStack: [] },
    });
  });

  it('should rebuild the if stack for a legacy save without control', async () => {
    const parsed = new Parser().parseScript(
      '@set $x 10\n@if $x > 5\nHero "inside"\n@endif\nHero "after"\n',
    );
    const scripts = new Map([['legacy-save', parsed]]);
    const storage = new MemoryStorage();
    const manager = new SaveManager({ storage });

    const source = makeEngine(scripts);
    source.script.load('legacy-save', parsed);
    source.script.update(); // x = 10
    source.script.update(); // @if
    source.script.update(); // blocks at "inside"

    await manager.capture(source.engine, 0);
    const raw = JSON.parse(storage.getItem('save_0') as string);
    delete raw.gameState.control;
    raw.version = 1;
    storage.setItem('save_0', JSON.stringify(raw));

    const fresh = makeEngine(scripts);
    const { says, errors } = makeRecorder(fresh.engine);
    await manager.restore(fresh.engine, 0);

    fresh.script.update(); // replays "inside"
    fresh.engine.eventBus.emit('input:click', { x: 0, y: 0 });
    fresh.script.update(); // @endif
    fresh.script.update(); // "after"

    expect(errors).not.toHaveBeenCalled();
    expect(says).toEqual(['inside', 'after']);
  });

  it('should restore layered declarations from auxiliary scripts', async () => {
    const current = new Parser().parseScript('@set $a 1\n');
    const declarer = new Parser().parseScript(
      '@layeredImage ch_hero\n  always body\n@endlayeredImage\n',
    );
    const scripts = new Map([
      ['chapter1', current],
      ['decl', declarer],
    ]);
    const storage = new MemoryStorage();
    const manager = new SaveManager({ storage });
    const layers: Record<string, string | null> = { eyes: 'open' };

    const source = makeEngine(
      scripts,
      [],
      [{ id: 'ch_hero', position: 'center', opacity: 1, layers }],
    );
    source.script.load('chapter1', current);
    source.script.registerLayeredImageScript('decl', declarer);
    await manager.capture(source.engine, 0);

    const fresh = makeEngine(scripts);
    await manager.restore(fresh.engine, 0);

    expect(fresh.script.getLayeredImage('ch_hero')).not.toBeNull();
    expect(fresh.rendererSetState).toHaveBeenCalledWith({
      bgImage: null,
      characters: [{ id: 'ch_hero', position: 'center', opacity: 1, layers }],
    });
  });

  it('should not switch scripts when an auxiliary layered script is missing', async () => {
    const current = new Parser().parseScript('@set $a 1\n');
    const scripts = new Map([['chapter1', current]]);
    const storage = new MemoryStorage();
    const manager = new SaveManager({ storage });

    const source = makeEngine(scripts);
    source.script.load('chapter1', current);
    await manager.capture(source.engine, 0);

    const raw = JSON.parse(storage.getItem('save_0') as string);
    raw.gameState.layeredScripts = ['missing'];
    storage.setItem('save_0', JSON.stringify(raw));

    const fresh = makeEngine(scripts);
    await expect(manager.restore(fresh.engine, 0)).rejects.toThrow(
      'not found in manifest',
    );
    expect(fresh.script.getState().currentScript).toBe('');
  });

  it('should reject an empty slot', async () => {
    const scripts = new Map<string, Script>();
    const manager = new SaveManager({ storage: new MemoryStorage() });

    await expect(
      manager.restore(makeEngine(scripts).engine, 3),
    ).rejects.toThrow('Save slot 3 is empty');
  });
});

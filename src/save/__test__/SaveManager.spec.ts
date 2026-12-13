import type { DialogueEntry, VNEngine } from '@/types/engine';
import type { StorageProvider } from '../SaveStorage';
import { SAVE_VERSION, SaveManager, migrate } from '../SaveManager';

function makeControl() {
  return {
    callStack: [{ returnPc: 9, ifDepth: 1 }],
    ifStack: [{ hasMatched: true, ifPc: 3, endifPc: 8 }],
  };
}

function makeStorage(): StorageProvider {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    keys: () => [...map.keys()],
  };
}

interface Parts {
  eventBusEmit: ReturnType<typeof vi.fn>;
  scriptGetState: ReturnType<typeof vi.fn>;
  scriptLoad: ReturnType<typeof vi.fn>;
  scriptGetBlockedCommandType: ReturnType<typeof vi.fn>;
  scriptGetLayeredImageScripts: ReturnType<typeof vi.fn>;
  scriptSnapshotLayeredImages: ReturnType<typeof vi.fn>;
  scriptResetLayeredImages: ReturnType<typeof vi.fn>;
  scriptRegisterLayeredImageScript: ReturnType<typeof vi.fn>;
  scriptRestoreLayeredImages: ReturnType<typeof vi.fn>;
  rendererSetState: ReturnType<typeof vi.fn>;
  audioSetState: ReturnType<typeof vi.fn>;
  variableRestore: ReturnType<typeof vi.fn>;
  loadScript: ReturnType<typeof vi.fn>;
  historyRestore: ReturnType<typeof vi.fn>;
}

interface Harness {
  manager: SaveManager;
  engine: VNEngine;
  storage: StorageProvider;
  parts: Parts;
}

function makeHarness(
  options: {
    now?: () => number;
    slotCount?: number;
    currentText?: string;
    audioId?: string;
    storage?: StorageProvider;
    history?: DialogueEntry[];
  } = {},
): Harness {
  const storage = options.storage ?? makeStorage();

  const parts: Parts = {
    eventBusEmit: vi.fn(),
    scriptGetState: vi.fn(() => ({
      currentScript: 'chapter1',
      pc: 7,
      control: makeControl(),
    })),
    scriptLoad: vi.fn(),
    scriptGetBlockedCommandType: vi.fn(() => null),
    scriptGetLayeredImageScripts: vi.fn(() => []),
    scriptSnapshotLayeredImages: vi.fn(() => ({
      byId: new Map([['old', { decl: { id: 'old' }, scriptId: 'old' }]]),
      byScript: new Map([['old', new Map()]]),
    })),
    scriptResetLayeredImages: vi.fn(),
    scriptRegisterLayeredImageScript: vi.fn(),
    scriptRestoreLayeredImages: vi.fn(),
    rendererSetState: vi.fn(),
    audioSetState: vi.fn(),
    variableRestore: vi.fn(),
    loadScript: vi.fn(async (id: string) => ({
      name: id,
      layeredImages: new Map(),
    })),
    historyRestore: vi.fn(),
  };

  const engine = {
    eventBus: { emit: parts.eventBusEmit },
    script: {
      getState: parts.scriptGetState,
      load: parts.scriptLoad,
      getBlockedCommandType: parts.scriptGetBlockedCommandType,
      getLayeredImageScripts: parts.scriptGetLayeredImageScripts,
      snapshotLayeredImages: parts.scriptSnapshotLayeredImages,
      resetLayeredImages: parts.scriptResetLayeredImages,
      registerLayeredImageScript: parts.scriptRegisterLayeredImageScript,
      restoreLayeredImages: parts.scriptRestoreLayeredImages,
    },
    renderer: {
      getState: vi.fn(() => ({ bgImage: 'bg_room', characters: [] })),
      setState: parts.rendererSetState,
    },
    audio: {
      getState: vi.fn(() => ({
        id: options.audioId ?? 'bgm_theme',
        progress: 12,
      })),
      setState: parts.audioSetState,
    },
    variableStore: {
      dump: vi.fn(() => ({ variables: { hp: 10 }, flags: ['met_hero'] })),
      restore: parts.variableRestore,
    },
    resource: { loadScript: parts.loadScript },
    ui: {
      dialogueBox: { currentText: options.currentText ?? '你好，世界' },
      history: {
        entries: () => options.history ?? [],
        restore: parts.historyRestore,
      },
    },
  } as unknown as VNEngine;

  const manager = new SaveManager({
    storage,
    now: options.now,
    slotCount: options.slotCount,
  });

  return { manager, engine, storage, parts };
}

describe('SaveManager', () => {
  describe('capture', () => {
    it('should assemble a snapshot from every subsystem', async () => {
      const h = makeHarness({ now: () => 1234 });

      const data = await h.manager.capture(h.engine, 0);

      expect(data.version).toBe(SAVE_VERSION);
      expect(data.timestamp).toBe(1234);
      expect(data.slotLabel).toBe('你好，世界');
      expect(data.gameState).toEqual({
        currentScript: 'chapter1',
        scriptPC: 7,
        control: makeControl(),
        variables: { hp: 10 },
        flags: ['met_hero'],
        bgImage: 'bg_room',
        characters: [],
        layeredScripts: [],
        bgm: { id: 'bgm_theme', progress: 12 },
        history: [],
        playTime: 0,
      });
    });

    it('should truncate the slot label to 30 characters', async () => {
      const h = makeHarness({ currentText: 'あ'.repeat(50) });

      const data = await h.manager.capture(h.engine, 0);

      expect(data.slotLabel).toHaveLength(30);
    });

    it('should normalize an empty BGM id to null', async () => {
      const h = makeHarness({ audioId: '' });

      const data = await h.manager.capture(h.engine, 0);

      expect(data.gameState.bgm).toBeNull();
    });

    it('should capture history entries from the ui', async () => {
      const entries = [{ speaker: 'Hero', text: 'Hi', timestamp: 1 }];
      const h = makeHarness({ history: entries });

      const data = await h.manager.capture(h.engine, 0);

      expect(data.gameState.history).toEqual(entries);
    });

    it('should drop the blocked say from the captured history', async () => {
      const entries = [
        { speaker: 'Hero', text: 'Hi', timestamp: 1 },
        { speaker: 'Hero', text: 'Again', timestamp: 2 },
      ];
      const h = makeHarness({ history: entries });
      h.parts.scriptGetBlockedCommandType.mockReturnValue('say');

      const data = await h.manager.capture(h.engine, 0);

      expect(data.gameState.history).toEqual([entries[0]]);
    });

    it('should keep the full history when not blocked at a say', async () => {
      const entries = [
        { speaker: 'Hero', text: 'Hi', timestamp: 1 },
        { speaker: 'Hero', text: 'Again', timestamp: 2 },
      ];
      const h = makeHarness({ history: entries });
      h.parts.scriptGetBlockedCommandType.mockReturnValue('choice');

      const data = await h.manager.capture(h.engine, 0);

      expect(data.gameState.history).toEqual(entries);
    });

    it('should persist the save as JSON under the slot key', async () => {
      const h = makeHarness();

      await h.manager.capture(h.engine, 3);

      const raw = h.storage.getItem('save_3');
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw as string).version).toBe(SAVE_VERSION);
    });

    it('should persist the control state with the save', async () => {
      const h = makeHarness();

      await h.manager.capture(h.engine, 0);

      const raw = JSON.parse(h.storage.getItem('save_0') as string);
      expect(raw.gameState.control).toEqual(makeControl());
    });

    it.each([-1, 1.5, Number.NaN])(
      'should reject an invalid slot %s',
      async (slot) => {
        const h = makeHarness();

        await expect(h.manager.capture(h.engine, slot)).rejects.toThrow(
          /Invalid save slot/,
        );
      },
    );

    it('should propagate a storage write failure', async () => {
      const storage = makeStorage();
      storage.setItem = () => {
        throw new Error('quota exceeded');
      };
      const h = makeHarness({ storage });

      await expect(h.manager.capture(h.engine, 0)).rejects.toThrow(
        /quota exceeded/,
      );
    });
  });

  describe('restore', () => {
    it('should restore variables, renderer state and script position', async () => {
      const h = makeHarness();
      await h.manager.capture(h.engine, 1);

      await h.manager.restore(h.engine, 1);

      expect(h.parts.variableRestore).toHaveBeenCalledWith({
        variables: { hp: 10 },
        flags: ['met_hero'],
      });
      expect(h.parts.rendererSetState).toHaveBeenCalledWith({
        bgImage: 'bg_room',
        characters: [],
      });
      expect(h.parts.loadScript).toHaveBeenCalledWith('chapter1');
      expect(h.parts.scriptLoad).toHaveBeenCalledWith(
        'chapter1',
        { name: 'chapter1', layeredImages: new Map() },
        7,
        makeControl(),
      );
    });

    it('should record layered declaration scripts during capture', async () => {
      const h = makeHarness();
      h.parts.scriptGetLayeredImageScripts.mockReturnValue([
        'chapter1',
        'extra',
      ]);

      const data = await h.manager.capture(h.engine, 0);

      expect(data.gameState.layeredScripts).toEqual(['chapter1', 'extra']);
    });

    it('should reset and rebuild the layered registry from the save', async () => {
      const h = makeHarness();
      h.parts.scriptGetLayeredImageScripts.mockReturnValue([
        'chapter1',
        'extra',
      ]);
      await h.manager.capture(h.engine, 0);
      h.parts.scriptResetLayeredImages.mockClear();
      h.parts.loadScript.mockClear();
      h.parts.scriptRegisterLayeredImageScript.mockClear();

      await h.manager.restore(h.engine, 0);

      expect(h.parts.scriptSnapshotLayeredImages).toHaveBeenCalled();
      expect(h.parts.scriptResetLayeredImages).toHaveBeenCalledTimes(1);
      expect(
        h.parts.scriptResetLayeredImages.mock.invocationCallOrder[0],
      ).toBeLessThan(h.parts.loadScript.mock.invocationCallOrder[0]);
      // 当前脚本由 script.load 注册；只额外注册其它声明脚本
      expect(h.parts.scriptRegisterLayeredImageScript).toHaveBeenCalledTimes(1);
      expect(h.parts.scriptRegisterLayeredImageScript).toHaveBeenCalledWith(
        'extra',
        expect.objectContaining({ name: 'extra' }),
      );
      expect(h.parts.scriptRestoreLayeredImages).not.toHaveBeenCalled();
    });

    it('should switch the interpreter only after layered scripts load', async () => {
      const h = makeHarness();
      h.parts.scriptGetLayeredImageScripts.mockReturnValue([
        'chapter1',
        'extra',
      ]);
      await h.manager.capture(h.engine, 0);
      h.parts.scriptLoad.mockClear();
      h.parts.loadScript.mockImplementation(async (id: string) => {
        if (id === 'extra') throw new Error('missing extra script');
        return { name: id, layeredImages: new Map() };
      });

      await expect(h.manager.restore(h.engine, 0)).rejects.toThrow(
        'missing extra script',
      );

      expect(h.parts.scriptLoad).not.toHaveBeenCalled();
      expect(h.parts.scriptRestoreLayeredImages).toHaveBeenCalled();
    });

    it('should roll the layered registry back when restore fails', async () => {
      const h = makeHarness();
      await h.manager.capture(h.engine, 0);
      h.parts.loadScript.mockRejectedValue(new Error('missing script'));

      await expect(h.manager.restore(h.engine, 0)).rejects.toThrow(
        'missing script',
      );

      expect(h.parts.scriptResetLayeredImages).toHaveBeenCalledTimes(1);
      expect(h.parts.scriptRestoreLayeredImages).toHaveBeenCalledWith(
        expect.objectContaining({ byId: expect.any(Map) }),
      );
    });

    it('should restore old saves without layeredScripts', async () => {
      const h = makeHarness();
      await h.manager.capture(h.engine, 0);
      const raw = JSON.parse(h.storage.getItem('save_0') as string) as {
        gameState: { layeredScripts?: string[] };
      };
      delete raw.gameState.layeredScripts;
      h.storage.setItem('save_0', JSON.stringify(raw));

      await expect(h.manager.restore(h.engine, 0)).resolves.toBeUndefined();
      expect(h.parts.scriptRegisterLayeredImageScript).not.toHaveBeenCalled();
    });

    it('should reload the script by the id stored during capture', async () => {
      const h = makeHarness();
      const data = await h.manager.capture(h.engine, 0);

      // The engine has since moved on; restore must use the saved id.
      h.parts.scriptGetState.mockReturnValue({
        currentScript: 'other',
        pc: 0,
        control: makeControl(),
      });

      await h.manager.restore(h.engine, 0);

      const savedId = data.gameState.currentScript;
      expect(savedId).toBe('chapter1');
      expect(h.parts.loadScript).toHaveBeenCalledWith(savedId);
      expect(h.parts.scriptLoad).toHaveBeenCalledWith(
        savedId,
        { name: 'chapter1', layeredImages: new Map() },
        7,
        makeControl(),
      );
    });

    it('should replay the saved BGM', async () => {
      const h = makeHarness({ audioId: 'bgm_theme' });
      await h.manager.capture(h.engine, 0);

      await h.manager.restore(h.engine, 0);

      expect(h.parts.eventBusEmit).toHaveBeenCalledWith('audio:play', {
        id: 'bgm_theme',
        type: 'bgm',
        loop: true,
      });
      expect(h.parts.audioSetState).toHaveBeenCalledWith({
        id: 'bgm_theme',
        progress: 12,
      });
    });

    it('should stop BGM when the save has none', async () => {
      const h = makeHarness({ audioId: '' });
      await h.manager.capture(h.engine, 0);

      await h.manager.restore(h.engine, 0);

      expect(h.parts.eventBusEmit).toHaveBeenCalledWith('audio:stop', {
        type: 'bgm',
      });
      expect(h.parts.audioSetState).toHaveBeenCalledWith(null);
    });

    it('should restore history into the ui', async () => {
      const entries = [{ speaker: 'Hero', text: 'Hi', timestamp: 1 }];
      const h = makeHarness({ history: entries });
      await h.manager.capture(h.engine, 0);

      await h.manager.restore(h.engine, 0);

      expect(h.parts.historyRestore).toHaveBeenCalledWith(entries);
    });

    it('should pass no control state for a legacy save', async () => {
      const h = makeHarness();
      await h.manager.capture(h.engine, 0);
      const raw = JSON.parse(h.storage.getItem('save_0') as string);
      delete raw.gameState.control;
      raw.version = 1;
      h.storage.setItem('save_0', JSON.stringify(raw));

      await h.manager.restore(h.engine, 0);

      expect(h.parts.scriptLoad).toHaveBeenCalledWith(
        'chapter1',
        { name: 'chapter1', layeredImages: new Map() },
        7,
        undefined,
      );
    });

    it('should reject an empty slot', async () => {
      const h = makeHarness();

      await expect(h.manager.restore(h.engine, 0)).rejects.toThrow(/is empty/);
    });

    it('should reject a corrupted slot', async () => {
      const h = makeHarness();
      h.storage.setItem('save_0', '{not json');

      await expect(h.manager.restore(h.engine, 0)).rejects.toThrow(
        /is corrupted/,
      );
    });

    it('should reject an invalid slot', async () => {
      const h = makeHarness();

      await expect(h.manager.restore(h.engine, -1)).rejects.toThrow(
        /Invalid save slot/,
      );
    });
  });

  describe('list', () => {
    it('should default to twelve slots', () => {
      const h = makeHarness();

      expect(h.manager.list()).toHaveLength(12);
    });

    it('should fill empty slots up to slotCount and sort by slot', async () => {
      const h = makeHarness({ slotCount: 3 });
      await h.manager.capture(h.engine, 1);

      const list = h.manager.list();

      expect(list.map((entry) => entry.slot)).toEqual([0, 1, 2]);
      expect(list[0].label).toBeUndefined();
      expect(list[1].label).toBe('你好，世界');
      expect(list[1].timestamp).toBeTypeOf('number');
    });

    it('should include saved slots beyond slotCount', async () => {
      const h = makeHarness({ slotCount: 3 });
      await h.manager.capture(h.engine, 5);

      expect(h.manager.list().map((entry) => entry.slot)).toEqual([0, 1, 2, 5]);
    });

    it('should ignore corrupted and unrelated keys', async () => {
      const h = makeHarness({ slotCount: 2 });
      h.storage.setItem('save_0', 'garbage');
      h.storage.setItem('save_', '{}');
      h.storage.setItem('other', '{}');

      const list = h.manager.list();

      expect(list.map((entry) => entry.slot)).toEqual([0, 1]);
      expect(list[0].label).toBeUndefined();
    });

    it('should round-trip label and timestamp through capture', async () => {
      const h = makeHarness({ now: () => 999 });
      await h.manager.capture(h.engine, 2);

      const info = h.manager.list().find((entry) => entry.slot === 2);

      expect(info).toMatchObject({
        slot: 2,
        label: '你好，世界',
        timestamp: 999,
      });
    });

    it('should round-trip the thumbnail through capture', async () => {
      const h = makeHarness();
      await h.manager.capture(h.engine, 0, 'data:image/jpeg;base64,thumb');

      const info = h.manager.list().find((entry) => entry.slot === 0);

      expect(info?.thumbnail).toBe('data:image/jpeg;base64,thumb');
    });

    it('should omit an empty thumbnail from slot metadata', async () => {
      const h = makeHarness();
      await h.manager.capture(h.engine, 0);

      const info = h.manager.list().find((entry) => entry.slot === 0);

      expect(info?.thumbnail).toBeUndefined();
    });
  });
});

describe('migrate', () => {
  it('should accept a current-version payload unchanged', () => {
    const raw = { version: SAVE_VERSION, gameState: {} };

    expect(migrate(raw)).toBe(raw);
  });

  it('should accept a legacy v1 payload unchanged', () => {
    const raw = { version: 1, gameState: {} };

    expect(migrate(raw)).toBe(raw);
  });

  it('should reject a non-object payload', () => {
    expect(() => migrate(null)).toThrow(/Invalid save data/);
    expect(() => migrate('nope')).toThrow(/Invalid save data/);
  });

  it('should reject a payload without a version', () => {
    expect(() => migrate({})).toThrow(/missing a version/);
  });

  it('should reject a newer version', () => {
    expect(() => migrate({ version: SAVE_VERSION + 1 })).toThrow(
      /newer than supported/,
    );
  });
});

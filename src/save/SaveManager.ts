import type { VNEngine } from '@/types/engine';
import type {
  GameStateSnapshot,
  ISaveManager,
  SaveData,
  SaveSlotInfo,
} from '@/types/save';
import type { StorageProvider } from './SaveStorage';

/** 存档格式版本（架构文档 §9.3 / §14.3） */
export const SAVE_VERSION = 2;

const SLOT_KEY_PREFIX = 'save_';
const DEFAULT_SLOT_COUNT = 12;
const LABEL_MAX_LENGTH = 30;

export interface SaveManagerOptions {
  storage: StorageProvider;
  /** 槽位总数，list() 会补全空槽；缺省 12 */
  slotCount?: number;
  /** 时间源，缺省 Date.now，便于测试 */
  now?: () => number;
}

/**
 * 版本迁移：校验存档结构并（未来）按版本逐级升级。
 * 当前为 v2（新增可选的 control），v1 无需转换即可读取；
 * 未来在末尾按 version 循环转换数据结构。
 */
export function migrate(raw: unknown): SaveData {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Invalid save data');
  }
  const data = raw as Partial<SaveData>;
  if (typeof data.version !== 'number') {
    throw new Error('Save data is missing a version');
  }
  if (data.version > SAVE_VERSION) {
    throw new Error(
      `Save version ${data.version} is newer than supported ${SAVE_VERSION}`,
    );
  }
  return data as SaveData;
}

/**
 * 存档管理器：遍历各子系统收集状态组装 SaveData，或反向恢复。
 *
 * 保存的执行位置是被阻塞指令的下标（`script.pc` 在等待期返回阻塞命令而不是其
 * 之后），因此阻塞在 `@say`/`@choice`/`@wait` 上时读档会重放该命令；`@wait`
 * 会重新计满整个时长。`control` 一并保存分支状态与调用栈，读档可在 `@if` 块内、
 * `@call` 子流程内继续。旧存档没有 `control`：可重建未闭合的 `@if`，但落在活动
 * `@call` 内时无法恢复返回地址。`thumbnail` 由调用方传入（缺省空串）；
 * `playTime` 尚未累计，暂存 0。
 */
class SaveManager implements ISaveManager {
  private readonly storage: StorageProvider;
  private readonly slotCount: number;
  private readonly now: () => number;

  constructor(options: SaveManagerOptions) {
    this.storage = options.storage;
    this.slotCount = options.slotCount ?? DEFAULT_SLOT_COUNT;
    this.now = options.now ?? Date.now;
  }

  public async capture(
    engine: VNEngine,
    slot: number,
    thumbnail = '',
  ): Promise<SaveData> {
    this.assertSlot(slot);

    const script = engine.script.getState();
    const renderer = engine.renderer.getState();
    const audio = engine.audio.getState();
    const store = engine.variableStore.dump();
    const label = engine.ui?.dialogueBox.currentText ?? '';

    // A blocked @say has already been recorded; restoring replays it and would
    // record the same line again, so drop it from the captured history.
    const history = [...(engine.ui?.history?.entries() ?? [])];
    if (engine.script.getBlockedCommandType() === 'say' && history.length > 0) {
      history.pop();
    }

    const gameState: GameStateSnapshot = {
      currentScript: script.currentScript,
      scriptPC: script.pc,
      control: script.control,
      variables: store.variables,
      flags: store.flags,
      bgImage: renderer.bgImage,
      characters: renderer.characters,
      layeredScripts: engine.script.getLayeredImageScripts(),
      bgm: audio && audio.id !== '' ? audio : null,
      history,
      playTime: 0,
    };

    const data: SaveData = {
      version: SAVE_VERSION,
      timestamp: this.now(),
      thumbnail,
      slotLabel: label.slice(0, LABEL_MAX_LENGTH),
      gameState,
    };

    this.storage.setItem(this.keyFor(slot), JSON.stringify(data));
    return data;
  }

  public async restore(engine: VNEngine, slot: number): Promise<void> {
    this.assertSlot(slot);

    const raw = this.storage.getItem(this.keyFor(slot));
    if (raw === null) {
      throw new Error(`Save slot ${slot} is empty`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Save slot ${slot} is corrupted`);
    }
    const data = migrate(parsed);
    const gs = data.gameState;

    // 注册表先快照再清空，读档失败时整体回滚；否则同一会话里的旧声明
    // 会与存档声明冲突，或残留在读档后的注册表中。
    const layeredSnapshot = engine.script.snapshotLayeredImages();
    engine.script.resetLayeredImages();
    try {
      // 先加载全部脚本并把分层声明注册/校验完，再切换解释器；这样辅助脚本
      // 缺失或声明冲突时不会留下“解释器已切到存档脚本、画面仍是旧会话”的半恢复状态。
      const script = await engine.resource.loadScript(gs.currentScript);

      // 存档记录了提供分层声明的脚本；只注册声明，不执行它们的解释器。
      const registered = new Set([gs.currentScript]);
      for (const scriptId of gs.layeredScripts ?? []) {
        if (registered.has(scriptId)) continue;
        registered.add(scriptId);
        const layeredScript = await engine.resource.loadScript(scriptId);
        engine.script.registerLayeredImageScript(scriptId, layeredScript);
      }

      // script.load 内部的 assertCompatible 会在解释器切换前发现当前脚本与
      // 已注册声明的冲突；随后才校验 control 并切换 currentScript。
      engine.script.load(gs.currentScript, script, gs.scriptPC, gs.control);

      engine.variableStore.restore({
        variables: gs.variables,
        flags: gs.flags,
      });
      engine.ui?.history?.restore(gs.history);
      engine.renderer.setState({
        bgImage: gs.bgImage,
        characters: gs.characters,
      });

      if (gs.bgm && gs.bgm.id !== '') {
        // 先触发加载 buffer，再回填进度（否则 setState 的 progress 会被忽略）
        engine.eventBus.emit('audio:play', {
          id: gs.bgm.id,
          type: 'bgm',
          loop: true,
        });
        engine.audio.setState(gs.bgm);
      } else {
        engine.eventBus.emit('audio:stop', { type: 'bgm' });
        engine.audio.setState(null);
      }
    } catch (error) {
      engine.script.restoreLayeredImages(layeredSnapshot);
      throw error;
    }
  }

  public list(): SaveSlotInfo[] {
    const saved = new Map<number, SaveSlotInfo>();
    for (const key of this.storage.keys()) {
      const suffix = key.slice(SLOT_KEY_PREFIX.length);
      if (!key.startsWith(SLOT_KEY_PREFIX) || !/^\d+$/.test(suffix)) continue;
      const slot = Number(suffix);
      const raw = this.storage.getItem(key);
      if (raw === null) continue;
      try {
        const data = migrate(JSON.parse(raw));
        saved.set(slot, {
          slot,
          label: data.slotLabel || undefined,
          timestamp: data.timestamp,
          thumbnail:
            typeof data.thumbnail === 'string' && data.thumbnail.length > 0
              ? data.thumbnail
              : undefined,
        });
      } catch {
        // 跳过损坏槽，避免一个坏档拖垮整个菜单
      }
    }

    const slots: SaveSlotInfo[] = [];
    for (let i = 0; i < this.slotCount; i += 1) {
      slots.push(saved.get(i) ?? { slot: i });
    }
    for (const [slot, info] of saved) {
      if (slot >= this.slotCount) slots.push(info);
    }
    return slots.sort((a, b) => a.slot - b.slot);
  }

  private keyFor(slot: number): string {
    return `${SLOT_KEY_PREFIX}${slot}`;
  }

  private assertSlot(slot: number): void {
    if (!Number.isInteger(slot) || slot < 0) {
      throw new Error(`Invalid save slot: ${slot}`);
    }
  }
}

export { SaveManager };
export default SaveManager;

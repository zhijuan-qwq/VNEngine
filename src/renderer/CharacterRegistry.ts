import { Container, Sprite, type Texture } from 'pixi.js';
import type { CharacterState, Position, PositionKeyword } from '@/types/engine';
import type { EngineEvents } from '@/types/events';
import type { LayeredImageDecl, LayeredImageGroup } from '@/types/script';
import type LayeredImageRegistry from '@/script/LayeredImageRegistry';
import { easeOut, getEasing } from '@/utils/easing';
import type { Size } from './ScaleManager';
import { DEFAULT_SPRITE_NAME } from './spriteResolver';
import {
  DEFAULT_TRANSITION_DURATION,
  parseTransition,
  playEnter,
  playLeave,
  type PointData,
  type SlideDirection,
} from './transitions';
import type { TweenEngine } from './tween';

/** 立绘锚点：底部中心（位置参数给出的是立绘脚底落点） */
export const CHARACTER_ANCHOR = { x: 0.5, y: 1 };
/** offLeft/offRight 在屏幕外，用于站在画外（探身/移出） */
export const POSITION_RATIOS: Record<PositionKeyword, number> = {
  farLeft: 0.1,
  left: 0.25,
  center: 0.5,
  right: 0.75,
  farRight: 0.9,
  offLeft: -0.25,
  offRight: 1.25,
};
export const SLIDE_IN_OFFSET = 200;
export const CHARACTER_ZOOM_FROM = 0.85;
/**
 * 立绘显示高度占逻辑高度的比例。立绘美术分辨率与背景（按逻辑分辨率制作）无关，
 * 统一按高度缩放；常规 VN 演出取 >1：只露出上半身，腿部延伸到屏幕外/对话框之后。
 * 注：素材自带约 12% 的透明上下留白，实际身体约为该值的 0.88 倍。
 */
export const CHARACTER_SCALE_RATIO = 1.75;
/** 立绘纹理顶边距逻辑画面顶边的偏移比例；负值表示帽尖等顶部出画 */
export const CHARACTER_TOP_MARGIN_RATIO = -0.04;

/** 立绘的目标缩放：显示高度 = 逻辑高 × CHARACTER_SCALE_RATIO */
export function spriteFitScale(texture: Texture, size: Size): number {
  return (size.height * CHARACTER_SCALE_RATIO) / texture.height;
}

export function positionToPoint(position: Position, size: Size): PointData {
  if (typeof position === 'object') {
    return { x: position.x, y: position.y };
  }
  // 未识别的关键字按居中处理：宁可摆错也不要 NaN 破坏场景图（DSL 位置名不校验）
  const ratio = POSITION_RATIOS[position] ?? POSITION_RATIOS.center;
  return { x: size.width * ratio, y: size.height };
}

function samePosition(a: Position, b: Position): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.x === b.x && a.y === b.y;
}

function sideOfPosition(position: Position): SlideDirection | null {
  if (position === 'left' || position === 'farLeft' || position === 'offLeft') {
    return 'left';
  }
  if (
    position === 'right' ||
    position === 'farRight' ||
    position === 'offRight'
  ) {
    return 'right';
  }
  return null;
}

function slideFrom(
  position: Position,
  to: PointData,
  direction?: SlideDirection,
): PointData {
  const side = direction ?? sideOfPosition(position);
  if (side === 'left') return { x: to.x - SLIDE_IN_OFFSET, y: to.y };
  if (side === 'right') return { x: to.x + SLIDE_IN_OFFSET, y: to.y };
  return { x: to.x, y: to.y + SLIDE_IN_OFFSET };
}

type LayerState = Record<string, string | null>;

function isLayerState(value: unknown): value is LayerState {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findGroup(
  decl: LayeredImageDecl,
  name: string,
): LayeredImageGroup | null {
  for (const item of decl.stack) {
    if (item.type === 'group' && item.name === name) return item;
  }
  return null;
}

function defaultsOf(decl: LayeredImageDecl): LayerState {
  const out: LayerState = {};
  for (const item of decl.stack) {
    if (item.type === 'group') out[item.name] = item.default;
  }
  return out;
}

/** 以声明中的组为准补全状态，过滤未知组 */
function baseLayersOf(
  decl: LayeredImageDecl,
  current: LayerState | undefined,
): LayerState {
  const out = defaultsOf(decl);
  if (current) {
    for (const item of decl.stack) {
      if (item.type === 'group' && current[item.name] !== undefined) {
        out[item.name] = current[item.name];
      }
    }
  }
  return out;
}

/** 当前应显示的图层资源，按 stack 从下到上排列 */
function layerAssetsOf(decl: LayeredImageDecl, layers: LayerState): string[] {
  const assets: string[] = [];
  for (const item of decl.stack) {
    if (item.type === 'always') {
      assets.push(item.asset);
      continue;
    }
    const variant = layers[item.name];
    if (!variant) continue;
    const def = item.variants.find((v) => v.name === variant);
    if (def) assets.push(def.asset);
  }
  return assets;
}

/** 尺寸基准：第一个 always，否则第一个组的 default/首变体 */
function baseAssetOf(decl: LayeredImageDecl): string | null {
  for (const item of decl.stack) {
    if (item.type === 'always') return item.asset;
  }
  for (const item of decl.stack) {
    if (item.type !== 'group') continue;
    const preferred =
      item.default ?? (item.variants.length > 0 ? item.variants[0].name : null);
    if (preferred) {
      const def = item.variants.find((v) => v.name === preferred);
      if (def) return def.asset;
    }
  }
  return null;
}

export interface CharacterRegistryDeps {
  parent: Container;
  tweens: TweenEngine;
  size: Size;
  resolveTexture(characterId: string, spriteName: string): Promise<Texture>;
  /** 分层立绘按资源 id 直接取图 */
  resolveImage(assetId: string): Promise<Texture>;
  layeredImages: LayeredImageRegistry;
  /** 资源缺失等异步失败，缺省 console.warn */
  onError?(error: unknown): void;
}

/**
 * 角色记账。entry 在 `show` 时同步登记、视图在纹理加载完成后才建立：
 * 加载途中的 move/sprite 请求改的是记账值，不会被静默丢弃
 * （ScriptEngine 每帧只走一条命令，`@show` 后紧接的 `@move` 可能早于纹理到达）
 */
interface CharacterEntry {
  id: string;
  kind: 'sprite' | 'layered';
  view: Container | null;
  /** 普通立绘的立绘名；分层角色为空串 */
  spriteName: string;
  /** 最近一次请求的位置（补间中途也按目标位置记账） */
  position: Position;
  /** 目标不透明度（读档恢复半透明立绘用；视图建立后以 view.alpha 为准） */
  opacity: number;
  /** 分层角色创建时捕获的声明，生命周期内不再查注册表 */
  decl?: LayeredImageDecl;
  /** 分层角色的完整目标状态（每个组一项） */
  layers?: LayerState;
  /** 已经成功显示（或正在入场/淡入）的图层；失败回滚以它为准 */
  committedLayers?: LayerState;
  /** 分层容器的尺寸/落点基准 */
  baseTexture?: Texture | null;
  groupSlots?: Map<string, Container>;
  groupTokens?: Map<string, number>;
}

export class CharacterRegistry {
  private readonly deps: CharacterRegistryDeps;
  private readonly entries = new Map<string, CharacterEntry>();
  /** 已退场但仍在退场补间中的视图 */
  private readonly leaving = new Set<Container>();
  /** 每个角色一张的纹理解析结果，避免重复从图集裁子纹理 */
  private readonly textures = new Map<string, Texture>();
  /** 分层图层按资源 id 缓存 */
  private readonly layerTextures = new Map<string, Texture>();
  /**
   * 每个角色的操作序号：异步加载返回时序号已变则丢弃结果，
   * 避免「加载途中被 hide/替换」留下幽灵立绘
   */
  private readonly tokens = new Map<string, number>();

  constructor(deps: CharacterRegistryDeps) {
    this.deps = deps;
  }

  public show(payload: EngineEvents['character:show']): void {
    const decl = this.deps.layeredImages.get(payload.id);
    if (decl) {
      this.showLayered(decl, payload);
      return;
    }

    const spriteName = payload.sprite ?? DEFAULT_SPRITE_NAME;
    let existing = this.entries.get(payload.id);
    if (existing && existing.kind !== 'sprite') {
      this.removeEntry(existing, 'none', 0);
      existing = undefined;
    }
    if (!existing) {
      this.entries.set(payload.id, {
        id: payload.id,
        kind: 'sprite',
        view: null,
        spriteName,
        position: payload.position,
        opacity: 1,
      });
      void this.createEntry(
        payload.id,
        this.nextToken(payload.id),
        payload.transition,
        payload.duration,
      );
      return;
    }
    if (spriteName !== existing.spriteName) {
      this.applySpriteChange(
        existing,
        spriteName,
        payload.transition,
        payload.duration,
      );
    }
    if (!samePosition(existing.position, payload.position)) {
      this.move(existing.id, payload.position, payload.duration);
    }
  }

  public isLayered(id: string): boolean {
    return this.entries.get(id)?.kind === 'layered';
  }

  /**
   * 分层角色显示：entry 与目标 layers 同步登记，贴图随后异步加载。
   * 因此紧随其后的 @sprite 能读到目标层，而不是「未显示」或旧层。
   */
  private showLayered(
    decl: LayeredImageDecl,
    payload: EngineEvents['character:show'],
  ): void {
    const target = baseLayersOf(decl, payload.layers);
    let existing = this.entries.get(payload.id);
    if (existing && (existing.kind !== 'layered' || existing.decl !== decl)) {
      this.removeEntry(existing, 'none', 0);
      existing = undefined;
    }
    if (!existing) {
      this.entries.set(payload.id, {
        id: payload.id,
        kind: 'layered',
        view: null,
        spriteName: '',
        position: payload.position,
        opacity: 1,
        decl,
        layers: target,
        baseTexture: null,
        committedLayers: {},
        groupSlots: new Map(),
        groupTokens: new Map(),
      });
      void this.createLayeredEntry(
        payload.id,
        this.nextToken(payload.id),
        payload.transition,
        payload.duration,
      );
      return;
    }

    const previous = existing.layers ?? {};
    existing.layers = target;
    if (existing.view) {
      for (const item of decl.stack) {
        if (
          item.type === 'group' &&
          previous[item.name] !== target[item.name]
        ) {
          void this.swapGroup(
            existing,
            item,
            target[item.name] ?? null,
            payload.transition,
            payload.duration,
          );
        }
      }
    }
    if (!samePosition(existing.position, payload.position)) {
      this.move(existing.id, payload.position, payload.duration);
    }
  }

  /** id 为 'all' 时全部退场（对应 DSL 的 @hide 无参） */
  public hide(id: string, transition?: string, duration?: number): void {
    if (id === 'all') {
      this.invalidateAll();
      for (const entry of [...this.entries.values()]) {
        this.removeEntry(entry, transition, duration);
      }
      return;
    }
    this.nextToken(id);
    const entry = this.entries.get(id);
    if (entry) this.removeEntry(entry, transition, duration);
  }

  public move(
    id: string,
    position: Position,
    duration?: number,
    easing?: string,
  ): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.position = position;
    const view = entry.view;
    // 视图还在加载：落点已记账，建立时直接摆到该点
    if (!view) return;
    const texture = this.viewTexture(entry);
    if (!texture) return;
    const to = this.placementPoint(position, texture);
    // 顶掉在飞的移动补间：否则旧补间会继续写 x/y，把立绘拖回旧目标
    this.deps.tweens.cancelTarget(view, 'x');
    this.deps.tweens.cancelTarget(view, 'y');
    const ms = duration ?? DEFAULT_TRANSITION_DURATION;
    if (!(ms > 0)) {
      view.position.set(to.x, to.y);
      return;
    }
    const ease = getEasing(easing);
    this.deps.tweens.add(view, 'x', to.x, { duration: ms, easing: ease });
    this.deps.tweens.add(view, 'y', to.y, { duration: ms, easing: ease });
  }

  public changeSprite(
    id: string,
    spriteName: string,
    transition?: string,
    duration?: number,
  ): void {
    const entry = this.entries.get(id);
    if (!entry || entry.kind !== 'sprite' || entry.spriteName === spriteName) {
      return;
    }
    this.applySpriteChange(entry, spriteName, transition, duration);
  }

  /** 分层角色按组切换；只处理发生变化的组 */
  public changeLayers(
    id: string,
    layers: LayerState,
    transition?: string,
    duration?: number,
  ): void {
    const entry = this.entries.get(id);
    if (!entry || entry.kind !== 'layered' || !entry.decl) return;
    const decl = entry.decl;
    const target = baseLayersOf(decl, layers);
    const previous = entry.layers ?? {};
    entry.layers = target;
    // 视图仍在加载：createLayeredEntry 会在建视图前读取最新目标
    if (!entry.view) return;
    for (const item of decl.stack) {
      if (item.type !== 'group') continue;
      if (previous[item.name] !== target[item.name]) {
        void this.swapGroup(
          entry,
          item,
          target[item.name] ?? null,
          transition,
          duration,
        );
      }
    }
  }

  public getCharacterState(id: string): CharacterState | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const opacity = entry.view ? entry.view.alpha : entry.opacity;
    if (entry.kind === 'layered') {
      return {
        id: entry.id,
        position: entry.position,
        opacity,
        layers: { ...(entry.layers ?? {}) },
      };
    }
    return {
      id: entry.id,
      spriteId: entry.spriteName,
      position: entry.position,
      opacity,
    };
  }

  public getState(): CharacterState[] {
    const states: CharacterState[] = [];
    for (const id of this.entries.keys()) {
      const state = this.getCharacterState(id);
      if (state) states.push(state);
    }
    return states;
  }

  /** 读档：按存档状态直接摆位，不走转场 */
  public setState(states: CharacterState[]): void {
    this.clear();
    for (const state of states) {
      if (state.layers !== undefined) {
        if (isLayerState(state.layers)) {
          const decl = this.deps.layeredImages.get(state.id);
          if (!decl) {
            console.warn(
              `[renderer] cannot restore layered character "${state.id}": ` +
                'declaration not registered',
            );
            continue;
          }
          this.entries.set(state.id, {
            id: state.id,
            kind: 'layered',
            view: null,
            spriteName: '',
            position: state.position,
            opacity: state.opacity,
            decl,
            layers: this.sanitizeLayers(decl, state.layers),
            baseTexture: null,
            committedLayers: {},
            groupSlots: new Map(),
            groupTokens: new Map(),
          });
          void this.createLayeredEntry(
            state.id,
            this.nextToken(state.id),
            'none',
            0,
          );
          continue;
        }
        console.warn(
          `[renderer] cannot restore layered character "${state.id}": ` +
            'invalid layers shape in save',
        );
        if (state.spriteId === undefined) continue;
      }

      if (state.spriteId !== undefined) {
        this.entries.set(state.id, {
          id: state.id,
          kind: 'sprite',
          view: null,
          spriteName: state.spriteId,
          position: state.position,
          opacity: state.opacity,
        });
        void this.createEntry(state.id, this.nextToken(state.id), 'none', 0);
        continue;
      }

      console.warn(
        `[renderer] cannot restore character "${state.id}": ` +
          'missing spriteId and layers',
      );
    }
  }

  public clear(): void {
    this.invalidateAll();
    for (const entry of [...this.entries.values()]) {
      this.removeEntry(entry, 'none', 0);
    }
    for (const view of [...this.leaving]) {
      this.discard(view);
    }
  }

  public destroy(): void {
    this.clear();
    this.textures.clear();
    this.layerTextures.clear();
  }

  /** 有视图走交叉淡入（成功落地后才改记账名）；视图未建则改记账名并按新名字重新发起 */
  private applySpriteChange(
    entry: CharacterEntry,
    spriteName: string,
    transition?: string,
    duration?: number,
  ): void {
    if (entry.view) {
      void this.swapTexture(entry, spriteName, transition, duration);
      return;
    }
    entry.spriteName = spriteName;
    void this.createEntry(
      entry.id,
      this.nextToken(entry.id),
      transition,
      duration,
    );
  }

  private async createEntry(
    id: string,
    token: number,
    transition?: string,
    duration?: number,
  ): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.kind !== 'sprite') return;
    const texture = await this.loadTexture(
      id,
      entry.spriteName,
      `If "${id}" is a layered character, make sure the script that ` +
        'declares it is loaded before use.',
    );
    // 加载途中被 hide/换立绘/重发：本次结果作废，entry 的去留由新请求决定
    if (this.tokens.get(id) !== token) return;
    // 资源缺失：不留永远没有视图的记账（否则存档里会有个渲染不出来的角色）
    if (!texture) {
      this.entries.delete(id);
      return;
    }
    // 加载途中可能被 hide/clear（entry 已删）或改过落点，按最新记账建视图
    const current = this.entries.get(id);
    if (!current || current.kind !== 'sprite') return;
    const view = new Sprite(texture);
    view.anchor.set(CHARACTER_ANCHOR.x, CHARACTER_ANCHOR.y);
    const fit = spriteFitScale(texture, this.deps.size);
    view.scale.set(fit);
    const to = this.placementPoint(current.position, texture);
    const spec = parseTransition(transition);
    this.deps.parent.addChild(view);
    playEnter(this.deps.tweens, view, spec.kind, {
      from: slideFrom(current.position, to, spec.direction),
      to,
      duration: duration ?? DEFAULT_TRANSITION_DURATION,
      scaleFrom: CHARACTER_ZOOM_FROM,
      scaleTo: fit,
      alphaTo: current.opacity,
    });
    current.view = view;
  }

  /**
   * 分层视图：按声明顺序建 always Sprite 与每个组的 slot Container。
   * entry.layers 在加载期间可能被新的 @sprite 更新，因此加载完成后循环
   * 补齐最新目标需要的贴图，再一次性建视图。
   */
  private async createLayeredEntry(
    id: string,
    token: number,
    transition?: string,
    duration?: number,
  ): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.kind !== 'layered' || !entry.decl) return;
    const decl = entry.decl;
    const baseAsset = baseAssetOf(decl);
    if (!baseAsset) {
      this.entries.delete(id);
      return;
    }

    const textures = new Map<string, Texture>();
    for (;;) {
      if (this.tokens.get(id) !== token) return;
      const current = this.entries.get(id);
      if (!current || current.kind !== 'layered') return;
      const needed = new Set<string>([
        baseAsset,
        ...layerAssetsOf(decl, current.layers ?? {}),
      ]);
      const missing = [...needed].filter((asset) => !textures.has(asset));
      if (missing.length === 0) break;
      const loaded = await this.loadLayerTextures(missing);
      if (!loaded) {
        if (this.tokens.get(id) === token) this.entries.delete(id);
        return;
      }
      for (const [asset, texture] of loaded) textures.set(asset, texture);
    }

    if (this.tokens.get(id) !== token) return;
    const current = this.entries.get(id);
    if (!current || current.kind !== 'layered') return;
    const base = textures.get(baseAsset);
    if (!base) {
      this.entries.delete(id);
      return;
    }
    this.warnMismatchedSizes(decl, textures, base);

    const view = new Container({ sortableChildren: true });
    view.label = id;
    const slots = new Map<string, Container>();
    let zIndex = 0;
    for (const item of decl.stack) {
      if (item.type === 'always') {
        const texture = textures.get(item.asset);
        if (texture) {
          const sprite = new Sprite(texture);
          sprite.label = item.asset;
          sprite.zIndex = zIndex;
          view.addChild(sprite);
        }
        zIndex += 1;
        continue;
      }

      const slot = new Container();
      slot.label = `group:${item.name}`;
      slot.zIndex = zIndex;
      zIndex += 1;
      const variant = current.layers?.[item.name] ?? null;
      if (variant) {
        const def = item.variants.find((v) => v.name === variant);
        const texture = def ? textures.get(def.asset) : undefined;
        if (def && texture) {
          const sprite = new Sprite(texture);
          sprite.label = def.asset;
          slot.addChild(sprite);
        }
      }
      view.addChild(slot);
      slots.set(item.name, slot);
    }
    view.sortChildren();

    current.groupSlots = slots;
    const fit = spriteFitScale(base, this.deps.size);
    view.pivot.set(base.width / 2, base.height);
    view.scale.set(fit);
    const to = this.placementPoint(current.position, base);
    const spec = parseTransition(transition);
    this.deps.parent.addChild(view);
    playEnter(this.deps.tweens, view, spec.kind, {
      from: slideFrom(current.position, to, spec.direction),
      to,
      duration: duration ?? DEFAULT_TRANSITION_DURATION,
      scaleFrom: CHARACTER_ZOOM_FROM,
      scaleTo: fit,
      alphaTo: current.opacity,
    });
    current.view = view;
    current.baseTexture = base;
    current.committedLayers = { ...(current.layers ?? {}) };
  }

  /**
   * 只替换指定组；非 none 的转场统一按交叉淡入处理。
   * 贴图加载失败时把该组的记账值回滚到 previous，避免状态/存档领先于画面。
   */
  private async swapGroup(
    entry: CharacterEntry,
    group: LayeredImageGroup,
    variant: string | null,
    transition?: string,
    duration?: number,
  ): Promise<void> {
    const token = (entry.groupTokens?.get(group.name) ?? 0) + 1;
    entry.groupTokens?.set(group.name, token);
    const slot = entry.groupSlots?.get(group.name);
    if (!slot) {
      this.revertGroup(entry, group, variant, token);
      return;
    }

    const ms = duration ?? DEFAULT_TRANSITION_DURATION;
    const spec = parseTransition(transition);
    const fade = spec.kind !== 'none' && ms > 0;
    const outgoing = [...slot.children] as Sprite[];

    if (variant === null) {
      this.commitGroup(entry, group.name, null);
      if (!fade) {
        for (const sprite of outgoing) this.discardLayerSprite(sprite, slot);
        return;
      }
      for (const sprite of outgoing) {
        this.fadeOutLayerSprite(sprite, slot, ms);
      }
      return;
    }

    const def = group.variants.find((v) => v.name === variant);
    if (!def) {
      this.reportError(
        new Error(
          `Layered image "${entry.id}": group "${group.name}" has no ` +
            `variant "${variant}".`,
        ),
      );
      this.revertGroup(entry, group, variant, token);
      return;
    }
    const texture = await this.loadLayerTexture(def.asset);
    if (!texture) {
      this.revertGroup(entry, group, variant, token);
      return;
    }
    if (
      this.entries.get(entry.id) !== entry ||
      entry.groupTokens?.get(group.name) !== token
    ) {
      return;
    }

    this.commitGroup(entry, group.name, variant);
    const next = new Sprite(texture);
    next.label = def.asset;
    next.alpha = fade ? 0 : 1;
    slot.addChild(next);

    if (!fade) {
      for (const sprite of outgoing) this.discardLayerSprite(sprite, slot);
      return;
    }
    for (const sprite of outgoing) {
      this.fadeOutLayerSprite(sprite, slot, ms);
    }
    this.deps.tweens.add(next, 'alpha', 1, {
      duration: ms,
      easing: easeOut,
    });
  }

  private commitGroup(
    entry: CharacterEntry,
    groupName: string,
    variant: string | null,
  ): void {
    if (!entry.committedLayers) entry.committedLayers = {};
    entry.committedLayers[groupName] = variant;
  }

  /**
   * 仅当该组仍停在这次失败的尝试上时，回滚到最后一次成功显示的变体。
   * 连续多次切换失败时，回滚目标始终是画面实际状态，而不是上一次的目标。
   */
  private revertGroup(
    entry: CharacterEntry,
    group: LayeredImageGroup,
    attempted: string | null,
    token: number,
  ): void {
    if (this.entries.get(entry.id) !== entry) return;
    if (entry.groupTokens?.get(group.name) !== token) return;
    const layers = entry.layers;
    if (!layers) return;
    if ((layers[group.name] ?? null) !== attempted) return;
    layers[group.name] = entry.committedLayers?.[group.name] ?? null;
  }

  private fadeOutLayerSprite(
    sprite: Sprite,
    slot: Container,
    duration: number,
  ): void {
    this.deps.tweens.cancelTarget(sprite, 'alpha');
    this.deps.tweens.add(sprite, 'alpha', 0, {
      duration,
      easing: easeOut,
      onComplete: () => this.discardLayerSprite(sprite, slot),
    });
  }

  private discardLayerSprite(sprite: Sprite, slot: Container): void {
    this.deps.tweens.cancelTarget(sprite);
    this.deps.tweens.cancelTarget(sprite.scale);
    if (sprite.parent === slot) slot.removeChild(sprite);
    sprite.destroy();
  }

  private async swapTexture(
    entry: CharacterEntry,
    spriteName: string,
    transition?: string,
    duration?: number,
  ): Promise<void> {
    const token = this.nextToken(entry.id);
    const texture = await this.loadTexture(entry.id, spriteName);
    const view = entry.view;
    // 加载失败（记错名字之类的素材问题）或加载期间又被换立绘/退场：保持原样
    if (
      !texture ||
      !view ||
      entry.kind !== 'sprite' ||
      this.tokens.get(entry.id) !== token
    ) {
      return;
    }
    const spriteView = view as Sprite;
    const ms = duration ?? DEFAULT_TRANSITION_DURATION;
    const spec = parseTransition(transition);
    if (spec.kind === 'none' || !(ms > 0)) {
      spriteView.texture = texture;
      entry.spriteName = spriteName;
      return;
    }
    // 交叉淡入：新立绘叠一层淡入，结束后换回本体纹理（缩放按各自纹理适配）
    const overlay = new Sprite(texture);
    overlay.anchor.set(CHARACTER_ANCHOR.x, CHARACTER_ANCHOR.y);
    overlay.position.set(view.x, view.y);
    overlay.scale.set(spriteFitScale(texture, this.deps.size));
    overlay.alpha = 0;
    this.deps.parent.addChild(overlay);
    this.leaving.add(overlay);
    this.deps.tweens.add(overlay, 'alpha', view.alpha, {
      duration: ms,
      easing: easeOut,
      onComplete: () => {
        if (this.tokens.get(entry.id) === token) {
          spriteView.texture = texture;
          spriteView.scale.set(spriteFitScale(texture, this.deps.size));
          entry.spriteName = spriteName;
        }
        this.discard(overlay);
      },
    });
  }

  private removeEntry(
    entry: CharacterEntry,
    transition?: string,
    duration?: number,
  ): void {
    this.entries.delete(entry.id);
    const view = entry.view;
    // 视图还在加载：序号已失效，创建时不会再建出来
    if (!view) return;
    // 退场补间接管该视图的动画属性：先取消在飞的移动/入场补间，避免两批补间互相打架
    this.cancelTweensDeep(view);
    const texture = this.viewTexture(entry);
    const ms = duration ?? DEFAULT_TRANSITION_DURATION;
    const spec = parseTransition(transition);
    if (spec.kind === 'none' || !(ms > 0) || !texture) {
      this.discard(view);
      return;
    }
    this.leaving.add(view);
    playLeave(this.deps.tweens, view, spec.kind, {
      to: slideFrom(
        entry.position,
        this.placementPoint(entry.position, texture),
        spec.direction,
      ),
      duration: ms,
      scaleFrom: CHARACTER_ZOOM_FROM,
      scaleTo: view.scale.x,
      onComplete: () => this.leaving.delete(view),
    });
  }

  /**
   * 立绘脚底锚点的落点：显式坐标按作者给的精确落点；关键字位置在「顶部按比例
   * 留出头位」的基础上下移一个显示高度，使腿部探出屏幕外（常规 VN 只露出上半身）
   */
  private placementPoint(position: Position, texture: Texture): PointData {
    const point = positionToPoint(position, this.deps.size);
    if (typeof position === 'object') {
      return point;
    }
    const fit = spriteFitScale(texture, this.deps.size);
    return {
      x: point.x,
      y:
        this.deps.size.height * CHARACTER_TOP_MARGIN_RATIO +
        texture.height * fit,
    };
  }

  private viewTexture(entry: CharacterEntry): Texture | null {
    if (entry.kind === 'layered') return entry.baseTexture ?? null;
    return entry.view instanceof Sprite ? entry.view.texture : null;
  }

  private cancelTweensDeep(view: Container): void {
    this.deps.tweens.cancelTarget(view);
    this.deps.tweens.cancelTarget(view.scale);
    for (const child of view.children) {
      if (child instanceof Container) this.cancelTweensDeep(child);
    }
  }

  private discard(view: Container): void {
    this.cancelTweensDeep(view);
    this.leaving.delete(view);
    view.destroy({ children: true });
  }

  private sanitizeLayers(decl: LayeredImageDecl, raw: LayerState): LayerState {
    const out = defaultsOf(decl);
    for (const [groupName, value] of Object.entries(raw)) {
      const group = findGroup(decl, groupName);
      if (!group) {
        console.warn(
          `[renderer] layered character "${decl.id}": unknown group ` +
            `"${groupName}" in save`,
        );
        continue;
      }
      if (value === 'none') {
        out[groupName] = null;
        continue;
      }
      if (value === null) {
        out[groupName] = null;
        continue;
      }
      if (
        typeof value === 'string' &&
        group.variants.some((v) => v.name === value)
      ) {
        out[groupName] = value;
        continue;
      }
      console.warn(
        `[renderer] layered character "${decl.id}": group "${groupName}" ` +
          `has no variant ${JSON.stringify(value)}; using default`,
      );
    }
    return out;
  }

  private async loadLayerTexture(assetId: string): Promise<Texture | null> {
    const cached = this.layerTextures.get(assetId);
    if (cached) return cached;
    try {
      const texture = await this.deps.resolveImage(assetId);
      this.layerTextures.set(assetId, texture);
      return texture;
    } catch (error) {
      this.reportError(error);
      return null;
    }
  }

  private async loadLayerTextures(
    assetIds: string[],
  ): Promise<Map<string, Texture> | null> {
    const loaded = await Promise.all(
      assetIds.map(
        async (assetId) =>
          [assetId, await this.loadLayerTexture(assetId)] as const,
      ),
    );
    const out = new Map<string, Texture>();
    for (const [assetId, texture] of loaded) {
      if (!texture) return null;
      out.set(assetId, texture);
    }
    return out;
  }

  private warnMismatchedSizes(
    decl: LayeredImageDecl,
    textures: Map<string, Texture>,
    base: Texture,
  ): void {
    for (const [assetId, texture] of textures) {
      if (texture.width === base.width && texture.height === base.height) {
        continue;
      }
      console.warn(
        `[renderer] layered image "${decl.id}" layer "${assetId}" is ` +
          `${texture.width}x${texture.height}, expected ` +
          `${base.width}x${base.height}.`,
      );
    }
  }

  private async loadTexture(
    id: string,
    spriteName: string,
    hint?: string,
  ): Promise<Texture | null> {
    const key = `${id}/${spriteName}`;
    const cached = this.textures.get(key);
    if (cached) return cached;
    try {
      const texture = await this.deps.resolveTexture(id, spriteName);
      this.textures.set(key, texture);
      return texture;
    } catch (error) {
      this.reportError(
        hint && error instanceof Error
          ? new Error(`${error.message} ${hint}`)
          : error,
      );
      return null;
    }
  }

  public reportError(error: unknown): void {
    if (this.deps.onError) {
      this.deps.onError(error);
      return;
    }
    console.warn('[renderer] character sprite unavailable:', error);
  }

  private nextToken(id: string): number {
    const token = (this.tokens.get(id) ?? 0) + 1;
    this.tokens.set(id, token);
    return token;
  }

  private invalidateAll(): void {
    for (const id of this.tokens.keys()) {
      this.nextToken(id);
    }
  }
}

export default CharacterRegistry;

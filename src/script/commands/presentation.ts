import type {
  CommandHandler,
  LayeredImageDecl,
  LayeredImageGroup,
} from '@/types/script';
import type { CharacterState } from '@/types/engine';
import { asNumber, asString } from './utils';
import {
  DURATION,
  EASING,
  LOOP,
  NUMBER,
  POSITION,
  STRING,
  TRANSITION,
  asPosition,
  durationMs,
  formatValue,
  isTransitionName,
  matchArgs,
} from './schema';
import type { CommandSchema } from './schema';

function requireString(value: unknown, message: string): string {
  const text = asString(value);
  if (text === undefined) throw new Error(message);
  return text;
}

function withoutUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

function transitionOf(
  positional: unknown[],
  options: Record<string, unknown>,
  slot: number,
): string | undefined {
  return asString(positional[slot]) ?? asString(options.transition);
}

function durationOf(
  positional: unknown[],
  options: Record<string, unknown>,
  slot: number,
): number | undefined {
  return positional[slot] !== undefined
    ? durationMs(positional[slot])
    : durationMs(options.duration);
}

function loopOf(positional: unknown[]): boolean | undefined {
  if (positional[1] === 'loop') return true;
  if (positional[1] === 'once') return false;
  return undefined;
}

type LayerState = Record<string, string | null>;

interface LayeredEngineView {
  script?: { getLayeredImage?(id: string): LayeredImageDecl | null };
  renderer?: { getCharacterState?(id: string): CharacterState | null };
}

function layeredDeclOf(
  ctx: { engine: unknown },
  id: string | undefined,
): LayeredImageDecl | null {
  if (id === undefined) return null;
  const engine = ctx.engine as LayeredEngineView;
  return engine.script?.getLayeredImage?.(id) ?? null;
}

function currentCharacterState(
  ctx: { engine: unknown },
  id: string,
): CharacterState | null {
  const engine = ctx.engine as LayeredEngineView;
  return engine.renderer?.getCharacterState?.(id) ?? null;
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

/** 以声明中的组为准补全当前状态，过滤旧存档里的未知组 */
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

function parseOverrides(
  decl: LayeredImageDecl,
  extra: Record<string, unknown>,
  directive: string,
): LayerState {
  const out: LayerState = {};
  for (const [group, value] of Object.entries(extra)) {
    const def = findGroup(decl, group);
    if (!def) {
      throw new Error(
        `@${directive}: unknown group "${group}" for layered image "${decl.id}".`,
      );
    }
    if (typeof value !== 'string') {
      throw new Error(
        `@${directive}: parameter "${group}" expects a variant name or ` +
          `"none", got ${formatValue(value)}.`,
      );
    }
    if (value !== 'none' && !def.variants.some((v) => v.name === value)) {
      throw new Error(
        `@${directive}: group "${group}" has no variant "${value}".`,
      );
    }
    out[group] = value === 'none' ? null : value;
  }
  return out;
}

function resolveLayers(
  decl: LayeredImageDecl,
  base: LayerState,
  presetName: string | undefined,
  overrides: LayerState,
  directive: string,
): LayerState {
  const next: LayerState = { ...base };
  if (presetName !== undefined) {
    const preset = decl.presets.find((p) => p.name === presetName);
    if (!preset) {
      throw new Error(
        `@${directive}: unknown preset "${presetName}" for layered image ` +
          `"${decl.id}".`,
      );
    }
    for (const [group, value] of Object.entries(preset.layers)) {
      next[group] = value === 'none' ? null : value;
    }
  }
  return { ...next, ...overrides };
}

const BG_SCHEMA: CommandSchema = {
  positional: [STRING, TRANSITION, DURATION],
  options: { transition: TRANSITION, duration: DURATION },
};

const SHOW_SCHEMA: CommandSchema = {
  positional: [STRING, POSITION, TRANSITION, DURATION],
  options: { sprite: STRING, transition: TRANSITION, duration: DURATION },
};

const HIDE_SCHEMA: CommandSchema = {
  positional: [STRING, TRANSITION, DURATION],
  options: { transition: TRANSITION, duration: DURATION },
};

const MOVE_SCHEMA: CommandSchema = {
  positional: [STRING, POSITION, DURATION, EASING],
  options: { duration: DURATION, easing: EASING },
};

const SPRITE_SCHEMA: CommandSchema = {
  positional: [STRING, STRING, TRANSITION, DURATION],
  options: { transition: TRANSITION, duration: DURATION },
};

// 分层 @sprite 的位置参数由 handler 按位解释，这里只校验 transition/duration 选项
const LAYERED_SPRITE_SCHEMA: CommandSchema = {
  positional: [],
  options: { transition: TRANSITION, duration: DURATION },
};

const PLAY_AUDIO_SCHEMA: CommandSchema = {
  positional: [STRING, LOOP],
  options: { loop: NUMBER, fadein: DURATION, volume: NUMBER },
};

const PLAY_SE_SCHEMA: CommandSchema = {
  positional: [STRING],
  options: { volume: NUMBER },
};

const PLAY_VOICE_SCHEMA: CommandSchema = {
  positional: [STRING],
};

const STOP_AUDIO_SCHEMA: CommandSchema = {
  positional: [],
  options: { fade: DURATION },
};

const SHAKE_SCHEMA: CommandSchema = {
  positional: [DURATION],
  options: { intensity: NUMBER },
};

const FLASH_SCHEMA: CommandSchema = {
  positional: [DURATION],
  options: { color: STRING, duration: DURATION },
};

const PARTICLE_SCHEMA: CommandSchema = {
  positional: [DURATION],
  options: { density: NUMBER },
};

const NO_ARGS_SCHEMA: CommandSchema = {
  positional: [],
};

export const presentationCommands: CommandHandler[] = [
  {
    type: 'bg',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('bg', args, BG_SCHEMA);
      const id = requireString(positional[0], '@bg requires a background id');
      ctx.engine.eventBus.emit('bg:change', {
        id,
        ...withoutUndefined({
          transition: transitionOf(positional, options, 1),
          duration: durationOf(positional, options, 2),
        }),
      });
    },
  },
  {
    type: 'show',
    execute: (ctx, args) => {
      const idHint = asString(args['0']);
      const decl = layeredDeclOf(ctx, idHint);
      if (!decl) {
        const { positional, options } = matchArgs('show', args, SHOW_SCHEMA);
        const id = requireString(
          positional[0],
          '@show requires a character id',
        );
        ctx.engine.eventBus.emit('character:show', {
          id,
          position: asPosition(positional[1]),
          ...withoutUndefined({
            sprite: asString(options.sprite),
            transition: transitionOf(positional, options, 2),
            duration: durationOf(positional, options, 3),
          }),
        });
        return;
      }

      const { positional, options, extra } = matchArgs(
        'show',
        args,
        SHOW_SCHEMA,
        { allowExtraOptions: true },
      );
      const id = requireString(positional[0], '@show requires a character id');
      const state = currentCharacterState(ctx, id);
      const base = baseLayersOf(decl, state?.layers);
      const layers = resolveLayers(
        decl,
        base,
        asString(options.sprite),
        parseOverrides(decl, extra, 'show'),
        'show',
      );
      ctx.engine.eventBus.emit('character:show', {
        id,
        position: asPosition(positional[1]),
        layers,
        ...withoutUndefined({
          transition: transitionOf(positional, options, 2),
          duration: durationOf(positional, options, 3),
        }),
      });
    },
  },
  {
    type: 'hide',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('hide', args, HIDE_SCHEMA);
      ctx.engine.eventBus.emit('character:hide', {
        id: asString(positional[0]) ?? 'all',
        ...withoutUndefined({
          transition: transitionOf(positional, options, 1),
          duration: durationOf(positional, options, 2),
        }),
      });
    },
  },
  {
    type: 'move',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('move', args, MOVE_SCHEMA);
      const id = requireString(positional[0], '@move requires a character id');
      ctx.engine.eventBus.emit('character:move', {
        id,
        position: asPosition(positional[1]),
        ...withoutUndefined({
          duration: durationOf(positional, options, 2),
          easing: asString(positional[3]) ?? asString(options.easing),
        }),
      });
    },
  },
  {
    type: 'sprite',
    execute: (ctx, args) => {
      const idHint = asString(args['0']);
      const decl = layeredDeclOf(ctx, idHint);
      if (!decl) {
        const { positional, options } = matchArgs(
          'sprite',
          args,
          SPRITE_SCHEMA,
        );
        const id = requireString(
          positional[0],
          '@sprite requires a character id',
        );
        const sprite = requireString(
          positional[1],
          '@sprite requires a sprite id',
        );
        ctx.engine.eventBus.emit('character:sprite', {
          id,
          sprite,
          ...withoutUndefined({
            transition: transitionOf(positional, options, 2),
            duration: durationOf(positional, options, 3),
          }),
        });
        return;
      }

      // 分层角色的位置参数按位解释，不经过 SPRITE_SCHEMA 的两个相邻 STRING 槽。
      const numeric: unknown[] = [];
      for (let i = 0; args[String(i)] !== undefined; i += 1) {
        numeric.push(args[String(i)]);
      }
      const kvArgs: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(args)) {
        if (!/^[0-9]+$/.test(key)) kvArgs[key] = value;
      }

      const id = requireString(numeric[0], '@sprite requires a character id');
      const state = currentCharacterState(ctx, id);
      if (!state?.layers) {
        throw new Error(`@sprite: character "${id}" is not shown.`);
      }

      const { options, extra } = matchArgs(
        'sprite',
        kvArgs,
        LAYERED_SPRITE_SCHEMA,
        { allowExtraOptions: true },
      );

      let presetName: string | undefined;
      let positionalTransition: string | undefined;
      let positionalDuration: number | undefined;

      const second = numeric[1];
      if (second !== undefined) {
        const name = asString(second);
        if (name === undefined) {
          throw new Error(
            `@sprite: unexpected argument ${formatValue(second)}.`,
          );
        }
        if (decl.presets.some((p) => p.name === name)) {
          presetName = name;
        } else if (isTransitionName(name)) {
          positionalTransition = name;
        } else {
          throw new Error(
            `@sprite: "${name}" is neither a preset nor a transition for ` +
              `layered image "${id}".`,
          );
        }
      }

      for (let i = 2; i < numeric.length; i += 1) {
        const value = numeric[i];
        if (DURATION.test(value)) {
          if (positionalDuration !== undefined) {
            throw new Error('@sprite: duration given more than once.');
          }
          positionalDuration = durationMs(value);
          continue;
        }
        const name = asString(value);
        if (
          presetName !== undefined &&
          positionalTransition === undefined &&
          name !== undefined &&
          isTransitionName(name)
        ) {
          positionalTransition = name;
          continue;
        }
        throw new Error(`@sprite: unexpected argument ${formatValue(value)}.`);
      }

      const optionTransition = asString(options.transition);
      if (
        positionalTransition !== undefined &&
        optionTransition !== undefined
      ) {
        throw new Error('@sprite: transition given more than once.');
      }
      const optionDuration = durationMs(options.duration);
      if (positionalDuration !== undefined && optionDuration !== undefined) {
        throw new Error('@sprite: duration given more than once.');
      }

      if (extra.sprite !== undefined) {
        if (presetName !== undefined) {
          throw new Error(
            '@sprite: preset given both positionally and via sprite=.',
          );
        }
        throw new Error('@sprite: unknown parameter "sprite".');
      }
      const overrides = parseOverrides(decl, extra, 'sprite');
      if (presetName === undefined && Object.keys(overrides).length === 0) {
        throw new Error(
          `@sprite: layered image "${id}" requires a preset or at least ` +
            `one group=variant.`,
        );
      }

      const base = baseLayersOf(decl, state.layers);
      const layers = resolveLayers(decl, base, presetName, overrides, 'sprite');
      ctx.engine.eventBus.emit('character:sprite', {
        id,
        layers,
        ...withoutUndefined({
          transition: positionalTransition ?? optionTransition,
          duration: positionalDuration ?? optionDuration,
        }),
      });
    },
  },
  {
    type: 'playBgm',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs(
        'playBgm',
        args,
        PLAY_AUDIO_SCHEMA,
      );
      const id = requireString(positional[0], '@playBgm requires an audio id');
      const loop = loopOf(positional);
      ctx.engine.eventBus.emit('audio:play', {
        id,
        type: 'bgm',
        ...withoutUndefined({
          loop,
          loopCount: asNumber(options.loop),
          fadeIn: durationMs(options.fadein),
          volume: asNumber(options.volume),
        }),
      });
    },
  },
  {
    type: 'stopBgm',
    execute: (ctx, args) => {
      const { options } = matchArgs('stopBgm', args, STOP_AUDIO_SCHEMA);
      ctx.engine.eventBus.emit('audio:stop', {
        type: 'bgm',
        ...withoutUndefined({ fadeOut: durationMs(options.fade) }),
      });
    },
  },
  {
    type: 'playSe',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('playSe', args, PLAY_SE_SCHEMA);
      const id = requireString(positional[0], '@playSe requires an audio id');
      ctx.engine.eventBus.emit('audio:play', {
        id,
        type: 'se',
        ...withoutUndefined({ volume: asNumber(options.volume) }),
      });
    },
  },
  {
    type: 'playVoice',
    execute: (ctx, args) => {
      const { positional } = matchArgs('playVoice', args, PLAY_VOICE_SCHEMA);
      const id = requireString(
        positional[0],
        '@playVoice requires an audio id',
      );
      ctx.engine.eventBus.emit('audio:play', { id, type: 'voice' });
    },
  },
  {
    type: 'playAmbient',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs(
        'playAmbient',
        args,
        PLAY_AUDIO_SCHEMA,
      );
      const id = requireString(
        positional[0],
        '@playAmbient requires an audio id',
      );
      const loop = loopOf(positional);
      ctx.engine.eventBus.emit('audio:play', {
        id,
        type: 'ambient',
        ...withoutUndefined({
          loop,
          loopCount: asNumber(options.loop),
          fadeIn: durationMs(options.fadein),
          volume: asNumber(options.volume),
        }),
      });
    },
  },
  {
    type: 'stopAmbient',
    execute: (ctx, args) => {
      const { options } = matchArgs('stopAmbient', args, STOP_AUDIO_SCHEMA);
      ctx.engine.eventBus.emit('audio:stop', {
        type: 'ambient',
        ...withoutUndefined({ fadeOut: durationMs(options.fade) }),
      });
    },
  },
  {
    type: 'shake',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('shake', args, SHAKE_SCHEMA);
      ctx.engine.eventBus.emit('effect:play', {
        type: 'shake',
        ...withoutUndefined({
          duration: durationMs(positional[0]),
          intensity: asNumber(options.intensity),
        }),
      });
    },
  },
  {
    type: 'flash',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('flash', args, FLASH_SCHEMA);
      if (positional[0] !== undefined && options.duration !== undefined) {
        throw new Error(
          '@flash: duration given both positionally and via duration=.',
        );
      }
      ctx.engine.eventBus.emit('effect:play', {
        type: 'flash',
        ...withoutUndefined({
          duration:
            positional[0] !== undefined
              ? durationMs(positional[0])
              : durationMs(options.duration),
          color: asString(options.color),
        }),
      });
    },
  },
  {
    type: 'snow',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('snow', args, PARTICLE_SCHEMA);
      ctx.engine.eventBus.emit('effect:play', {
        type: 'snow',
        ...withoutUndefined({
          duration: durationMs(positional[0]),
          density: asNumber(options.density),
        }),
      });
    },
  },
  {
    type: 'rain',
    execute: (ctx, args) => {
      const { positional, options } = matchArgs('rain', args, PARTICLE_SCHEMA);
      ctx.engine.eventBus.emit('effect:play', {
        type: 'rain',
        ...withoutUndefined({
          duration: durationMs(positional[0]),
          density: asNumber(options.density),
        }),
      });
    },
  },
  {
    type: 'stopEffect',
    execute: (ctx, args) => {
      matchArgs('stopEffect', args, NO_ARGS_SCHEMA);
      ctx.engine.eventBus.emit('effect:stop', {});
    },
  },
];

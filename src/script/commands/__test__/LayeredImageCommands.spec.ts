import { makeCommandEnv } from '@/__testUtils__/commandEnv';
import type { CommandEnv, CommandEnvOptions } from '@/__testUtils__/commandEnv';
import type { LayeredImageDecl } from '@/types/script';
import type { EngineEvents } from '@/types/events';

const DECL: LayeredImageDecl = {
  id: 'ch_hero',
  line: 1,
  stack: [
    { type: 'always', asset: 'hero_body', line: 2 },
    {
      type: 'group',
      name: 'eyes',
      default: 'open',
      line: 3,
      variants: [
        { name: 'open', asset: 'eyes_open', line: 4 },
        { name: 'closed', asset: 'eyes_closed', line: 5 },
      ],
    },
    {
      type: 'group',
      name: 'outfit',
      default: 'uniform',
      line: 6,
      variants: [
        { name: 'uniform', asset: 'uniform', line: 7 },
        { name: 'casual', asset: 'casual', line: 8 },
      ],
    },
    {
      type: 'group',
      name: 'glasses',
      default: null,
      line: 9,
      variants: [{ name: 'on', asset: 'glasses', line: 10 }],
    },
  ],
  presets: [
    { name: 'smile', layers: { eyes: 'closed', outfit: 'casual' }, line: 11 },
  ],
};

const SHOWN_STATE = {
  id: 'ch_hero',
  position: 'center' as const,
  opacity: 1,
  layers: { eyes: 'open', outfit: 'uniform', glasses: null },
};

function makeEnv(options: CommandEnvOptions = {}): CommandEnv {
  return makeCommandEnv({
    layeredImages: new Map([['ch_hero', DECL]]),
    characters: { ch_hero: SHOWN_STATE },
    ...options,
  });
}

function listen<K extends keyof EngineEvents>(
  env: CommandEnv,
  event: K,
): ReturnType<typeof vi.fn> {
  const spy = vi.fn();
  env.bus.on(event, spy);
  return spy;
}

function execute(
  env: CommandEnv,
  type: string,
  args: Record<string, unknown>,
): void {
  env.registry.execute(env.ctx, { type, args, line: 1 });
}

describe('@show layered images', () => {
  it('should emit defaults with no sprite field', () => {
    const env = makeCommandEnv({
      layeredImages: new Map([['ch_hero', DECL]]),
    });
    const spy = listen(env, 'character:show');
    execute(env, 'show', { '0': 'ch_hero' });
    expect(spy).toHaveBeenCalledWith({
      id: 'ch_hero',
      position: 'center',
      layers: { eyes: 'open', outfit: 'uniform', glasses: null },
    });
  });

  it('should apply sprite= as a preset', () => {
    const env = makeEnv({ characters: {} });
    const spy = listen(env, 'character:show');
    execute(env, 'show', { '0': 'ch_hero', sprite: 'smile' });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'ch_hero',
        layers: { eyes: 'closed', outfit: 'casual', glasses: null },
      }),
    );
    expect(spy.mock.calls[0][0]).not.toHaveProperty('sprite');
  });

  it('should merge group=variant overrides and none', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:show');
    execute(env, 'show', { '0': 'ch_hero', eyes: 'closed', glasses: 'on' });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        layers: { eyes: 'closed', outfit: 'uniform', glasses: 'on' },
      }),
    );
    execute(env, 'show', { '0': 'ch_hero', glasses: 'none' });
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layers: { eyes: 'open', outfit: 'uniform', glasses: null },
      }),
    );
  });

  it('should keep the current layers when re-showing', () => {
    const env = makeEnv({
      characters: {
        ch_hero: {
          ...SHOWN_STATE,
          layers: { ...SHOWN_STATE.layers, eyes: 'closed' },
        },
      },
    });
    const spy = listen(env, 'character:show');
    execute(env, 'show', { '0': 'ch_hero' });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        layers: { eyes: 'closed', outfit: 'uniform', glasses: null },
      }),
    );
  });

  it('should reject unknown groups, variants, presets and non-name values', () => {
    const env = makeEnv();
    expect(() => execute(env, 'show', { '0': 'ch_hero', nope: 'x' })).toThrow(
      'unknown group "nope"',
    );
    expect(() =>
      execute(env, 'show', { '0': 'ch_hero', eyes: 'bogus' }),
    ).toThrow('no variant "bogus"');
    expect(() =>
      execute(env, 'show', { '0': 'ch_hero', sprite: 'bogus' }),
    ).toThrow('unknown preset "bogus"');
    expect(() => execute(env, 'show', { '0': 'ch_hero', eyes: 1 })).toThrow(
      'expects a variant name or "none"',
    );
  });

  it('should still reject extra keys for ordinary characters', () => {
    const env = makeCommandEnv();
    expect(() =>
      execute(env, 'show', { '0': 'ch_hero', eyes: 'closed' }),
    ).toThrow('unknown parameter "eyes"');
  });
});

describe('@sprite layered images', () => {
  it('should apply a preset', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', { '0': 'ch_hero', '1': 'smile' });
    expect(spy).toHaveBeenCalledWith({
      id: 'ch_hero',
      layers: { eyes: 'closed', outfit: 'casual', glasses: null },
    });
  });

  it('should change one group and remove a group', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', { '0': 'ch_hero', eyes: 'closed' });
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layers: { eyes: 'closed', outfit: 'uniform', glasses: null },
      }),
    );
    execute(env, 'sprite', { '0': 'ch_hero', outfit: 'none' });
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layers: { eyes: 'open', outfit: null, glasses: null },
      }),
    );
  });

  it('should apply preset plus overrides', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', { '0': 'ch_hero', '1': 'smile', glasses: 'on' });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        layers: { eyes: 'closed', outfit: 'casual', glasses: 'on' },
      }),
    );
  });

  it('should treat the second positional as a transition when it is not a preset', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', {
      '0': 'ch_hero',
      '1': 'fade',
      '2': { value: 200, unit: 'ms' },
      eyes: 'closed',
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        transition: 'fade',
        duration: 200,
        layers: { eyes: 'closed', outfit: 'uniform', glasses: null },
      }),
    );
  });

  it('should accept preset, transition and duration positionally', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', {
      '0': 'ch_hero',
      '1': 'smile',
      '2': 'fade',
      '3': { value: 300, unit: 'ms' },
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'fade', duration: 300 }),
    );
  });

  it('should accept preset plus duration without a transition', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', {
      '0': 'ch_hero',
      '1': 'smile',
      '2': { value: 250, unit: 'ms' },
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ duration: 250 }),
    );
  });

  it('should accept a transition only through transition=', () => {
    const env = makeEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', {
      '0': 'ch_hero',
      transition: 'fade',
      eyes: 'closed',
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'fade' }),
    );
  });

  it('should reject transition given positionally and via transition=', () => {
    const env = makeEnv();
    expect(() =>
      execute(env, 'sprite', {
        '0': 'ch_hero',
        '1': 'fade',
        transition: 'slide',
      }),
    ).toThrow('transition given more than once');
  });

  it('should reject two consecutive transition names', () => {
    const env = makeEnv();
    expect(() =>
      execute(env, 'sprite', {
        '0': 'ch_hero',
        '1': 'fade',
        '2': 'slide',
      }),
    ).toThrow('unexpected argument');
  });

  it('should reject a transition without a preset or group selection', () => {
    const env = makeEnv();
    expect(() =>
      execute(env, 'sprite', {
        '0': 'ch_hero',
        '1': 'fade',
        '2': { value: 200, unit: 'ms' },
      }),
    ).toThrow('requires a preset or at least one group=variant');
  });

  it('should reject an unknown second positional', () => {
    const env = makeEnv();
    expect(() =>
      execute(env, 'sprite', { '0': 'ch_hero', '1': 'bogus' }),
    ).toThrow('neither a preset nor a transition');
  });

  it('should reject sprite events before the character is shown', () => {
    const env = makeEnv({ characters: {} });
    expect(() =>
      execute(env, 'sprite', { '0': 'ch_hero', '1': 'smile' }),
    ).toThrow('is not shown');
  });

  it('should reject preset given both positionally and via sprite=', () => {
    const env = makeEnv();
    expect(() =>
      execute(env, 'sprite', {
        '0': 'ch_hero',
        '1': 'smile',
        sprite: 'x',
      }),
    ).toThrow('preset given both positionally and via sprite=');
  });

  it('should reject sprite= alone as an unknown parameter', () => {
    const env = makeEnv();
    expect(() =>
      execute(env, 'sprite', {
        '0': 'ch_hero',
        sprite: 'x',
        eyes: 'closed',
      }),
    ).toThrow('unknown parameter "sprite"');
  });

  it('should keep ordinary @sprite behavior unchanged', () => {
    const env = makeCommandEnv();
    const spy = listen(env, 'character:sprite');
    execute(env, 'sprite', { '0': 'ch_hero', '1': 'angry' });
    expect(spy).toHaveBeenCalledWith({ id: 'ch_hero', sprite: 'angry' });
    expect(() => execute(env, 'sprite', { '0': 'ch_hero' })).toThrow(
      '@sprite requires a sprite id',
    );
  });
});

import { Container, Graphics, Sprite, Texture } from 'pixi.js';
import EventBus from '@/core/EventBus';
import type { AssetManifest } from '@/types/engine';
import type { EngineEvents } from '@/types/events';
import { LAYER_Z_INDEX } from '../LayerStack';
import Renderer, { type RendererOptions } from '../Renderer';
import type { TextureProvider } from '../spriteResolver';
import LayeredImageRegistry from '@/script/LayeredImageRegistry';
import type { LayeredImageDecl } from '@/types/script';

const SIZE = { width: 800, height: 600 };

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

function newTexture(): Texture {
  return new Texture({ source: Texture.WHITE.source });
}

interface Harness {
  renderer: Renderer;
  stage: Container;
  bus: EventBus<EngineEvents>;
  errors: unknown[];
  layer(id: string): Container;
}

function createRenderer(overrides: Partial<RendererOptions> = {}): Harness {
  const stage = new Container();
  const bus = new EventBus<EngineEvents>();
  const errors: unknown[] = [];
  const textures: Record<string, Texture> = {
    bg_room: newTexture(),
    hero_smile: newTexture(),
  };
  const manifest: AssetManifest = {
    images: { bg_room: 'bg_room.png', hero_smile: 'hero_smile.png' },
    audio: {},
    scripts: {},
    spritesheets: {
      hero: { url: 'hero.png', frames: { default: [1, 2, 32, 64] } },
    },
  };
  const resource: TextureProvider = {
    manifest,
    loadImage: async (id: string) => textures[id] ?? newTexture(),
    loadSpritesheet: async () => newTexture(),
  };
  const renderer = new Renderer({
    stage,
    eventBus: bus,
    resource,
    width: SIZE.width,
    height: SIZE.height,
    scaleMode: 'fit',
    onError: (error) => errors.push(error),
    ...overrides,
  });
  return {
    renderer,
    stage,
    bus,
    errors,
    layer: (id) => renderer.layers.getLayer(id) as Container,
  };
}

describe('Renderer', () => {
  describe('layers', () => {
    it('should mount the scene and UI roots separately on the stage', () => {
      const { stage, renderer, layer } = createRenderer();

      expect(stage.children).toHaveLength(2);
      const [sceneRoot, uiLayer] = stage.children as Container[];
      expect(sceneRoot.label).toBe('scene-root');
      expect(uiLayer.label).toBe('ui-layer');
      const viewport = sceneRoot.children[0] as Container;
      expect(viewport.label).toBe('viewport');
      expect(viewport.children).toContain(renderer.layers);
      expect(renderer.getUILayer()).toBe(uiLayer);
      expect(renderer.layers.children.map((child) => child.label)).toEqual([
        'bg',
        'chara',
        'effect',
      ]);
      expect(layer('bg').zIndex).toBe(LAYER_Z_INDEX.bg);
      expect(layer('chara').zIndex).toBe(LAYER_Z_INDEX.chara);
      expect(layer('effect').zIndex).toBe(LAYER_Z_INDEX.effect);
    });

    it('should clip the scene to the logical frame', () => {
      const { stage } = createRenderer();
      const sceneRoot = stage.children[0] as Container;
      const viewport = sceneRoot.children[0] as Container;
      const mask = viewport.mask as Graphics;

      expect(mask).toBeInstanceOf(Graphics);
      expect(mask.getLocalBounds()).toMatchObject({
        x: 0,
        y: 0,
        width: SIZE.width,
        height: SIZE.height,
      });
    });

    it('should expose the scene root without the UI layer', () => {
      const { renderer, stage } = createRenderer();

      expect(renderer.getSceneRoot()).toBe(renderer.layers);
      const sceneRoot = stage.children[0] as Container;
      expect(renderer.getSceneRoot().parent).toBe(sceneRoot.children[0]);
      expect(renderer.getSceneRoot().children).not.toContain(
        renderer.getUILayer(),
      );
    });

    it('should capture from the full stage including the UI layer', () => {
      const { renderer, stage } = createRenderer();

      expect(renderer.getCaptureTarget()).toBe(stage);
      expect(renderer.getCaptureTarget().children).toContain(
        renderer.getUILayer(),
      );
    });

    it('should resize the scene root without transforming the stage', () => {
      const { renderer, stage } = createRenderer({
        width: 400,
        height: 300,
        scaleMode: 'fit',
      });

      renderer.resize({ width: 800, height: 600 });

      const sceneRoot = stage.children[0] as Container;
      expect(sceneRoot.scale.x).toBe(2);
      expect(sceneRoot.position.x).toBe(0);
      expect(stage.scale.x).toBe(1);
      expect(stage.position.x).toBe(0);
    });

    it('should report the letterbox scene frame on screen', () => {
      const { renderer } = createRenderer({
        width: 640,
        height: 360,
        scaleMode: 'fit',
      });

      renderer.resize({ width: 745, height: 264 });

      const scale = 264 / 360;
      const frame = renderer.getSceneFrame();
      expect(frame.width).toBeCloseTo(640 * scale);
      expect(frame.height).toBeCloseTo(264);
      expect(frame.x).toBeCloseTo((745 - 640 * scale) / 2);
      expect(frame.y).toBeCloseTo(0);
    });
  });

  describe('event routing', () => {
    it('should put a background sprite into the bg layer', async () => {
      const { bus, layer } = createRenderer();

      bus.emit('bg:change', { id: 'bg_room', transition: 'none' });
      await flush();

      expect(layer('bg').children).toHaveLength(1);
      expect(layer('bg').children[0]).toBeInstanceOf(Sprite);
    });

    it('should cut the character sprite out of the spritesheet frame', async () => {
      const { bus, layer } = createRenderer();

      bus.emit('character:show', {
        id: 'hero',
        position: 'left',
        transition: 'none',
      });
      await flush();

      expect(layer('chara').children).toHaveLength(1);
      const sprite = layer('chara').children[0] as Sprite;
      // 关键字位置：顶部偏移 + 显示高度（600 × 1.75 = 1050），下半身出画
      expect(sprite.x).toBe(200);
      expect(sprite.y).toBe(600 * -0.04 + 1050);
      expect(sprite.anchor.y).toBe(1);
      expect(sprite.texture.frame.width).toBe(32);
      expect(sprite.texture.frame.height).toBe(64);
    });

    it('should route move, sprite and hide to the character registry', async () => {
      const { bus, layer, renderer } = createRenderer();
      bus.emit('character:show', {
        id: 'hero',
        position: 'left',
        transition: 'none',
      });
      await flush();
      const sprite = layer('chara').children[0] as Sprite;

      bus.emit('character:move', { id: 'hero', position: 'right' });
      renderer.update(0.3);
      expect(sprite.x).toBe(600);

      bus.emit('character:sprite', { id: 'hero', sprite: 'smile' });
      await flush();
      renderer.update(0.3);
      expect(layer('chara').children).toHaveLength(1);
      expect(renderer.getState().characters[0].spriteId).toBe('smile');

      bus.emit('character:hide', { id: 'hero', transition: 'none' });
      expect(layer('chara').children).toHaveLength(0);
    });

    it('should shake and restore the whole picture root', () => {
      const { bus, renderer } = createRenderer();

      bus.emit('effect:play', { type: 'shake', duration: 500, intensity: 1 });
      renderer.update(0.016);
      expect(Math.abs(renderer.layers.x)).toBeLessThanOrEqual(20);

      renderer.update(1);
      expect(renderer.layers.x).toBe(0);
      expect(renderer.layers.y).toBe(0);
    });

    it('should fade a flash out of the effect layer', () => {
      const { bus, layer, renderer } = createRenderer();

      bus.emit('effect:play', { type: 'flash', duration: 200 });
      expect(layer('effect').children).toHaveLength(1);
      expect(layer('effect').children[0]).toBeInstanceOf(Graphics);

      renderer.update(0.2);
      expect(layer('effect').children).toHaveLength(0);
    });

    it('should start and stop a particle effect', () => {
      const { bus, layer, renderer } = createRenderer();

      bus.emit('effect:play', { type: 'snow', density: 0.1 });
      expect(layer('effect').children).toHaveLength(1);
      expect((layer('effect').children[0] as Container).children).toHaveLength(
        10,
      );

      renderer.update(0.1);
      bus.emit('effect:stop', {});
      expect(layer('effect').children).toHaveLength(0);
    });

    it('should drive the character fade-in through update(dt)', async () => {
      const { bus, layer, renderer } = createRenderer();

      bus.emit('character:show', { id: 'hero', position: 'center' });
      await flush();
      const sprite = layer('chara').children[0] as Sprite;
      expect(sprite.alpha).toBe(0);

      renderer.update(0.15);
      expect(sprite.alpha).toBeCloseTo(0.75);

      renderer.update(0.15);
      expect(sprite.alpha).toBe(1);
    });
  });

  describe('getState / setState', () => {
    it('should snapshot the background and the characters', async () => {
      const { bus, renderer } = createRenderer();
      bus.emit('bg:change', { id: 'bg_room', transition: 'none' });
      bus.emit('character:show', {
        id: 'hero',
        position: 'left',
        transition: 'none',
      });
      await flush();

      expect(renderer.getState()).toEqual({
        bgImage: 'bg_room',
        characters: [
          { id: 'hero', spriteId: 'default', position: 'left', opacity: 1 },
        ],
      });
    });

    it('should restore a snapshot over the current picture', async () => {
      const { bus, layer, renderer } = createRenderer();
      bus.emit('bg:change', { id: 'bg_room', transition: 'none' });
      bus.emit('character:show', {
        id: 'hero',
        position: 'left',
        transition: 'none',
      });
      await flush();
      const snapshot = renderer.getState();

      renderer.setState({ bgImage: null, characters: [] });
      await flush();
      expect(layer('bg').children).toHaveLength(0);
      expect(layer('chara').children).toHaveLength(0);

      renderer.setState(snapshot);
      await flush();
      expect(layer('bg').children).toHaveLength(1);
      expect(layer('chara').children).toHaveLength(1);
      expect(renderer.getState()).toEqual(snapshot);
    });
  });

  describe('failures', () => {
    it('should report an unresolvable sprite without throwing', async () => {
      const { bus, layer, errors } = createRenderer();

      bus.emit('character:show', { id: 'ghost', position: 'left' });
      await flush();

      expect(layer('chara').children).toHaveLength(0);
      expect(errors).toHaveLength(1);
    });
  });

  describe('layered characters', () => {
    const DECL: LayeredImageDecl = {
      id: 'layered',
      line: 1,
      stack: [
        { type: 'always', asset: 'body', line: 2 },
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
      ],
      presets: [],
    };

    function createLayeredRenderer() {
      const layeredImages = new LayeredImageRegistry();
      layeredImages.registerScript('test', new Map([['layered', DECL]]));
      return { ...createRenderer({ layeredImages }), layeredImages };
    }

    it('should route character events to a layered container', async () => {
      const { bus, renderer, layer, errors } = createLayeredRenderer();

      bus.emit('character:show', {
        id: 'layered',
        position: 'center',
        layers: { eyes: 'open' },
      });
      expect(renderer.getCharacterState('layered')).toMatchObject({
        layers: { eyes: 'open' },
      });

      bus.emit('character:sprite', {
        id: 'layered',
        layers: { eyes: 'closed' },
        transition: 'none',
        duration: 0,
      });
      expect(renderer.getCharacterState('layered')).toMatchObject({
        layers: { eyes: 'closed' },
      });

      await flush();
      expect(layer('chara').children[0]).toBeInstanceOf(Container);
      expect(layer('chara').children[0]).not.toBeInstanceOf(Sprite);
      expect(errors).toHaveLength(0);
    });

    it('should report a layered sprite event without layers', async () => {
      const { bus, renderer, errors } = createLayeredRenderer();

      bus.emit('character:show', {
        id: 'layered',
        position: 'center',
        layers: { eyes: 'open' },
      });
      await flush();

      bus.emit('character:sprite', { id: 'layered', sprite: 'ignored' });

      expect(errors).toHaveLength(1);
      expect(renderer.getCharacterState('layered')).toMatchObject({
        layers: { eyes: 'open' },
      });
    });

    it('should handle a sprite event immediately after show', async () => {
      const { bus, renderer, errors } = createLayeredRenderer();

      bus.emit('character:show', {
        id: 'layered',
        position: 'center',
        layers: { eyes: 'open' },
      });
      bus.emit('character:sprite', {
        id: 'layered',
        layers: { eyes: 'closed' },
        transition: 'fade',
        duration: 200,
      });

      expect(renderer.getCharacterState('layered')).toMatchObject({
        layers: { eyes: 'closed' },
      });
      await flush();
      expect(errors).toHaveLength(0);
    });

    it('should keep normal sprite routing unchanged', async () => {
      const { bus, renderer, layer } = createRenderer();

      bus.emit('character:show', { id: 'hero', position: 'left' });
      await flush();

      expect(layer('chara').children[0]).toBeInstanceOf(Sprite);
      expect(renderer.getCharacterState('hero')).toMatchObject({
        spriteId: 'default',
      });
    });
  });

  describe('destroy', () => {
    it('should unbind the events and remove the layer stack', async () => {
      const { bus, stage, renderer } = createRenderer();
      bus.emit('bg:change', { id: 'bg_room', transition: 'none' });
      await flush();

      renderer.destroy();

      expect(stage.children).toHaveLength(0);
      expect(() => renderer.destroy()).not.toThrow();

      bus.emit('bg:change', { id: 'bg_room', transition: 'none' });
      bus.emit('character:show', { id: 'hero', position: 'left' });
      await flush();
      expect(stage.children).toHaveLength(0);
    });
  });
});

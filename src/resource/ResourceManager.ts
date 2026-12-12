import type EventBus from '@/core/EventBus';
import type { AssetManifest } from '@/types/engine';
import type {
  IResourceManager,
  ProgressCallback,
  ProgressInfo,
} from '@/types/resource';
import type { LayeredImageDecl, Script } from '@/types/script';
import type { EngineEvents } from '@/types/events';
import { Assets, type Texture } from 'pixi.js';
import AssetLoader from './AssetLoader';
import Preloader from './Preloader';
import ResourceCache from './ResourceCache';
import Parser from '@/script/Parser';
import { createAudioContext } from '@/utils/APIHelper';

type ResCache = {
  audioBuffer: ResourceCache<AudioBuffer>;
  script: ResourceCache<Script>;
};

class ResourceManager implements IResourceManager {
  private eventBus: EventBus<EngineEvents>;
  loader: AssetLoader;
  cache: ResCache;
  public manifest: AssetManifest;
  private preloader: Preloader;

  constructor(eventBus: EventBus<EngineEvents>, manifest: AssetManifest) {
    this.eventBus = eventBus;
    this.manifest = manifest;
    this.loader = new AssetLoader();
    this.preloader = new Preloader({
      loadImage: (id) => this.loadImage(id),
      loadAudio: (id) => this.loadAudio(id),
      loadScript: (id) => this.loadScript(id),
      unloadResource: (id) => this.unloadResource(id),
    });
    this.cache = {
      audioBuffer: new ResourceCache<AudioBuffer>(),
      script: new ResourceCache<Script>(),
    };
  }
  public loadManifest(manifest: AssetManifest): void {
    this.manifest = manifest;
  }

  public async loadImage(id: string): Promise<Texture> {
    const url = this.manifest.images[id];
    if (!url) {
      throw new Error(`Image with id "${id}" not found in manifest.`);
    }
    return this.loader.loadImage(url);
  }
  public async loadSpritesheet(id: string): Promise<Texture> {
    const config = this.manifest.spritesheets[id];
    if (!config) {
      throw new Error(`Spritesheet with id "${id}" not found in manifest.`);
    }
    return this.loader.loadImage(config.url);
  }
  public async loadAudio(id: string): Promise<AudioBuffer> {
    const url = this.manifest.audio[id];
    if (!url) {
      throw new Error(`Audio with id "${id}" not found in manifest.`);
    }
    const arrayBuffer = await this.loader.loadAudio(url);
    const audioContext = createAudioContext();
    const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
    this.cache.audioBuffer.set(id, audioBuffer);
    return audioBuffer;
  }
  public async loadScript(id: string): Promise<Script> {
    const cached = this.cache.script.get(id);
    if (cached !== null) {
      return cached;
    }
    const url = this.manifest.scripts[id];
    if (!url) {
      throw new Error(`Script with id "${id}" not found in manifest.`);
    }
    const source = await this.loader.loadScript(url);
    const script: Script = new Parser().parseScript(source);
    await this.preloadLayeredImages(script);
    this.cache.script.set(id, script);
    return script;
  }

  /** 声明的全部图层资源，按 stack 顺序去重 */
  private collectLayeredAssets(decl: LayeredImageDecl): string[] {
    const seen = new Set<string>();
    const assets: string[] = [];
    const add = (asset: string): void => {
      if (seen.has(asset)) return;
      seen.add(asset);
      assets.push(asset);
    };
    for (const item of decl.stack) {
      if (item.type === 'always') {
        add(item.asset);
        continue;
      }
      for (const variant of item.variants) add(variant.asset);
    }
    return assets;
  }

  /**
   * 加载脚本后预加载所有分层图层，避免第一次切换时闪一下；
   * 资源 id 不存在在这一步带声明行号报错。尺寸不一致只警告。
   */
  private async preloadLayeredImages(script: Script): Promise<void> {
    const all = new Set<string>();
    for (const decl of script.layeredImages.values()) {
      if (
        this.manifest.images[decl.id] ||
        this.manifest.spritesheets[decl.id]
      ) {
        throw new Error(
          `Layered image "${decl.id}" at line ${decl.line} conflicts with ` +
            'an existing character resource id.',
        );
      }
      for (const asset of this.collectLayeredAssets(decl)) {
        if (!this.manifest.images[asset]) {
          throw new Error(
            `@layeredImage "${decl.id}" at line ${decl.line} references ` +
              `unknown image asset "${asset}".`,
          );
        }
        all.add(asset);
      }
    }

    const textures = new Map<string, Texture>();
    await Promise.all(
      [...all].map(async (asset) => {
        textures.set(asset, await this.loadImage(asset));
      }),
    );

    for (const decl of script.layeredImages.values()) {
      const assets = this.collectLayeredAssets(decl);
      const base = textures.get(assets[0] ?? '');
      if (!base) continue;
      for (const asset of assets.slice(1)) {
        const texture = textures.get(asset);
        if (
          texture &&
          (texture.width !== base.width || texture.height !== base.height)
        ) {
          console.warn(
            `[resource] layered image "${decl.id}" layer "${asset}" is ` +
              `${texture.width}x${texture.height}, expected ` +
              `${base.width}x${base.height}.`,
          );
        }
      }
    }
  }
  public async loadGroup(
    group: string,
    onProgress?: ProgressCallback,
  ): Promise<void> {
    await this.preloader.loadGroup(this.manifest, group, (progress) => {
      this.emitProgress(progress);
      onProgress?.(progress);
    });
    this.eventBus.emit('resource:ready', {});
  }

  public async preloadScene(
    label: string,
    onProgress?: ProgressCallback,
  ): Promise<void> {
    await this.preloader.loadScene(this.manifest, label, (progress) => {
      this.emitProgress(progress);
      onProgress?.(progress);
    });
    this.eventBus.emit('resource:ready', {});
  }
  private emitProgress(progress: ProgressInfo): void {
    this.eventBus.emit('resource:progress', {
      loaded: progress.loaded,
      total: progress.total,
      percent:
        progress.total > 0
          ? Math.round((progress.loaded / progress.total) * 100)
          : 0,
    });
  }
  private unloadResource(id: string): void {
    this.cache.audioBuffer.delete(id);
    this.cache.script.delete(id);
    const url = this.manifest.images[id] ?? this.manifest.spritesheets[id]?.url;
    if (url) {
      Assets.unload(url).catch(() => {});
    }
  }
  public clear(): void {
    this.cache.audioBuffer.clear();
    this.cache.script.clear();
  }
}

export default ResourceManager;

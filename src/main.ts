import Game from '@/core/Game';
import type { GameConfig } from '@/types/engine';
import { gameManifest } from '@/game/manifest.gen';
import { selectDesignResolution } from '@/game/designResolution';
import { mountFullscreenHint } from '@/game/fullscreenHint';
import { getViewportSize, matchesMediaQuery } from '@/utils/APIHelper';

// 触摸-only 小屏场景用 640×360，其余 1280×720；UI 按视口宽度独立缩放
const design = selectDesignResolution(
  getViewportSize(),
  matchesMediaQuery('(hover: none) and (pointer: coarse)'),
);

const config: GameConfig = {
  width: design.width,
  height: design.height,
  scaleMode: 'fit',
  fps: 60,
  // 预加载并自动执行主剧本（public/script/game.vns）
  scripts: ['game'],
  assets: gameManifest,
};

const game = new Game();

game
  .init(config)
  .then(() => {
    // 浏览器自动播放策略：AudioContext 初始为 suspended，首次用户交互后解锁
    document.addEventListener(
      'pointerdown',
      () => {
        void game.audio.resume();
      },
      { once: true },
    );
    game.start();
    // 触摸横屏引导全屏：首次进入全屏后隐藏；走设置广播，菜单开关状态保持一致
    mountFullscreenHint({
      onRequestFullscreen: () => game.settings.onChange({ fullscreen: true }),
    });
    // 开发环境暴露引擎实例，供浏览器控制台调试
    if (import.meta.env.DEV) {
      (window as unknown as Record<string, unknown>).__vnGame = game;
    }
  })
  .catch((error) => {
    console.error('[VNEngine] init failed', error);
  });

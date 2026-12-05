import type { AssetManifest } from '@/types/engine';

/** Demo《山海经的中秋夜》的资源清单。 */
export const demoManifest: AssetManifest = {
  images: {
    kitchen_1: '/assets/images/bg/kitchen_1.webp',
    bg_observatory_night: '/assets/images/bg/bg_observatory_night.png',
    bg_shanhaijing_street_night:
      '/assets/images/bg/bg_shanhaijing_street_night.png',
    cg_hoshino_fireworks_smile:
      '/assets/images/cg/cg_hoshino_fireworks_smile.png',
    xingmi_c1_f1_calm_black: '/assets/images/char/xingmi_c1_f1_calm_black.png',
    xingmi_c1_f1_astonished_black:
      '/assets/images/char/xingmi_c1_f1_astonished_black.png',
    hanfu_calm: '/assets/images/char/hanfu_calm.png',
    hanfu_curious: '/assets/images/char/hanfu_curious.png',
    hanfu_flustered: '/assets/images/char/hanfu_flustered.png',
    hanfu_happy: '/assets/images/char/hanfu_happy.png',
    hanfu_satisfied: '/assets/images/char/hanfu_satisfied.png',
    hanfu_wink: '/assets/images/char/hanfu_wink.png',
  },
  audio: {
    bgm_midautumn_festival: '/assets/audio/bgm/bgm_midautumn_festival.mp3',
    bgm_moonlit_quiet: '/assets/audio/bgm/bgm_moonlit_quiet.mp3',
    amb_festival_crowd: '/assets/audio/ambient/amb_festival_crowd.mp3',
    amb_night_wind_reeds: '/assets/audio/ambient/amb_night_wind_reeds.mp3',
    se_firework_distant: '/assets/audio/se/se_firework_distant.mp3',
    se_firework_launch: '/assets/audio/se/se_firework_launch.mp3',
    se_firework_burst: '/assets/audio/se/se_firework_burst.mp3',
  },
  scripts: { demo: '/scripts/demo.vns' },
  spritesheets: {},
};

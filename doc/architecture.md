# VNEngine 视觉小说引擎架构设计

## 一、设计目标

- **高性能**：基于 PixiJS v8（WebGL/WebGPU）渲染，利用 GPU 批渲染与纹理缓存替代逐帧 Canvas 2D 绘制，稳定 60fps
- **高可扩展**：命令注册制 + 事件总线 + 插件系统，新功能以插件形式接入
- **解耦**：事件总线驱动模块间通信，各系统独立可测试
- **易用**：声明式脚本语法，可视化编辑友好

---

## 二、总体架构

```
┌────────────────────────────────────────────────────────────┐
│                 VNEngine Core (纯 TS，框架无关)             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │                     Game 主控                         │  │
│  │  ┌────────────┐  ┌────────────┐  ┌────────────────┐  │  │
│  │  │  Updater  │  │  EventBus  │  │ PluginManager  │  │  │
│  │  │ (pixi Ticker)│ │ (事件总线) │  │  (插件管理)    │  │  │
│  │  └────────────┘  └────────────┘  └────────────────┘  │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                            │
│ ┌───────────┐  ┌───────────┐  ┌───────────┐  ┌───────────┐ │
│ │ Renderer  │  │  Script   │  │   Audio   │  │ Resource  │ │
│ │ (PixiJS)  │  │  (脚本)   │  │  (音频)   │  │  (资源)   │ │
│ │           │  │           │  │           │  │           │ │
│ │ LayerStack│  │ Parser    │  │ BGM/SE    │  │ Loader    │ │
│ │ (Container│  │ Interpr   │  │ Voice/Amb │  │ Cache     │ │
│ │  zIndex)  │  │ Command   │  │ Fade控制  │  │ Preload   │ │
│ │ Sprite    │  │ VarStore  │  │           │  │           │ │
│ │ Tween     │  │ Flow控制  │  │           │  │           │ │
│ │ Effect    │  │           │  │           │  │           │ │
│ └───────────┘  └───────────┘  └───────────┘  └───────────┘ │
│                                                            │
│  ┌──────────────────────────────────────────────────────┐  │
│  │           Save/Load System (序列化/反序列化)          │  │
│  └──────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────┘
```

### 分层说明

| 层级           | 职责                                                                 | 依赖关系                   |
| -------------- | -------------------------------------------------------------------- | -------------------------- |
| **引擎 Core**  | 游戏循环、渲染、脚本执行、音频、资源、存档                           | 框架无关，可独立运行       |
| **渲染基座**   | PixiJS v8 Application：场景图、批渲染、纹理/资源缓存、Federated 事件 | 由 Core 持有，WebGL/WebGPU |
| **平台适配层** | Canvas DOM 挂载、输入事件绑定、文件系统访问                          | 连接 Core 与浏览器环境     |

---

## 三、核心系统设计

### 3.1 Game（游戏主控）

Game 是引擎的生命周期编排器，负责创建子系统、按依赖顺序初始化、协调启动/暂停/恢复/销毁。子系统间通过 EventBus 通信，Game 不作为通信中介。

```
Game
├── app: Application                 // PixiJS Application（stage/ticker/canvas/screen）
├── updater: Updater                 // 逐帧驱动器（包一层 app.ticker）
├── eventBus: EventBus               // 事件总线
├── renderer: Renderer               // 渲染器（持有 LayerStack，驱动 bg/character/effect）
├── input: InputManager | null       // 输入分发（pixi 指针事件 → input:* 事件）
├── ui: UIManager | null             // UI 门面（对话核心 + 快捷栏 + 三个全屏页 + 确认弹窗）
├── script: ScriptEngine             // 脚本引擎
├── layeredImages: LayeredImageRegistry // @layeredImage 声明注册表（Renderer 与 ScriptEngine 共享）
├── audio: AudioManager              // 音频管理
├── resource: ResourceManager        // 资源管理
├── plugins: PluginManager           // 插件管理
├── variableStore: VariableStore     // 变量与旗标存储
├── settings: SettingsManager        // 设置子系统（全局独立持久化 + game:settings 广播）
├── save: ISaveManager | null        // 存档管理器（注入工厂可返回 null）
│
├── status: GameStatus               // 'uninitialized' | 'ready' | 'running' | 'paused'
├── engine: VNEngine                 // 运行时门面（子系统 / 插件共享）
├── async init(config: GameConfig): Promise<void>  // 初始化引擎（详见下方 init 流程）
├── start(): void                    // 启动游戏循环（app.ticker.start()）
├── pause(): void                    // 暂停
├── resume(): void                   // 恢复
├── destroy(): void                  // 销毁（清理资源、停止 ticker）
├── async loadScript(id: string): Promise<void>    // 运行时动态加载脚本并交给 ScriptEngine 执行
├── async saveSlot(slot: number, thumbnail?: string): Promise<void> // 存档
├── async loadSlot(slot: number): Promise<void>    // 读档
├── saveGame(slot: number, thumbnail?: string): void // 同步门面：转发 saveSlot，异常打日志
└── loadGame(slot: number): void                     // 同步门面：转发 loadSlot，异常打日志
```

**生命周期状态机：**

```
uninitialized ──(init)──→ ready ──(start)──→ running
                              ↑                 │
                              │    ┌────────────┘
                              │    │  (pause)
                              │    ↓
                              │   paused ──(resume)──→ running
                              │    │
                              │    │  (destroy)
                              │    ↓
                              └── uninitialized
```

`init` 多次调用非法，需先 `destroy` 再重新 `init`。`start` 可在 `ready` 或 `paused` 状态下调用。

**init 初始化顺序（async，PixiJS v8）：**

```
1. 创建 EventBus，并订阅 game:settings（全屏生效）
2. 创建 VariableStore
3. 创建 ResourceManager(eventBus, config.assets)
4. 创建 LayeredImageRegistry（Renderer 与 ScriptEngine 共享同一实例）
5. 创建 SettingsManager({ bus: eventBus, storage })  // 从独立键恢复设置，广播 game:settings
   并订阅 fullscreenchange（外部退出全屏时回写 settings.fullscreen 并调度视口重测）
6. new Application() → await app.init({ canvas, width, height, autoDensity: true, resolution })
   若未传 config.canvas，将 app.canvas 挂到 #app
7. 创建 Renderer({ stage: app.stage, eventBus, resource, width, height, scaleMode, layeredImages })
                                              // 构建 sceneRoot（ScaleManager 目标）→ viewport(mask) → LayerStack，
                                              // 以及屏幕空间 uiLayer；订阅 bg/character/effect 事件
7a. 若 responsive 为真（config.responsive ?? config.canvas === undefined）：测量 canvas 宿主尺寸，
    调用 app.renderer.resize(cssW, cssH, dpr) + renderer.resize({ width, height })
    应用画布尺寸与场景缩放，随后注册视口监听（resize/orientation/ResizeObserver/DPR/fullscreenchange）
8. 创建 InputManager(eventBus, { width, height, toLogical, isTypewriterBusy })
                                              // width/height 为逻辑分辨率 config.width/height；
                                              // toLogical 委托 renderer.toLogical；isTypewriterBusy 惰性读取 ui.isBusy()
9. 创建 AudioManager(eventBus, maxSeTracks, resource) // 默认工厂 maxSeTracks = DEFAULT_MAX_SE_TRACKS(8)
10. 创建 SaveManager({ storage })              // 默认工厂始终返回实例；注入工厂可返回 null
11. 创建 UIManager(eventBus, { width, height, autoTick: false, theme, resolveVar, settingsMenu, saveLoadMenu, captureThumbnail })
   → renderer.getUILayer().addChild(ui.root) // UI 根挂到屏幕空间 uiLayer
   → input.setUIRoot(ui.root)                 // 命中层作为 ui.root 的首个子节点（最底层）
   → 若 responsive 且已测得视口：syncUILayout(lastViewport)
     // renderer.getSceneFrame() 给画面矩形；ui.resize(viewport, frame) 返回虚拟尺寸，
     // 再 input.setSize(虚拟宽, 虚拟高)
12. 创建 ScriptEngine(engine, variableStore, layeredImages)
13. 创建 PluginManager(engine) → loadAll(config.plugins ?? [])
14. 创建 Updater({ app, eventBus, updatables: [renderer, script, audio, plugins, ui?], fps })，内部 app.ticker.add(...)
15. 预加载 config.scripts：逐个 resourceManager.loadScript(id)；仅首个脚本送入 scriptEngine.load(id, script)
16. settings.emitAll()                        // 各子系统已就绪，推送初始设置使其应用当前值
17. 状态置为 ready，发射 game:init 事件
```

依赖规则：EventBus 最先创建；VariableStore 在 ScriptEngine 之前创建；LayeredImageRegistry 在 Renderer 与 ScriptEngine 之前创建并共享；SettingsManager 先于消费它的音频/UI 创建（后者的 `settingsMenu` 直接以它为 controller）；`Application.init` 异步完成、`app.*` 就绪后才能构建 LayerStack 与 InputManager；InputManager 依赖 `renderer.toLogical`，AudioManager 依赖 ResourceManager 的音频缓存/加载，UIManager 依赖 renderer 的屏幕空间 `uiLayer`，故它们在 Renderer 之后创建；Updater 在插件安装后创建，接收 `Updatable[]`（UI 以 `autoTick: false` 交由 Updater 驱动，避免双重循环）。

视口监听在 Renderer 之后、Input/UI 之前建立：此时 `app.canvas`、`ScaleManager` 已就绪，场景缩放先于首帧应用；UI 创建晚于首次测量，因此在挂载后用同一尺寸补一次 `ui.resize` / `input.setSize`（`lastViewport` 去重不会自动触发），首帧即可拿到正确的屏幕空间布局。

**destroy 顺序：** 先解除视口/全屏监听并退订 `game:settings`，随后发射 `game:destroy`，再按 `updater → ui → input → renderer → audio → resource.clear() → layeredImages.clear() → app` 清理，最后把 `input/ui/save` 置空并回到 `uninitialized`。UI 与输入先在渲染器之前销毁，因为 `Renderer.destroy()` 会以 `{ children: true }` 连带销毁 `sceneRoot` 与 `uiLayer` 两个根。若 `init` 中途失败（状态仍为 `uninitialized`），`destroy` 只释放已创建的 app/canvas 与监听，不触碰未初始化的子系统（重复调用也不会重复销毁 app）。

**GameConfig 结构：**

```ts
interface GameConfig {
  canvas?: HTMLCanvasElement; // 可选；缺省时由 PixiJS 自行创建并挂载到 #app
  width: number; // 逻辑/设计分辨率宽度 (如 1280)，运行期不随视口变化
  height: number; // 逻辑/设计分辨率高度 (如 720)，运行期不随视口变化
  scaleMode: 'fit' | 'stretch' | 'fixed';
  //   fit   — 保持宽高比缩放至容器内（letterbox）
  //   stretch — 拉伸填充整个容器（可能变形）
  //   fixed — 不缩放，居中显示（原始分辨率）
  fps: number; // 目标帧率（必填；Updater 缺省 60），映射到 ticker.maxFPS 与 render:frame 节流
  scripts: string[]; // 启动时预加载的脚本列表；首个脚本会送入解释器开始执行
  assets: AssetManifest; // 资源清单
  plugins?: Plugin[]; // 插件列表，缺省为空
  theme?: DeepPartial<UITheme>; // 可选 UI 主题覆盖；未传时使用内置暖调暗色主题
  responsive?: boolean; // 缺省：自建 canvas 为 true；传入 canvas 为 false（保持旧固定尺寸）
}
```

画布本身（CSS 尺寸与 backing store）等于 canvas 宿主尺寸，`width/height` 只决定场景逻辑坐标系与 `ScaleManager` 的缩放比；UI 已与设计分辨率解耦，按视口宽度独立缩放（§4.8 / §8.1）。演示入口 `src/main.ts` 在启动时一次性选择场景设计分辨率：触摸-only 且视口短边 ≤ 720 CSS px 用 640×360，其余用 1280×720（策略见 `src/game/designResolution.ts`），运行期不再改变。横屏保持 `fit`；触摸横屏时会显示“全屏体验更佳”提示条，`src/game/fullscreenHint.ts` 通过 `game:settings` 的 `fullscreen` 键进入全屏（菜单开关状态保持一致），进入全屏或用户关闭提示后隐藏，不支持 Element Fullscreen 的浏览器直接不显示。`responsive` 缺省由 canvas 决定：引擎自建 canvas 时开启；传入 canvas 的 embedder 默认关闭以保持旧行为，可显式设为 true。Game 订阅 `fullscreenchange`：用户通过 Esc/手势退出全屏时把 `settings.fullscreen` 回写为 false，菜单开关不会与实际状态不符；同时调度一次视口重测。

### 3.2 Updater（游戏循环）

引擎不再自绘 RAF 循环，而是由 PixiJS 的 `Ticker` 统一驱动帧时序。`Updater` 是对 `app.ticker` 的薄封装：注册一批 `Updatable`，每帧按顺序调用其 `update(dt)`，并额外做 dt 上限钳制与 `render:frame` 事件发射。

```ts
interface Updatable {
  update(dt: number): void;
}
```

```
Updater
├── ticker: TickerLike               // 持有 pixi Ticker 引用（构造参数 app: { ticker }）
├── eventBus: EventBus               // 发射 render:frame
├── updatables: Updatable[]          // 构造注入的子系统列表
├── fps: number                      // 目标帧率，缺省 60
├── elapsedTime: number              // 累计运行时间（秒）
│
├── start(): void                    // ticker.maxFPS = fps + app.ticker.start()
├── stop(): void                     // app.ticker.stop()（保留回调）
├── pause(): void                    // 同 stop（用户暂停）
├── resume(): void                   // 重新启动 ticker（不重设 maxFPS）
└── destroy(): void                  // stop + ticker.remove(回调)
│
ticker 回调:
  tick(ticker: Ticker)
    1. 未处于 running 时直接返回
    2. dt = ticker.deltaMS / 1000，钳制上限 0.1（100ms），防止标签页切回后跳帧
    3. for (const u of updatables) u.update(dt)
    4. elapsedTime += dt
    5. 累加器达到 1/fps 时发射 render:frame { dt }（fps <= 0 不限制）
```

**帧率控制：** `start()` 把 `ticker.maxFPS` 设为 `fps`；同时 `Updater` 用累加器把 `render:frame` 限制在约每秒 `fps` 次（帧率骤降跨过多个间隔时归零，避免后续追帧）。逻辑更新仍按 ticker 每帧的真实 dt 进行，默认 `60`。

**与 Game 的协作：** `start/stop` 用于引擎初始化/销毁，`pause/resume` 用于用户暂停/恢复。Game 的 `start/pause/resume/destroy` 直接委托给 Updater 对应方法；`destroy()` 额外移除 ticker 回调。

UI 显示对象挂在 Renderer 的最顶层图层（§4.2 的 ui 层）；UI 自身的逐帧更新由 UI 子系统（§8）实现，Updater 层面只负责逐帧调用与 `render:frame` 事件。

### 3.3 EventBus（事件总线）

泛型发布/订阅，类型安全。

```ts
type Handler<T = unknown> = (payload: T) => void;

class EventBus<T extends Record<string, unknown>> {
  private listeners: Map<string, Set<Handler<any>>>;

  on<K extends keyof T>(event: K, handler: Handler<T[K]>): void;
  off<K extends keyof T>(event: K, handler: Handler<T[K]>): void;
  once<K extends keyof T>(event: K, handler: Handler<T[K]>): void;
  emit<K extends keyof T>(event: K, payload: T[K]): void;
  removeAllListeners(event: string): void;
}
```

Game 创建时传入 `EngineEvents` 类型参数，所有事件订阅和发布均获得类型检查。

**核心事件定义：**

| 事件名                   | 触发时机       | 载荷                                                                                               |
| ------------------------ | -------------- | -------------------------------------------------------------------------------------------------- |
| `game:init`              | 引擎初始化完成 | `{}`                                                                                               |
| `game:start`             | 游戏循环启动   | `{}`                                                                                               |
| `game:pause`             | 引擎暂停       | `{}`                                                                                               |
| `game:resume`            | 引擎恢复       | `{}`                                                                                               |
| `game:destroy`           | 引擎销毁前     | `{}`                                                                                               |
| `game:save`              | 存档完成       | `{ slot: number }`                                                                                 |
| `game:load`              | 读档完成       | `{ slot: number }`                                                                                 |
| `game:settings`          | 设置变更       | `{ key: keyof Settings; value: unknown }`（逐键派发；`SettingsManager` 变更时发射）                |
| `script:command`         | 执行每条命令前 | `{ cmd: string; args: Record<string, unknown> }`                                                   |
| `script:say`             | 显示对话       | `{ speaker: string; text: string; mode: 'adv' \| 'nvl'; voice?; speed? }`                          |
| `script:choice`          | 显示选项时     | `{ choices: Choice[]; mode?: 'adv' \| 'nvl' }`                                                     |
| `script:choice:selected` | 用户选中选项后 | `{ label: string }`（被选中选项跳转的目标标签）                                                    |
| `script:wait:done`       | 等待时长已到   | `{}`                                                                                               |
| `script:clear`           | 清除对话框     | `{}`                                                                                               |
| `script:end`             | 脚本执行完毕   | `{}`                                                                                               |
| `script:error`           | 脚本执行出错   | `{ message: string; script: string; line?: number; command?: string }`                             |
| `render:frame`           | 每帧渲染后     | `{ dt: number }`                                                                                   |
| `character:show`         | 角色立绘显示   | `{ id: string; position: Position; sprite?; layers?; transition?; duration? }`                     |
| `character:hide`         | 角色立绘隐藏   | `{ id: string; transition?; duration? }`                                                           |
| `character:move`         | 角色移动       | `{ id: string; position: Position; duration?; easing? }`                                           |
| `character:sprite`       | 角色立绘切换   | `{ id: string; sprite?; layers?; transition?; duration? }`                                         |
| `bg:change`              | 背景切换       | `{ id: string; transition?; duration? }`                                                           |
| `audio:play`             | 音频播放       | `{ id: string; type: 'bgm' \| 'se' \| 'voice' \| 'ambient'; loop?; loopCount?; fadeIn?; volume? }` |
| `audio:stop`             | 音频停止       | `{ id?: string; type: 'bgm' \| 'se' \| 'voice' \| 'ambient'; fadeOut? }`                           |
| `effect:play`            | 画面特效开始   | `{ type: 'shake' \| 'flash' \| 'snow' \| 'rain'; duration?; intensity?; color?; density? }`        |
| `effect:stop`            | 画面特效结束   | `{}`                                                                                               |
| `input:click`            | 画布点击       | `{ x: number; y: number }`（逻辑坐标，由 `toLocal(e.global)` 换算）                                |
| `input:skip`             | 打字中点击     | `{}`（打字机进行中，点击用于跳过/补全当前文本，而非推进脚本）                                      |
| `input:hover`            | 画布悬停       | `{ x: number; y: number }`                                                                         |
| `ui:open`                | 打开 UI 面板   | `{ panel: 'settings' \| 'history' \| 'save' \| 'load' }`                                           |
| `ui:close`               | 关闭 UI 面板   | `{ panel?: 'settings' \| 'history' \| 'save' \| 'load' }`（省略表示关闭全部）                      |
| `resource:progress`      | 资源加载进度   | `{ loaded: number; total: number; percent: number }`                                               |
| `resource:ready`         | 资源加载完成   | `{}`                                                                                               |

`script:command` 由 Interpreter 在每条命令（含流程命令）执行前真实发射；其 `args` 与命令对象共享引用，
监听器不得修改。命令处理器抛错时，Interpreter 不再把异常抛向帧循环，而是发射 `script:error` 并以
`script:end` 收尾（详见 §5.5 错误模型）。

---

## 四、渲染系统

### 4.1 整体设计

渲染基于 **PixiJS v8**。Renderer 实现 `Updatable` 接口（见 §3.2），由 Updater（`app.ticker`）统一驱动。渲染对象树由 pixi 场景图承担：Renderer 只负责组织图层、订阅引擎事件，并把领域概念（背景/角色/特效）映射为 pixi 显示对象。

```
Renderer（依赖经构造函数注入）
├── sceneRoot: Container             // ScaleManager 的缩放/居中目标，只包含随画面缩放的内容
├── viewport: Container              // 固定逻辑尺寸的视口容器；挂矩形遮罩裁剪场景
├── layers: LayerStack               // 场景根 + 图层 Container（zIndex 排序），是 viewport 的子节点
├── uiLayer: Container               // 屏幕空间 UI 根，不受场景缩放与遮罩影响
├── scale: ScaleManager              // 缩放适配（作用于 sceneRoot）
├── characters: CharacterRegistry    // 普通立绘 Sprite / 分层角色 Container 生命周期
├── backgrounds: BackgroundManager   // 背景切换（淡入淡出）
├── effects: EffectManager           // shake/flash/snow/rain
├── tweens: TweenEngine              // 补间（由 update(dt) 驱动）
│
├── constructor({ stage, eventBus, resource, width, height, scaleMode, layeredImages?, onError? })
│                                    // 构建 sceneRoot → viewport（含逻辑尺寸遮罩）→ LayerStack，
│                                    // 以及挂在 stage 上的 uiLayer；订阅 bg/character/effect 事件
├── update(dt): void                 // 驱动 tween → 特效
├── getState(): RendererState        // 供存档
├── setState(state): void            // 供读档
├── resize(containerSize): void       // 画布尺寸变化时转发给 ScaleManager（由 Game 调用）
├── getUILayer(): Container          // 屏幕空间 UI 层（恒存在）
├── getSceneRoot(): Container        // 场景 LayerStack（不含 UI）
├── getCaptureTarget(): Container    // app.stage，整屏抓帧（含场景与 UI）
├── getSceneFrame(): SceneFrame      // 场景画面在屏幕上的矩形（缩放/居中后）
├── toLogical(point): {x, y}         // 屏幕坐标 → 场景逻辑坐标（复用 ScaleManager）
└── destroy(): void                  // 退订事件、销毁 sceneRoot 与 uiLayer
```

场景树形如 `app.stage → [sceneRoot → viewport(mask) → layers(bg/chara/effect), uiLayer → ui.root]`。遮罩是 viewport 上的固定逻辑尺寸矩形：画布铺满视口后，立绘腿部与背景 cover 的溢出会被裁在逻辑画面边界内，不会露到 letterbox 黑边；遮罩与 `layers` 是兄弟节点，shake 只移动 `layers`，裁剪窗口保持不动。遮罩同时参与命中测试（Pixi v8 `EventBoundary.hitPruneFn` 会检查 mask 的 `containsPoint`），letterbox 区域不会命中任何场景对象。UI 在 `uiLayer`（屏幕空间、不裁剪、不随场景缩放），宽度对齐场景画面；letterbox 黑边不参与 UI 命中，也不响应点击。`getSceneRoot()` 仍返回 `layers` 供场景整体操作；存档缩略图改用 `getCaptureTarget()` 截整屏，保留对话框与快捷栏。

依赖注入而非内部 new：`stage` 由 Game 从 pixi `Application` 传入，`resource` 传入资源门面（只要求 `manifest`/`loadImage`/`loadSpritesheet` 三个成员，见 §6.1），因此渲染层可在 node 环境用假资源单测。

逻辑尺寸与画布尺寸：构造参数 `width/height` 是场景逻辑/设计分辨率，供 `ScaleManager`、背景 cover、立绘比例和特效边界使用；canvas 的 CSS 尺寸与 backing store 则是实际视口尺寸，由 Game 在视口变化时通过 `app.renderer.resize(cssW, cssH, dpr)` 更新。Game 是 `app.renderer.resize` 与 `IRenderer.resize` 的生产调用方：前者改画布，后者重算 `sceneRoot` 的缩放/居中。场景逻辑尺寸保持不变；UI 不在该缩放链里，由 UIManager 按视口独立重排（见 §4.8 / §8.1）。

### 4.2 图层架构（LayerStack）

图层按 `zIndex` 排序，对应 pixi `Container`（`sortableChildren = true`）。常用约定如下（供工厂方法使用）：

```
zIndex 约定 (从底到顶):
┌────────────────────┐
│  BG       (0)      │  背景层
├────────────────────┤
│  CG      (100)     │  CG层（全屏插画，遮挡背景）
├────────────────────┤
│  Middle  (200)     │  中间景层（远景人物/物体）
├────────────────────┤
│  Chara   (300)     │  角色层（所有角色共享；前后遮挡通过同一层内 Sprite 排序）
├────────────────────┤
│  Fore    (400)     │  前景层（近景遮挡物）
├────────────────────┤
│  Effect  (500)     │  特效层（粒子、全屏转场）
└────────────────────┘
```

UI（对话框、选项、菜单）不在场景图层内：它挂在 `stage → uiLayer` 的屏幕空间根上，在场景之后渲染（见 §4.1）。

这些值只是约定，可通过 `addLayer()` 传入任意 `zIndex`。`reorderLayer(id, newZIndex)` 修改后 pixi 自动按 `zIndex` 重排。

```ts
import { Container } from 'pixi.js';

class LayerStack extends Container {
  readonly layers: Map<string, Container>;

  constructor() {
    super({ sortableChildren: true }); // 子节点按 zIndex 排序
  }
  addLayer(id: string, zIndex: number): Container; // 同 id 重复调用只更新 zIndex
  getLayer(id: string): Container | null;
  removeLayer(id: string): void;
  reorderLayer(id: string, newZIndex: number): void;
}
```

Renderer 在构造时预建 3 个场景图层：`bg`(0)、`chara`(300)、`effect`(500)；`cg`/`middle`/`fore` 由后续功能按需 `addLayer()` 创建。UI 不再使用场景内的图层，而是挂在屏幕空间的 `uiLayer`（§4.1），因此不受场景缩放与遮罩影响。

**注意（pixi v8 叶子节点规则）：** `Sprite`/`Text`/`Graphics` 是叶子节点，不能作为子节点容器；图层与分组一律用 `Container`。

### 4.3 精灵（Sprite）

直接用 pixi `Sprite`，不另设平行抽象。纹理来自 pixi `Texture`（见 §4.4/§6）。`moveTo`/`fadeTo` 等动画由引擎 tween 工具实现（见 §4.6）。

```ts
import { Sprite } from 'pixi.js';

const sprite = new Sprite(texture); // texture: Texture
sprite.x / sprite.y; // 位置
sprite.scale.set(sx, sy); // 缩放
sprite.rotation; // 旋转（弧度）
sprite.alpha; // 不透明度 0-1
sprite.anchor.set(0.5, 0.5); // 锚点 0-1
sprite.width / sprite.height; // 显示尺寸
sprite.eventMode = 'static'; // 需要接收交互事件时
```

**尺寸公式：** 最终显示宽高由 pixi 按 `width/height/scale` 计算。图集子纹理用 `new Texture({ source, frame })` 裁出源区域。

**精灵动画：** `moveTo(x, y, duration, easing)`、`fadeTo(alpha, duration)` 由引擎 tween 驱动（见 §4.6），作用于 `sprite.x`/`sprite.y`/`sprite.alpha` 等属性。

**立绘约定（CharacterRegistry）：**

- 锚点固定 `anchor.set(0.5, 1)`（脚底中心），位置参数给出的是立绘落点。
- 立绘按高度统一缩放：`spriteFitScale = 逻辑高 × CHARACTER_SCALE_RATIO(1.75) / 纹理高`。顶部按 `CHARACTER_TOP_MARGIN_RATIO(-0.04)` 偏移，关键字位置的实际落点因此落到画面下方（腿部探出屏幕外，常规 VN 只露出上半身）。
- 位置关键字 → `x = 逻辑宽 × 占比`，`y = 逻辑高 × (-0.04) + 纹理高 × 缩放比`；占比表 `POSITION_RATIOS`（`renderer/CharacterRegistry.ts`）：

  | 关键字 | `farLeft` | `left` | `center` | `right` | `farRight` | `offLeft` | `offRight` |
  | ------ | --------- | ------ | -------- | ------- | ---------- | --------- | ---------- |
  | 占比   | 0.1       | 0.25   | 0.5      | 0.75    | 0.9        | -0.25     | 1.25       |

  `offLeft`/`offRight` 落在屏幕外（站在画外，如探身/移出）；DSL 的位置名不校验，未识别的关键字按 `center` 处理（避免 `NaN` 破坏场景图）。

- `{ x, y }` → 直接作为脚底落点使用（可精确摆位，不套用关键字位置的高度计算）。
- 纹理来源按 §6.4 的解析链（图集帧 → 散图），未指定 `sprite` 时取 `'default'`。
- 同一角色重复 `character:show` 只更新立绘/位置，不重建 Sprite；`character:hide` 的 `id` 为 `'all'` 时全部退场。
- 记账与视图分离：`character:show` 先登记目标（位置/立绘名）再异步加载纹理，视图（pixi `Sprite`）在纹理就绪后建立。加载途中到达的 `move`/`character:sprite`/重复 `show` 改的是记账值，建立视图时按最新值摆位——`ScriptEngine` 每帧只走一条命令，`@show` 后紧跟的 `@move` 可能早于纹理到达，丢弃它会让脚本状态与画面不一致。加载失败（资源缺失）时清掉记账并报错，不留「渲染不出来的角色」。
- 记账语义：`position` 记最近一次请求的位置（补间中途按目标记账）；`spriteId` 记「画面上那张（或视图即将建立的）立绘」——交叉淡入期间仍是旧名，补间结束、纹理真正换掉时才记账；换立绘的素材加载失败则保持旧名并报错（存档不会因此丢角色）。
- 分层角色（`@layeredImage`）：每个角色一个 `sortableChildren` Container，`always` 图层与每个组各占一个 slot，`zIndex` 取声明中的 stack 序号。`character:show` / `character:sprite` 携带完整的 `layers`；entry 同步登记目标状态后再异步加载贴图，因此 `@show` 后紧跟的 `@sprite` 能读到目标层。切组只处理发生变化的组，非 `none` 转场按交叉淡入处理；贴图加载失败时该组记账值回滚到旧变体，避免状态/存档领先于画面。entry 创建时捕获声明，后续切换与退场不再查全局注册表，读档重置注册表不会影响屏幕上旧角色的收尾。

**背景约定（BackgroundManager）：** 新背景按逻辑画面等比 **cover** 铺满（`scale = max(逻辑宽 / 纹理宽, 逻辑高 / 纹理高)`，居中裁切溢出的部分），以 `Sprite` 叠在旧背景之上入场（alpha 0→1），旧背景同时淡出并在补间结束后销毁；`transition: 'none'` 或 `duration <= 0` 时直切。`slide` 从右、`slideL` 从左整屏滑入（见 §4.6）。每次 `bg:change` 都作废在途的背景加载（后到的命令为准）：重复指定当前背景是 no-op，但仍会拦下慢吞吞的旧请求；读档 `setState` 直接铺上背景，不走转场。

### 4.4 纹理管理（pixi Assets）

不再自维护 TextureManager。pixi `Assets` 负责纹理的加载与缓存，ResourceManager（见 §6）是加载门面。

```
pixi Assets
├── Assets.load(url)                 // 加载并缓存，返回 Texture；重复调用命中缓存
├── Assets.cache                     // 缓存表（Texture.from() 只读缓存，不发请求）
├── new Texture({ source, frame })   // 从大图裁出图集子纹理
└── Assets.unload(url)               // 预加载器卸载场景资源时按 URL 移除缓存
```

`AssetLoader.loadImage` 直接调用 `Assets.load(url)`；引擎的资源清单 `AssetManifest` 是自有的 id → URL 映射，不注册为 pixi manifest。

**性能策略（pixi 内置，无需手写）：**

- **批渲染**：相同纹理的精灵合并为一次 GPU draw call
- **纹理缓存**：`Assets.load` 按 key 缓存，重复加载不重复解码/上传
- **纹理图集**：`new Texture({ source, frame })` 从一张大图裁出多个子纹理，减少上传与切换
- 无需手写脏矩形 / 离屏缓存 / ImageBitmap 手动解码——pixi 的 GPU 渲染与纹理缓存已覆盖这些优化

### 4.5 渲染管线

pixi 的渲染由 `Application` 内部自动完成（`app.ticker` 驱动的 `app.renderer.render({ container: app.stage })`），引擎**无需手写逐帧 draw 逻辑**。

```
每帧（由 app.ticker 驱动）:
  1. 逻辑更新：Updater 逐个调用 update(dt)
     → Renderer.update(dt)：驱动 tween（转场/移动）与画面特效
  2. pixi 渲染器自动重绘 app.stage 全部内容
     → 批渲染 + 纹理缓存优化（无需脏矩形）
  3. 发射 render:frame 事件
```

### 4.6 转场/过渡系统（tween）

过渡不再用 `Transition.apply(ctx, sprite)` 手绘，而是由引擎 **tween 工具**驱动 pixi 显示对象的属性（`alpha`/`x`/`y`/`scale`）。tween 由 `Renderer.update(dt)` 逐帧推进（dt 单位为秒，与 Updater/音频一致），纯数学、可在 node 单测。

```ts
type EasingFn = (t: number) => number; // t ∈ [0, 1]

class TweenEngine {
  add<T extends object>(
    target: T,
    prop: keyof T & string, // 属性当前值必须是有限数字，否则抛 TypeError
    to: number,
    options: {
      duration: number; // 毫秒（与事件载荷/DSL 的时长单位一致）
      easing?: EasingFn; // 缺省 linear
      onComplete?: () => void;
    },
  ): { cancel(): void };
  update(dt: number): void; // 秒；duration <= 0 时立即赋值并回调
  cancelTarget(target: object, prop?: string): void; // 取消对象上的补间；给定 prop 时只取消该属性
  cancelAll(): void;
}
```

缓动函数集在 `utils/easing.ts`：`linear` / `easeIn` / `easeOut` / `easeInOut` / `ease`，`getEasing(name?)` 缺省 `easeOut`、未知名称回退 `linear`（DSL 的 `easing` 参数即取这些名字）。

**示例：** 角色入场 = `tweens.add(sprite, 'alpha', 1, { duration: 500, easing: easeOut })`；退场 = 反向。背景淡入 = 新 `Sprite` 覆盖旧 `Sprite`，再 tween 旧 `alpha → 0` 后移除。

**注意：** `scale` 是 `ObservablePoint`，缩放类补间作用在 `sprite.scale` 的 `x`/`y` 上（`tweens.add(sprite.scale, 'x', 1, ...)`），取消时需一并 `cancelTarget(sprite.scale)`。

**新指令先取消同类补间：** 显示对象被重新下发动画时，旧补间仍在逐帧写属性，会与新的打架（例如立绘重新 `@move` 后旧补间继续把它拖回旧目标；退场淡出的同时仍在漂移）。约定：重新移动前 `cancelTarget(view, 'x')`/`cancelTarget(view, 'y')`；开始退场前取消该视图（含 `view.scale`）上全部在飞补间，再由退场补间接管。

**内置转场效果（映射为对 pixi 属性的 tween 组合，实现见 `renderer/transitions.ts`）：**

| 类型       | 说明                            | 角色                                          | 背景                |
| ---------- | ------------------------------- | --------------------------------------------- | ------------------- |
| `fade`     | 淡入淡出（`alpha`），缺省转场   | alpha 0→1 / 退场 1→0                          | 新图淡入 + 旧图淡出 |
| `slide`    | 滑动（`x`/`y`）                 | left 系从左侧、right 系从右侧、其余从下方升起 | 从右侧滑入          |
| `slideL`   | 滑动，显式指定方向              | 从左侧滑入 / 向左侧滑出                       | 从左侧整屏滑入      |
| `slideR`   | 滑动，显式指定方向              | 从右侧滑入 / 向右侧滑出                       | 从右侧整屏滑入      |
| `zoom`     | 缩放切换（`scale`）             | 0.85→1 并淡入                                 | 1.1→1 并淡入        |
| `wipe`     | 擦除转场，后续迭代（滤镜/遮罩） | —                                             | —                   |
| `pixelate` | 像素化溶解，后续迭代（滤镜）    | —                                             | —                   |
| `custom`   | 自定义回调                      | —                                             | —                   |

转场名由 `parseTransition(name)`（`renderer/transitions.ts`）解析为 `{ kind, direction? }`：缺省（未指定/空串）按 `fade`；`slideL`/`slideR` 是带方向的 `slide`，显式方向优先于「按目标位置推断」的默认方向（角色的左右偏移量 `SLIDE_IN_OFFSET = 200` 逻辑像素；背景按整屏宽）。`wipe`/`pixelate` 等未实现的名字按直切（立即到位）处理，不报错。未指定 `duration` 时取默认 300ms（`DEFAULT_TRANSITION_DURATION`）。

### 4.7 文字渲染

文字渲染是 VN 中最频繁的操作之一。采用帧驱动状态机，渲染走 pixi `Text`。

**方案（已确认）：** pixi `Text`（canvas 同步渲染）+ 引擎侧把 DSL 富文本标签解析成带样式分段；打字机仅在字符边界更新可见字数。

```
DialogueBox（pixi Container）
├── speakerText / indicator / bodyTexts: Text[]      // 说话人、继续指示、按布局项复用的正文 Text
├── parsed: ParsedText | null                        // parseRichText 的分段与打字机提示
├── typewriter: TypewriterState | null               // 纯状态机：revealed/isComplete/isPaused
├── blockHeight: number                              // 按完整文本预计算，逐字显示时保持高度稳定
│
├── show(speaker: string, text: string, speed?: number): void
├── update(dtMs: number): void   // 推进 typewriter；UIManager 传入 dt * 1000
├── complete(): void             // 跳过动画显示全文（也响应 input:skip）
├── clear(): void
├── isBusy(): boolean            // 打字机进行中（输入层据此分流 input:skip）
├── resize(width, height): void
├── currentText: string          // 正文当前可见文本（存档标签用）
└── textBottomOffset() / contentHeight() / preferredHeight() // 供 UIManager 避让布局
```

**富文本解析（pure，可单测）：** `[color=#rrggbb]` `[b]` `[i]` `[size=N]` `[speed=N]` `[pause=N]` 与 `{$var}` 插值 → `{ segments, hints, plain }`（`ui/richtext.ts`）；`[speed]`/`[pause]` 作为一次性提示交给打字机，不参与样式分段；`textLayout.ts` 按宽度分行并把可见文本切成布局项。`[ruby]`/`[shake]` 不是特殊标签，会原样显示。非法的颜色/字号/速度/停顿值会抛错（运行时经 `script:error` 报告）。未指定 `speed` 时默认打字速度 40 字/秒；`game:settings` 的 `textSpeed` 改默认速度，`fontSize` 仅在构造时未显式指定字号时生效。

**文字性能注意：** pixi 官方建议**不要逐帧修改 `Text.text`**（每次都会重绘到 canvas 并上传 GPU）。打字机只在字符边界（计数变化）时更新 `.text`；高频动态文本（如计时器）考虑 `BitmapText`。

### 4.8 缩放适配（ScaleManager）

`GameConfig.scaleMode`（§3.1）决定逻辑分辨率到画布的映射，由 `ScaleManager` 统一换算，供渲染与输入共用同一坐标基准。

| 模式      | 行为                                |
| --------- | ----------------------------------- |
| `fit`     | 保持宽高比缩放至容器内（letterbox） |
| `stretch` | 拉伸填充整个容器（可能变形）        |
| `fixed`   | 不缩放，居中显示（原始分辨率）      |

```
ScaleManager（构造注入 target: Container，即 sceneRoot）
├── mode: 'fit' | 'stretch' | 'fixed'
├── logical: { width, height }           // GameConfig 指定的场景逻辑分辨率
├── update(containerSize): void          // 容器尺寸变化时重算 target.scale / 偏移
└── toLogical(global: Point): Point      // 屏幕坐标 → 场景逻辑坐标（供输入层）
```

实现要点：`sceneRoot.scale` 统一缩放 + 居中偏移（letterbox），`app.stage` 保持单位变换；`app.screen` 取实际容器（canvas CSS）尺寸；输入层用 `sceneRoot.toLocal(e.global)` 得到场景逻辑坐标，逻辑与渲染共享同一换算。构造时会先按逻辑分辨率做一次 `update`。Game 在视口变化（window resize / orientationchange / load / pageshow / ResizeObserver / visualViewport / DPR / fullscreenchange）时先调用 `app.renderer.resize(cssW, cssH, dpr)`——PixiJS v8 中一次调用同时更新 backing store、canvas 内联尺寸与 `app.screen`——再调用 `renderer.resize({ width, height })` 触发场景缩放；随后 `ui.resize(viewport, sceneFrame)` 重排屏幕空间 UI（宽度对齐画面），并把返回的虚拟尺寸交给 `input.setSize`。尺寸与 DPR 均未变化时跳过。多个事件经 `requestAnimationFrame` 合并，每帧最多应用一次；`fullscreenchange` 也调度一次重测。测量顺序为 canvas 宿主 → `documentElement` → `visualViewport` → 窗口，宿主依赖 `100dvh`，全屏切换瞬间为 0 时有兜底；尺寸取整。`load`/`pageshow` 用于移动端：布局和动态视口可能在 init 之后才稳定，且不一定伴随 resize。场景逻辑分辨率运行期不变，因此场景只改变 `sceneRoot` 变换；场景另由 viewport 上的逻辑尺寸遮罩裁剪（见 §4.1），保证溢出内容不进入 letterbox 黑边。`responsive` 缺省由 canvas 决定：未传 canvas（引擎自建）时开启，传入 canvas 时关闭；为 `false` 时不建立任何监听，保持固定画布行为，UI 也不做屏幕空间重排。

**UI 屏幕空间缩放（与场景解耦）：** UIManager 自管一套变换，规则见 `src/ui/uiLayout.ts`：

```
uiScale           = clamp(viewportWidth / 1280, 0.8, 2)
virtualW          = (frame.width > 0 ? frame.width : viewportWidth) / uiScale
virtualH          = viewportHeight / uiScale
compactAmount     = 1                 // viewportWidth ≤ 768
                  = (1024 - width) / 256  // 768 < width < 1024
                  = 0                 // viewportWidth ≥ 1024
```

常量与兜底：设计宽 `UI_DESIGN_WIDTH = 1280`，`uiScale` 钳制在 `UI_MIN_SCALE(0.8)`–`UI_MAX_SCALE(2)`，紧凑区间为 768–1024 px；`computeUiLayout` 的非法宽度回退 1280、高度回退 720（16:9）。对话框基准高度至少 `MIN_DIALOGUE_HEIGHT(120)`，按文本自适应的上限为虚拟高度的 `MAX_DIALOGUE_HEIGHT_RATIO(0.7)`。

只跟随宽度：横屏时浏览器工具栏/地址栏伸缩改变的是可用高度，若把高度纳入缩放会让 UI 忽大忽小。手机横屏 745/785 宽都低于 `1280×0.8`，`uiScale` 固定 0.8，UI 物理尺寸在工具栏/全屏切换时完全稳定；虚拟高度随可用高度变化，底部控件贴虚拟底边即贴屏幕底边。桌面 1280/1920 宽分别为 1.0/1.5。

`compactAmount` 让快捷栏与选项的紧凑尺寸随视口宽度连续过渡，避免跨过缩放钳制点时突然跳变；桌面宽度为 0（正常尺寸），≤768 完全紧凑。紧凑模式字号下限按物理像素反推（≥11 CSS px）。对话框高度在短屏上按当前文本自适应（基准仍为虚拟高度 30%，上限 70%），避免说话人 + 多行正文被快捷栏遮挡。

**对话框与选项避让：** 选项可见时，对话框收在选项块下方（`ChoicePanel.blockBottom()` + 8px），必要时可压到基准高度以下，下限取文本完整显示所需高度（`DialogueBox.contentHeight()`）；若此时文本底边仍会越过快捷栏顶边（`height - MenuBar.reserveHeight`），则隐藏对话框、保留选项，选项收起后恢复显示。显式 `dialogueBox.height` 同样参与该检查，不会绕过避让。几何判断所需的访问器：`DialogueBox.textBottomOffset()` / `contentHeight()` / `preferredHeight()`、`ChoicePanel.blockBottom()`、`MenuBar.reserveHeight`。`computeUiLayout(viewportWidth, viewportHeight, frame?)` 与 `computeCompactAmount(viewportWidth)` 是布局计算入口，`UIManager.resize` 只负责去重、偏移与应用。

**UI 水平范围对齐场景画面：** `UIManager.resize(viewport, frame?)` 的第二个参数是 `renderer.getSceneFrame()`——场景画面在屏幕上的矩形（已应用 fit 缩放与居中）。UI 的虚拟宽度取 `frame.width / uiScale`，`root.position.x = frame.x`，因此 UI 不会覆盖两侧 letterbox 黑边；高度仍取 `viewport.height / uiScale`，对话框仍贴屏幕底边。未传入/无效 frame 时退回视口宽度。命中层尺寸同步为 UI 虚拟尺寸，黑边不参与 UI 命中。

### 4.9 画面特效（EffectManager）

EffectManager 订阅 `effect:play` / `effect:stop`，把特效映射为特效层（zIndex=500）上的显示对象：

| 类型    | 实现             | 说明                                                       |
| ------- | ---------------- | ---------------------------------------------------------- |
| `shake` | 随机抖动画面根   | 幅度 `SHAKE_AMPLITUDE(20px) × intensity`，结束复位到基准位 |
| `flash` | 全屏纯色矩形淡出 | `color` 非法/缺省回退白色，alpha 1→0 后销毁                |
| `snow`  | 白色圆形粒子飘落 | 数量 `BASE_PARTICLE_COUNT(100) × density`，到底部环绕      |
| `rain`  | 斜向线段粒子     | 同雪，横向速度更快并带倾斜                                 |

- `shake`/`flash` 为一次性：未指定 `duration` 时分别取 500ms / 300ms。
- `snow`/`rain` 未指定 `duration` 时持续播放，直到 `effect:stop`；指定 `duration` 则到时自动结束并清理。
- 同类型特效重复 `effect:play` 会替换正在播放的同类特效；`effect:stop` 清空全部特效（`effect:play` 中的未知类型被忽略，不报错）。
- `shake` 的作用对象是画面根（LayerStack），因此不影响 UI 之外的坐标系换算。

粒子用 pixi `Graphics` 自绘（pixi v8 暂无兼容的粒子插件），逐帧由 `EffectManager.update(dt)` 积分位置；`ParticleEffect` 的 `random` 源可注入，便于确定性单测（`ShakeEffect` 当前直接用 `Math.random`）。

---

## 五、脚本系统

### 5.1 设计理念

采用"编译 + 解释执行"的两阶段设计：

1. **解析阶段**：将 `.vns` 脚本文件解析为 AST 命令序列（初始化时完成）
2. **执行阶段**：解释器逐条执行命令（运行时）

### 5.2 脚本格式（.vns 文件）

```
// VNScript 示例
@label start

@bg classroom
@playBgm school_theme loop

@show ch_hero center
Hero "早上好，各位同学！"

@show ch_heroine left
Heroine "早...早上好..."

@choice
  -> "回应他": respond
  -> "无视他": ignore
@endchoice

@label respond
Heroine "早上好..."
@jump afterChoice

@label ignore
Heroine "......"
@jump afterChoice

@label afterChoice
@hide ch_hero fade
@hide ch_heroine fade
@stopBgm fade=2s
@end
```

### 5.3 Parser（解析器）

采用 Peggy 5.x 文法生成 + 薄封装层的两段设计：

**语法定义层** — `src/script/grammar.pegjs` 是 VNScript 语法的权威定义。
编译命令 `peggy --format es src/script/grammar.pegjs`，输出 `src/script/parser.js`（自动生成，不手动修改）。
配套类型声明 `src/script/parser.d.ts`，暴露 `parse(input: string, options?): ParseResult`。

**薄封装层** — `Parser.ts` 封装底层生成的 parser，对外暴露类型友好的接口：

```
Parser
├── parseScript(source: string): Script   // 文本 → Script 对象
│
内部流程:
  1. 调用生成的 parser 的 parse(source) 完成语法分析
  2. 将 ParseResult（commands + metadata）包装为 Script 对象
  3. 扫描 @label 建立标签表 labels: Map<标签名, 命令索引>
     （重复标签名在解析阶段抛错；跳转目标是否存在不在解析期校验，未命中标签由
      Interpreter 在运行时抛错）
  4. 收集 @layeredImage 声明（同脚本内 id 重复、预设名与转场名重名在解析阶段抛错；
     跨脚本重名由 ScriptEngine.load 在加载阶段校验）
```

Parser 不负责文件加载（由 ResourceManager 处理），保持单一职责：`string → Script`。ScriptEngine 仅执行，接收已解析的 Script 对象。

```ts
interface Script {
  name: string;
  commands: Command[];
  labels: Map<string, number>; // 标签名 → 命令索引
  metadata: Record<string, string>; // @author / @version / @title
  layeredImages: Map<string, LayeredImageDecl>; // @layeredImage 声明
}

interface Command {
  type: string; // 命令类型，不带 @
  args: Record<string, unknown>; // 通用指令以 "0"、"1" … 为位置参数键
  line: number; // 源文件行号
}
```

### 5.4 VariableStore（变量与旗标存储）

变量和旗标是跨脚本持久存在的运行时状态。`VariableStore` 统一管理两者（旗标本质上是值为 boolean 的变量），同时提供序列化接口供存档系统使用。

```
VariableStore
├── variables: Map<string, unknown>    // 变量表
├── flags: Set<string>                 // 旗标集合
│
├── has(name: string): boolean
├── get(name: string): unknown
├── set(name: string, value: unknown): void
├── delete(name: string): void
├── hasFlag(name: string): boolean
├── setFlag(name: string): void
├── clearFlag(name: string): void
├── toggleFlag(name: string): void
├── clearAllFlags(): void
├── dump(): VariableStoreData
└── restore(data: VariableStoreData): void
```

**生命周期：**

- 由 `Game` 创建并持有所有权
- `Game` 将同一实例传递给 `ScriptEngine`，后者传递给 `Interpreter`
- `ScriptContext` 中暴露 `store: VariableStore`，command handler 通过它读写变量和旗标
- 存档时 `SaveManager` 从 `Game` 获取 `VariableStore` 引用，调用 `dump()` 拿到快照

**与 Interpreter 的关系：**

Interpreter 通过 `ScriptContext` 将 VariableStore 分发给各命令执行器，同时 Interpreter 自身也持有 VariableStore 引用用于条件评估（如 `@if` / `@elseif` 中读取当前变量值）。

`dump()` 返回的 `variables` 是 null 原型对象（变量名为 `__proto__` 时也按普通键保存），`flags` 是数组；`restore(data)` 先校验 `variables` 为对象且 `flags` 为数组（否则抛 `TypeError`），再整体替换当前内容。

### 5.5 Interpreter（解释器）

```
Interpreter
├── script: Script              // 当前脚本
├── store: VariableStore        // 变量与旗标存储（构造注入）
├── registry: CommandRegistry   // 命令注册表（构造注入）
├── engine: VNEngine            // 引擎引用（构造注入，用于构建 ScriptContext）
├── pc: number                  // 程序计数器（命令索引）
├── callStack: CallFrame[]      // 调用栈（@call/@return）；帧记录 returnPc 与 ifDepth
├── ifStack: IfState[]          // @if 分支状态栈；项记录 hasMatched / ifPc / endifPc
├── pendingWait: PendingWait | null  // 当前阻塞等待（跨 load 需取消）
├── blockedPc: number           // 处于 'waiting' 时阻塞命令的下标
├── state: 'idle' | 'running' | 'waiting'
│
├── getPc(): number  // 外部只读；'waiting' 时返回 blockedPc，否则返回 pc
├── getBlockedCommandType(): string | null
├── getControlState(): ControlState  // 两个栈的拷贝，供存档
├── load(script: Script, startPc?: number, scriptId?: string, control?: ControlState): void
├── step(): void                // 执行下一条命令
├── jump(name: string): void
├── call(name: string): void
├── return(): void
└── wait<K extends EventName>(event: K, handler: (payload: EngineEvents[K]) => void, cleanup?: () => void): void  // 暂停等待事件
```

**命令执行流程：**

```
step():
  1. 若 pc >= commands.length：
       仅当 state 既非 'idle' 也非 'waiting' 时触发 script:end（endScript 幂等），返回
  2. 若 state === 'waiting' → 跳过（等待中的最后一条命令尚未结束，脚本不得提前收尾）
  3. 获取 commands[pc]，发射 script:command { cmd, args }（含流程命令；args 为共享引用）
  4. 流程命令（@label/@layeredImage/@jump/@call/@return/@if/@elseif/@else/@endif/@end）由
     Interpreter 内部直接处理，不经过 CommandRegistry（@layeredImage 为空操作）
  5. 其余命令 → 执行 CommandRegistry.execute(cmd, context)
  6. pc++
  7. 若 pc >= commands.length 且未处于 'waiting' → 触发 script:end

等待类命令（@say, @choice, @wait, @pause）执行后:
  state → 'waiting'，blockedPc = 阻塞命令下标
  等待用户点击/选择/计时结束 → state → 'running' → 继续 step()
```

**错误模型：** 整个 `step()` 包裹在 try/catch 中。任一命令处理抛错时，Interpreter 不会把异常抛向帧循环
（PixiJS `Ticker` 仅在帧回调正常返回后才重调度，抛出会导致整个游戏静默冻结），而是：

1. 发射 `script:error`（`message` 原样取自 `Error.message`，并带 `script`/`line`/`command`）；
2. `pc` 置为 `commands.length`；
3. 以 `script:end` 收尾（`endScript` 幂等，`state === 'idle'` 时直接返回）。

等待中事件处理器抛错同样走此路径（覆盖选项跳转目标标签不存在等 UI 点击路径）。`script:error` 监听器
自身抛错不会逃出 `step()`。

**`@if` 块与调用栈：** `@if` 执行时先预扫描配对的 `@endif`（未闭合立即报错，与条件真假无关），并在
`ifStack` 压入 `{ hasMatched, ifPc, endifPc }`；`@elseif`/`@else` 依据栈顶 `endifPc` 跳转。
`@jump` 跳出当前块时会弹出已不包含目标的块，但不会低于最内层调用帧的地板（`ifDepth`）；`@return` 把
`ifStack` 截断回调用帧的 `ifDepth`。因此跳转/调用不会泄漏分支匹配态，也不会误报孤立的 `@endif`。

`load(script, startPc?, scriptId?, control?)` 会校验 `startPc` 为 `[0, commands.length]` 内的整数（`=== length` 视为
「已跑完」的合法还原态），否则抛出清晰错误——该参数来自存档还原（见 §14.3 `GameStateSnapshot.scriptPC`），
非法值（负数、越界、非整数）需在装载阶段而非首次 `step()` 时暴露。`load` 会先校验再取消挂起的等待
（`eventBus.off` + cleanup），避免旧脚本的监听器/定时器跨脚本串扰。

`control` 是 `{ callStack, ifStack }` 的结构拷贝（`ControlState`），随存档保存。传入时逐帧校验后恢复
（要求 `returnPc` 紧跟一条 `@call`，`ifDepth` 不超过当前 `ifStack` 深度），让读档能在
`@if`/`@elseif`/`@else` 块内和 `@call` 子流程内继续；不传（旧存档）时 `callStack` 置空，并按
`startPc` 之前的指令重建未闭合的 `ifStack`（旧存档落在活动 `@call` 内的返回地址无法恢复）。
校验/重建都发生在改写解释器状态之前，失败时抛出 `phase: 'load'` 的 `VNScriptError`，不破坏当前运行。

外层 `ScriptEngine.load(id, script, startPc?, control?)` 还会先检查所有指令已注册（或属于流程指令）、`@layeredImage` 声明与其他脚本无重名，成功后才调用 `interpreter.load` 并登记声明、更新 `currentScript`。

**等待期 `getPc()`：** 处于 `'waiting'` 时 `pc` 已指向阻塞命令之后，直接暴露会让存档恢复到错误位置，
因此 `getPc()` 在等待期返回 `blockedPc`（阻塞命令本身，读档后重放该命令），非等待期返回 `pc`。

### 5.6 CommandRegistry（命令注册表）

```ts
interface CommandHandler {
  type: string;
  execute(ctx: ScriptContext, args: Record<string, unknown>): void;
  undo?(ctx: ScriptContext): void; // 用于回滚
}

class CommandRegistry {
  private commands: Map<string, CommandHandler>;

  register(handler: CommandHandler): void;
  unregister(type: string): void;
  has(type: string): boolean; // 查询是否已注册，供 ScriptEngine.load 校验
  execute(ctx: ScriptContext, cmd: Command): void;
}
```

`ScriptEngine.load()` 在装载脚本时用 `has()`（配合流程指令白名单）校验每条命令，
未注册的指令类型会在加载阶段抛出错误，而不再静默 `console.warn` 跳过（`execute()` 的 `console.warn`
保留为防御性兜底）。

**内置命令清单：**

| 分类 | 命令                                                                            | 说明                   |
| ---- | ------------------------------------------------------------------------------- | ---------------------- |
| 背景 | `@bg`                                                                           | 切换背景（支持转场）   |
| 角色 | `@show`, `@hide`, `@move`                                                       | 角色显示/隐藏/移动     |
| 立绘 | `@sprite`                                                                       | 切换角色立绘表情/服装  |
| 对话 | `@say` 或直接 `角色名 "文本"`                                                   | 显示对话，等待点击继续 |
| 选项 | `@choice` … `@endchoice`                                                        | 显示选项分支，等待选择 |
| 音频 | `@playBgm`, `@stopBgm`, `@playSe`, `@playVoice`, `@playAmbient`, `@stopAmbient` | 音频控制               |
| 变量 | `@set`, `@add`, `@sub`, `@mul`, `@div`, `@mod`, `@random`                       | 变量操作               |
| 旗标 | `@flag`, `@unflag`, `@toggle`, `@clearFlags`                                    | 旗标操作               |
| 特效 | `@shake`, `@flash`, `@snow`, `@rain`, `@stopEffect`                             | 画面特效               |
| 系统 | `@wait`, `@pause`, `@click`, `@clear`                                           | 系统命令（注册表内）   |

内置命令实现位于 `src/script/commands/`（`state.ts` 变量/旗标、`presentation.ts` 表现、`dialogue.ts` 对话/阻塞），通过 `registerBuiltinCommands(registry)` 统一注册到 `CommandRegistry`。handler 通过 `ScriptContext` 读写 `VariableStore`、向 `eventBus` 发射事件，并调用 `interpreter.wait()` 阻塞等待用户输入（见 §5.5）。

上表仅列出注册表内的命令。流程命令 `@label`/`@layeredImage`/`@jump`/`@call`/`@return`/`@if`/`@elseif`/`@else`/`@endif`/`@end`
不注册为 handler，由 Interpreter 内部直接处理（见 §5.5）；`@layeredImage … @endlayeredImage` 由 Parser 折叠为一条空操作的
`layeredImage` 命令，`@choice … @endchoice` 折叠为单条 `choice` 命令。

### 5.7 自定义命令扩展示例

```ts
// 在插件中注册自定义命令
const myPlugin: Plugin = {
  name: 'my-plugin',
  version: '1.0.0',
  install(engine) {
    engine.script.commandRegistry.register({
      type: 'shaketext',
      execute(ctx, args) {
        const duration = (args.duration as number) ?? 500;
        // 子系统之间只通过事件通信：命令发事件，由 Renderer 订阅后执行
        engine.eventBus.emit('effect:play', { type: 'shake', duration });
      },
    });
  },
};
```

---

## 六、资源管理系统

### 6.1 整体架构

ResourceManager 是资源加载的门面，协调 pixi `Assets`（纹理加载与缓存）、fetch（音频/脚本网络获取）、Parser（脚本解析）和 EventBus（进度通知）。

```
ResourceManager
├── eventBus: EventBus               // 事件总线（发射 resource:progress / resource:ready）
├── loader: AssetLoader              // 加载适配器（见 §6.2）
├── cache: { audioBuffer, script }   // 两个独立 LRU 缓存（AudioBuffer / 已解析 Script）
├── manifest: AssetManifest          // 资源清单
├── preloader: Preloader             // 场景/分组预加载器
│
├── loadManifest(manifest: AssetManifest): void  // 运行期替换清单
├── loadImage(id: string): Promise<Texture>      // pixi Texture
├── loadSpritesheet(id: string): Promise<Texture> // 图集整图，子纹理由渲染层按 frames 裁出
├── loadAudio(id: string): Promise<AudioBuffer>
├── loadScript(id: string): Promise<Script>      // 解析后预加载并校验分层图层资源
├── loadGroup(group: string, onProgress?: (p: { loaded: number; total: number }) => void): Promise<void>
├── preloadScene(label: string, onProgress?: (p: { loaded: number; total: number }) => void): Promise<void>
└── clear(): void                    // 清空音频/脚本缓存
```

**内部加载流程：**

```
loadImage(id):
  1. url = manifest.images[id]（缺失抛错）
  2. return loader.loadImage(url)        // 内部委托 pixi Assets.load（缓存命中直接返回）

loadSpritesheet(id):
  1. config = manifest.spritesheets[id]（缺失抛错）
  2. return loader.loadImage(config.url) // 整张图集，同样是 pixi Assets 缓存

loadAudio(id):
  1. url = manifest.audio[id]（缺失抛错）
  2. arrayBuffer = loader.loadAudio(url)    // fetch → arrayBuffer
  3. audioBuffer = createAudioContext().decodeAudioData(arrayBuffer)
  4. cache.audioBuffer.set(id, audioBuffer)
  5. return audioBuffer

loadScript(id):
  1. cached = cache.script.get(id)
     命中则直接返回，跳过后续步骤（不重复 fetch / 解析）
  2. url = manifest.scripts[id]（缺失抛错）
  3. source = loader.loadScript(url)    // 返回脚本文本
  4. script = new Parser().parseScript(source)
  5. preloadLayeredImages(script)       // 预加载并校验全部 @layeredImage 图层（见下）
  6. cache.script.set(id, script)
  7. return script
```

Texture 由 pixi `Assets` 缓存（不再自维护一级缓存）；`ResourceCache`（§6.3）只缓存 AudioBuffer 与 Script。`resource:progress` 只在 `loadGroup` / `preloadScene` 的预加载过程中由 Preloader 回调发出（按图→音→脚本顺序），完成后发射 `resource:ready`；单独调用 `loadImage` / `loadAudio` / `loadScript` 不发射进度事件。

**分层立绘预加载：** `loadScript` 解析后会检查每个 `@layeredImage` 声明：声明 id 不能与 `manifest.images` / `manifest.spritesheets` 中已有的角色资源 id 重名（否则抛错）；所有 `always` / 变体资源必须存在于 `manifest.images`（否则带声明行号抛错）。随后并发预加载全部图层贴图；同一声明内图层尺寸与首个基准图层不一致时仅 `console.warn`，不中断加载。

**Preloader（预加载器）：**

```
Preloader
├── loadScene(manifest: AssetManifest, sceneLabel: string,
│             onProgress?: ProgressCallback): Promise<void>
├── loadGroup(manifest: AssetManifest, groupLabel: string,
│             onProgress?: ProgressCallback): Promise<void>
└── unloadScene(sceneLabel: string): void       // 卸载场景专属资源，保留共享资源
```

`preloadScene` 和 `loadGroup` 分别从 manifest 的 `scenes` 和 `groups` 字段读取资源列表，按图→音→脚本的顺序加载。

### 6.2 AssetLoader（资源加载器）

AssetLoader 是对底层加载能力的薄适配，不重复实现并发/重试/解码逻辑（由 pixi `Assets` 与浏览器处理）。

```
AssetLoader
│
├── loadImage(url: string): Promise<Texture>       // pixi Assets.load(url)，返回并缓存 Texture
├── loadAudio(url: string): Promise<ArrayBuffer>   // fetch(url) → arrayBuffer
└── loadScript(url: string): Promise<string>       // fetch(url) → text
```

**图片加载：** 委托 pixi `Assets.load`，自动获得解码（支持 ImageBitmap/WebGL 纹理）、去重与缓存，无需手动选大图/小图解码路径。

### 6.3 ResourceCache（LRU 缓存）

二级缓存，存放已解码的 AudioBuffer 和已解析的 Script 对象（Texture 由 pixi `Assets` 缓存，不在此处）。

```ts
class ResourceCache<T> {
  private maxEntries: number; // 构造参数，默认 100
  private cache: Map<string, CacheEntry<T>>;

  get(id: string): T | null; // 命中时更新 lastAccessed
  set(id: string, value: T): void; // 超出 maxEntries 时自动淘汰
  has(id: string): boolean;
  delete(id: string): void;
  clear(): void;
}

interface CacheEntry<T> {
  value: T;
  lastAccessed: number; // 用于 LRU 排序
}
```

淘汰策略：按条目数限制（`maxEntries`，默认 100），`set` 时若 `cache.size >= maxEntries` 自动淘汰 `lastAccessed` 最早的条目。

### 6.4 资源清单格式

```json
{
  "images": {
    "bg_classroom_day": "assets/bg/classroom_day.png",
    "ch_hero_default": "assets/char/hero/default.png",
    "ch_hero_smile": "assets/char/hero/smile.png"
  },
  "audio": {
    "bgm_school": "assets/audio/bgm/school_theme.ogg",
    "se_click": "assets/audio/se/click.ogg"
  },
  "scripts": {
    "chapter1": "scripts/chapter1.vns"
  },
  "spritesheets": {
    "ch_hero": {
      "url": "assets/char/hero/spritesheet.png",
      "frames": {
        "default": [0, 0, 512, 720],
        "smile": [512, 0, 512, 720]
      }
    }
  },
  "scenes": {
    "start": {
      "images": ["bg_classroom_day", "ch_hero_default"],
      "audio": ["bgm_school"],
      "scripts": ["chapter1"]
    },
    "choice1": {
      "images": ["ch_hero_smile"]
    }
  },
  "groups": {
    "chapter1_all": {
      "images": ["bg_classroom_day", "ch_hero_default", "ch_hero_smile"],
      "audio": ["bgm_school"]
    }
  }
}
```

`spritesheets` 的 `frames` 字段是 `[x, y, width, height]` 元组，顺序与 `new Texture({ source, frame: new Rectangle(x, y, width, height) })` 一致，无需格式转换。

**背景纹理解析：** `images[背景id]`。`@bg bg_classroom_day` → `loadImage('bg_classroom_day')`。

**立绘纹理解析（按优先级）：**

```
① spritesheets[角色id].frames[立绘名]    // 图集：裁出子纹理（推荐，减少纹理切换）
② images[`${角色id}_${立绘名}`]          // 散图：按 角色id_立绘名 约定命名
③ images[立绘名]                         // 散图：立绘名全局唯一时可直接用
```

角色事件未指定 `sprite` 时立绘名取 `'default'`。三级都未命中时按资源缺失处理：报错并跳过该立绘，不影响其余画面（背景同理）。分层立绘的图层资源只从 `manifest.images` 取（不支持 spritesheet 帧），并在声明所在脚本加载时统一预加载校验（见 §6.1）。

---

## 七、音频系统

### 7.1 整体架构

```
AudioManager  (实现 Updatable)
├── context: AudioContext              // Web Audio API 上下文
├── masterGain: GainNode              // 主音量控制
├── bgmBus: GainNode                  // BGM/环境音 总线音量
├── seBus: GainNode                   // SE 总线音量
├── voiceBus: GainNode                // 语音总线音量
├── bgmTrack: AudioTrack              // BGM轨道（独占）
├── ambientTrack: AudioTrack          // 环境音轨道（与 BGM 共享 bgmBus）
├── sePool: AudioTrackPool            // 音效轨道池
├── voiceTrack: AudioTrack            // 语音轨道（独占，同时只能播放一条）
├── eventBus: EventBus                // 事件总线（构造注入）
│
├── playBgm(id: string, buffer: AudioBuffer, options?: { loop?: boolean; loopCount?: number; fadeIn?: number }): void
├── stopBgm(options?: { fadeOut?: number }): void
├── playAmbient(buffer: AudioBuffer, options?: { loop?: boolean; fadeIn?: number }): void
├── stopAmbient(options?: { fadeOut?: number }): void
├── playSe(id: string, buffer: AudioBuffer): AudioTrack | null
├── playVoice(buffer: AudioBuffer): void
├── setMasterVolume(v: number): void  // 0-1，设 masterGain.gain.value
├── setBgmVolume(v: number): void     // 0-1，设 bgmBus.gain.value（bgm 与 ambient 共用）
├── setSeVolume(v: number): void      // 0-1，设 seBus.gain.value
├── setVoiceVolume(v: number): void   // 0-1，设 voiceBus.gain.value
├── update(dt: number): void          // 驱动所有活跃 track 的 fade 渐变
├── pause(): void                     // context.suspend()
├── resume(): void                    // context.resume()
├── getState(): { id: string; progress: number }  // 当前 BGM 与进度（秒）
├── setState(state: { id; progress } | null): void
└── destroy(): void                   // 退订设置、停止全部音轨、关闭 context
```

`playBgm` 支持 `loopCount`（有限循环，播放完自动停止）；`playAmbient` 的签名只接收 `loop`/`fadeIn`，`audio:play` 载荷里的 `loopCount` 当前不会传给环境音轨（见 `doc/dsl/limitations.md`）。`playBgm` 设置 `currentBgmId`，无 `fadeOut` 的 `stopBgm` 会同步清空它，渐隐结束由 `AudioTrack` 的 `onFadeComplete` 清理。

**音频路由图：**

```
AudioTrack.buffer → sourceNode → trackGain → busGain → masterGain → destination
                                    (独立)    (类型总线)  (总控)

bgmTrack.trackGain     → bgmBus   ─┐
ambientTrack.trackGain → bgmBus    ─┤
sePool 各 trackGain     → seBus    ─┼→ masterGain → context.destination
voiceTrack.trackGain    → voiceBus ─┘
```

`setBgmVolume/setSeVolume/setVoiceVolume` 控制总线级别音量，不覆盖 track 自身 gain（后者用于 fade 过程中的中间值）。ambient 与 BGM 共享 bgmBus，故 `setBgmVolume` 同时作用于两者；单个 track 的播放音量用 `AudioTrack.setVolume` 设定（DSL `volume=` 即映射到它）。

四个总线音量由 **Settings 驱动**：`AudioManager` 在构造时订阅 `game:settings`（`destroy()` 时退订），按 `key` 分派到对应的音量 setter，故设置菜单的改动无需经过 Game 中介即可落到混音总线。

### 7.2 AudioTrack（音轨）

```ts
class AudioTrack {
  type: 'bgm' | 'se' | 'voice' | 'ambient';
  gain: GainNode; // 独立音量节点（fade 时修改此值）
  source: AudioBufferSourceNode | null;
  buffer: AudioBuffer | null;
  state: 'stopped' | 'playing' | 'paused' | 'fading';

  play(
    buffer: AudioBuffer,
    options?: { loop?: boolean; loopCount?: number; fadeIn?: number },
  ): void;
  stop(options?: { fadeOut?: number }): void;
  pause(): void;
  resume(): void;
  setVolume(v: number): void; // 0-1，直接设 gain.gain.value
  currentProgress: number; // 当前播放位置（秒）；setter 可回填进度
}
```

`loopCount > 0` 时使用 `source.onended` 驱动有限循环（天然 `loop` 只在 `loopCount === 0` 时启用）；`currentProgress` 的 setter 在播放中会重建 source 并从指定偏移继续。

**状态转换：**

```
stopped ──play(fadeIn)──→ fading ──fadeIn 完成──→ playing
stopped ──play(fadeIn=0)──→ playing

playing ──stop(fadeOut)──→ fading ──fadeOut 完成──→ stopped
playing ──stop(fadeOut=0)──→ stopped
playing ──pause()──→ paused ──resume()──→ playing
```

`fading` 状态下 `update(dt)` 每帧计算 fade 进度、修改 `gain.gain.value`，完成后切到目标状态并调用构造注入的 `onFadeComplete` 回调（AudioTrack 不直接持有 EventBus；消费方在回调中按需响应，如 AudioManager 据此清理过期 id）。

### 7.3 音频池（SE轨道复用）

```ts
class AudioTrackPool {
  private maxTracks: number; // 池容量（Game 默认 DEFAULT_MAX_SE_TRACKS = 8）
  private pool: AudioTrack[]; // 预分配的空闲轨道
  private active: Map<string, AudioTrack>; // 音频 id → 占用轨道

  acquire(id: string): AudioTrack | null; // 已有同 id 轨道则复用；无空闲轨道时返回 null
  release(id: string): void; // 停止并归还轨道到池
  update(dt: number): void; // 更新所有 active 轨道的 fade
  stopAll(): void; // 停止所有活跃 SE
  connect(bus: GainNode): void; // 把所有预分配轨道接到总线
}
```

同一音效 id 再次播放时，若 `active.has(id)` 则复用已有轨道（调用方重新 `play` 会从头播放），避免同一声叠加。池容量满时 `acquire` 返回 `null`，不会抢占正在播放的轨道，因此该次音效被跳过。

---

## 八、UI 系统（pixi Container + 手写控件）

### 8.1 设计思路

UI 全部由 pixi 显示对象绘制，不依赖 DOM。UI 组件是 pixi `Container`（子类或持有 Container），挂载在屏幕空间的 `uiLayer` 上（§4.1，不随场景缩放、不被 letterbox 遮罩裁剪）。**VN 专属组件**（对话框/选项/存读档/设置/历史）与**通用交互控件**（按钮/滑动条/开关/滚动视图）均用自定义 pixi Container 实现，不引入 `@pixi/ui`。

**UIManager（UI 门面）** 持有全部 UI 组件并对外提供统一入口：

- 持有 `root: Container`（挂到 `uiLayer` 的根）、`dialogueBox`、`choicePanel`、`menuBar`、`saveLoadMenu`、`settingsMenu`、`historyView`、`confirmDialog` 与 `history: DialogueHistory`（§8.2）；
- `resize(viewport, frame?)` 按 §4.8 的规则设置 `root.scale`，并用场景画面矩形 `frame` 限制 UI 宽度（`root.x = frame.x`，不覆盖两侧黑边）；虚拟尺寸传给各组件：对话框/快捷栏/选项/确认框增量 resize（保留打字机进度、当前选项与未决 Promise），三个整页 `relayout` 页面骨架并按需重建内容，`transitionShield` 命中矩形同步；尺寸未变化时直接返回缓存；
- 订阅脚本事件（`script:say` / `script:clear` / `script:choice` / `script:end`）驱动对话核心；`script:say` 同时由 `DialogueHistory` 追加到历史缓冲，`game:load` 也会触发清掉旧对话/选项（脚本重放阻塞指令时重新填充）；
- 订阅 `ui:open` / `ui:close` 事件，并暴露 `open(panel)` / `close()` / `confirm(request)` 方法供脚本命令层调用；页面互斥（打开一个先关掉其它），开关带约 150ms 淡入淡出，引擎暂停时立即完成过渡；
- 页面过渡期间由 `transitionShield`（覆盖 UI 根的全屏命中层，位于页面之上、确认框之下）屏蔽输入，结束后关闭；
- 打开存档页前调用注入的 `captureThumbnail()` 从 `app.stage` 整屏抓帧（所见即所得，含黑边、对话框与快捷栏），存入选槽时写入存档；
- 覆盖已有存档、读取存档前直接叠确认框（不关闭底层页面）；读档确认后关闭页面回到游戏；
- `isBusy()` 委托 `dialogueBox.isBusy()`，供 InputManager（§8.3）判定点击语义；
- 由 `Updater` 驱动（`update(dt)` 推进打字机与页面淡入淡出）；构造时传 `autoTick: false` 关闭内部 RAF，避免与 Updater 双重循环。

**主题：** `src/ui/theme.ts` 定义 `UITheme`（`colors` / `typography` / `spacing` / `radius` / `border` / `opacity` / `sizes`）与内置暖调暗色 `DEFAULT_UI_THEME`。`resolveTheme(overrides, base?)` 深合并覆盖（字体数组整体替换），`GameConfig.theme` 作为全局覆盖传给 `UIManager`，各组件 options 的 `theme` 再做面板级叠加；`UITheme` 通过 `DeepPartial` 接受部分覆盖。

```ts
import { Container } from 'pixi.js';

class UIComponent extends Container {
  id: string;
  // pixi Container 已提供 x/y/width/height/visible/children/alpha
  update(dt: number): void;
  show(...args: unknown[]): void;
  hide(...args: unknown[]): void;
  // bind(emitter, event, handler) 自动退订，destroy 时清理订阅
}
```

**坐标体系：** 沿用 pixi 场景图——父子 Container 的相对坐标由 pixi 变换系统自动累积，无需手写 `getAbsoluteX/Y`。**命中测试**由 pixi Federated Pointer Events 承担（`eventMode` + `hitArea`），无需手写递归 `hitTest`。

**共享逻辑：** 自定义组件的公共逻辑（如富文本分段布局，见 §4.7）放纯函数模块（`ui/` 下的解析与布局工具），各组件直接调用函数，不依赖基类继承。

### 8.2 内置 UI 组件

对话核心、快捷栏、三个全屏页与确认弹窗（均继承 `UIComponent`）：

| 组件            | 说明                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DialogueBox`   | 对话框：pixi Text 分段 + 打字机（见 §4.7）；`show/hide/isBusy/complete`；订阅 `game:settings` 响应 `textSpeed`/`fontSize`                                                                              |
| `ChoicePanel`   | 选项面板：`script:choice` → 按钮列表 → 发射 `script:choice:selected`                                                                                                                                   |
| `MenuBar`       | 右下角快捷栏：SYSTEM/SAVE/LOAD/HISTORY 四个入口，点击 emit `ui:open`                                                                                                                                   |
| `PagePanel`     | 全屏页骨架：半透明暗化底 + 左上标题 + 内容区 + 右下「← 返回游戏」；设置/历史/存读档三页组合它                                                                                                          |
| `SaveLoadMenu`  | 存读档页：`show('save'\|'load')`，自适应列数的缩略图卡片网格 + `ScrollView`；卡片显示缩略图与时间，空槽显示「空」；注入 `{ slots?, getSlots?, onSave?, onLoad?, onClose? }`（共享类型 `SaveSlotInfo`） |
| `SettingsMenu`  | 设置页：两栏分组——「音频」4 个音量 `Slider`，「文字与显示」文字速度 `Slider` + `skipMode`/`fullscreen` `Toggle`；注入 `{ controller?: SettingsController, onClose? }`，生产端接线 `SettingsManager`    |
| `HistoryView`   | 对话历史页：每条对话一张全宽卡片（角色名 + 台词），注入 `{ getEntries?: () => readonly DialogueEntry[]; onClose? }`，`show()` 刷新并滚动到底部；生产端由 `UIManager` 接线 `history.entries()`          |
| `ConfirmDialog` | 确认弹窗：`confirm(request): Promise<boolean>`，确认→`true`、取消/关闭→`false`，已有未决请求先以 `false` 结束；可叠在全屏页之上                                                                        |

**对契约编程：** 三个全屏页只依赖注入的局部 UI 契约（`SettingsController`、`getSlots`/`SaveSlotInfo`、`getEntries`、`onSave`/`onLoad`/`onClose`），不直接依赖 `SaveManager` / `SettingsManager` 的持久化实现。缺省（未注入）时显示空态或默认值，`onChange` / `onSave` 等回调 no-op。存档缩略图由 `Game` 提供的抓帧回调在打开存档页前生成；历史数据由 `UIManager` 持有的 `DialogueHistory` 生产（`ui/DialogueHistory.ts`，订阅 `script:say` 追加条目，缓冲默认上限 200，支持 `restore` / `clear`），`HistoryView` 通过 `getEntries: () => history.entries()` 读取。

全屏页改造删除了仅服务于旧模态框的主题键 `modalWidthRatio` / `modalHeightRatio` / `settingsWidthRatio` / `slotHeight`；外部主题覆盖若引用它们需同步移除。

通用控件位于 `src/ui/controls/`（纯手写；pixi `Container`/`Graphics`/`Text`，不使用 `@pixi/ui`）：

| 控件         | 说明                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `Slider`     | 横向滑动条：`value`/`setValue`（clamp 到 `[min,max]`、按 `step` 吸附、NaN 保持当前值）、`handlePointerDown/Move/Up` |
| `Toggle`     | 两态开关：`value`/`setValue`/`toggle`；`disabled` 时 `toggle` no-op                                                 |
| `ScrollView` | 遮罩裁剪 + 垂直滚动偏移：`content`/`setContentHeight`/`scrollBy`/`setScroll`/`scrollTop`/`maxScroll`                |

`src/ui/overlay.ts` 提供页面/弹窗共用的绘制助手：`createBackdrop`（全屏吞噬点击的遮罩）/ `createPanelBox` / `createButton`。

### 8.3 输入事件分发

InputManager 由 Game 持有，在 init 时创建（Renderer 之后、UIManager 之前）。它把 UI 根的第一个子节点占为命中层（最底层），事件源为 **pixi Federated Pointer Events**。命中层尺寸是 UI 虚拟尺寸（由 `setSize` 随 `UIManager.resize` 更新），缩放后恰好覆盖场景画面宽度、不覆盖两侧黑边；黑边区域不参与 UI 命中。脚本坐标仍 clamp 到场景逻辑范围。

```
pixi Federated Events → InputManager 路由
  → 全屏命中层（eventMode='static' + 虚拟尺寸 hitArea）收到 pointertap
  → toLogical(e.global)                 // 场景逻辑坐标：ScaleManager.toLogical（sceneRoot.toLocal）
  → clamp 到 [0, config.width]×[0, config.height]
  → isTypewriterBusy()?
      → 是：发射 input:skip（补全当前文本）
      → 否：发射 input:click { x, y }（全局命令：点击继续对话）
  → pointermove → 发射 input:hover { x, y }
```

命中层位于 UI 根的第一个子节点：只有当指针下没有更上层的交互对象（按钮、全屏页/确认框遮罩等）时才会命中。全屏页与确认框的 backdrop 在更高层且 `stopPropagation`，因此**页面完全打开后**天然屏蔽底层点击，无需额外的「页面是否开启」布尔门控；仅在约 150ms 的过渡期间由 `transitionShield` 临时接管命中，避免半透明阶段点击穿透到下层快捷栏或对话。

```ts
class InputManager implements IInputManager {
  constructor(
    bus: EventBus<EngineEvents>,
    options: {
      width: number;
      height: number;
      toLogical(point: PointData): { x: number; y: number }; // 复用 renderer.toLogical
      isTypewriterBusy?: () => boolean; // 缺省 () => false
    },
  );

  // 命中层以 addChildAt(hit, 0) 挂为 root 的首个子节点；重复调用先移除旧命中层
  setUIRoot(root: Container): void;
  // 更新命中层尺寸（UI 虚拟坐标）；非有限/非正数忽略
  setSize(width: number, height: number): void;
  // 移除监听并销毁命中层
  destroy(): void;
}
```

点击语义采用 **`pointertap`**（而非文档旧稿的 `pointerdown`）：拖动滑条或滚动列表时不会误触发 `input:click` 而推进对话。组件内部命中由 pixi 负责（各交互组件 `eventMode='static'`），无需全局监听 `MouseEvent`。

坐标转换统一依赖 `ScaleManager.toLogical`（见 §4.8），逻辑坐标与渲染共享同一换算，不做手写 CSS 像素数学。命中层的 `width/height` 使用 **UI 虚拟尺寸**（`UIManager.resize` 的返回值，由 `setSize` 更新），恰好覆盖场景画面宽度、不覆盖两侧 letterbox；黑边区域不参与 UI 命中。场景逻辑尺寸遮罩也会在 Pixi 命中测试阶段裁掉 letterbox（`EventBoundary.hitPruneFn` 检查 mask），与命中层形成双重保证。

---

## 九、状态管理与存档系统

### 9.1 游戏状态设计

引擎不维护集中式 `GameState` 运行时对象——各子系统自有状态（ScriptEngine.pc、Renderer 的角色/背景、AudioManager 的 BGM、VariableStore 的变量/旗标、UIManager 的面板显隐等），Game 负责组合子系统并持有共享引用（`variableStore`、`settings`、`layeredImages`、`input`、`ui`、`save` 等）。

存档时 `SaveManager` 遍历各子系统收集数据，组装为 `GameStateSnapshot`（类型定义见 §14.3）：

| 来源          | 收集内容            | 方法               |
| ------------- | ------------------- | ------------------ |
| ScriptEngine  | 当前脚本资源 id、pc | `getState()`       |
| Renderer      | 背景 id、角色列表   | `getState()`       |
| AudioManager  | BGM id、播放进度    | `getState()`       |
| VariableStore | variables、flags    | `dump()`           |
| Updater       | 累计游玩时间        | `elapsedTime` 字段 |

各子系统提供 `getState()`（或等效方法）返回各自领域的可序列化快照片段，`SaveManager` 在 capture() 中拼接为完整的 `GameStateSnapshot`。

**Settings（用户设置）：**

```ts
interface Settings {
  masterVolume: number; // 0-1
  bgmVolume: number; // 0-1
  seVolume: number; // 0-1
  voiceVolume: number; // 0-1
  textSpeed: number; // 字符/秒（打字机 speed；见 src/ui/typewriter.ts）
  autoSpeed: number; // 自动模式下等待毫秒数
  skipMode: 'all' | 'read';
  fullscreen: boolean;
  language: string;
  fontSize: number;
}
```

Settings **独立持久化（全局一份），不嵌入每个存档槽中**。实现为 `src/settings/SettingsManager.ts`，独立性体现在：

- **存储键独立**：以 `settings` 单键写入存储，与存档槽的 `save_<n>` 键无关；`SaveData` 不含 `settings` 字段（见 §14.3），`SaveManager.restore()` 也不触碰设置。
- **构造即恢复**：`new SettingsManager({ bus, storage?, defaults? })` 时读取并**逐键校验**，任何失败（无存档 / 坏 JSON / 非法值）静默回落 `DEFAULT_SETTINGS`，绝不抛；存储中的 `fontSize` 会被忽略。
- **变更即广播**：`onChange(patch)` 校验→合并→持久化→**逐键**发射 `game:settings { key, value }`；`emitAll()` 广播当前全部键，供 `Game.init` 末尾推送初始态（见 §3.1 第 16 步）。
- **校验语义**：音量 clamp 到 `0..1`、`textSpeed` clamp 到 `5..100`、`autoSpeed`/`fontSize` 取正数；`skipMode` 仅接受 `'all'`/`'read'`；`fullscreen` 仅接受布尔值；`language` 仅接受非空字符串；NaN/Infinity/非法值一律拒绝并保留原值；未知键忽略。
- **`fontSize` 不持久化**：`load()` 忽略存储中的字号，`persist()` 写入前剔除字号，避免旧版本写入的值覆盖引擎当前默认字号；它只在当前会话里通过 `emitAll()` 广播给 `DialogueBox`。
- **存储不可用时静默降级**：仅内存生效、不持久化，引擎照常启动（node / SSR / 隐私模式）。

生效范围 = 音量（master/bgm/se/voice，由 `AudioManager` 订阅应用，见 §7.1）+ `textSpeed`（改默认打字速度）与 `fontSize`（仅当 `DialogueBox` 未显式指定字号时生效）+ `fullscreen`（由 `Game` 订阅应用）。`autoSpeed`/`language` 当前无消费者，暂未接线。

`SettingsManager` 结构性地满足 §8.2 的 `SettingsController`（`get()` / `onChange()`），故 `SettingsMenu` 直接以它为 controller。

### 9.2 Save/Load 数据格式

`SaveData` 和 `GameStateSnapshot` 的权威类型定义见 §14.3。`SaveData` **不含 settings** —— 设置走独立持久化（§9.1），不随存档槽读写。

存档格式版本当前为 2：`GameStateSnapshot.control` 保存解释器的条件分支栈与调用栈。旧 v1 存档没有该字段，读档时按脚本 pc 重建 `ifStack`。分层角色另有可选的 `layeredScripts` 与 `CharacterState.layers`：读档先加载并注册这些脚本的声明，再切换解释器与恢复画面；声明脚本缺失时不会留下半切换状态。

### 9.3 存档流程（SaveManager）

```
Game.saveSlot(slot, thumbnail?)
  → saveManager.capture(engine, slot, thumbnail)
  → eventBus.emit('game:save', { slot })

SaveManager.capture(engine, slot, thumbnail = ''):
  1. 读取各子系统快照：script.getState() / renderer.getState() / audio.getState() /
     variableStore.dump() / ui.history?.entries() / ui.dialogueBox.currentText
  2. 若阻塞在 @say 上（getBlockedCommandType() === 'say'）且历史非空，裁掉历史末条
     （该行重放时会再次记录，避免重复）
  3. 组装 GameStateSnapshot { currentScript, scriptPC, control, variables, flags,
     bgImage, characters, layeredScripts, bgm, history, playTime }
     // control = interpreter.getControlState()，保存 ifStack / callStack
     // layeredScripts = script.getLayeredImageScripts()
  4. 取当前对话文本截取（≤30字）作为 slotLabel
  5. 构建 SaveData { version, timestamp, thumbnail, slotLabel, gameState }
  6. storage.setItem(`save_${slot}`, JSON.stringify(saveData))
     // LocalStorageProvider（同步 StorageProvider 契约）；存储不可用时写空操作
  （thumbnail 由 UIManager 在打开存档页前抓帧、经 saveGame(slot, thumbnail) 注入；
    playTime 尚未累计，暂存 0）

Game.loadSlot(slot)
  → 若 state === 'running' 先 pause()
  → saveManager.restore(engine, slot)
  → eventBus.emit('game:load', { slot })
  → finally：仅当原本在 running 且当前为 paused 时 resume()（ready/paused 不自动恢复）

SaveManager.restore(engine, slot):
  1. saveData = storage.getItem(`save_${slot}`)；空槽抛错，解析失败视为损坏
  2. migrate(saveData)：校验 version 字段，高于当前 SAVE_VERSION(2) 抛错
  3. 先快照分层声明注册表，清空后加载并校验脚本（任何失败整体回滚注册表）：
     a. script = await resourceManager.loadScript(gs.currentScript)
        // loadScript 命中缓存则直接返回，不重复 fetch / 解析
     b. 对 gs.layeredScripts 中除 currentScript 外的脚本逐个 loadScript，
        并 scriptEngine.registerLayeredImageScript(id, script)（只注册声明，不执行解释器）
     c. scriptEngine.load(gs.currentScript, script, gs.scriptPC, gs.control)
        // 传入 control 恢复分支/调用栈；旧存档缺省时重建 ifStack
        // 指令/声明冲突或 control 非法时抛出 phase: 'load' 的错误，变量/画面/音频尚未被覆盖
  4. 再恢复其余子系统状态：
     a. variableStore.restore({ variables: gs.variables, flags: gs.flags })
     b. ui.history?.restore(gs.history)
     c. renderer.setState({ bgImage: gs.bgImage, characters: gs.characters })
     d. 有 bgm → emit('audio:play', { id, type: 'bgm', loop: true }) 触发加载 buffer，
        再 audio.setState(gs.bgm)；无 bgm → emit('audio:stop', { type: 'bgm' }) + setState(null)
```

读档的资源预加载优先走 pixi `Assets` 缓存（`Assets.cache`）与 `ResourceManager.cache`，命中则跳过网络请求。版本迁移由 `migrate(saveData)` 工具函数处理，当前 v1 无需转换即可读取，未来按版本号逐级升级。存档后端当前是 `LocalStorageProvider`（Web Storage；不可用时静默降级），IndexedDB 尚未接入（见 §15.2）。`SaveManager.list()` 扫描 `save_<n>` 键并补齐 `slotCount`（默认 12）个空槽，损坏的槽位会被跳过；读档完成后 `game:load` 会让 `UIManager` 清掉旧对话与选项，脚本重放阻塞指令时重新填充。

---

## 十、插件系统

### 10.1 插件接口

```ts
interface Plugin {
  name: string;
  version: string;
  dependencies?: string[]; // 依赖的其他插件 name 列表
  install(engine: VNEngine): void;
  uninstall?(engine: VNEngine): void;
  update?(dt: number): void; // 可选逐帧更新
}
```

### 10.2 PluginManager

PluginManager 实现 `Updatable` 并注册进 `Updater`（§3.2），pixi `ticker` 每帧驱动其 `update(dt)`，在遍历已安装插件并调用 `plugin.update?()`。

```ts
class PluginManager {
  private plugins: Map<string, Plugin>;
  private installed: Plugin[]; // 已调用 install() 的插件（拓扑排序后）
  private game: VNEngine;

  register(plugin: Plugin): void; // 仅记录元信息，不调用 install；重名抛错
  unregister(name: string): void; // 调用 uninstall() + 移除
  get(name: string): Plugin | null;
  list(): Plugin[];

  // 注册所有插件后按依赖拓扑排序，依次调用 install(engine)
  loadAll(plugins: Plugin[]): void;

  update(dt: number): void; // 遍历 installed，调用 plugin.update?.(dt)
}
```

**两阶段初始化：**

```
1. register 阶段（仅记录）：
   pluginManager.register(plugin1)
   pluginManager.register(plugin2)
   ... 或直接用 pluginManager.loadAll(config.plugins ?? [])

2. loadAll 阶段（安装）：
   解析 dependencies → 拓扑排序
   → 循环依赖检测、缺失依赖报错
   → 依次调用 plugin.install(engine)
```

`Game.init()` 中调用 `loadAll(config.plugins ?? [])` 完成全部注册+安装。`register` 保留给运行时动态加载场景。

### 10.3 扩展点一览

| 扩展点   | 接入方式                                                     | 用途           |
| -------- | ------------------------------------------------------------ | -------------- |
| 命令     | `CommandRegistry.register()`                                 | 自定义脚本命令 |
| 转场     | 传入 `TweenEngine.add()` 的 `easing: EasingFn` 参数          | 自定义转场效果 |
| 特效     | 自定义 pixi `Container`（挂到 Effect 图层）/ 着色器 `Filter` | 自定义画面特效 |
| UI组件   | 继承 pixi `Container` 并实现 `UIComponent` 约定              | 自定义 UI 控件 |
| 事件监听 | `EventBus.on()`                                              | 监听引擎事件   |
| 逐帧更新 | Plugin 实现 `update(dt)`（由 Updater 驱动）                  | 插件逐帧逻辑   |

---

## 十一、性能优化策略汇总

| 策略                  | 说明                                                                                | 适用场景              |
| --------------------- | ----------------------------------------------------------------------------------- | --------------------- |
| **GPU 批渲染**        | pixi 自动合批 Sprite/Text/Graphics 绘制调用，减少 draw call                         | 立绘、粒子、大量对象  |
| **纹理图集 / 共享帧** | 多个 `Texture` 共享同一 `TextureSource`，单张大图取 frame                           | 立绘表情、spritesheet |
| **对象池**            | `AudioTrackPool` 复用 SE 音轨（默认 8 条）                                          | 高频音效              |
| **LRU 缓存**          | `ResourceCache` 对音频/脚本按条目 LRU（默认 100 条）；纹理由 pixi `Assets` 缓存     | 长剧本、多资源        |
| **pixi ticker**       | 内部用 RAF 与浏览器刷新率同步，`ticker.maxFPS` 可限帧                               | 游戏循环              |
| **deltaTime 上限**    | dt 按 1/10s 截断，防止标签页返回后跳帧                                              | 所有帧逻辑            |
| **按需/批量加载**     | `Preloader` 按 manifest 的 `scenes`/`groups` 预加载（图→音→脚本），不一次性加载全部 | 初始化/场景切换       |
| **异步解码**          | 图片由 GPU 纹理异步上传，音频 `decodeAudioData` 异步解码                            | 大尺寸 CG、长音频     |

---

## 十二、目录结构

```
src/
├── core/                          # 核心系统
│   ├── Game.ts                    # 游戏主类（持有 pixi Application）
│   ├── Updater.ts                 # 游戏循环（pixi Ticker 封装）
│   ├── EventBus.ts                # 事件总线
│   └── PluginManager.ts           # 插件管理器
│
├── renderer/                      # 渲染系统（pixi）
│   ├── Renderer.ts                # 渲染门面（LayerStack + 角色/背景/特效/tween，订阅渲染事件）
│   ├── LayerStack.ts              # 图层栈（zIndex 排序的 pixi Container）
│   ├── ScaleManager.ts            # 缩放适配（fit|stretch|fixed）
│   ├── CharacterRegistry.ts       # 角色生命周期（普通 Sprite / 分层 Container，show/hide/move/sprite）
│   ├── BackgroundManager.ts       # 背景切换（cover 铺满 + 新图覆盖 + 旧图淡出）
│   ├── EffectManager.ts           # 画面特效调度（shake/flash/snow/rain）
│   ├── spriteResolver.ts          # 立绘/背景纹理解析链（图集帧 → 散图）
│   ├── transitions.ts             # 转场名解析（parseTransition）+ fade/slide/zoom → tween 组合
│   ├── tween.ts                   # 补间引擎（由 Renderer.update(dt) 驱动）
│   ├── thumbnail.ts               # 整屏抓帧生成 JPEG data URL 缩略图
│   └── effects/                   # 画面特效实现（自定义 pixi Container）
│       ├── ShakeEffect.ts
│       ├── FlashEffect.ts
│       └── ParticleEffect.ts
│                                  # 注：富文本分段 + 打字机属 UI 子系统（见 §4.7/§8.1）
│
├── script/                        # 脚本系统
│   ├── grammar.pegjs              # Peggy 文法定义（VNScript 语法权威来源）
│   ├── parser.js                  # 自动生成（Peggy 编译 grammar.pegjs 输出）
│   ├── parser.d.ts                # 生成解析器的 TypeScript 类型声明
│   ├── Parser.ts                  # 薄封装层，parseScript() 返回 Script
│   ├── ScriptEngine.ts            # 脚本引擎（Interpreter 门面，脚本由资源系统解析并缓存）
│   ├── LayeredImageRegistry.ts    # @layeredImage 声明注册表（跨脚本累积/快照回滚）
│   ├── VariableStore.ts           # 变量与旗标存储
│   ├── ExpressionEvaluator.ts     # 表达式求值与真假判断
│   ├── Interpreter.ts             # 脚本解释器
│   ├── CommandRegistry.ts         # 命令注册表
│   ├── errors.ts                  # VNScriptError（解析/加载/运行时统一错误类型）
│   └── commands/                  # 内置命令实现
│       ├── index.ts               # 注册入口（registerBuiltinCommands）
│       ├── schema.ts              # 参数类型匹配与校验（matchArgs / 值匹配器）
│       ├── utils.ts               # 共享参数解析工具（时长/位置参数/字面量）
│       ├── state.ts               # 变量与旗标命令
│       ├── presentation.ts        # 背景/角色/音频/画面特效命令
│       └── dialogue.ts            # 对话/选项/等待/系统命令
│
├── audio/                         # 音频系统
│   ├── AudioManager.ts            # 音频管理器
│   ├── AudioTrack.ts              # 音轨
│   └── AudioTrackPool.ts          # 音轨池
│
├── resource/                      # 资源管理
│   ├── ResourceManager.ts         # 资源管理器（pixi Assets 门面，分层图层预加载）
│   ├── AssetLoader.ts             # 加载适配器（image→Texture / audio→ArrayBuffer / script→string）
│   ├── ResourceCache.ts           # LRU 缓存
│   └── Preloader.ts               # 预加载器
│
├── ui/                            # UI 组件（pixi Container + 手写控件）
│   ├── UIComponent.ts             # UI 组件基类（extends pixi Container）
│   ├── UIManager.ts               # UI 门面（对话核心 / 快捷栏 / 三个全屏页 / 确认框 / 历史）
│   ├── DialogueBox.ts             # 对话框（富文本分段 + 打字机）
│   ├── ChoicePanel.ts             # 选项面板
│   ├── MenuBar.ts                 # 右下角快捷栏（ui:open 入口）
│   ├── PagePanel.ts               # 全屏页骨架（暗化底/标题/内容区/返回按钮）
│   ├── SaveLoadMenu.ts            # 存档/读档页（缩略图卡片网格 + ScrollView）
│   ├── SettingsMenu.ts            # 设置菜单（音量/文字速度 Slider + Toggle）
│   ├── HistoryView.ts             # 对话历史（ScrollView）
│   ├── DialogueHistory.ts         # 对话历史缓冲（订阅 script:say，供 HistoryView 读取）
│   ├── ConfirmDialog.ts           # 确认弹窗（模态 backdrop）
│   ├── overlay.ts                 # 面板共用绘制助手（backdrop/panel/button）
│   ├── richtext.ts                # 富文本分段（纯函数）
│   ├── textLayout.ts              # 文本布局（纯函数）
│   ├── typewriter.ts              # 打字机状态机（纯逻辑）
│   ├── theme.ts                   # UI 主题令牌、默认主题与深合并
│   ├── uiLayout.ts                # 屏幕空间 UI 缩放/紧凑度布局计算
│   └── controls/                  # 通用控件（纯手写，不使用 @pixi/ui）
│       ├── Slider.ts              # 横向滑动条
│       ├── Toggle.ts              # 两态开关
│       └── ScrollView.ts          # 遮罩裁剪 + 垂直滚动
│
├── input/                         # 输入管理
│   └── InputManager.ts            # 输入事件分发（pixi Federated Events）
│
├── settings/                      # 设置子系统（全局独立持久化）
│   └── SettingsManager.ts         # 设置加载/校验/持久化 + game:settings 广播
│
├── save/                          # 存档系统
│   ├── SaveManager.ts             # 存档管理器
│   └── SaveStorage.ts             # 存储后端（StorageProvider + LocalStorageProvider）
│
├── game/                          # 演示入口专用逻辑
│   ├── demoManifest.ts            # 演示剧本的资源清单
│   ├── designResolution.ts        # 启动期设计分辨率选择（触摸小屏 640×360）
│   └── fullscreenHint.ts          # 触摸横屏全屏引导条
│
├── types/                         # 共享类型定义
│   ├── engine.ts                  # 引擎核心类型
│   ├── script.ts                  # 脚本相关类型
│   ├── resource.ts                # 资源相关类型
│   ├── save.ts                    # 存档相关类型
│   ├── text.ts                    # 富文本/打字机/文本布局类型
│   └── events.ts                  # 事件类型定义
│
├── utils/                         # 工具函数
│   ├── APIHelper.ts               # DOM/全局 API 访问 seam（见下方契约）
│   └── easing.ts                  # 缓动函数集
│
├── main.ts                        # 入口
```

**DOM / 全局 API 访问契约：** 业务代码原则上经 `src/utils/APIHelper.ts` 访问 `window` / `document` / `localStorage` / `requestAnimationFrame` / `performance` / `ResizeObserver` / `matchMedia` / `visualViewport`，不直接引用，以保证 node / SSR / 隐私模式下的兼容性，并让测试用 `vi.stubGlobal` 集中打桩。当前例外：`src/main.ts` 在 DEV 下把引擎挂到 `window.__vnGame` 供控制台调试；`SaveLoadMenu` 在浏览器端用 `document` / `Image` 解码缩略图 data URL（node 测试环境跳过）。该模块以具名函数导出，附带的降级语义：

| 函数                      | 语义                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createAudioContext()`    | 建 `AudioContext`（含 `webkitAudioContext` 回落）；均为缺时抛 `TypeError`                                                                                |
| `getStorage()`            | 返回 Web Storage；不可用（缺失/访问抛错）→ `null`                                                                                                        |
| `getDevicePixelRatio()`   | 无 `window` → `1`                                                                                                                                        |
| `getElementById(id)`      | 无 `document` → `null`                                                                                                                                   |
| `getViewportSize()`       | `{ innerWidth, innerHeight }`；无 `window` → `{ 0, 0 }`                                                                                                  |
| `getDocumentSize()`       | `documentElement.clientWidth/clientHeight`；无 `document` 或根元素 → `{ 0, 0 }`                                                                          |
| `getVisualViewportSize()` | `visualViewport.width/height`；不可用 → `{ 0, 0 }`                                                                                                       |
| `getParentElement(el)`    | 返回 `parentElement`；非 DOM 节点或无父节点 → `null`                                                                                                     |
| `getElementSize(el)`      | `{ clientWidth, clientHeight }`；缺失或任一维 ≤ 0 → `null`                                                                                               |
| `matchesMediaQuery(q)`    | `window.matchMedia(q).matches`；无 `matchMedia` → `false`                                                                                                |
| `observeViewport(t,cb)`   | 订阅 ResizeObserver(宿主) / window resize、orientationchange、load、pageshow / visualViewport.resize / DPR 变化；返回幂等 teardown，无 `window` → 空操作 |
| `now()`                   | `performance.now()`；无 `performance` → `Date.now()`                                                                                                     |
| `requestFrame(cb)`        | 无 `requestAnimationFrame` → **抛描述性 `Error`**（不回落 `setTimeout`）                                                                                 |
| `cancelFrame(handle)`     | 无 `cancelAnimationFrame` → 空操作                                                                                                                       |
| `scheduleFrame(cb)`       | 下一帧执行一次；无 rAF 时同步执行回调并返回空取消函数（用于合并视口事件）                                                                                |
| `isFullscreen()`          | 无 `document` → `false`                                                                                                                                  |
| `isFullscreenSupported()` | 无 `document` 或缺 `requestFullscreen` → `false`                                                                                                         |
| `setFullscreen(on)`       | 无 `document` 或不支持 → 空操作；拒绝的 Promise 一律 `.catch` 吞掉                                                                                       |
| `observeFullscreen(cb)`   | 订阅 `fullscreenchange`；返回幂等 teardown，无 `document` → 空操作                                                                                       |

`requestFrame` 刻意**不**回落到 `setTimeout`：缺 rAF 的环境本就跑不了帧循环，静默空转会把 node 进程钉住。`LocalStorageProvider`（`save/SaveStorage.ts`）经 `getStorage()` 取存储，不可用时静默降级（读→`null`、写空操作、`keys()`→`[]`）。

---

## 十三、数据流

### 13.1 脚本执行流

```
用户点击继续
  → InputManager 分发 click 事件
  → EventBus 发送 'input:click'
  → Interpreter.state: 'waiting' → 'running'
  → Interpreter.step()
    → CommandRegistry.execute(cmd, ctx)
      → 例如 SayCommand:
        → EventBus 发送 'script:say' { speaker, text, mode, voice?, speed? }
        → DialogueBox（UI 子系统）订阅后逐字显示 → 完成后 state → 'waiting'
  → 循环...
```

命令只发事件、不直接调用其他子系统：`@show/@hide/@bg/@effect` 等命令发渲染事件，Renderer 订阅后改画面。

### 13.2 渲染流

```
pixi app.ticker（内部用浏览器 RAF 驱动）
  → ticker 回调 tick(ticker)
    → Updater.update(dt)          // dt = ticker.deltaMS/1000，clamp 1/10s
      → Renderer.update(dt)
        → TweenEngine.update(dt)  // 转场/移动补间推进（毫秒时长，内部按 dt 秒折算）
        → EffectManager.update(dt) // 屏幕震动、粒子
      → AudioManager.update(dt)   // 淡入淡出
      → PluginManager 各插件 update
    → pixi 自动渲染 app.stage（GPU 批渲染，无需手写 draw）
    → EventBus 发送 'render:frame'
```

### 13.3 资源加载流

```
Game.init(config)
  → ResourceManager(eventBus, config.assets)
  → preloadScripts(config.scripts):
      for id of config.scripts:
        script = await resourceManager.loadScript(id) // fetch → Parser → 预加载分层图层
      仅首个脚本 → scriptEngine.load(首个脚本 id, 首个脚本)
  → 若调用 preloadScene / loadGroup（不由 Game.init 自动触发）：
      Preloader 按图→音→脚本顺序并发加载
      每完成一项 → EventBus 发送 'resource:progress'
      全部完成 → EventBus 发送 'resource:ready'
  → Game.start()
```

### 13.4 存档/读档流

```
存档:
  UI点击存档槽
    → SaveLoadSlot.onClick()
    → UIManager 覆盖确认 → Game.saveSlot(slot, thumbnail)
      （thumbnail 在打开存档页前由 captureThumbnail 抓取并缓存）
    → SaveManager.capture(engine, slot, thumbnail)
      → 遍历各子系统收集快照（script/renderer/audio/variableStore/history/当前对话）
      → 阻塞在 @say 上时裁掉历史末条（重放会再次记录）
      → 组装 GameStateSnapshot（含 layeredScripts / control）→ 构建 SaveData
      → LocalStorageProvider 持久化
    → EventBus 发送 'game:save' → UIManager 刷新存档卡片

读档:
  UI点击读档槽
    → SaveLoadSlot.onClick()
    → Game.loadSlot(slot)
      → 若在运行则先 pause()
      → SaveManager.restore(engine, slot)
        → 从存储读取 SaveData（空槽/损坏/版本过新均抛错）
        → 快照/清空分层注册表，加载 currentScript 与 layeredScripts 并注册声明
        → scriptEngine.load(currentScript, script, scriptPC, control)
        → variableStore.restore({ variables, flags })
        → ui.history.restore(snapshot.history)
        → renderer.setState({ bgImage, characters })
        → 有 bgm：emit('audio:play') 触发加载后 audio.setState；无则 emit('audio:stop')
      → EventBus 发送 'game:load'（UIManager 据此清掉旧对话/选项）
      → finally：原本在运行且当前暂停时 resume()
```

---

## 十四、关键类型定义

### 14.1 引擎核心类型

```ts
// types/engine.ts
// 注：src/types/*.ts 已按本目标形态实现；以 pixi 类型替换原有 Canvas 专用接口
//（Layer/Sprite/Texture/SpriteEffect/Transition 等）。

interface GameConfig {
  canvas?: HTMLCanvasElement; // 可选：缺省时由 pixi Application 自建 canvas
  width: number; // 逻辑/设计分辨率，运行期不随视口变化
  height: number; // 逻辑/设计分辨率，运行期不随视口变化
  scaleMode: 'fit' | 'stretch' | 'fixed';
  fps: number; // 映射到 app.ticker.maxFPS
  scripts: string[]; // 启动时预加载的脚本 id 列表
  assets: AssetManifest;
  plugins?: Plugin[];
  theme?: DeepPartial<UITheme>; // 可选 UI 主题覆盖；缺省用内置暖调暗色主题
  responsive?: boolean; // 缺省：自建 canvas 为 true；传入 canvas 为 false
}

interface AssetManifest {
  images: Record<string, string>;
  audio: Record<string, string>;
  scripts: Record<string, string>;
  spritesheets: Record<string, SpritesheetConfig>;
  scenes?: Record<string, ResourceGroupConfig>; // 供 preloadScene 使用（见 §6.4）
  groups?: Record<string, ResourceGroupConfig>; // 供 loadGroup 使用
}

interface SpritesheetConfig {
  url: string;
  frames: Record<string, [number, number, number, number]>;
}

// 可被打开/关闭的内置 UI 面板（§8.2）
type UiPanel = 'settings' | 'history' | 'save' | 'load';

// 事件类型（string → 泛型映射）
interface EngineEvents {
  'script:command': { cmd: string; args: Record<string, unknown> };
  'script:choice': { choices: Choice[]; mode?: 'adv' | 'nvl' };
  'script:say': {
    speaker: string;
    text: string;
    mode: 'adv' | 'nvl';
    voice?: string;
    speed?: number;
  };
  'script:clear': {};
  'script:choice:selected': { label: string };
  'script:wait:done': {};
  'script:end': {};
  'script:error': {
    message: string;
    phase: ScriptErrorPhase;
    script: string;
    line?: number;
    command?: string;
  };
  'render:frame': { dt: number };
  'character:show': {
    id: string;
    position: Position;
    sprite?: string;
    layers?: Record<string, string | null>; // 分层角色的完整组状态
    transition?: string;
    duration?: number;
  };
  'character:hide': { id: string; transition?: string; duration?: number };
  'character:move': {
    id: string;
    position: Position;
    duration?: number;
    easing?: string;
  };
  'character:sprite': {
    id: string;
    sprite?: string;
    layers?: Record<string, string | null>;
    transition?: string;
    duration?: number;
  };
  'bg:change': { id: string; transition?: string; duration?: number };
  'audio:play': {
    id: string;
    type: 'bgm' | 'se' | 'voice' | 'ambient';
    loop?: boolean;
    loopCount?: number;
    fadeIn?: number;
    volume?: number;
  };
  'audio:stop': {
    id?: string;
    type: 'bgm' | 'se' | 'voice' | 'ambient';
    fadeOut?: number;
  };
  'effect:play': {
    type: 'shake' | 'flash' | 'snow' | 'rain';
    duration?: number;
    intensity?: number;
    color?: string;
    density?: number;
  };
  'effect:stop': {};
  'game:save': { slot: number };
  'game:load': { slot: number };
  'game:init': {};
  'game:start': {};
  'game:destroy': {};
  'game:pause': {};
  'game:resume': {};
  'game:settings': { key: keyof Settings; value: unknown }; // 逐键派发（见 §9.1）
  'input:click': { x: number; y: number };
  'input:hover': { x: number; y: number };
  'input:skip': {}; // 打字机进行中点击：跳过/完成当前打字，而非推进对话
  'ui:open': { panel: UiPanel }; // 打开某个面板（互斥：先关闭其它面板）
  'ui:close': { panel?: UiPanel }; // 关闭面板；缺省关闭全部
  'resource:progress': { loaded: number; total: number; percent: number };
  'resource:ready': {};
}
```

渲染子系统相关类型：

```ts
// 位置关键字与 doc/dsl/reference.md 中 @show 的位置参数对齐（占比表见 §4.3）：
// farLeft/left/center/right/farRight 为屏内五档，offLeft/offRight 在屏幕外
type PositionKeyword =
  'farLeft' | 'left' | 'center' | 'right' | 'farRight' | 'offLeft' | 'offRight';
type Position = PositionKeyword | { x: number; y: number };
type ScaleMode = 'fit' | 'stretch' | 'fixed';
type EasingFn = (t: number) => number; // t ∈ [0, 1]

interface CharacterState {
  id: string;
  // 普通立绘：画面上那张立绘的名字；分层角色省略（见 §4.3）
  spriteId?: string;
  position: Position; // 最近一次请求的位置（补间中途也按目标位置记账）
  opacity: number; // 当前 alpha（0-1）；视图还没建好时为请求的目标值
  // 分层角色的完整组状态；null 表示该组不显示
  layers?: Record<string, string | null>;
}

/** 渲染子系统快照（存档/读档） */
interface RendererState {
  bgImage: string | null;
  characters: CharacterState[];
}

interface IRenderer {
  update(dt: number): void;
  getState(): RendererState;
  setState(state: RendererState): void;
  // 单个角色的当前状态；未显示时为 null（脚本 handler 合并分层状态用）
  getCharacterState(id: string): CharacterState | null;
  // 画布尺寸变化时由 Game 调用，内部转发给 ScaleManager（见 §4.1/§4.8）
  resize(size: { width: number; height: number }): void;
  // 屏幕空间 UI 层（Renderer 预建，恒存在），供 UIManager 挂载 root（见 §8.1）
  getUILayer(): Container;
  // 场景根容器（bg/chara/effect 图层的父级），供场景整体操作
  getSceneRoot(): Container;
  // 整屏抓帧根（含场景与 UI），供存档缩略图（见 §9.3）
  getCaptureTarget(): Container;
  // 场景画面在屏幕上的矩形（缩放/居中后），供 UI 对齐画面宽度（见 §4.8/§8.1）
  getSceneFrame(): SceneFrame;
  // 屏幕坐标 → 场景逻辑坐标，复用渲染的同一换算（见 §4.8）；供 InputManager 使用（§8.3）
  toLogical(point: PointData): { x: number; y: number };
  destroy(): void;
}

// 音频子系统契约（§7）；四个音量 setter 由 Settings 经 game:settings 驱动（§7.1）
interface IAudioManager {
  update(dt: number): void;
  pause(): void;
  resume(): void;
  getState(): { id: string; progress: number } | null;
  setState(state: { id: string; progress: number } | null): void;
  setMasterVolume(volume: number): void;
  setBgmVolume(volume: number): void;
  setSeVolume(volume: number): void;
  setVoiceVolume(volume: number): void;
  destroy(): void;
}

// 引擎门面：构造注入各子系统，作为脚本/插件的上下文（见 §3.1）
interface VNEngine {
  app: Application;
  eventBus: EventBus<EngineEvents>;
  plugins: IPluginManager;
  variableStore: VariableStore;
  script: ScriptEngine;
  resource: IResourceManager;
  renderer: IRenderer;
  audio: IAudioManager;
  input: IInputManager;
  save: ISaveManager;
  settings: SettingsManager; // 全局持久化 + game:settings 广播（见 §9.1）
  ui: UIManager | null;
  destroy(): void;
  pause(): void;
  resume(): void;
  saveGame(slot: number, thumbnail?: string): void;
  loadGame(slot: number): void;
}
```

### 14.2 脚本类型

```ts
// types/script.ts

interface Script {
  name: string;
  commands: Command[];
  labels: Map<string, number>; // 标签名 → commands 索引
  metadata: Record<string, string>; // @author / @version / @title 的原始字符串值
  layeredImages: Map<string, LayeredImageDecl>; // @layeredImage 声明
}

interface Command {
  type: string; // 指令名，不带 @
  args: Record<string, unknown>; // 通用指令以 "0"、"1" … 为位置参数键（见 doc/dsl/internals.md）
  line: number;
}

interface ScriptContext {
  engine: VNEngine;
  interpreter: Interpreter;
  store: VariableStore;
}

interface Choice {
  text: string;
  label: string; // 跳转标签
  condition?: ExpressionNode; // @choice 的 if 条件表达式树（见 doc/dsl/language.md 的「表达式」）
  enabled?: boolean; // 由 choice handler 求值 condition 后填入；UI 据此置灰不可点
}
```

### 14.3 存档类型

```ts
// types/save.ts

interface SaveData {
  version: number; // 存档格式版本（用于迁移）
  timestamp: number; // 存档时间戳
  thumbnail: Blob | string; // 当前写入 JPEG data URL 字符串；Blob 预留给将来的 IndexedDB 后端
  slotLabel: string; // 存档标签（当前对话文本截取 ≤30 字）
  gameState: GameStateSnapshot;
  // 注：不含 settings —— 设置走独立持久化（见 §9.1）
}

interface GameStateSnapshot {
  currentScript: string;
  scriptPC: number; // 阻塞期即阻塞命令下标（见 §5.5 getPc 语义），读档会重放该命令
  control?: ControlState; // ifStack/callStack；v1 旧存档缺省
  variables: Record<string, unknown>;
  flags: string[];
  bgImage: string | null; // ↓ 两项即 RendererState（见 §14.1）
  characters: CharacterState[];
  layeredScripts?: string[]; // 提供分层声明的脚本 id；读档时静默重注册
  bgm: { id: string; progress: number } | null;
  history: DialogueEntrySnapshot[];
  playTime: number; // 累计游玩时间（毫秒）
}
```

`GameStateSnapshot.characters` 复用 `CharacterState[]`（`position: Position`），与渲染层 `RendererState` 的
字段一致，`renderer.setState(snapshot.characters)` 可直接赋值、`tsc` 通过（此前的类型缺口已消除）。
`thumbnail` 已接线（打开存档页前从 `app.stage` 整屏抓帧，宽 320px、按整屏比例缩放的 JPEG data URL，如 745×264 手机横屏约 320×113；包含黑边、对话框与快捷栏）；`playTime` 仍未累计。存档后端当前是 `LocalStorageProvider`（`StorageProvider` 同步契约），本地存储不可用时读为 `null`、写为空操作、槽位列表为空；IndexedDB 计划见 §15.2。

---

## 十五、扩展与演进方向

### 15.1 第一阶段（MVP）

- [x] PixiJS v8 渲染管线（图层栈 + 精灵 + 纹理）
- [x] 脚本解析与解释执行
- [x] 基础命令集（bg/show/hide/say/choice/jump）
- [x] 对话框与选项 UI
- [x] BGM/SE 音频播放
- [x] 资源加载与缓存
- [x] 存档/读档（localStorage）

### 15.2 第二阶段

- [x] 转场特效系统（fade/slide/zoom，`renderer/transitions.ts`）
- [x] 画面特效（震动、闪光、粒子）
- [ ] 自动/快进模式
- [x] 对话历史/回看（`DialogueHistory` 生产、`HistoryView` 展示，对注入的 `getEntries` 契约编程）
- [x] 设置菜单（音量、文字速度等；`SettingsMenu`，`@pixi/ui` → 手写 Slider/Toggle）
- [x] 设置持久化（`SettingsManager`，全局独立一份 + `game:settings` 广播；音量/文字速度/字号/全屏已接线，其中 `fontSize` 不入存储）
- [x] 存读档页与确认弹窗（`SaveLoadMenu` / `ConfirmDialog`；`SaveManager` 已接线，缩略图与历史记录均已接入）
- [ ] 页面隐藏时自动暂停循环（`ticker.stop`）
- [ ] 多语言支持
- [ ] IndexedDB 存档

### 15.3 第三阶段

- [ ] 视觉编辑器（Electron / Web）
- [ ] Live2D / Spine 骨骼动画支持
- [ ] 视频播放（背景/事件CG）
- [ ] 自定义着色器特效（pixi Filter / Shader）
- [ ] 脚本热重载（HMR）
- [ ] 性能分析面板（DevTools）

---

## 十六、设计决策记录

| 决策       | 选择                                        | 原因                                                  |
| ---------- | ------------------------------------------- | ----------------------------------------------------- |
| 渲染方案   | PixiJS v8（WebGL/WebGPU）                   | 场景图/批渲染/纹理缓存成熟，替代手写 Canvas 2D        |
| 文字方案   | pixi `Text` + 引擎侧富文本分段              | Canvas 同步渲染，避免 DOM-vs-WebGL 分层同步问题       |
| UI 方案    | pixi `Container` 组件 + 手写通用控件        | 帧同步一致，无 DOM 布局抖动；控件轻量可测，免额外依赖 |
| 音频方案   | Web Audio API                               | 精确控制，多音轨混音                                  |
| 脚本格式   | 自定义 `.vns`                               | 简洁，面向 VN 场景优化                                |
| 状态管理   | 各子系统分散持有，`SaveManager` 汇总快照    | 不设集中 GameState，子系统可独立测试与序列化          |
| 资源加载   | pixi `Assets`（`AssetManifest` 为真源）     | 统一纹理缓存/图集/加载进度，Audio 走 fetch+解码       |
| 转场/特效  | 基于 ticker 的 tween + 自定义 `Container`   | 无需额外动画库，对齐现有 `EasingFn`                   |
| 通信方式   | EventBus                                    | 模块解耦，可测试                                      |
| 资源解码   | pixi `Assets` 异步上传为 GPU 纹理           | 图片异步解码，不阻塞主线程                            |
| 存档格式   | JSON + Web Storage（LocalStorageProvider）  | 同步简单可读；IndexedDB 预留容量扩展                  |
| 设置持久化 | 全局独立一份（`settings` 单键），不入存档槽 | 玩家设置跨存档生效，不随读档回退（§9.1）              |
| DOM 访问   | 统一经 `utils/APIHelper.ts`                 | node/SSR/隐私模式降级确定，测试集中打桩（§12）        |
| 模块化     | 引擎纯 TS                                   | 可测试，可移植                                        |

---

_本文档为 VNEngine 架构设计初始版本，随开发迭代持续更新。_

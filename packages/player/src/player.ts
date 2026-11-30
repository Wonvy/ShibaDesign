import type {
  PlayerAnimation,
  PlayerBackdrop,
  PlayerHandle,
  PlayerLayer,
  PlayerLink,
  PlayerOptions,
  PlayerOverlayOpen,
  PlayerPart,
  PlayerPiece,
  PlayerScroll,
  PlayerSlide,
  PlayerSound,
  PlayerState,
  PlayerStrip,
  PlayerTransition,
  PresentationData,
} from './types';

/**
 * HTML5 播放器。用浏览器原生的 Web Animations API 播放一份编译好的演示稿。
 *
 * ⚠️ 这个函数必须完全自给自足：函数体里不能引用函数外面的任何变量、函数或导入（类型除外）。
 * 导出成网页时，我们是把这个函数的源码原样写进 HTML 里的（见 export.ts），
 * 它在那里独立运行，外面什么都没有。需要的辅助函数一律定义在函数内部。
 *
 * 每个图层是三层嵌套的元素，各管一件事，互不干扰：
 *   mover  整体平移（飞入飞出），以及混合模式、显示与隐藏
 *   layer  把图层摆到幻灯片上的固定位置（"平滑"切换时补间的就是它）
 *   fx     以图层中心为原点的效果：缩放、旋转、透明度、裁剪
 * 这些元素都带着 data-shiba 标记（frame、slide、mover、layer、fx），图层内容带着 data-layer（图层 id）。
 * 拆开播放的文字（PlayerLayer.parts）：fx 里是一个 parts 容器，每部分又是两层——part（这一部分的位置和平移、显示与隐藏）、
 * pfx（以这一部分中心为原点的效果），内容带着 data-layer（部分的 id）。整个图层的动画照样作用于外面的三层。
 * 部分有不跟着它动的裁剪（PlayerPart.clip）时，part 外面再包一层 pclip（铺满图层盒子，clip-path 是那个轮廓）。
 * 导出视频时按这些标记读出每一帧的画面（见 record.ts），所以改结构时两边要一起改。
 *
 * 原型：热区（data-link）是透明的方块，同一个对象的几条交互（点击、悬停、按下、拖动）共用一个。
 * 换样子（悬停、按下状态）的内容放在对象所在图层的 fx 里，平时不显示；弹窗是另一个画板，盖在当前页上面；
 * 会滚动的画框在 fx 里有一个能滚动的区域（data-shiba="scroll"）。这些录视频时都用不到（录像不编这些）
 *
 * 触屏上左右滑动翻页：往左滑前进、往右滑回到上一页（舞台的 touch-action 不让浏览器拿横向的滑动去滚动页面）。
 *
 * 平时按真实时间播放。options.manual 为 true 时时间不走，由 advance() 一点点推进，
 * 定时器和动画都按这个虚拟的时钟走：导出视频就是推进一帧、读一帧。
 */
export function runPlayer(root: HTMLElement, data: PresentationData, options: PlayerOptions = {}): PlayerHandle {
  interface LayerView {
    data: PlayerLayer;
    mover: HTMLElement;
    layer: HTMLElement;
    fx: HTMLElement;
    /** 背景模糊的元素（在图层内容下面，效果动画也作用在它上面）；没有背景模糊时没有 */
    backdrop?: HTMLElement;
    /** 图层内容：<img>，或者装着内联 SVG 的元素 */
    image: HTMLElement;
    /** 这一层的原型热区的容器（盖在所有图层上面，跟着这一层显示隐藏、移动）；没有热区时没有 */
    hot?: HTMLElement;
    /** 拆开播放的文字的各部分；没拆时没有 */
    parts?: Map<string, PartView>;
    /** 会滚动的画框：滚动的内容（跟着滚的热区、换样子放进它）；不滚动时没有 */
    scrollContent?: HTMLElement;
    /** 胶片的那一列格子（PlayerLayer.strip）；没有胶片时没有 */
    cells?: HTMLElement;
  }
  interface PartView {
    mover: HTMLElement;
    fx: HTMLElement;
    backdrop?: HTMLElement;
    /** 胶片的那一列格子（PlayerPart.strip）；没有胶片时没有 */
    cells?: HTMLElement;
  }
  interface SlideView {
    data: PlayerSlide;
    /** 负责把幻灯片缩放到适合窗口的外框 */
    frame: HTMLElement;
    /** 幻灯片本身；切换效果作用在它上面 */
    el: HTMLElement;
    layers: Map<string, LayerView>;
    /** 换样子的内容，按热区编号（PlayerLink 在 links 里的下标） */
    swaps: Map<number, HTMLElement>;
  }
  interface OverlayView {
    view: SlideView;
    /** 整个弹窗（压暗的底和画板），关掉时移除 */
    box: HTMLElement;
    shade: HTMLElement;
    spec: PlayerOverlayOpen;
  }
  interface Running {
    timer: number;
    animations: Animation[];
    done: boolean;
    /** 一直重复到下一次前进：不算"正在播"，前进时停下 */
    loop: boolean;
    begin(): void;
    end(): void;
  }

  const doc = root.ownerDocument;
  const EASE = 'cubic-bezier(0.65, 0, 0.35, 1)';
  const stage = doc.createElement('div');
  stage.tabIndex = 0;
  stage.style.cssText =
    'position:absolute;inset:0;overflow:hidden;background:#000;outline:none;user-select:none;-webkit-user-select:none;cursor:default;touch-action:pan-y pinch-zoom;';
  const counter = doc.createElement('div');
  counter.style.cssText =
    'position:absolute;right:14px;bottom:10px;z-index:10;font:12px/1 system-ui,sans-serif;color:#fff;opacity:.45;pointer-events:none;text-shadow:0 0 3px #000;';
  if (options.counter === false) counter.style.display = 'none';
  stage.appendChild(counter);
  if (data.fonts) {
    // @font-face 放在哪里都对整个页面生效；放在舞台里，播放器关掉时跟着移除
    const fonts = doc.createElement('style');
    fonts.textContent = data.fonts;
    stage.appendChild(fonts);
  }
  root.appendChild(stage);

  // ───────────── 声音 ─────────────
  // 背景音乐从头放到尾、循环；每页的声音在这一页出现时（或者等它的 delay）放，翻走时停，设了 across 时连着放几页；
  // 动画开始时放它带的声音，翻页时停（keep 的接着放完）；一页的声音可以循环到停（loop）。
  // 声音可以剪掉头尾（start、end，循环时只在这一段里循环）、淡入淡出（fadeIn、fadeOut）：
  // 一个每 40 毫秒走一次的计时器管放到哪里停、怎么淡。浏览器不让没点过页面就出声（导出的网页刚打开时）：
  // 放不出来的等第一次点击、按键时再放
  const muted = !!options.manual || !!options.muted;
  interface Playing {
    audio: HTMLAudioElement;
    spec: PlayerSound;
    loop: boolean;
    /** 剪辑的起点、终点，秒 */
    from: number;
    to: number;
    /** 循环过一遍了（只在第一遍淡入） */
    looped: boolean;
  }
  let music: Playing | null = null;
  let slideSound: Playing | null = null;
  /** 这一页的声音是从第几页开始放的、连着放几页（还在等 delay 的也算） */
  let slideSoundFrom = -1;
  let slideSoundAcross = 1;
  let slideSoundTimer = 0;
  /** 动画带的声音 */
  let effectSounds: Playing[] = [];
  const active: Playing[] = [];
  /** 等用户点一下再放的声音 */
  const blocked: Playing[] = [];
  let ticker = 0;
  const unit = (v: number): number => Math.min(1, Math.max(0, v));
  function makeSound(spec: PlayerSound, loop: boolean): Playing {
    const audio = doc.createElement('audio');
    audio.src = spec.src;
    audio.preload = 'auto';
    const from = Math.max(0, (spec.start || 0) / 1000);
    const to = spec.end && spec.end > (spec.start || 0) ? spec.end / 1000 : Infinity;
    // 没剪过的循环交给浏览器；剪过的由计时器拉回起点
    audio.loop = loop && from === 0 && to === Infinity;
    audio.volume = spec.fadeIn ? 0 : unit(spec.volume);
    const playing: Playing = { audio, spec, loop, from, to, looped: false };
    if (from > 0) {
      if (audio.readyState >= 1) audio.currentTime = from;
      else audio.addEventListener('loadedmetadata', () => (audio.currentTime = from), { once: true });
    }
    return playing;
  }
  function tick(): void {
    for (const p of active.slice()) {
      const a = p.audio;
      if (a.paused) continue;
      const t = a.currentTime;
      if (t >= p.to - 0.02) {
        if (p.loop) {
          a.currentTime = p.from;
          p.looped = true;
        } else {
          stopSound(p);
          continue;
        }
      }
      const end = p.to !== Infinity ? p.to : isFinite(a.duration) ? a.duration : Infinity;
      let k = 1;
      const fadeIn = (p.spec.fadeIn || 0) / 1000;
      const fadeOut = (p.spec.fadeOut || 0) / 1000;
      if (fadeIn > 0 && !p.looped) k = Math.min(k, (t - p.from) / fadeIn);
      if (fadeOut > 0 && !p.loop && end !== Infinity) k = Math.min(k, (end - t) / fadeOut);
      a.volume = unit(p.spec.volume) * unit(k);
    }
  }
  function playSound(p: Playing): void {
    if (active.indexOf(p) < 0) active.push(p);
    if (!ticker) ticker = window.setInterval(tick, 40);
    const started = p.audio.play();
    if (started && typeof started.catch === 'function') {
      started.catch(() => {
        if (blocked.indexOf(p) < 0) blocked.push(p);
      });
    }
  }
  function stopSound(p: Playing | null): void {
    if (!p) return;
    p.audio.pause();
    const at = active.indexOf(p);
    if (at >= 0) active.splice(at, 1);
    const waiting = blocked.indexOf(p);
    if (waiting >= 0) blocked.splice(waiting, 1);
    if (active.length === 0 && ticker) {
      window.clearInterval(ticker);
      ticker = 0;
    }
  }
  /** 用户点了、按了键：刚才没放出来的现在放 */
  function unblockSounds(): void {
    if (blocked.length === 0) return;
    const pending = blocked.splice(0, blocked.length);
    for (const p of pending) if (active.indexOf(p) >= 0) playSound(p);
  }
  /** 动画开始时放它带的声音（录视频时不出声，告诉录像的人什么时候放了什么） */
  function playEffectSound(spec: PlayerSound): void {
    if (options.onSound) options.onSound(spec, manual ? clockNow : Date.now());
    if (muted) return;
    const p = makeSound(spec, false);
    effectSounds.push(p);
    playSound(p);
  }
  /** 翻到第 index 页：动画的声音停；这一页的声音还在连着放的范围里就接着放，否则停，放这一页自己的 */
  function slideSoundsFor(index: number): void {
    // 动画的声音翻页时停，keep 的接着放完（放完时计时器自己停）
    for (const p of effectSounds) if (!p.spec.keep) stopSound(p);
    effectSounds = effectSounds.filter((p) => p.spec.keep && active.indexOf(p) >= 0);
    const sound = data.slides[index]!.sound;
    const keep = !sound && slideSoundFrom >= 0 && index >= slideSoundFrom && index < slideSoundFrom + slideSoundAcross;
    if (keep) return;
    if (slideSoundTimer) cancelLater(slideSoundTimer);
    slideSoundTimer = 0;
    stopSound(slideSound);
    slideSound = null;
    slideSoundFrom = -1;
    if (!sound) return;
    slideSoundFrom = index;
    slideSoundAcross = Math.max(1, sound.across || 1);
    if (muted) return;
    const start = (): void => {
      slideSoundTimer = 0;
      slideSound = makeSound(sound, !!sound.loop);
      playSound(slideSound);
    };
    if (sound.delay && sound.delay > 0) slideSoundTimer = later(start, sound.delay);
    else start();
  }
  function stopAllSounds(): void {
    if (slideSoundTimer) cancelLater(slideSoundTimer);
    slideSoundTimer = 0;
    for (const p of active.slice()) stopSound(p);
    music = null;
    slideSound = null;
    effectSounds = [];
  }
  if (!muted && data.soundtrack) {
    music = makeSound(data.soundtrack, true);
    playSound(music);
  }

  let slideIndex = -1;
  let stepIndex = 0;
  /** 原型里点热区跳过的页，"返回"时回到最近的一个 */
  const visited: number[] = [];
  /** 开着的弹窗，最上面的在最后 */
  let overlays: OverlayView[] = [];
  let current: SlideView | null = null;
  let running: Running[] = [];
  let transition: { finish(): void } | null = null;
  let destroyed = false;
  /** 自动翻页的定时器 */
  let advanceTimer = 0;

  const matrixCss = (m: readonly number[]): string => `matrix(${m.join(',')})`;
  let contentCount = 0;

  // ───────────── 时钟 ─────────────

  const manual = !!options.manual;
  /** 虚拟时钟的当前时刻，毫秒 */
  let clockNow = 0;
  let timerCount = 0;
  let timers: { id: number; at: number; run: () => void }[] = [];
  /** 由虚拟时钟驱动的动画：开始时刻和总时长 */
  let clocked: { animation: Animation; start: number; length: number }[] = [];

  function later(run: () => void, ms: number): number {
    if (!manual) return window.setTimeout(run, ms);
    const id = ++timerCount;
    timers.push({ id, at: clockNow + ms, run });
    return id;
  }

  function cancelLater(id: number): void {
    if (!manual) window.clearTimeout(id);
    else timers = timers.filter((timer) => timer.id !== id);
  }

  /** 播一段动画。虚拟时钟下先停住，由 advance() 设置它的进度 */
  function animate(el: Element, frames: Keyframe[], timing: KeyframeAnimationOptions): Animation {
    const animation = el.animate(frames, timing);
    if (manual) {
      animation.pause();
      animation.currentTime = 0;
      const iterations = timing.iterations === undefined ? 1 : timing.iterations;
      clocked.push({ animation, start: clockNow, length: (Number(timing.duration) || 0) * iterations });
    }
    return animation;
  }

  /** 按虚拟时钟设置每段动画的进度；到头的让它结束（finished 随之兑现，后面的步骤照常接上） */
  function syncAnimations(): void {
    const keep: typeof clocked = [];
    for (const entry of clocked) {
      const { animation } = entry;
      // 已经被直接播完或者取消了
      if (animation.playState === 'finished' || animation.playState === 'idle') continue;
      const elapsed = clockNow - entry.start;
      if (elapsed >= entry.length) animation.finish();
      else {
        animation.currentTime = elapsed;
        keep.push(entry);
      }
    }
    clocked = keep;
  }

  /** 把虚拟时钟往前推 ms 毫秒，途中到期的定时器按时刻先后执行 */
  function advance(ms: number): void {
    if (!manual || destroyed) return;
    const target = clockNow + Math.max(0, ms);
    for (;;) {
      let due: (typeof timers)[number] | null = null;
      for (const timer of timers) if (timer.at <= target && (!due || timer.at < due.at)) due = timer;
      if (!due) break;
      const fire = due;
      timers = timers.filter((timer) => timer !== fire);
      clockNow = fire.at;
      syncAnimations();
      fire.run();
    }
    clockNow = target;
    syncAnimations();
  }

  /**
   * 图层的内容元素。SVG 里的 id 换成这一份独有的前缀：平滑切换时前后两页、淡出的残影里会有同样的图层，
   * id 重复的话，裁剪、蒙版、渐变的引用会指到别的那份上（比如已经隐藏的上一页），内容就看不见了
   */
  function makeContent(layerData: PlayerLayer): HTMLElement {
    if (layerData.parts) return buildParts(layerData.parts).root;
    return makeSingle(layerData.id, layerData.svg, layerData.src);
  }

  /**
   * 胶片：一个只露出一格的窗口，里面一列格子，第 0 格是图层本来的内容，往下依次是每一刻的样子。
   * 格子的位置都按窗口算；data-index 是第几格，录视频时按那一列挪了几个窗口高找到露出来的那一格
   */
  function makeStrip(
    strip: PlayerStrip | undefined,
    base: { id: string; svg?: string; src?: string; width: number; height: number },
  ): { window: HTMLElement; cells: HTMLElement } | null {
    if (!strip) return null;
    const win = doc.createElement('div');
    win.style.cssText = `position:absolute;left:${strip.x}px;top:${strip.y}px;width:${strip.width}px;height:${strip.height}px;overflow:hidden;`;
    win.dataset.shiba = 'strip';
    const cells = doc.createElement('div');
    cells.style.cssText = `position:absolute;left:0;top:0;width:${strip.width}px;height:${strip.height * (strip.cells.length + 1)}px;`;
    cells.dataset.shiba = 'cells';
    const pieces = [
      { id: base.id, svg: base.svg, src: base.src, x: 0, y: 0, width: base.width, height: base.height },
      ...strip.cells,
    ];
    pieces.forEach((piece, i) => {
      const cell = makeSingle(piece.id, piece.svg, piece.src);
      cell.style.left = `${piece.x - strip.x}px`;
      cell.style.top = `${i * strip.height + piece.y - strip.y}px`;
      cell.style.right = 'auto';
      cell.style.bottom = 'auto';
      cell.style.width = `${piece.width}px`;
      cell.style.height = `${piece.height}px`;
      cell.dataset.index = String(i);
      // 没露出来的格子不让读屏念、不让选中（文字只在第 0 格里算数）
      if (i > 0) {
        cell.setAttribute('aria-hidden', 'true');
        cell.style.userSelect = 'none';
      }
      cells.appendChild(cell);
    });
    win.appendChild(cells);
    return { window: win, cells };
  }

  function makeSingle(id: string, svg: string | undefined, src: string | undefined): HTMLElement {
    if (svg) {
      const content = doc.createElement('div');
      content.innerHTML = svg.split('\u0001').join(`p${++contentCount}-`);
      // 内联的 SVG：放大不糊，文字可以选中、复制，也能被网页的查找搜到
      content.style.cssText = 'position:absolute;inset:0;user-select:text;-webkit-user-select:text;cursor:default;';
      content.dataset.layer = id;
      return content;
    }
    const img = doc.createElement('img');
    img.src = src || '';
    img.alt = '';
    img.draggable = false;
    img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
    img.dataset.layer = id;
    return img;
  }

  /**
   * 背景模糊的元素：和 fx 一样大、一样的变换原点。轮廓用遮罩（mask）而不是 clip-path 裁，
   * 因为擦除动画要用它自己的 clip-path。模糊的程度和轮廓也写在 data- 上，录视频时照着画
   */
  function makeBackdrop(spec: PlayerBackdrop, width: number, height: number): HTMLElement {
    const el = doc.createElement('div');
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ` +
      `width="${width}" height="${height}" preserveAspectRatio="none">` +
      `<path d="${spec.path}"${spec.evenOdd ? ' fill-rule="evenodd"' : ''}/></svg>`;
    const mask = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 0 0/100% 100% no-repeat`;
    const blur = `blur(${spec.blur}px)`;
    // 写明宽高：拆开的文字每一部分的外层没有大小
    el.style.cssText =
      `position:absolute;left:0;top:0;width:${width}px;height:${height}px;transform-origin:50% 50%;pointer-events:none;` +
      `backdrop-filter:${blur};-webkit-backdrop-filter:${blur};mask:${mask};-webkit-mask:${mask};`;
    el.dataset.shiba = 'backdrop';
    el.dataset.blur = String(spec.blur);
    el.dataset.path = spec.path;
    if (spec.evenOdd) el.dataset.evenOdd = '1';
    return el;
  }

  /** 一块摆在某个位置上的内容（滚动的内容、固定的子对象） */
  function makePiece(piece: PlayerPiece): HTMLElement {
    const box = doc.createElement('div');
    box.style.cssText = `position:absolute;left:${piece.x}px;top:${piece.y}px;width:${piece.width}px;height:${piece.height}px;`;
    box.appendChild(makeSingle(piece.id, piece.svg, piece.src));
    return box;
  }

  /**
   * 会滚动的画框：可视范围是一个能滚动的元素（按画框的轮廓裁），里面是内容；固定的子对象在同样大小、同样裁剪的
   * 另一个元素里盖在上面，不接鼠标（滚轮、拖动照样滚下面的内容）。内容的范围从可视范围的左上角算起，
   * 画框左上角外面的内容滚不到。滚动条不显示（和设计工具的原型一样）
   */
  function makeScroll(spec: PlayerScroll): { viewport: HTMLElement; content: HTMLElement; fixed: HTMLElement | null } {
    const place = `position:absolute;left:${spec.x}px;top:${spec.y}px;width:${spec.width}px;height:${spec.height}px;`;
    const clip = spec.path ? `clip-path:path('${spec.path}');` : '';
    const viewport = doc.createElement('div');
    const overflow =
      spec.direction === 'vertical'
        ? 'overflow-x:hidden;overflow-y:auto;touch-action:pan-y;'
        : spec.direction === 'horizontal'
          ? 'overflow-x:auto;overflow-y:hidden;touch-action:pan-x;'
          : 'overflow:auto;touch-action:pan-x pan-y;';
    viewport.style.cssText = `${place}${clip}${overflow}overscroll-behavior:contain;scrollbar-width:none;`;
    viewport.dataset.shiba = 'scroll';
    const content = doc.createElement('div');
    const width = Math.max(spec.width, spec.content.x + spec.content.width);
    const height = Math.max(spec.height, spec.content.y + spec.content.height);
    content.style.cssText = `position:relative;width:${width}px;height:${height}px;overflow:hidden;`;
    content.appendChild(makePiece(spec.content));
    viewport.appendChild(content);
    let fixed: HTMLElement | null = null;
    if (spec.fixed && spec.fixed.length > 0) {
      fixed = doc.createElement('div');
      fixed.style.cssText = `${place}${clip}overflow:hidden;pointer-events:none;`;
      for (const piece of spec.fixed) fixed.appendChild(makePiece(piece));
    }
    return { viewport, content, fixed };
  }

  /** 拆开播放的文字：每部分摆在图层盒子里自己的位置上，各自有平移（part）和效果（pfx）两层 */
  function buildParts(parts: PlayerPart[]): { root: HTMLElement; views: Map<string, PartView> } {
    const root = doc.createElement('div');
    root.style.cssText = 'position:absolute;inset:0;';
    root.dataset.shiba = 'parts';
    const views = new Map<string, PartView>();
    for (const part of parts) {
      const mover = doc.createElement('div');
      mover.style.cssText = `position:absolute;left:0;top:0;transform-origin:0 0;transform:translate(${part.x}px,${part.y}px);`;
      if (part.hidden) mover.style.visibility = 'hidden';
      mover.dataset.shiba = 'part';
      if (part.br) mover.dataset.br = '1';
      const fx = doc.createElement('div');
      fx.style.cssText = `position:absolute;left:0;top:0;width:${part.width}px;height:${part.height}px;transform-origin:50% 50%;`;
      fx.dataset.shiba = 'pfx';
      // 改了宽高、圆角、颜色的（编组、画框里单独加了动画的对象）：内容是一列胶片，第 0 格是本来的样子
      const strip = makeStrip(part.strip, part);
      fx.appendChild(strip ? strip.window : makeSingle(part.id, part.svg, part.src));
      // 文字的背景模糊：每一部分一块，放在内容下面，跟着这一部分动（和整个图层的一样，不放进 pfx：
      // pfx 在动画里会有透明度、裁剪，那样的元素里取不到下面的画面）
      const backdrop = part.backdrop ? makeBackdrop(part.backdrop, part.width, part.height) : undefined;
      if (backdrop) mover.appendChild(backdrop);
      mover.appendChild(fx);
      if (part.clip) {
        // 不跟着这一部分动的裁剪：包在 part 外面，铺满图层盒子。轮廓也写在 data- 上，录视频时照着裁
        const clip = doc.createElement('div');
        const rule = part.clip.evenOdd ? 'evenodd,' : '';
        clip.style.cssText = `position:absolute;inset:0;clip-path:path(${rule}'${part.clip.path}');`;
        clip.dataset.shiba = 'pclip';
        clip.dataset.path = part.clip.path;
        if (part.clip.evenOdd) clip.dataset.evenOdd = '1';
        clip.appendChild(mover);
        root.appendChild(clip);
      } else root.appendChild(mover);
      views.set(part.id, { mover, fx, backdrop, ...(strip ? { cells: strip.cells } : {}) });
    }
    return { root, views };
  }

  /** 内容的标识：平滑切换时靠它判断内容变没变 */
  function contentKey(layerData: PlayerLayer): string {
    if (layerData.parts) return layerData.parts.map((part) => part.svg || part.src || '').join('\u0002');
    return layerData.svg || layerData.src || '';
  }

  function buildSlide(slide: PlayerSlide): SlideView {
    const frame = doc.createElement('div');
    frame.style.cssText = `position:absolute;left:0;top:0;width:${slide.width}px;height:${slide.height}px;transform-origin:0 0;overflow:hidden;`;
    frame.dataset.shiba = 'frame';
    const el = doc.createElement('div');
    el.style.cssText = `position:absolute;inset:0;overflow:hidden;background:${slide.background};`;
    el.dataset.shiba = 'slide';
    frame.appendChild(el);

    const layers = new Map<string, LayerView>();
    for (const layerData of slide.layers) {
      const mover = doc.createElement('div');
      mover.style.cssText = `position:absolute;left:0;top:0;mix-blend-mode:${layerData.blend};`;
      if (layerData.hidden) mover.style.visibility = 'hidden';
      mover.dataset.shiba = 'mover';
      const layer = doc.createElement('div');
      layer.style.cssText = `position:absolute;left:0;top:0;width:${layerData.width}px;height:${layerData.height}px;transform-origin:0 0;transform:${matrixCss(layerData.matrix)};`;
      layer.dataset.shiba = 'layer';
      const fx = doc.createElement('div');
      fx.style.cssText = 'position:absolute;inset:0;transform-origin:50% 50%;';
      fx.dataset.shiba = 'fx';
      const built = layerData.parts ? buildParts(layerData.parts) : null;
      const strip = built ? null : makeStrip(layerData.strip, layerData);
      const image = built ? built.root : strip ? strip.window : makeContent(layerData);
      fx.appendChild(image);
      const backdrop =
        layerData.backdrop && !built ? makeBackdrop(layerData.backdrop, layerData.width, layerData.height) : undefined;
      if (backdrop) layer.appendChild(backdrop);
      const scroll = layerData.scroll && !built ? makeScroll(layerData.scroll) : null;
      if (scroll) {
        fx.appendChild(scroll.viewport);
        if (scroll.fixed) fx.appendChild(scroll.fixed);
      }
      layer.appendChild(fx);
      mover.appendChild(layer);
      el.appendChild(mover);
      layers.set(layerData.id, {
        data: layerData,
        mover,
        layer,
        fx,
        backdrop,
        image,
        parts: built ? built.views : undefined,
        scrollContent: scroll ? scroll.content : undefined,
        cells: strip ? strip.cells : undefined,
      });
    }
    // 原型的热区：透明的方块盖在所有图层上面，鼠标移上去变成手形，点它跳到别的页（不带 data-shiba，录视频时不读它）。
    // 跟着图层的热区放进这一层自己的透明容器：和图层一起显示隐藏、一起被动作路径挪动；
    // 在会滚动的画框里的放进滚动的内容，跟着滚。同一个对象的几条交互共用一个热区（data-link 里是几个编号）
    const hots = new Map<string, HTMLElement>();
    const swaps = new Map<number, HTMLElement>();
    (slide.links || []).forEach((link, index) => {
      const owner = link.layer ? layers.get(link.layer) : undefined;
      if (link.swap) {
        const swap = doc.createElement('div');
        swap.style.cssText = `position:absolute;left:0;top:0;width:${link.swap.width}px;height:${link.swap.height}px;transform-origin:0 0;transform:${matrixCss(link.swap.matrix)};display:none;pointer-events:none;`;
        swap.appendChild(makeSingle(`swap${index}`, link.swap.svg, link.swap.src));
        const host = owner ? (link.scroll && owner.scrollContent ? owner.scrollContent : owner.fx) : el;
        host.appendChild(swap);
        swaps.set(index, swap);
      }
      const shared = link.node ? hots.get(link.node) : undefined;
      if (shared) {
        shared.dataset.link += ` ${index}`;
        return;
      }
      const hot = doc.createElement('div');
      hot.style.cssText = `position:absolute;left:${link.x}px;top:${link.y}px;width:${link.width}px;height:${link.height}px;cursor:pointer;`;
      hot.dataset.link = String(index);
      if (link.node) hots.set(link.node, hot);
      hot.addEventListener('pointerenter', onHotEnter);
      hot.addEventListener('pointerleave', onHotLeave);
      if (!owner) {
        el.appendChild(hot);
        return;
      }
      if (link.scroll && owner.scrollContent) {
        owner.scrollContent.appendChild(hot);
        return;
      }
      if (!owner.hot) {
        owner.hot = doc.createElement('div');
        owner.hot.style.cssText = 'position:absolute;left:0;top:0;';
        if (owner.data.hidden) owner.hot.style.visibility = 'hidden';
        el.appendChild(owner.hot);
      }
      owner.hot.appendChild(hot);
    });
    return { data: slide, frame, el, layers, swaps };
  }

  /** 把幻灯片等比缩放并居中到窗口里 */
  function fit(view: SlideView): void {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const scale = Math.min(width / view.data.width, height / view.data.height) || 1;
    const x = (width - view.data.width * scale) / 2;
    const y = (height - view.data.height * scale) / 2;
    view.frame.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
  }

  function isBusy(): boolean {
    return transition !== null || running.some((entry) => !entry.done && !entry.loop);
  }

  function state(): PlayerState {
    return {
      slide: Math.max(0, slideIndex),
      slides: data.slides.length,
      step: stepIndex,
      steps: current ? current.data.steps.length : 0,
      busy: isBusy(),
    };
  }

  function notify(): void {
    counter.textContent = data.slides.length > 0 ? `${slideIndex + 1} / ${data.slides.length}` : '';
    if (options.onChange) options.onChange(state());
    armAdvance();
  }

  // ───────────── 自动翻页 ─────────────

  /**
   * 这一页设了自动翻页、步骤都播完、没有在播的东西、后面还有页时，停一会儿自动前进。
   * 虚拟时钟下（录视频）不自己翻，由录像那边按同样的时间翻
   */
  function armAdvance(): void {
    if (manual || destroyed || !current || advanceTimer) return;
    const after = current.data.advance;
    if (typeof after !== 'number' || !(after >= 0)) return;
    if (stepIndex + 1 < current.data.steps.length || isBusy()) return;
    if (slideIndex + 1 >= data.slides.length && !data.loop) return;
    advanceTimer = later(() => {
      advanceTimer = 0;
      next();
    }, after);
  }

  function cancelAdvance(): void {
    if (!advanceTimer) return;
    cancelLater(advanceTimer);
    advanceTimer = 0;
  }

  // ───────────── 动画步骤 ─────────────

  /**
   * 开始一条动画：要显示的先显示，效果的关键帧作用在 fx（背景模糊跟着），平移的作用在 mover（热区跟着），
   * 返回开始的几段动画（时长是 0 时没有）
   */
  function launch(target: LayerView, part: PartView | undefined, animation: PlayerAnimation): Animation[] {
    const moverEl = part ? part.mover : target.mover;
    const fxEl = part ? part.fx : target.fx;
    // 热区只跟整个图层
    const hot = part ? undefined : target.hot;
    if (animation.show) {
      moverEl.style.visibility = 'visible';
      if (hot) hot.style.visibility = 'visible';
    }
    // 这条动画带的声音（拆开的文字只在第一部分上带着）
    if (animation.sound) playEffectSound(animation.sound);
    const loop = !!animation.loop && animation.duration > 0;
    const timing: KeyframeAnimationOptions = {
      duration: Math.max(1, animation.duration),
      easing: animation.easing,
      fill: 'forwards',
      iterations: loop ? Infinity : Math.max(1, animation.iterations || 1),
    };
    const out: Animation[] = [];
    if (animation.duration > 0) {
      if (animation.fx) {
        out.push(animate(fxEl, animation.fx as Keyframe[], timing));
        // 背景模糊跟着对象（拆开的文字是这一部分）一起缩放、旋转、淡入淡出、擦除
        const backdrop = part ? part.backdrop : target.backdrop;
        if (backdrop) out.push(animate(backdrop, animation.fx as Keyframe[], timing));
      }
      if (animation.move) {
        out.push(animate(moverEl, animation.move as Keyframe[], timing));
        // 热区跟着动作路径走
        if (hot) out.push(animate(hot, animation.move as Keyframe[], timing));
      }
      // 宽高、圆角、颜色：胶片一格一格地换（编组、画框里单独加了动画的对象换的是它那一部分的胶片）
      const cells = part ? part.cells : target.cells;
      if (animation.cells && cells) out.push(animate(cells, animation.cells as Keyframe[], timing));
    }
    return out;
  }

  /** 一条动画播完：要隐藏的隐藏（热区一起） */
  function land(target: LayerView, part: PartView | undefined, animation: PlayerAnimation): void {
    if (!animation.hide) return;
    (part ? part.mover : target.mover).style.visibility = 'hidden';
    if (!part && target.hot) target.hot.style.visibility = 'hidden';
  }

  function playStep(view: SlideView, index: number): void {
    // 上一步里一直重复到这次前进的动画：停下
    finishStep(true);
    const step: PlayerAnimation[] = view.data.steps[index] || [];
    running = [];
    for (const animation of step) {
      const target = view.layers.get(animation.layer);
      if (!target) continue;
      // 作用于拆开的一部分文字：平移和显示隐藏在这部分的 part 上，效果在它的 pfx 上；热区只跟整个图层
      const part = animation.part ? (target.parts ? target.parts.get(animation.part) : undefined) : undefined;
      if (animation.part && !part) continue;
      const loop = !!animation.loop && animation.duration > 0;
      const entry: Running = {
        timer: 0,
        animations: [],
        done: false,
        loop,
        begin() {
          entry.timer = 0;
          entry.animations = launch(target, part, animation);
          if (entry.animations.length === 0) entry.end();
          else Promise.all(entry.animations.map((a) => a.finished)).then(entry.end, () => undefined);
        },
        end() {
          if (entry.done) return;
          entry.done = true;
          land(target, part, animation);
          if (!isBusy()) notify();
        },
      };
      running.push(entry);
      if (animation.start > 0) entry.timer = later(entry.begin, animation.start);
      else entry.begin();
    }
  }

  /**
   * 把当前这一步直接播到结尾。loops 为 true 时一直重复的动画也停下（停在播完一遍的样子），
   * 否则让它们接着转（单击先把这一步其余的播完，再单击才前进）
   */
  function finishStep(loops: boolean): void {
    for (const entry of running) {
      if (entry.done || (entry.loop && !loops)) continue;
      if (entry.timer) {
        cancelLater(entry.timer);
        entry.begin();
      }
      for (const animation of entry.animations) {
        if (!entry.loop) {
          animation.finish();
          continue;
        }
        // 无限重复的动画不能直接 finish：先改成只播一遍（已经播过一遍的话它就到头了），再 finish
        try {
          if (animation.effect) animation.effect.updateTiming({ iterations: 1 });
          animation.finish();
        } catch {
          animation.cancel();
        }
      }
      entry.end();
    }
  }

  // ───────────── 页面切换 ─────────────

  function runTransition(previous: SlideView, next: SlideView, spec: PlayerTransition, done: () => void): void {
    const duration = Math.max(0, spec.duration);
    const active: Animation[] = [];
    const cleanup: (() => void)[] = [];
    const play = (el: Element, frames: Keyframe[], easing = EASE): void => {
      active.push(animate(el, frames, { duration, easing, fill: 'both' }));
    };

    if (spec.effect === 'fade') {
      play(next.el, [{ opacity: 0 }, { opacity: 1 }], 'ease');
    } else if (spec.effect === 'zoom') {
      play(next.el, [
        { opacity: 0, transform: 'scale(0.86)' },
        { opacity: 1, transform: 'scale(1)' },
      ]);
      play(previous.el, [{ opacity: 1 }, { opacity: 0 }], 'ease');
    } else if (spec.effect === 'push') {
      // direction 是新的一页从哪边进来；旧的一页往相反方向出去
      const from = spec.direction || 'right';
      const axis = from === 'left' || from === 'right' ? 'X' : 'Y';
      const sign = from === 'left' || from === 'top' ? -1 : 1;
      play(next.el, [{ transform: `translate${axis}(${sign * 100}%)` }, { transform: `translate${axis}(0)` }]);
      play(previous.el, [{ transform: `translate${axis}(0)` }, { transform: `translate${axis}(${-sign * 100}%)` }]);
    } else if (spec.effect === 'smooth') {
      // 平滑：两页上标识相同的图层视为同一个对象，从旧的位置补间到新的位置
      previous.frame.style.visibility = 'hidden';
      // 背景色跟着过渡；渐变背景没法逐帧过渡，直接换
      if (!/gradient/.test(previous.data.background + next.data.background)) {
        play(
          next.el,
          [{ backgroundColor: previous.data.background }, { backgroundColor: next.data.background }],
          'ease',
        );
      }

      const unmatched: LayerView[] = [];
      const pool = new Map<string, LayerView[]>();
      for (const view of previous.layers.values()) {
        if (view.mover.style.visibility === 'hidden') continue;
        const list = pool.get(view.data.key);
        if (list) list.push(view);
        else pool.set(view.data.key, [view]);
      }

      for (const view of next.layers.values()) {
        if (view.mover.style.visibility === 'hidden') continue;
        const candidates = pool.get(view.data.key);
        const source = candidates && candidates.length > 0 ? candidates.shift() : undefined;
        if (!source) {
          play(view.mover, [{ opacity: 0 }, { opacity: 1 }], 'ease');
          continue;
        }
        // 旧图层和新图层的盒子大小可能不同，先用缩放把新盒子"变成"旧盒子的样子。
        // 旧图层此刻的样子要算上动画留下来的：动作路径挪过的位置（mover 的 translate）、沿路径转过的角度和
        // 强调动画留下的缩放（fx 的 transform，绕盒子中心）
        const sx = source.data.width / view.data.width;
        const sy = source.data.height / view.data.height;
        const start = currentMatrix(source).multiply(new DOMMatrix([sx, 0, 0, sy, 0, 0]));
        play(view.layer, [
          { transform: matrixCss([start.a, start.b, start.c, start.d, start.e, start.f]) },
          { transform: matrixCss(view.data.matrix) },
        ]);

        if (contentKey(source.data) !== contentKey(view.data)) {
          // 内容也变了：旧内容盖在上面淡出，露出新内容
          const ghost = makeContent(source.data);
          view.fx.appendChild(ghost);
          play(ghost, [{ opacity: 1 }, { opacity: 0 }], 'ease');
          play(view.image, [{ opacity: 0 }, { opacity: 1 }], 'ease');
          cleanup.push(() => ghost.remove());
        }
      }
      for (const list of pool.values()) unmatched.push(...list);

      // 新的一页上没有的对象：搬到新页的最下面，原地淡出
      for (const view of unmatched) {
        const ghost = view.mover.cloneNode(true) as HTMLElement;
        // 复制出来的 SVG 和原来的 id 一样，换成一份新的（拆开的文字整个换掉）
        const copied =
          ghost.querySelector('[data-shiba="parts"]') ||
          ghost.querySelector('[data-shiba="strip"]') ||
          ghost.querySelector('[data-layer]');
        if (copied && copied.getAttribute('data-shiba') === 'strip') {
          // 胶片：换一份新的，停在原来露出的那一格（动画停在了某个样子上）
          const fresh = makeStrip(view.data.strip, view.data);
          if (fresh) {
            if (view.cells) fresh.cells.style.translate = getComputedStyle(view.cells).translate;
            copied.replaceWith(fresh.window);
          }
        } else if (copied) copied.replaceWith(makeContent(view.data));
        next.el.insertBefore(ghost, next.el.firstChild);
        play(ghost, [{ opacity: 1 }, { opacity: 0 }], 'ease');
        cleanup.push(() => ghost.remove());
      }
    }

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      for (const animation of active) animation.cancel();
      for (const fn of cleanup) fn();
      previous.frame.remove();
      transition = null;
      done();
    };
    transition = {
      finish() {
        for (const animation of active) animation.finish();
        finish();
      },
    };
    if (active.length === 0 || duration === 0) finish();
    else Promise.all(active.map((a) => a.finished)).then(finish, () => undefined);
  }

  // ───────────── 原型：弹窗 ─────────────

  /**
   * 在当前页上面弹出一个画板：按位置摆好（坐标是当前页的），后面可以压暗。没指定过渡效果时淡入，
   * 推入从贴着的那条边进来（居中的从下面），缩放从九成大放大。弹窗自己的第 0 步动画照常播
   */
  function openOverlay(spec: PlayerOverlayOpen, effect?: PlayerTransition): void {
    const host = current;
    const slide = data.overlays ? data.overlays[spec.index] : undefined;
    if (!host || !slide) return;
    const view = buildSlide(slide);
    const W = host.data.width;
    const H = host.data.height;
    const x = spec.position === 'left' ? 0 : spec.position === 'right' ? W - slide.width : (W - slide.width) / 2;
    const y = spec.position === 'top' ? 0 : spec.position === 'bottom' ? H - slide.height : (H - slide.height) / 2;
    const box = doc.createElement('div');
    box.style.cssText = 'position:absolute;inset:0;';
    const shade = doc.createElement('div');
    shade.style.cssText = `position:absolute;inset:0;background:${spec.dim ? 'rgba(0,0,0,0.4)' : 'transparent'};`;
    const holder = doc.createElement('div');
    holder.style.cssText = `position:absolute;left:0;top:0;transform:translate(${x}px,${y}px);`;
    holder.appendChild(view.frame);
    box.appendChild(shade);
    box.appendChild(holder);
    host.frame.appendChild(box);
    overlays.push({ view, box, shade, spec });

    const kind = effect ? effect.effect : 'fade';
    const duration = effect ? Math.max(0, effect.duration) : 200;
    if (kind !== 'none' && kind !== 'smooth' && duration > 0) {
      const timing: KeyframeAnimationOptions = { duration, easing: EASE, fill: 'backwards' };
      animate(shade, [{ opacity: 0 }, { opacity: 1 }], timing);
      if (kind === 'push') {
        const side =
          (effect && effect.direction) ||
          (spec.position === 'top' || spec.position === 'left' || spec.position === 'right' ? spec.position : 'bottom');
        const from =
          side === 'left'
            ? `translate(${-(x + slide.width)}px,0)`
            : side === 'right'
              ? `translate(${W - x}px,0)`
              : side === 'top'
                ? `translate(0,${-(y + slide.height)}px)`
                : `translate(0,${H - y}px)`;
        animate(view.frame, [{ transform: from }, { transform: 'none' }], timing);
      } else if (kind === 'zoom') {
        const shrink = `translate(${slide.width * 0.05}px,${slide.height * 0.05}px) scale(0.9)`;
        animate(
          view.frame,
          [
            { opacity: 0, transform: shrink },
            { opacity: 1, transform: 'none' },
          ],
          timing,
        );
      } else {
        animate(view.frame, [{ opacity: 0 }, { opacity: 1 }], timing);
      }
    }
    // 弹窗里自动播放的动画（第 0 步）：不算进当前页的步骤，前进、跳页时不管它们
    for (const animation of view.data.steps[0] || []) {
      const target = view.layers.get(animation.layer);
      if (!target) continue;
      const part = animation.part ? (target.parts ? target.parts.get(animation.part) : undefined) : undefined;
      if (animation.part && !part) continue;
      const begin = (): void => {
        const list = launch(target, part, animation);
        if (list.length === 0) land(target, part, animation);
        else
          Promise.all(list.map((a) => a.finished)).then(
            () => land(target, part, animation),
            () => undefined,
          );
      };
      if (animation.start > 0) later(begin, animation.start);
      else begin();
    }
  }

  /** 关掉最上面的弹窗（animated 时淡出） */
  function closeOverlay(animated: boolean): void {
    const top = overlays.pop();
    if (!top) return;
    if (!animated || manual) {
      top.box.remove();
      return;
    }
    const fade = animate(top.box, [{ opacity: 1 }, { opacity: 0 }], {
      duration: 150,
      easing: 'ease',
      fill: 'forwards',
    });
    fade.finished.then(
      () => top.box.remove(),
      () => top.box.remove(),
    );
  }

  function closeAllOverlays(): void {
    while (overlays.length > 0) closeOverlay(false);
  }

  // ───────────── 原型：热区 ─────────────

  /** 现在能点的那一层：最上面的弹窗，没有弹窗时是当前页 */
  function activeView(): SlideView | null {
    return overlays.length > 0 ? overlays[overlays.length - 1]!.view : current;
  }

  /** 事件落在哪个热区上（只认现在能点的那一层的），以及这个热区的几条交互的编号 */
  function hotAt(target: EventTarget | null): { view: SlideView; indices: number[] } | null {
    const hot = target instanceof Element ? target.closest('[data-link]') : null;
    const view = activeView();
    if (!hot || !view || !view.el.contains(hot)) return null;
    const indices = (hot.getAttribute('data-link') || '').split(' ').map(Number);
    return { view, indices };
  }

  /** 热区上某种触发方式的交互 */
  function linkOf(
    found: { view: SlideView; indices: number[] },
    trigger: 'click' | 'hover' | 'press' | 'drag',
  ): { link: PlayerLink; index: number } | null {
    const links = found.view.data.links || [];
    for (const index of found.indices) {
      const link = links[index];
      if (link && (link.trigger || 'click') === trigger) return { link, index };
    }
    return null;
  }

  /** 换样子：显示换上去的样子，对象就是图层本身时藏起原来的内容（背景模糊一起） */
  function setSwap(view: SlideView, index: number, on: boolean): void {
    const swap = view.swaps.get(index);
    const link = (view.data.links || [])[index];
    if (!swap || !link || !link.swap) return;
    swap.style.display = on ? 'block' : 'none';
    const owner = link.swap.hide && link.layer ? view.layers.get(link.layer) : undefined;
    if (owner) {
      owner.image.style.visibility = on ? 'hidden' : '';
      if (owner.backdrop) owner.backdrop.style.visibility = on ? 'hidden' : '';
    }
  }

  /** 做一条交互的动作：打开网址、关掉或弹出弹窗、回到上一页（开着弹窗时是关掉它）、跳页 */
  function runLink(link: PlayerLink): void {
    if (link.swap) return;
    // 打开网址：新窗口，不让新页面拿到这个窗口（noopener）；录视频时（虚拟时钟）不开
    if (link.url) {
      if (!manual) {
        const view = doc.defaultView;
        if (view) view.open(link.url, '_blank', 'noopener');
      }
      return;
    }
    if (link.close) {
      closeOverlay(true);
      return;
    }
    if (link.overlay) {
      openOverlay(link.overlay, link.transition);
      return;
    }
    if (transition) transition.finish();
    if (link.target < 0) {
      if (overlays.length > 0) {
        closeOverlay(true);
        return;
      }
      const back = visited.pop();
      if (back !== undefined) showSlide(back, true, link.transition);
    } else {
      visited.push(slideIndex);
      showSlide(link.target, true, link.transition);
    }
  }

  /** 鼠标移上热区：悬停换样子，或者做"鼠标移上去"的动作（触屏没有悬停，不做） */
  function onHotEnter(event: PointerEvent): void {
    const found = hotAt(event.currentTarget);
    const hover = found ? linkOf(found, 'hover') : null;
    if (!found || !hover) return;
    if (hover.link.swap) setSwap(found.view, hover.index, true);
    else if (event.pointerType !== 'touch') runLink(hover.link);
  }

  function onHotLeave(event: PointerEvent): void {
    const found = hotAt(event.currentTarget);
    const hover = found ? linkOf(found, 'hover') : null;
    if (found && hover && hover.link.swap) setSwap(found.view, hover.index, false);
  }

  /**
   * 一个图层此刻在幻灯片上的变换：mover 的平移（动作路径、飞入飞出）× 图层的位置 × fx 绕盒子中心的变换（缩放、旋转）。
   * 浏览器不认 DOMMatrix 时（很旧）只用图层的位置
   */
  function currentMatrix(view: LayerView): DOMMatrix {
    const m = view.data.matrix;
    const base = new DOMMatrix([m[0], m[1], m[2], m[3], m[4], m[5]]);
    const win = doc.defaultView;
    if (!win) return base;
    const moverStyle = win.getComputedStyle(view.mover);
    const shift = (moverStyle.translate || '').split(' ').map((v) => parseFloat(v) || 0);
    let out = new DOMMatrix([1, 0, 0, 1, shift[0] || 0, shift[1] || 0]).multiply(base);
    const fxTransform = win.getComputedStyle(view.fx).transform;
    if (fxTransform && fxTransform !== 'none') {
      const w = view.data.width / 2;
      const h = view.data.height / 2;
      out = out.translate(w, h).multiply(new DOMMatrix(fxTransform)).translate(-w, -h);
    }
    return out;
  }

  /** override：这次用的过渡效果（原型的热区可以指定），省略时用目标页自己的 */
  function showSlide(index: number, animated: boolean, override?: PlayerTransition): void {
    if (destroyed || index < 0 || index >= data.slides.length) return;
    cancelAdvance();
    closeAllOverlays();
    if (transition) transition.finish();
    finishStep(true);
    running = [];

    const previous = current;
    const next = buildSlide(data.slides[index]!);
    next.frame.dataset.slide = String(index);
    stage.insertBefore(next.frame, counter);
    fit(next);
    current = next;
    slideIndex = index;
    stepIndex = 0;
    // 这一页的声音：上一页的停掉（连着放的接着放），这一页的从头放
    slideSoundsFor(index);

    const enter = (): void => {
      if (current !== next) return;
      playStep(next, 0);
      notify();
    };
    const spec = override || next.data.transition;
    if (previous && animated && spec.effect !== 'none') {
      runTransition(previous, next, spec, enter);
      notify();
    } else {
      if (previous) previous.frame.remove();
      enter();
    }
  }

  // ───────────── 控制 ─────────────

  function next(): void {
    if (destroyed || !current) return;
    cancelAdvance();
    if (transition) {
      transition.finish();
      return;
    }
    if (running.some((entry) => !entry.done && !entry.loop)) {
      finishStep(false);
      return;
    }
    if (stepIndex + 1 < current.data.steps.length) {
      stepIndex += 1;
      playStep(current, stepIndex);
      notify();
    } else if (slideIndex + 1 < data.slides.length) {
      showSlide(slideIndex + 1, true);
    } else if (data.loop) {
      // 循环播放：回到第一页，用第一页自己的切换效果
      showSlide(0, true);
    }
  }

  function previous(): void {
    showSlide(Math.max(0, slideIndex - (stepIndex === 0 && !isBusy() ? 1 : 0)), false);
  }

  function onKeyDown(event: KeyboardEvent): void {
    const key = event.key;
    if (key === 'ArrowRight' || key === 'ArrowDown' || key === ' ' || key === 'Enter' || key === 'PageDown') next();
    else if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp' || key === 'Backspace') previous();
    else if (key === 'Home') showSlide(0, false);
    else if (key === 'End') showSlide(data.slides.length - 1, false);
    else if (key === 'Escape') {
      if (overlays.length > 0) closeOverlay(true);
      else if (options.onExit) options.onExit();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  // ───────────── 触屏滑动 ─────────────

  /** 手指按下的位置和时刻；不是触屏、不是第一根手指时不记 */
  let touch: { id: number; x: number; y: number; at: number } | null = null;
  /** 刚滑过一次：滑动之后浏览器可能还会补一个 click，不能再翻一页 */
  let swipedAt = -Infinity;
  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  /** 按住的热区正在换样子（按下状态），松开时换回来 */
  let pressed: { view: SlideView; index: number } | null = null;
  /** 按在有"拖动"交互的热区上：拖出 DRAG_DISTANCE 像素时做它的动作 */
  let dragging: { id: number; x: number; y: number; link: PlayerLink } | null = null;
  const DRAG_DISTANCE = 10;
  /** 按下、拖动已经做了动作：接着来的 click 不再算点击 */
  let suppressClick = false;

  function onPointerDown(event: PointerEvent): void {
    suppressClick = false;
    // 在会滚动的画框里滑动是滚动，不算翻页
    const inScroll = event.target instanceof Element && !!event.target.closest('[data-shiba="scroll"]');
    touch =
      event.pointerType === 'touch' && event.isPrimary && !inScroll
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, at: now() }
        : null;
    if (!event.isPrimary || event.button > 0) return;
    const found = hotAt(event.target);
    if (!found) return;
    const press = linkOf(found, 'press');
    if (press) {
      suppressClick = true;
      if (!press.link.swap) {
        runLink(press.link);
        return;
      }
      // 按下状态：按住时换样子，同时还可以拖动
      setSwap(found.view, press.index, true);
      pressed = { view: found.view, index: press.index };
    }
    const drag = linkOf(found, 'drag');
    if (drag) dragging = { id: event.pointerId, x: event.clientX, y: event.clientY, link: drag.link };
  }

  function onPointerMove(event: PointerEvent): void {
    const start = dragging;
    if (!start || event.pointerId !== start.id) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_DISTANCE) return;
    dragging = null;
    touch = null;
    suppressClick = true;
    runLink(start.link);
  }

  function releasePress(): void {
    if (pressed) setSwap(pressed.view, pressed.index, false);
    pressed = null;
    dragging = null;
  }

  /** 横着滑得够远（至少 50 像素，比竖着的多一半）、够快（0.8 秒内）才算翻页 */
  function onPointerUp(event: PointerEvent): void {
    releasePress();
    const start = touch;
    touch = null;
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5 || now() - start.at > 800) return;
    swipedAt = now();
    if (dx < 0) next();
    else previous();
  }

  function onPointerCancel(): void {
    touch = null;
    releasePress();
  }

  function onClick(event: MouseEvent): void {
    if (now() - swipedAt < 500) return;
    // 刚拖动鼠标选中了文字：这一下是选字，不是翻页
    const selection = doc.getSelection();
    if (selection && !selection.isCollapsed && selection.anchorNode && stage.contains(selection.anchorNode)) return;
    stage.focus();
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    // 点中了原型的热区：做它的点击交互；热区上只有别的触发方式时什么也不做（不翻页）
    const found = hotAt(event.target);
    if (found) {
      const click = linkOf(found, 'click');
      if (click) runLink(click.link);
      return;
    }
    // 开着弹窗：点它外面（压暗的底）时按设置关掉，点弹窗里面不翻页
    if (overlays.length > 0) {
      const top = overlays[overlays.length - 1]!;
      if (event.target === top.shade && top.spec.closeOutside) closeOverlay(true);
      return;
    }
    next();
  }

  /**
   * 复制选中的文字：拆开播放的文字每部分是一个绝对定位的块，浏览器复制时在每两部分之间插一个换行（"F\ni\nr"）。
   * 选中的范围碰到拆开的文字时自己拼：每块（一部分，或者一个没拆的图层）各取选中的那一截，同一个文本里接着的部分直接接上
   * （词后面的空格写在了部分里），一段的最后一部分（data-br）后面、不同的图层之间换行。没碰到拆开的文字时照浏览器的来
   */
  function onCopy(event: ClipboardEvent): void {
    const selection = doc.getSelection ? doc.getSelection() : null;
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed || !event.clipboardData) return;
    const range = selection.getRangeAt(0);
    const containers = stage.querySelectorAll('[data-shiba="parts"]');
    let touches = false;
    for (let i = 0; i < containers.length; i++) if (range.intersectsNode(containers[i]!)) touches = true;
    if (!touches) return;
    const blocks = stage.querySelectorAll<HTMLElement>('[data-layer]');
    let text = '';
    let previous: HTMLElement | null = null;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      if (!range.intersectsNode(block)) continue;
      const piece = doc.createRange();
      piece.selectNodeContents(block);
      if (range.compareBoundaryPoints(Range.START_TO_START, piece) > 0)
        piece.setStart(range.startContainer, range.startOffset);
      if (range.compareBoundaryPoints(Range.END_TO_END, piece) < 0) piece.setEnd(range.endContainer, range.endOffset);
      // 按网页上显示的样子取字（跳过 <style> 这类不显示的）：临时把选区换成这一截
      selection.removeAllRanges();
      selection.addRange(piece);
      const chunk = selection.toString();
      const part = block.closest('[data-shiba="part"]') as HTMLElement | null;
      if (previous) {
        const previousPart = previous.closest('[data-shiba="part"]') as HTMLElement | null;
        const joined =
          !!part &&
          !!previousPart &&
          part.closest('[data-shiba="parts"]') === previousPart.closest('[data-shiba="parts"]') &&
          !previousPart.dataset.br;
        if (!joined) text += '\n';
      }
      text += chunk;
      previous = block;
    }
    selection.removeAllRanges();
    selection.addRange(range);
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  }

  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => current && fit(current));
  if (observer) observer.observe(stage);
  stage.addEventListener('click', onClick);
  stage.addEventListener('keydown', onKeyDown);
  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointerdown', unblockSounds, true);
  stage.addEventListener('keydown', unblockSounds, true);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', onPointerCancel);
  stage.addEventListener('copy', onCopy);
  // 虚拟时钟下是在后台逐帧取画面，不要抢走焦点
  if (!manual) stage.focus();
  showSlide(Math.min(Math.max(0, options.startSlide || 0), Math.max(0, data.slides.length - 1)), false);

  return {
    next,
    previous,
    goTo: (slide) => showSlide(slide, false),
    state,
    advance,
    destroy() {
      if (destroyed) return;
      cancelAdvance();
      if (transition) transition.finish();
      for (const entry of running) {
        if (entry.timer) cancelLater(entry.timer);
        for (const animation of entry.animations) animation.cancel();
      }
      destroyed = true;
      if (observer) observer.disconnect();
      stage.removeEventListener('click', onClick);
      stage.removeEventListener('keydown', onKeyDown);
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('pointermove', onPointerMove);
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointercancel', onPointerCancel);
      stage.removeEventListener('copy', onCopy);
      stage.removeEventListener('pointerdown', unblockSounds, true);
      stage.removeEventListener('keydown', unblockSounds, true);
      stopAllSounds();
      stage.remove();
    },
  };
}

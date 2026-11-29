import type {
  PlayerAnimation,
  PlayerHandle,
  PlayerLayer,
  PlayerOptions,
  PlayerPart,
  PlayerSlide,
  PlayerState,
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
 * 导出视频时按这些标记读出每一帧的画面（见 record.ts），所以改结构时两边要一起改。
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
    /** 图层内容：<img>，或者装着内联 SVG 的元素 */
    image: HTMLElement;
    /** 这一层的原型热区的容器（盖在所有图层上面，跟着这一层显示隐藏、移动）；没有热区时没有 */
    hot?: HTMLElement;
    /** 拆开播放的文字的各部分；没拆时没有 */
    parts?: Map<string, PartView>;
  }
  interface PartView {
    mover: HTMLElement;
    fx: HTMLElement;
  }
  interface SlideView {
    data: PlayerSlide;
    /** 负责把幻灯片缩放到适合窗口的外框 */
    frame: HTMLElement;
    /** 幻灯片本身；切换效果作用在它上面 */
    el: HTMLElement;
    layers: Map<string, LayerView>;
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
  stage.appendChild(counter);
  if (data.fonts) {
    // @font-face 放在哪里都对整个页面生效；放在舞台里，播放器关掉时跟着移除
    const fonts = doc.createElement('style');
    fonts.textContent = data.fonts;
    stage.appendChild(fonts);
  }
  root.appendChild(stage);

  let slideIndex = -1;
  let stepIndex = 0;
  /** 原型里点热区跳过的页，"返回"时回到最近的一个 */
  const visited: number[] = [];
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
      fx.appendChild(makeSingle(part.id, part.svg, part.src));
      mover.appendChild(fx);
      root.appendChild(mover);
      views.set(part.id, { mover, fx });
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
      const image = built ? built.root : makeContent(layerData);
      fx.appendChild(image);
      layer.appendChild(fx);
      mover.appendChild(layer);
      el.appendChild(mover);
      layers.set(layerData.id, { data: layerData, mover, layer, fx, image, parts: built ? built.views : undefined });
    }
    // 原型的热区：透明的方块盖在所有图层上面，鼠标移上去变成手形，点它跳到别的页（不带 data-shiba，录视频时不读它）。
    // 跟着图层的热区放进这一层自己的透明容器：和图层一起显示隐藏、一起被动作路径挪动
    (slide.links || []).forEach((link, index) => {
      const hot = doc.createElement('div');
      hot.style.cssText = `position:absolute;left:${link.x}px;top:${link.y}px;width:${link.width}px;height:${link.height}px;cursor:pointer;`;
      hot.dataset.link = String(index);
      const owner = link.layer ? layers.get(link.layer) : undefined;
      if (!owner) {
        el.appendChild(hot);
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
    return { data: slide, frame, el, layers };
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
      const moverEl = part ? part.mover : target.mover;
      const fxEl = part ? part.fx : target.fx;
      const hot = part ? undefined : target.hot;
      const loop = !!animation.loop && animation.duration > 0;
      const entry: Running = {
        timer: 0,
        animations: [],
        done: false,
        loop,
        begin() {
          entry.timer = 0;
          if (animation.show) {
            moverEl.style.visibility = 'visible';
            if (hot) hot.style.visibility = 'visible';
          }
          const timing: KeyframeAnimationOptions = {
            duration: Math.max(1, animation.duration),
            easing: animation.easing,
            fill: 'forwards',
            iterations: loop ? Infinity : Math.max(1, animation.iterations || 1),
          };
          if (animation.duration > 0) {
            if (animation.fx) entry.animations.push(animate(fxEl, animation.fx as Keyframe[], timing));
            if (animation.move) {
              entry.animations.push(animate(moverEl, animation.move as Keyframe[], timing));
              // 热区跟着动作路径走
              if (hot) entry.animations.push(animate(hot, animation.move as Keyframe[], timing));
            }
          }
          if (entry.animations.length === 0) entry.end();
          else Promise.all(entry.animations.map((a) => a.finished)).then(entry.end, () => undefined);
        },
        end() {
          if (entry.done) return;
          entry.done = true;
          if (animation.hide) {
            moverEl.style.visibility = 'hidden';
            if (hot) hot.style.visibility = 'hidden';
          }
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
        // 旧图层和新图层的盒子大小可能不同，先用缩放把新盒子"变成"旧盒子的样子
        const sx = source.data.width / view.data.width;
        const sy = source.data.height / view.data.height;
        const m = source.data.matrix;
        const start = [m[0] * sx, m[1] * sx, m[2] * sy, m[3] * sy, m[4], m[5]];
        play(view.layer, [{ transform: matrixCss(start) }, { transform: matrixCss(view.data.matrix) }]);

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
        const copied = ghost.querySelector('[data-shiba="parts"]') || ghost.querySelector('[data-layer]');
        if (copied) copied.replaceWith(makeContent(view.data));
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

  /** override：这次用的过渡效果（原型的热区可以指定），省略时用目标页自己的 */
  function showSlide(index: number, animated: boolean, override?: PlayerTransition): void {
    if (destroyed || index < 0 || index >= data.slides.length) return;
    cancelAdvance();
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
      if (options.onExit) options.onExit();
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

  function onPointerDown(event: PointerEvent): void {
    touch =
      event.pointerType === 'touch' && event.isPrimary
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, at: now() }
        : null;
  }

  /** 横着滑得够远（至少 50 像素，比竖着的多一半）、够快（0.8 秒内）才算翻页 */
  function onPointerUp(event: PointerEvent): void {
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
  }

  function onClick(event: MouseEvent): void {
    if (now() - swipedAt < 500) return;
    // 刚拖动鼠标选中了文字：这一下是选字，不是翻页
    const selection = doc.getSelection();
    if (selection && !selection.isCollapsed && selection.anchorNode && stage.contains(selection.anchorNode)) return;
    stage.focus();
    // 点中了原型的热区：跳到它指的页，或者回到上一个看过的页
    const hot = event.target instanceof Element ? event.target.closest('[data-link]') : null;
    const link =
      hot && current && current.el.contains(hot)
        ? (current.data.links || [])[Number(hot.getAttribute('data-link'))]
        : null;
    if (link) {
      // 打开网址：新窗口，不让新页面拿到这个窗口（noopener）；录视频时（虚拟时钟）不开
      if (link.url) {
        if (!manual) {
          const view = doc.defaultView;
          if (view) view.open(link.url, '_blank', 'noopener');
        }
        return;
      }
      if (transition) transition.finish();
      if (link.target < 0) {
        const back = visited.pop();
        if (back !== undefined) showSlide(back, true, link.transition);
      } else {
        visited.push(slideIndex);
        showSlide(link.target, true, link.transition);
      }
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
          !!part && !!previousPart && part.parentElement === previousPart.parentElement && !previousPart.dataset.br;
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
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointercancel', onPointerCancel);
      stage.removeEventListener('copy', onCopy);
      stage.remove();
    },
  };
}

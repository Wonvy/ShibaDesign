import type { PlayerHandle } from './types';

/**
 * 让一个播放器停在某一页的某一步上，这一步的动画直接播完。演讲者视图里"当前页"的镜像用它跟着观众看到的那个播放器：
 * 只要每一步播完的样子，不用跟着播动画。
 * 不在这一页、或者已经播过了头（观众那边退回了这一页开头），先跳到这一页开头，再一步步往前播，每一步都直接播完。
 * 不会翻到别的页去
 */
export function settlePlayer(handle: PlayerHandle, slide: number, step: number): void {
  const now = handle.state();
  if (now.slide !== slide || now.step > step) handle.goTo(slide);
  // 每一步最多要两下：一下开始，一下播完。上限只是防止意外的死循环
  for (let guard = 0; guard < 2000; guard++) {
    const state = handle.state();
    if (state.slide !== slide) return;
    const reached = state.step >= step || state.step + 1 >= state.steps;
    if (reached && !state.busy) return;
    handle.next();
  }
}

/**
 * 演讲者视图里"当前页"的镜像跟着观众那边带着动画播（MirrorPlayer 的 live）。slide、step、busy 是观众那边的状态。
 * - 正好往前走了一步（这一页的下一步、翻到下一页）：这边也带着动画（切换效果）往前走一步；
 * - 还在同一步上：观众那边把这一步直接播完了，这边也播完；
 * - 一下往前走了好几步（连着按了几下，几次变化合在一起才传过来）、跳到了别的页、退回去：观众那边还在播最后这一步时，
 *   这边前面几步直接播完，最后这一步带着动画播（翻到下一页时带着切换效果，跳到别的页开头时照播进页的动画）；
 *   观众那边已经播完了，直接停在播完的样子。
 * 这边自己还在播的先播完
 */
export function followPlayer(handle: PlayerHandle, slide: number, step: number, busy: boolean): void {
  const now = handle.state();
  if (now.slide === slide && now.step === step) {
    if (!busy && now.busy) settlePlayer(handle, slide, step);
    return;
  }
  if (now.busy) settlePlayer(handle, now.slide, now.step);
  const at = handle.state();
  if (at.slide === slide && at.step + 1 === step) handle.next();
  else if (slide === at.slide + 1 && step === 0 && at.step + 1 >= at.steps) handle.next();
  else if (!busy) settlePlayer(handle, slide, step);
  else if (slide === at.slide + 1 && step === 0) {
    // 这一页还没播完就翻到了下一页：这一页先播完，再带着切换效果翻过去
    settlePlayer(handle, at.slide, at.steps - 1);
    handle.next();
  } else if (step > 0) {
    settlePlayer(handle, slide, step - 1);
    handle.next();
  } else handle.goTo(slide);
}

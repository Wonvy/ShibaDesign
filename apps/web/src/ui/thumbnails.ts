import { useEffect, useState, type RefObject } from 'react';
import type { DocStore, NodeId } from '@shiba/core';
import type { Bitmap } from '@shiba/renderer';

/**
 * 面板里的缩略图（幻灯片条、图层面板的缩略图视图、资源面板的组件）共用的几样：
 *
 * - **只重画变了的**：以前每次修改（文档的版本号变了）每一张缩略图都重画一遍，30 页的演示稿挪一个形状，
 *   30 张幻灯片缩略图全重画（本机约 100 毫秒，停下来那一刻卡一下；内容多的文档更久）。现在按 subtreeStamp
 *   判断这一张画的东西变没变，没变的不画。
 * - **排队、分开画**：要画的交给 queueThumbnail，在浏览器空闲时一张一张画，每一段最多十来毫秒就让出来，
 *   看得见的先画，不会一次画几十张把界面卡住。
 * - **看得见才画**：useNearViewport，滚到附近才画。
 */

/** 节点对象的编号：节点不可变，修改会换一个新对象，所以编号变了就是这个节点变了 */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

function objectId(value: object): number {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return id;
}

/**
 * 一个节点连同它下面所有东西的"版本"：其中哪个节点改了、增删了、换了顺序，或者根页面变了
 * （颜色样式、变量这些记在根页面上），这个字符串就变；别的画板里的修改不影响它。
 * 实例里是主组件内容的真实副本，主组件改了整理器会改副本，所以也算得到。
 * 图片、字体加载好这类不在文档里的变化另外看 resourceEpoch。只走这一棵子树，几百个节点不到一毫秒
 */
export function subtreeStamp(store: DocStore, id: NodeId): string {
  const node = store.get(id);
  if (!node) return '';
  const parts: number[] = [objectId(store.root)];
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    parts.push(objectId(current));
    const children = store.children(current.id);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return parts.join(',');
}

// ───── 排队画缩略图 ─────

interface Job {
  run: () => void;
  /** 什么时候以后才能画（毫秒，performance.now()）：连续修改时等停下来再画 */
  ready: number;
  /** 看得见的先画 */
  visible: () => boolean;
}

/** 一段里最多画多久（毫秒）：超过就让出来，至少画一张 */
const SLICE_BUDGET = 12;

const jobs = new Map<string, Job>();
let timer: ReturnType<typeof setTimeout> | null = null;
let pumping = false;

/**
 * 排一张缩略图：key 一样的只留最后一次（同一张缩略图连着改，只画最新的）。delay 毫秒以后才画，
 * visible 说这张现在看不看得见（看得见的先画）。返回取消的办法（组件卸载、又改了时调）
 */
export function queueThumbnail(
  key: string,
  run: () => void,
  options: { delay?: number; visible?: () => boolean } = {},
): () => void {
  const job: Job = { run, ready: now() + (options.delay ?? 0), visible: options.visible ?? (() => true) };
  jobs.set(key, job);
  schedule();
  return () => {
    if (jobs.get(key) === job) jobs.delete(key);
  };
}

/** 还没画的有几张（测试用） */
export function pendingThumbnails(): number {
  return jobs.size;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function schedule(): void {
  if (pumping || jobs.size === 0) return;
  let earliest = Infinity;
  for (const job of jobs.values()) earliest = Math.min(earliest, job.ready);
  const wait = Math.max(0, earliest - now());
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    idle(pump);
  }, wait);
}

/** 等浏览器空下来（没有 requestIdleCallback 的浏览器、Node 里直接下一轮） */
function idle(callback: () => void): void {
  const request = (globalThis as { requestIdleCallback?: (cb: () => void, opts: { timeout: number }) => number })
    .requestIdleCallback;
  if (request) request(callback, { timeout: 200 });
  else setTimeout(callback, 0);
}

function pump(): void {
  pumping = true;
  const start = now();
  try {
    for (;;) {
      const t = now();
      let best: [string, Job] | null = null;
      for (const entry of jobs) {
        if (entry[1].ready > t) continue;
        if (!best || (entry[1].visible() && !best[1].visible())) best = entry;
      }
      if (!best) break;
      jobs.delete(best[0]);
      try {
        best[1].run();
      } catch (error) {
        console.warn('[shiba] 缩略图没画出来', error);
      }
      if (now() - start >= SLICE_BUDGET) break;
    }
  } finally {
    pumping = false;
  }
  schedule();
}

// ───── 看得见才画 ─────

/**
 * 元素在不在（离）可见区域附近：滚到附近才画缩略图。root 是滚动的那个容器（不给时按窗口），
 * margin 是提前多少开始画。不支持 IntersectionObserver 的环境一直当作看得见
 */
export function useNearViewport(
  element: RefObject<Element | null>,
  root?: RefObject<Element | null>,
  margin = '160px',
): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const target = element.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), {
      root: root?.current ?? null,
      rootMargin: margin,
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [element, root, margin]);
  return near;
}

/** 把画好的位图放进 canvas；没画出来时清空 */
export function putBitmap(canvas: HTMLCanvasElement, bitmap: Bitmap | null): void {
  if (!bitmap) {
    canvas.width = 0;
    canvas.height = 0;
    return;
  }
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')?.putImageData(new ImageData(bitmap.data, bitmap.width, bitmap.height), 0, 0);
}

/** 缩略图该画多大（像素）：按显示出来的宽度乘以屏幕的像素比，往上取到 40 的倍数（拖宽一点不用重画），不超过 max */
export function thumbnailPixels(cssWidth: number, devicePixelRatio: number, max: number): number {
  if (!(cssWidth > 0)) return max;
  return Math.min(max, Math.ceil((cssWidth * Math.max(1, devicePixelRatio)) / 40) * 40);
}

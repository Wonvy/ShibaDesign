import type { CanvasKit } from 'canvaskit-wasm';
import {
  encodedImageSize,
  AssetStore,
  DocStore,
  ancestors,
  applyToPoint,
  artboardOf,
  artboards,
  descendants,
  invert,
  isDescendantOf,
  isEnterable,
  maskParts,
  isInstanceCopy,
  hasShapeStyle,
  imageHistogram,
  contentAwareFill,
  poissonBlend,
  containerStripeBands,
  squareGridLines,
  rectCenter,
  rectContainsPoint,
  slides,
  transformRect,
  unionRects,
  worldTransform,
  type ArtboardNode,
  type ContentAwareOptions,
  type LayoutGrid,
  type PageNode,
  type AssetMeta,
  type Color,
  type ImageFill,
  type ImageHistogram,
  type Matrix,
  type NodeId,
  type NodePatch,
  type Point,
  type PoissonBlendOptions,
  type PoissonPatchResult,
  type Rect,
  type SceneNode,
  type TextNode,
  type TextStyle,
} from '@shiba/core';
import {
  FontManager,
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  TextLayouts,
  createTextNodeType,
  TextAppearances,
  ensureTextFonts,
  registerBuiltinNodeTypes,
  renderImagePreview,
  activeLocalAdjustments,
  activeRetouchId,
  composeLocalAdjustments,
  type Bitmap,
  type Camera,
  type EffectPart,
  type FrameStats,
  type Ghost,
  type PaintPart,
  type ThumbnailOptions,
} from '@shiba/renderer';
import type { PdfExportContext, PdfExportOptions } from '@shiba/renderer/pdf';
import type { PptxExportOptions } from '@shiba/renderer/pptx';
import type { PsdExportContext, PsdExportOptions } from '@shiba/renderer/psd';
import type { SvgExportOptions, SvgLayers, SvgTextMode } from '@shiba/renderer/svg';
import type { ShapedEmoji, TextOutlinePart } from '@shiba/renderer/text-outline';
import type { AlignPreview } from './align-preview';
import { autoLayoutNormalizer, relayoutAll } from './auto-layout';
import { layoutPushNormalizer } from './commands/artboard';
import { replaceTextWithOutlines } from './commands/path';
import { CommandRegistry } from './commands/command';
import { InputController } from './input';
import { DEFAULT_BINDINGS, Keymap } from './keymap';
import { Overlay } from './overlay';
import { PixelSelectionManager } from './pixel-selection';
import { Registry } from './registry';
import type { InpaintSolver, PoissonSolver } from './tools/image-retouch';
import type { DragHint, Tool } from './tools/tool';
import { DEFAULT_PENCIL_TOLERANCE, MAX_PENCIL_TOLERANCE, MIN_PENCIL_TOLERANCE } from './tools/pencil';
import { GuideController } from './guides';
import {
  computeAnimationScene,
  displayTransform,
  posedHit,
  type AnimationScene,
  type AnimationTime,
} from './keyframe-time';
import { buildTargets, type Cubic, type PointTargets, type SnapFeedback, type SnapTargets } from './snap';
import {
  DEFAULT_CLONE_STAMP,
  DEFAULT_MAGIC_WAND,
  DEFAULT_MATTE_BRUSH,
  DEFAULT_MOSAIC_BRUSH,
  DEFAULT_PATCH_TOOL,
  DEFAULT_QUICK_SELECT,
  DEFAULT_SPOT_HEALING,
  DEFAULT_VIEW_OPTIONS,
  MATTE_BRUSH_SIZES,
} from './types';
import type { CanvasTheme, ContextInfo, EditorState, TextEditing, ViewMode, ViewOptions } from './types';
import type { FillEditing } from './fill-handles';

/** 统计直方图用的预览图长边多少像素：几万个像素，统计出来的形状和原图几乎一样，算起来几毫秒 */
const HISTOGRAM_SIDE = 256;
const MIN_ZOOM = 0.02;
const MAX_ZOOM = 64;
/**
 * 平滑缩放的时间常数，毫秒：每过这么久，离目标还差的缩放（按对数算）剩下 1/e。
 * 50 毫秒时大约 100 毫秒走完八成多、150 毫秒走完九成五，跟手又不跳
 */
const ZOOM_SMOOTHING_MS = 50;
/** 连续缩放停下这么久以后算停了：内容多时缩放过程中用上一帧的画面凑合（见渲染器的 FrameOptions.quick），停了再画清楚 */
const QUICK_ZOOM_SETTLE_MS = 150;
const FIT_PADDING = 48;

export interface SelectionFrame {
  /** 框的四个角，世界坐标，依次是左上、右上、右下、左下（按对象自己的方向） */
  corners: [Point, Point, Point, Point];
  /** 只选了一个对象时：它的 id、本地包围盒、本地到世界的变换 */
  single: { id: NodeId; box: Rect; world: Matrix } | null;
  /** 是否显示旋转手柄。画板不能旋转 */
  rotatable: boolean;
}

export interface EditorOptions {
  ck: CanvasKit;
  store: DocStore;
  theme: CanvasTheme;
  /** 新建文本时默认使用的字体家族。宿主负责用 editor.fonts.addFamily 登记这些家族 */
  defaultFonts: { latin: string; cjk: string };
  /** 图片等资源的存放处。不传时编辑器自己建一个空的 */
  assets?: AssetStore;
}

/**
 * 编辑器内核。持有文档、相机、选区和当前工具，不依赖任何界面框架。
 * 具体功能都通过三张注册表接入：nodeTypes（节点类型）、tools（工具）、commands（命令）。
 */
/** 在蒙版组里点在蒙版轮廓线上选中蒙版时的容差，屏幕像素 */
const MASK_OUTLINE_HIT = 5;

export class Editor {
  readonly ck: CanvasKit;
  readonly store: DocStore;
  readonly nodeTypes = new NodeTypeRegistry();
  readonly geometry: GeometryCache;
  readonly fonts: FontManager;
  readonly textLayouts: TextLayouts;
  /** 从 PDF 导入、还没改过的文字按原字形显示，见 core 的 text-appearance.ts */
  readonly textAppearances: TextAppearances;
  readonly assets: AssetStore;
  readonly images: ImageCache;
  readonly tools = new Registry<Tool>('工具');
  readonly commands: CommandRegistry;
  readonly keymap = new Keymap().add(...DEFAULT_BINDINGS);
  /** 图片的临时像素选区（魔棒、快速选择、修补工具共享，仿制图章受它约束） */
  readonly pixelSelection = new PixelSelectionManager();
  /** 宿主可选注入的后台泊松融合求解器（Web Worker）；未注入时同步回退到 @shiba/core 的 poissonBlend */
  poissonSolver: PoissonSolver | null = null;
  /** 宿主可选注入的后台内容识别填充求解器（Web Worker）；未注入时同步回退到 @shiba/core 的 contentAwareFill */
  inpaintSolver: InpaintSolver | null = null;

  camera: Camera = { x: 0, y: 0, zoom: 1 };
  theme: CanvasTheme;
  /** 画布区域的大小，CSS 像素 */
  viewport = { width: 0, height: 0 };
  /** 节点显示名。界面层注入带翻译的版本，内核本身不产生给人看的文字 */
  labelOf: (node: SceneNode) => string = (node) => node.name ?? `${node.type} ${node.seq}`;
  /** 新建文本时使用的样式 */
  defaultTextStyle: TextStyle;
  /**
   * 需要接收键盘输入的元素。文本编辑时是那个隐藏的输入框：
   * 点击画布后焦点要回到它身上，而不是画布，否则输入法会断开。
   */
  keyboardTarget: HTMLElement | null = null;
  private hoverId: NodeId | null = null;
  /** 正在往画布上拖放图片、图标时，松手会填入或替换的那个目标节点（即使已选中也高亮） */
  private dropTargetId: NodeId | null = null;
  /** 标尺和辅助线的操作，见 guides.ts */
  readonly guides: GuideController = new GuideController(this);
  /**
   * 拖动中的自动布局预览：正在拖的东西（moving）不参与排列，跟着鼠标走；target 画框排列的第 position 个位置
   * 留一个 size 大的空位，其余的照常排，所以拖动时别的子对象实时让出位置、拖出去时空位收起来。
   * 选择工具在拖动开始时设、松手和取消时清掉；不拖的时候是 null
   */
  layoutDrag: LayoutDragPreview | null = null;
  /** 界面层设置：双击辅助线时调用（弹出输入位置的对话框） */
  guideEditHandler: ((guide: { container: NodeId; id: string }) => void) | null = null;
  /** 双击画布上的圆角控件：界面在这个点（画布的 CSS 像素）旁边弹出圆角的小面板 */
  cornerEditHandler: ((point: { x: number; y: number }) => void) | null = null;
  /** 双击图片占位框（见 placeholders.ts）：界面让用户选一张图片，放进选中的这个占位框 */
  imagePlaceholderHandler: ((id: NodeId) => void) | null = null;
  private snapFeedbackValue: SnapFeedback | null = null;
  private alignPreviewValue: AlignPreview | null = null;
  private measuringValue = false;
  private pointTargetCache: { key: string; targets: PointTargets } | null = null;

  private state: EditorState;
  private listeners = new Set<() => void>();
  private renderer: Renderer | null = null;
  /** 没挂载时画缩略图用的渲染器，见 renderThumbnail */
  private offscreen: Renderer | null = null;
  private overlay: Overlay | null = null;
  private input: InputController | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private frame = 0;
  /** 连续平移或缩放（空格/中键拖动、触控板滑动、捏合、滚轮）到这个时刻为止还算在进行，见 QUICK_ZOOM_SETTLE_MS */
  private quickCameraUntil = 0;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 有像素选区时驱动蚂蚁线滚动的轻量定时器（只重绘 2D 覆盖层，不触碰 Skia 场景） */
  private antsTimer: ReturnType<typeof setInterval> | null = null;
  /** 图片直方图的缓存，见 imageHistogram */
  private histograms = new Map<string, ImageHistogram>();
  /** 平滑缩放的动画，见 smoothZoomAt */
  private zoomAnimation: { target: number; x: number; y: number; frame: number; last: number } | null = null;
  private autoFit = true;
  private mountedElements: HTMLElement[] = [];
  private mountContainer: HTMLElement | null = null;
  private mergeCounter = 0;
  /** 时间轴上看着的那个时刻的样子，按文档版本和时刻缓存，见 animationScene */
  private sceneCache: { version: number; slideId: NodeId; time: number; scene: AnimationScene | null } | null = null;

  constructor(options: EditorOptions) {
    this.ck = options.ck;
    this.store = options.store;
    this.theme = options.theme;
    this.defaultTextStyle = {
      fontFamily: options.defaultFonts,
      fontSize: 48,
      fontWeight: 400,
      lineHeight: 1.4,
      letterSpacing: 0,
    };
    this.assets = options.assets ?? new AssetStore();
    this.fonts = new FontManager(this.ck);
    this.textLayouts = new TextLayouts(this.ck, this.store, this.fonts);
    this.textAppearances = new TextAppearances(this.ck, this.store, this.assets);
    registerBuiltinNodeTypes(this.nodeTypes);
    this.nodeTypes.register(createTextNodeType(this.textLayouts, this.textAppearances));
    this.geometry = new GeometryCache(this.ck, this.store, this.nodeTypes);
    this.fonts.onChange(() => this.onFontsChange());
    this.store.addNormalizer(autoLayoutNormalizer(this));
    // 按版式新建的页上，标题打长了把下面的东西推开
    this.store.addNormalizer(layoutPushNormalizer(this));
    this.images = new ImageCache(this.ck, this.assets);
    this.assets.subscribe(() => this.onAssetsChange());
    // 大图的代理图 / 多级 LOD 在 Worker 里解好了：首次出图通知界面刷缩略图，纯升档/降档只重画主画布
    this.images.onChange((firstReady) => {
      if (firstReady) this.onResourcesReady();
      else {
        this.renderer?.invalidate();
        this.requestRender();
      }
    });
    this.commands = new CommandRegistry(this);
    this.state = {
      tool: 'select',
      selection: [],
      viewMode: 'canvas',
      activeArtboardId: slides(this.store)[0]?.id ?? null,
      zoom: 1,
      canUndo: this.store.canUndo,
      canRedo: this.store.canRedo,
      docVersion: this.store.version,
      resourceEpoch: 0,
      textEditing: null,
      fillEditing: null,
      view: DEFAULT_VIEW_OPTIONS,
      lockedTool: null,
      keyObject: null,
      pickedAnchors: 0,
      matteBrush: DEFAULT_MATTE_BRUSH,
      magicWand: DEFAULT_MAGIC_WAND,
      quickSelect: DEFAULT_QUICK_SELECT,
      cloneStamp: DEFAULT_CLONE_STAMP,
      patchTool: DEFAULT_PATCH_TOOL,
      spotHealing: DEFAULT_SPOT_HEALING,
      mosaicBrush: DEFAULT_MOSAIC_BRUSH,
      pixelSelection: null,
      quickMask: false,
      activeLocalAdjustmentId: null,
      patchBusy: false,
      pencilTolerance: DEFAULT_PENCIL_TOLERANCE,
      notice: null,
      animationTime: null,
    };
    this.pixelSelection.onChange(() => {
      this.syncAntsTimer();
      const summary = this.pixelSelection.summary;
      const quickMask = summary === null && this.state.activeLocalAdjustmentId === null ? false : this.state.quickMask;
      this.setState({ pixelSelection: summary, quickMask });
    });
    this.store.subscribe(() => this.onDocumentChange());
  }

  /** 有字体加载完成：文本的大小和样子都可能变了，通知重排（缓存按 fonts.epoch 自动失效，不清空以便多阶段加载期间保住旧画面） */
  private onFontsChange(): void {
    this.geometry.invalidate((node) => node.type === 'text');
    // 文字的大小变了：自动布局重新排，不进撤销历史
    relayoutAll(this);
    this.onResourcesReady();
  }

  /** 字体或图片到位了：文档没变，但画面该变 */
  /** 资源库变了：图片要重新解码，保真文字的字形库可能刚到，文本框的范围也跟着变 */
  private onAssetsChange(): void {
    this.geometry.invalidate((node) => node.type === 'text' && node.appearance !== undefined);
    this.onResourcesReady();
  }

  private onResourcesReady(): void {
    this.renderer?.invalidate();
    this.setState({ resourceEpoch: this.state.resourceEpoch + 1 });
  }

  // ───────────── 状态订阅 ─────────────

  getState = (): EditorState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private setState(patch: Partial<EditorState>): void {
    this.publish(patch);
    this.requestRender();
  }

  /** 改状态并通知界面，不另外请求重画（已经在画这一帧的时候用） */
  private publish(patch: Partial<EditorState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private onDocumentChange(): void {
    this.pixelSelection.syncWithStore(this.store);
    const selection = this.state.selection.filter((id) => this.store.has(id));
    let active = this.state.activeArtboardId;
    if (!active || !this.store.has(active)) active = slides(this.store)[0]?.id ?? artboards(this.store)[0]?.id ?? null;
    const activeLocal = this.validLocalAdjustment(this.state.activeLocalAdjustmentId, selection);
    const quickMask = activeLocal === null && this.pixelSelection.current === null ? false : this.state.quickMask;
    this.setState({
      selection: selection.length === this.state.selection.length ? this.state.selection : selection,
      keyObject: validKey(this.state.keyObject, selection),
      activeArtboardId: active,
      canUndo: this.store.canUndo,
      canRedo: this.store.canRedo,
      docVersion: this.store.version,
      fillEditing: this.validFillEditing(this.state.fillEditing),
      animationTime: this.validAnimationTime(this.state.animationTime),
      activeLocalAdjustmentId: activeLocal,
      quickMask,
    });
  }

  /** 当前正在编辑的局部调整项是否仍然挂在当前选中的图片节点上 */
  private validLocalAdjustment(id: string | null, selection: readonly NodeId[]): string | null {
    if (!id) return null;
    for (const nodeId of selection) {
      const node = this.store.get(nodeId);
      const fill = node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
      if (fill) return fill.localAdjustments?.some((item) => item.id === id) ? id : null;
    }
    return null;
  }

  /** 看着的那一页还在、还是幻灯片吗（删了、撤销没了就不看了） */
  private validAnimationTime(at: AnimationTime | null): AnimationTime | null {
    if (!at) return null;
    const slide = this.store.get(at.slideId);
    return slide?.type === 'artboard' && slide.deck ? at : null;
  }

  // ───────────── 时间轴上的时刻（#199，见 keyframe-time.ts） ─────────────

  /** 时间轴上看着的时刻：画布上那一页按那个时刻的样子画。没在看时 null */
  get animationTime(): AnimationTime | null {
    return this.state.animationTime;
  }

  setAnimationTime(at: AnimationTime | null): void {
    const next = this.validAnimationTime(at ? { slideId: at.slideId, time: Math.max(0, at.time) } : null);
    const now = this.state.animationTime;
    if (next === now || (next && now && next.slideId === now.slideId && next.time === now.time)) return;
    this.setState({ animationTime: next });
  }

  /** 看着的那个时刻这一页的样子；没在看时 null */
  animationScene(): AnimationScene | null {
    const at = this.state.animationTime;
    if (!at) return null;
    const cache = this.sceneCache;
    if (cache && cache.version === this.store.version && cache.slideId === at.slideId && cache.time === at.time) {
      return cache.scene;
    }
    const scene = computeAnimationScene(this, at);
    this.sceneCache = { version: this.store.version, slideId: at.slideId, time: at.time, scene };
    return scene;
  }

  /** 节点画出来时的"本地坐标 → 世界坐标"（看着某个时刻时，动画碰到的对象按那时的样子） */
  displayTransform(id: NodeId): Matrix {
    return displayTransform(this, id);
  }

  /** 节点画出来的样子：看着某个时刻、关键帧改了它的宽高、圆角、颜色时是改过的，否则就是文档里的 */
  displayNode(id: NodeId): SceneNode | undefined {
    return this.animationScene()?.poses.get(id)?.node ?? this.store.get(id);
  }

  /** 在画布上调整的填充还在不在（节点删了、撤销到了别的填充，就退出） */
  private validFillEditing(editing: FillEditing | null): FillEditing | null {
    if (!editing) return null;
    const node = this.store.get(editing.id);
    const fill = node && 'fill' in node ? node.fill : null;
    return fill && typeof fill === 'object' && fill.type === editing.kind ? editing : null;
  }

  get fillEditing(): FillEditing | null {
    return this.state.fillEditing;
  }

  /**
   * 进入或退出"在画布上调整填充"。进入时把选区换成这个节点；节点没有这种填充时不进入
   */
  setFillEditing(next: FillEditing | null): void {
    const valid = this.validFillEditing(next);
    if (valid && !(this.state.selection.length === 1 && this.state.selection[0] === valid.id)) {
      this.select([valid.id]);
    }
    const current = this.state.fillEditing;
    if (current?.id === valid?.id && current?.kind === valid?.kind) return;
    this.setState({ fillEditing: valid });
  }

  /** 文本工具在编辑文字、选中范围变化时调用。范围没变时不通知，免得界面跟着光标闪烁时也重画 */
  setTextEditing(next: TextEditing | null): void {
    const current = this.state.textEditing;
    if (
      current === next ||
      (current &&
        next &&
        current.nodeId === next.nodeId &&
        current.start === next.start &&
        current.end === next.end &&
        current.typing === next.typing)
    ) {
      return;
    }
    this.setState({ textEditing: next });
  }

  // ───────────── 选区 ─────────────

  get selection(): readonly NodeId[] {
    return this.state.selection;
  }

  selectedNodes(): SceneNode[] {
    return this.state.selection.map((id) => this.store.get(id)).filter((n): n is SceneNode => n !== undefined);
  }

  /** 对齐基准，见 EditorState.keyObject */
  get keyObject(): NodeId | null {
    return this.state.keyObject;
  }

  /** 设对齐基准；不在选区里、或者只选了一个时等于去掉 */
  setKeyObject(id: NodeId | null): void {
    const next = validKey(id, this.state.selection);
    if (next !== this.state.keyObject) this.setState({ keyObject: next });
  }

  /**
   * 要半透明画出被裁掉部分的东西（见渲染器的 Ghost）：在画布上调整图片时是那张图片；
   * 只选中了蒙版组里的一个内容（不是蒙版本身）时是它在蒙版外面的部分
   */
  ghostTarget(): Ghost | null {
    const editing = this.state.fillEditing;
    if (editing?.kind === 'image') return { kind: 'image', id: editing.id };
    const nodes = this.selectedNodes();
    const only = nodes.length === 1 ? nodes[0]! : null;
    const parent = only?.parent ? this.store.get(only.parent) : undefined;
    if (!only || parent?.type !== 'group' || !parent.mask) return null;
    const { mask } = maskParts(this.store, parent);
    return mask?.visible && mask.id !== only.id ? { kind: 'masked', id: only.id } : null;
  }

  /**
   * 正在拖的是什么（挪对象、缩放、画形状……），界面按它在画布底部显示修饰键提示。没按着鼠标、
   * 或者这种拖动没什么可提示的时候是 null
   */
  get dragHint(): DragHint | null {
    if (!this.input?.isDown) return null;
    return this.tool.dragHint?.(this) ?? null;
  }

  /** 直接选择工具在画的时候报选中了几个锚点，见 EditorState.pickedAnchors。只通知界面，不另外请求重画 */
  notePickedAnchors(count: number): void {
    if (count !== this.state.pickedAnchors) this.publish({ pickedAnchors: count });
  }

  select(ids: readonly NodeId[]): void {
    const unique = [...new Set(ids)].filter((id) => this.store.has(id));
    const first = unique[0];
    const board = first ? artboardOf(this.store, first) : null;
    const editing = this.state.fillEditing;
    const activeLocal = this.validLocalAdjustment(this.state.activeLocalAdjustmentId, unique);
    const quickMask = activeLocal === null && this.pixelSelection.current === null ? false : this.state.quickMask;
    this.setState({
      selection: unique,
      keyObject: validKey(this.state.keyObject, unique),
      activeArtboardId: board && this.state.viewMode === 'canvas' ? board.id : this.state.activeArtboardId,
      // 换了选区就不再调整原来那个节点的填充和局部调整
      fillEditing: editing && unique.length === 1 && unique[0] === editing.id ? editing : null,
      activeLocalAdjustmentId: activeLocal,
      quickMask,
    });
  }

  clearSelection(): void {
    const quickMask = this.pixelSelection.current === null ? false : this.state.quickMask;
    if (this.state.selection.length > 0 || this.state.activeLocalAdjustmentId !== null) {
      this.setState({ selection: [], fillEditing: null, activeLocalAdjustmentId: null, quickMask });
    }
  }

  /**
   * 选区框：画在画布上、带控制柄的那个框。
   * 只选一个对象时，框跟着对象一起倾斜，缩放沿对象自己的方向进行；
   * 多选时是一个不倾斜的外接矩形。
   */
  selectionFrame(options: { display?: boolean } = {}): SelectionFrame | null {
    const nodes = this.selectedNodes();
    const only = nodes.length === 1 ? nodes[0]! : null;
    if (only) {
      // 看着某个时刻、宽高被关键帧改了时，框按改过的大小
      const box = this.geometry.localBounds((options.display && this.displayNode(only.id)) || only);
      // display：看着时间轴上的某个时刻时按画出来的样子（画布上的选区框、控制柄）；属性栏、命令按对象本身
      const world = options.display ? this.displayTransform(only.id) : worldTransform(this.store, only.id);
      const corner = (x: number, y: number): Point => {
        const [wx, wy] = applyToPoint(world, x, y);
        return { x: wx, y: wy };
      };
      return {
        corners: [
          corner(box.x, box.y),
          corner(box.x + box.w, box.y),
          corner(box.x + box.w, box.y + box.h),
          corner(box.x, box.y + box.h),
        ],
        single: { id: only.id, box, world },
        rotatable: only.type !== 'artboard',
      };
    }
    const bounds = this.selectionBounds();
    if (!bounds) return null;
    return {
      corners: [
        { x: bounds.x, y: bounds.y },
        { x: bounds.x + bounds.w, y: bounds.y },
        { x: bounds.x + bounds.w, y: bounds.y + bounds.h },
        { x: bounds.x, y: bounds.y + bounds.h },
      ],
      single: null,
      rotatable: nodes.some((n) => n.type !== 'artboard'),
    };
  }

  /** 选区在世界坐标下的整体外接矩形 */
  selectionBounds(): Rect | null {
    return unionRects(this.selectedNodes().map((n) => this.geometry.worldBounds(n)));
  }

  /** 对选中的每个节点应用修改；fn 返回 null 表示跳过该节点 */
  updateSelection(label: string, fn: (node: SceneNode) => NodePatch | null, mergeKey?: string): void {
    this.store.transact(
      label,
      (tx) => {
        for (const node of this.selectedNodes()) {
          const patch = fn(node);
          if (patch) tx.update(node.id, patch);
        }
      },
      { mergeKey },
    );
  }

  /** 生成一个新的合并键：一次拖动内的所有事务用同一个键 */
  newMergeKey(prefix: string): string {
    this.mergeCounter += 1;
    return `${prefix}:${this.mergeCounter}`;
  }

  // ───────────── 工具 ─────────────

  get tool(): Tool {
    return this.tools.require(this.state.tool);
  }

  /** 锁住的工具：画完一个形状不回到选择工具，可以连续画（双击工具按钮锁住，换工具时解开） */
  get toolLocked(): boolean {
    return this.state.lockedTool !== null && this.state.lockedTool === this.state.tool;
  }

  /** 切到这个工具并锁住它；已经锁着这个工具时解开 */
  lockTool(id: string): void {
    if (this.state.lockedTool === id && this.state.tool === id) {
      this.setState({ lockedTool: null });
      return;
    }
    this.setTool(id);
    this.setState({ lockedTool: id });
  }

  setTool(id: string): void {
    if (!this.tools.has(id) || id === this.state.tool) return;
    if (this.state.lockedTool !== id) this.state = { ...this.state, lockedTool: null };
    this.tool.onDeactivate?.(this);
    this.setState({ tool: id, fillEditing: null });
    this.tool.onActivate?.(this);
    this.setCursor(this.tool.cursor);
  }

  setCursor(cursor: string): void {
    this.input?.setCursor(cursor);
  }

  // ───────────── 视图 ─────────────

  get viewMode(): ViewMode {
    return this.state.viewMode;
  }

  get activeArtboard(): ArtboardNode | null {
    const node = this.state.activeArtboardId ? this.store.get(this.state.activeArtboardId) : undefined;
    return node?.type === 'artboard' ? node : null;
  }

  /** 当前视图下参与绘制和命中的根节点 */
  roots(): NodeId[] {
    if (this.state.viewMode === 'slides') {
      const board = this.activeArtboard;
      return board ? [board.id] : [];
    }
    return [this.store.root.id];
  }

  setViewMode(mode: ViewMode): void {
    if (mode === this.state.viewMode) return;
    const selection =
      mode === 'slides'
        ? this.state.selection.filter((id) => artboardOf(this.store, id)?.id === this.state.activeArtboardId)
        : this.state.selection;
    this.setState({ viewMode: mode, selection });
    this.zoomToFit();
  }

  setActiveArtboard(id: NodeId): void {
    if (this.store.get(id)?.type !== 'artboard') return;
    const selection =
      this.state.viewMode === 'slides'
        ? this.state.selection.filter((sel) => artboardOf(this.store, sel)?.id === id)
        : this.state.selection;
    // 换了一页：不再看上一页的某个时刻
    const animationTime = this.state.animationTime?.slideId === id ? this.state.animationTime : null;
    this.setState({ activeArtboardId: id, selection, animationTime });
    if (this.state.viewMode === 'slides') this.zoomToFit();
  }

  screenToWorld(x: number, y: number): Point {
    return { x: (x - this.camera.x) / this.camera.zoom, y: (y - this.camera.y) / this.camera.zoom };
  }

  worldToScreen(x: number, y: number): Point {
    return { x: x * this.camera.zoom + this.camera.x, y: y * this.camera.zoom + this.camera.y };
  }

  panBy(dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    this.autoFit = false;
    this.camera = { ...this.camera, x: this.camera.x + dx, y: this.camera.y + dy };
    this.markContinuousCamera();
    this.requestRender();
  }

  /**
   * 以屏幕上的某个点为中心缩放，立刻到位（触控板捏合、按钮、快捷键用）。
   * continuous：这是一串连续缩放里的一下（捏合）；内容多时过程中先用上一帧的画面凑合，停下后再画清楚
   */
  zoomAt(screenX: number, screenY: number, factor: number, continuous = false): void {
    this.stopZoomAnimation();
    if (continuous) this.markContinuousCamera();
    else this.clearContinuousCamera();
    this.applyZoom(screenX, screenY, factor);
  }

  private markContinuousCamera(): void {
    this.quickCameraUntil = performance.now() + QUICK_ZOOM_SETTLE_MS;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.requestRender();
    }, QUICK_ZOOM_SETTLE_MS + 10);
  }

  private clearContinuousCamera(): void {
    this.quickCameraUntil = 0;
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  /**
   * 以屏幕上的某个点为中心平滑缩放（鼠标滚轮用）：不是一下跳过去，而是在接下来的几帧里按指数缓动走到目标。
   * 动画进行中又来了一格，目标接着乘上去，中心换成新的鼠标位置，所以连续滚几格是一段连贯的缩放
   */
  smoothZoomAt(screenX: number, screenY: number, factor: number): void {
    const running = this.zoomAnimation;
    const base = running?.target ?? this.camera.zoom;
    const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, base * factor));
    if (running) {
      running.target = target;
      running.x = screenX;
      running.y = screenY;
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      this.applyZoom(screenX, screenY, target / this.camera.zoom);
      return;
    }
    // 第一帧按一帧的时长算，按下滚轮的这一帧就开始动
    const animation = { target, x: screenX, y: screenY, frame: 0, last: performance.now() - 16 };
    this.zoomAnimation = animation;
    const step = (now: number): void => {
      if (this.zoomAnimation !== animation) return;
      const dt = Math.min(100, Math.max(0, now - animation.last));
      animation.last = now;
      const current = Math.log(this.camera.zoom);
      const goal = Math.log(animation.target);
      const next =
        Math.abs(goal - current) < 0.002 ? goal : current + (goal - current) * (1 - Math.exp(-dt / ZOOM_SMOOTHING_MS));
      this.markContinuousCamera();
      this.applyZoom(animation.x, animation.y, Math.exp(next - current), true);
      if (next === goal) {
        this.zoomAnimation = null;
        return;
      }
      animation.frame = requestAnimationFrame(step);
    };
    animation.frame = requestAnimationFrame(step);
  }

  /** 平滑缩放的动画进行中时停下（别的操作要直接设相机了） */
  private stopZoomAnimation(): void {
    if (!this.zoomAnimation) return;
    cancelAnimationFrame(this.zoomAnimation.frame);
    this.zoomAnimation = null;
  }

  /**
   * 改相机的缩放。界面上显示的缩放比例（state.zoom）不在这里通知，而是在画这一帧时同步一次：
   * 滚轮、捏合一秒能来上百个事件，每个都通知界面的话，顶栏这些订阅了状态的组件要跟着重画上百次
   */
  private applyZoom(screenX: number, screenY: number, factor: number, immediate = false): void {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.camera.zoom * factor));
    const world = this.screenToWorld(screenX, screenY);
    this.autoFit = false;
    this.camera = { zoom, x: screenX - world.x * zoom, y: screenY - world.y * zoom };
    if (this.renderer) {
      if (immediate) {
        if (this.frame) {
          cancelAnimationFrame(this.frame);
          this.frame = 0;
        }
        this.renderNow();
      } else {
        this.requestRender();
      }
    } else this.setState({ zoom });
  }

  zoomBy(factor: number): void {
    this.zoomAt(this.viewport.width / 2, this.viewport.height / 2, factor);
  }

  /** 让一个世界坐标矩形正好显示在视口里；不传时显示当前视图的全部内容 */
  zoomToFit(target?: Rect): void {
    this.stopZoomAnimation();
    this.clearContinuousCamera();
    const rect = target ?? this.contentBounds();
    this.autoFit = target === undefined;
    if (!rect || rect.w <= 0 || rect.h <= 0 || this.viewport.width === 0) {
      this.requestRender();
      return;
    }
    const zoom = Math.min(
      MAX_ZOOM,
      Math.max(
        MIN_ZOOM,
        Math.min((this.viewport.width - FIT_PADDING * 2) / rect.w, (this.viewport.height - FIT_PADDING * 2) / rect.h),
      ),
    );
    this.camera = {
      zoom,
      x: (this.viewport.width - rect.w * zoom) / 2 - rect.x * zoom,
      y: (this.viewport.height - rect.h * zoom) / 2 - rect.y * zoom,
    };
    this.setState({ zoom });
  }

  private contentBounds(): Rect | null {
    if (this.state.viewMode === 'slides') {
      const board = this.activeArtboard;
      return board ? this.geometry.worldBounds(board) : null;
    }
    const rect = this.geometry.worldBounds(this.store.root);
    return rect.w > 0 && rect.h > 0 ? rect : null;
  }

  // ───────────── 命中 ─────────────

  /**
   * 点中的"可选对象"。默认是画板或页面的直接子节点：点中编组或布尔组内部时，选中的是整个组。
   * 但如果当前选中的对象本身就在某个组里（说明用户已经"进入"了这个组），
   * 那么点这个组里的其他成员，选中的是那个成员而不是整个组。
   * artboard 是该点所在的画板，点在画板外时为 null。
   */
  pick(world: Point): { node: SceneNode | null; artboard: ArtboardNode | null } {
    const tolerance = 4 / this.camera.zoom;
    // 看着某个时刻时，动画碰到的对象按那时的样子点
    const hit = posedHit(this, world, this.geometry.hitTest(world.x, world.y, this.roots(), tolerance), tolerance);
    const entered = new Set<NodeId>();
    for (const selected of this.selectedNodes()) {
      const parent = selected.parent ? this.store.get(selected.parent) : undefined;
      if (parent && isEnterable(parent)) entered.add(parent.id);
    }
    // 已经进入的布尔组：命中测试只认整个布尔组的结果，换成里面鼠标下的那个运算对象（可能一层层套着）。
    // 减去顶层时上面那个形状落在被减掉的地方，结果上点不中，所以点空了（或者只点到画板）时也在进入的布尔组里找
    let target: SceneNode | null = hit && hit.type !== 'artboard' ? hit : null;
    // 已经进入的蒙版组：蒙版本身点不中（画面上看不见它），但点在它的轮廓线上（选中内容时画成虚线）时选中蒙版，可以挪它
    for (const id of entered) {
      const group = this.store.get(id);
      const mask = group?.type === 'group' && group.mask ? maskParts(this.store, group).mask : null;
      if (mask?.visible && !mask.locked && this.nearOutline(mask, world, MASK_OUTLINE_HIT / this.camera.zoom)) {
        target = mask;
        break;
      }
    }
    if (!target) {
      for (const id of entered) {
        const inner = this.store.get(id)?.type === 'boolean' ? this.pickInBoolean(world, id) : null;
        if (inner) {
          target = inner;
          break;
        }
      }
    }
    while (target?.type === 'boolean' && entered.has(target.id)) {
      const inner = this.pickInBoolean(world, target.id);
      if (!inner) break;
      target = inner;
    }
    if (!target) return { node: null, artboard: hit?.type === 'artboard' ? hit : null };
    const chain = [target, ...ancestors(this.store, target.id)];
    let node: SceneNode = target;
    for (const candidate of chain) {
      const parent = candidate.parent ? this.store.get(candidate.parent) : undefined;
      if (!parent || parent.type === 'page' || parent.type === 'artboard' || entered.has(parent.id)) {
        node = candidate;
        break;
      }
    }
    return { node, artboard: artboardOf(this.store, node.id) };
  }

  /**
   * 点下面最里面的那个对象，不管套了几层编组（⌘ 单击深选）。点在画板空白处、空白处时返回 null
   */
  pickDeep(world: Point): SceneNode | null {
    const tolerance = 4 / this.camera.zoom;
    const hit = posedHit(this, world, this.geometry.hitTest(world.x, world.y, this.roots(), tolerance), tolerance);
    return hit && hit.type !== 'artboard' ? hit : null;
  }

  /**
   * 右键点到了什么，并按设计软件的习惯调整选区：点在没选中的对象上先选中它；点在已经选中的对象上（或者选区框里）
   * 保持选区；点在画板空白处、画布空白处取消选区。正在编辑文字时是文字菜单，选区不动
   */
  contextAt(x: number, y: number): ContextInfo {
    const world = this.screenToWorld(x, y);
    const stack = this.nodesAt(world).map((n) => n.id);
    const editing = this.state.textEditing;
    if (editing) return { target: { kind: 'text', id: editing.nodeId }, world, stack };
    const own = this.tool.contextTarget?.(x, y, this);
    if (own) return { target: own, world, stack };
    const guide = this.guides.hit(x, y);
    if (guide?.kind === 'ruler') return { target: { kind: 'ruler' }, world, stack };
    if (guide?.kind === 'guide') {
      return { target: { kind: 'guide', container: guide.container, id: guide.id }, world, stack };
    }
    const label = this.overlay?.hitArtboardLabel(x, y);
    if (label) {
      this.select([label]);
      // 页面上的画框也有名字标签，它的菜单是对象的菜单
      if (this.store.get(label)?.type === 'frame')
        return { target: { kind: 'object', ids: [label], hit: label }, world, stack };
      return { target: { kind: 'artboard', id: label }, world, stack };
    }
    const picked = this.pick(world);
    const node = picked.node;
    if (node) {
      const inSelection =
        this.selection.includes(node.id) || this.selection.some((id) => isDescendantOf(this.store, id, node.id));
      if (!inSelection) this.select([node.id]);
      const hit = this.selection.includes(node.id) ? node.id : undefined;
      return { target: { kind: 'object', ids: [...this.selection], hit }, world, stack };
    }
    const bounds = this.selectionBounds();
    const onBoards = this.selectedNodes().every((n) => n.type !== 'artboard');
    if (bounds && onBoards && rectContainsPoint(bounds, world.x, world.y)) {
      return { target: { kind: 'object', ids: [...this.selection] }, world, stack };
    }
    this.select([]);
    if (picked.artboard) return { target: { kind: 'artboard', id: picked.artboard.id }, world, stack };
    return { target: { kind: 'canvas' }, world, stack };
  }

  /** 键盘打开菜单（菜单键、Shift+F10）时：选区的菜单，位置在选区中间 */
  contextForSelection(): ContextInfo {
    const editing = this.state.textEditing;
    const bounds = this.selectionBounds();
    const world = bounds
      ? { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 }
      : this.screenToWorld(this.viewport.width / 2, this.viewport.height / 2);
    if (editing) return { target: { kind: 'text', id: editing.nodeId }, world, stack: [] };
    const nodes = this.selectedNodes();
    if (nodes.length === 1 && nodes[0]!.type === 'artboard') {
      return { target: { kind: 'artboard', id: nodes[0]!.id }, world, stack: [] };
    }
    if (nodes.length > 0) return { target: { kind: 'object', ids: [...this.selection] }, world, stack: [] };
    const board = this.viewMode === 'slides' ? this.activeArtboard : null;
    return board
      ? { target: { kind: 'artboard', id: board.id }, world, stack: [] }
      : { target: { kind: 'canvas' }, world, stack: [] };
  }

  /** 这个点下面所有看得见、没锁定的对象（不含画板），从上到下 */
  nodesAt(world: Point, limit = 30): SceneNode[] {
    const tolerance = 4 / this.camera.zoom;
    const out: SceneNode[] = [];
    const walk = (parentId: NodeId): void => {
      for (const child of this.store.children(parentId)) {
        if (!child.visible || child.locked) continue;
        if (child.type !== 'artboard' && this.geometry.hitTest(world.x, world.y, [child.id], tolerance))
          out.push(child);
        walk(child.id);
      }
    };
    for (const root of this.roots()) walk(root);
    return out.reverse().slice(0, limit);
  }

  /** 界面层设置：右键（或者键盘打开菜单）时调用，带着点到了什么和屏幕位置 */
  contextMenuHandler: ((info: ContextInfo & { clientX: number; clientY: number }) => void) | null = null;

  // ───────────── 视图选项和吸附 ─────────────

  get view(): ViewOptions {
    return this.state.view;
  }

  setView(patch: Partial<ViewOptions>): void {
    const next: ViewOptions = { ...this.state.view, ...patch };
    // 兼容旧的 alignToContainer 开关与新的 alignReference 参照模式联动
    if (patch.alignReference !== undefined && patch.alignToContainer === undefined) {
      next.alignToContainer = patch.alignReference === 'container';
    } else if (patch.alignToContainer !== undefined && patch.alignReference === undefined) {
      if (patch.alignToContainer) next.alignReference = 'container';
      else if (next.alignReference === 'container') next.alignReference = 'selection';
    }
    this.setState({ view: next });
    this.requestRender();
  }

  /** 改修蒙版画笔的设置（模式、直径），直径夹在 MATTE_BRUSH_SIZES 里 */
  setMatteBrush(patch: Partial<EditorState['matteBrush']>): void {
    const next = { ...this.state.matteBrush, ...patch };
    next.size = Math.round(Math.min(MATTE_BRUSH_SIZES.max, Math.max(MATTE_BRUSH_SIZES.min, next.size)));
    next.hardness = Math.min(1, Math.max(0, next.hardness));
    next.opacity = Math.min(1, Math.max(0.05, next.opacity));
    this.setState({ matteBrush: next });
  }

  setMagicWand(patch: Partial<EditorState['magicWand']>): void {
    const next = { ...this.state.magicWand, ...patch };
    next.tolerance = Math.round(Math.min(255, Math.max(0, next.tolerance)));
    this.setState({ magicWand: next });
  }

  setQuickSelect(patch: Partial<EditorState['quickSelect']>): void {
    const next = { ...this.state.quickSelect, ...patch };
    next.size = Math.round(Math.min(MATTE_BRUSH_SIZES.max, Math.max(MATTE_BRUSH_SIZES.min, next.size)));
    next.sensitivity = Math.round(Math.min(100, Math.max(1, next.sensitivity)));
    this.setState({ quickSelect: next });
  }

  setCloneStamp(patch: Partial<EditorState['cloneStamp']>): void {
    const next = { ...this.state.cloneStamp, ...patch };
    next.size = Math.round(Math.min(MATTE_BRUSH_SIZES.max, Math.max(MATTE_BRUSH_SIZES.min, next.size)));
    next.hardness = Math.min(1, Math.max(0, next.hardness));
    next.opacity = Math.min(1, Math.max(0.05, next.opacity));
    this.setState({ cloneStamp: next });
  }

  setPatchTool(patch: Partial<EditorState['patchTool']>): void {
    const next = { ...this.state.patchTool, ...patch };
    next.diffusion = Math.round(Math.min(7, Math.max(1, next.diffusion)));
    this.setState({ patchTool: next });
  }

  setSpotHealing(patch: Partial<EditorState['spotHealing']>): void {
    const next = { ...this.state.spotHealing, ...patch };
    next.size = Math.round(Math.min(MATTE_BRUSH_SIZES.max, Math.max(MATTE_BRUSH_SIZES.min, next.size)));
    next.hardness = Math.min(1, Math.max(0, next.hardness));
    this.setState({ spotHealing: next });
  }

  setMosaicBrush(patch: Partial<EditorState['mosaicBrush']>): void {
    const next = { ...this.state.mosaicBrush, ...patch };
    next.size = Math.round(Math.min(MATTE_BRUSH_SIZES.max, Math.max(MATTE_BRUSH_SIZES.min, next.size)));
    next.blockSize = Math.round(Math.min(64, Math.max(4, next.blockSize)));
    next.blurRadius = Math.round(Math.min(40, Math.max(2, next.blurRadius)));
    next.hardness = Math.min(1, Math.max(0, next.hardness));
    next.opacity = Math.min(1, Math.max(0.05, next.opacity));
    this.setState({ mosaicBrush: next });
  }

  setQuickMask(on: boolean): void {
    if (this.state.quickMask === on) return;
    this.setState({ quickMask: on });
  }

  setActiveLocalAdjustment(id: string | null): void {
    const next = this.validLocalAdjustment(id, this.state.selection);
    const quickMask = next === null && this.pixelSelection.current === null ? false : this.state.quickMask;
    if (next === this.state.activeLocalAdjustmentId && quickMask === this.state.quickMask) return;
    this.setState({ activeLocalAdjustmentId: next, quickMask });
  }

  setPatchBusy(busy: boolean): void {
    if (this.state.patchBusy === busy) return;
    this.setState({ patchBusy: busy });
  }

  /** 调用内容识别填充求解器（优先走宿主注入的 Web Worker，否则同步回退 core.contentAwareFill） */
  solveInpaint(
    rgba: Uint8Array,
    mask: Uint8Array,
    width: number,
    height: number,
    options?: ContentAwareOptions,
  ): Promise<PoissonPatchResult | null> {
    if (this.inpaintSolver) {
      return this.inpaintSolver(rgba, mask, width, height, options);
    }
    return Promise.resolve(contentAwareFill(rgba, mask, width, height, options));
  }

  /** 调用泊松无缝融合求解器（优先走宿主注入的 Web Worker，否则同步求解） */
  solvePoisson(
    targetRgba: Uint8Array,
    sourceRgba: Uint8Array,
    mask: Uint8Array,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number,
    options?: PoissonBlendOptions,
  ): Promise<PoissonPatchResult | null> {
    if (this.poissonSolver) {
      return this.poissonSolver(targetRgba, sourceRgba, mask, width, height, offsetX, offsetY, options);
    }
    return Promise.resolve(poissonBlend(targetRgba, sourceRgba, mask, width, height, offsetX, offsetY, options));
  }

  /** 只在画布已挂载且存在像素选区时跑轻量的蚂蚁线相位更新，不触发 Skia 场景重绘 */
  private syncAntsTimer(): void {
    const want = this.overlay !== null && this.pixelSelection.current !== null;
    if (want && !this.antsTimer) {
      this.antsTimer = setInterval(() => {
        if (!this.overlay) return;
        this.overlay.antsOffset = (this.overlay.antsOffset + 1) % 8;
        this.overlay.draw();
      }, 120);
    } else if (!want && this.antsTimer) {
      clearInterval(this.antsTimer);
      this.antsTimer = null;
    }
  }

  /** 在画布底部提示一句（id 由界面翻译成 notice.<id>），过一会儿自己消失 */
  notice(id: string): void {
    this.setState({ notice: { id, seq: (this.state.notice?.seq ?? 0) + 1 } });
  }

  /** 铅笔拟合允许偏离多远，屏幕像素（越大越平滑） */
  get pencilTolerance(): number {
    return this.state.pencilTolerance;
  }

  /** 改铅笔的平滑程度，夹在 MIN_PENCIL_TOLERANCE 和 MAX_PENCIL_TOLERANCE 之间 */
  setPencilTolerance(value: number): void {
    if (!Number.isFinite(value)) return;
    this.setState({ pencilTolerance: Math.min(MAX_PENCIL_TOLERANCE, Math.max(MIN_PENCIL_TOLERANCE, value)) });
  }

  /** 吸附距离：屏幕上 5 像素换算成世界单位 */
  get snapThreshold(): number {
    return 5 / this.camera.zoom;
  }

  /** 现在要不要吸附（三个开关都关了就不吸） */
  get snapping(): boolean {
    const { snapObjects, snapGuides, snapPixels } = this.state.view;
    return snapObjects || snapGuides || snapPixels;
  }

  /**
   * 收集吸附的候选（拖动开始时调一次）：当前视图里的对象（不含 exclude 里的和它们的子孙）、
   * 正在动的对象所在编组里的其他成员、画板，以及辅助线
   */
  snapTargets(exclude: Iterable<NodeId>): SnapTargets {
    const { store } = this;
    const view = this.state.view;
    const skip = new Set(exclude);
    const excluded = (node: SceneNode): boolean =>
      skip.has(node.id) || [...skip].some((id) => isDescendantOf(store, node.id, id));
    const rects: Rect[] = [];
    const boards: Rect[] = [];
    if (view.snapObjects) {
      const seen = new Set<NodeId>();
      const consider = (node: SceneNode): void => {
        if (seen.has(node.id) || !node.visible || excluded(node)) return;
        seen.add(node.id);
        rects.push(this.geometry.worldBounds(node));
      };
      this.selectableNodes().forEach(consider);
      // 在编组、画框里挪成员时，同一个组（画框）里的其他成员也是候选；外面套着的每一层编组、画框的边和中线也是，
      // 嵌套的画框里的东西也能吸到外层画框的边
      for (const id of skip) {
        const parent = store.get(store.get(id)?.parent ?? '');
        if (parent && parent.type !== 'page' && parent.type !== 'artboard') store.children(parent.id).forEach(consider);
        for (const outer of ancestors(store, id)) {
          if (outer.type === 'page' || outer.type === 'artboard') break;
          consider(outer);
        }
      }
      const visibleBoards =
        this.state.viewMode === 'slides' ? (this.activeArtboard ? [this.activeArtboard] : []) : artboards(store);
      for (const board of visibleBoards) {
        if (board.visible && !skip.has(board.id)) boards.push(this.geometry.worldBounds(board));
      }
    }
    const guides = view.snapGuides && view.guides ? this.worldGuides() : [];
    // 显示着的版面网格：列和行的两条边也是吸附的候选
    const gridLines = view.layoutGrids && view.snapGuides ? this.layoutGridLines() : [];
    return buildTargets({
      rects,
      boards,
      guides: [...guides, ...gridLines].map((g) => ({ axis: g.axis, value: g.value, range: g.range })),
    });
  }

  /**
   * 点吸附的候选（钢笔、直接选择工具用）：当前视图里看得见的钢笔路径的锚点、每段的中点和线段本身（世界坐标）。
   * exclude 里的对象（正在改的那条路径）不算。吸附开着"对象"时才有
   */
  pointTargets(exclude: Iterable<NodeId> = []): PointTargets {
    const points: Point[] = [];
    const curves: Cubic[] = [];
    if (!this.state.view.snapObjects) return { points, curves };
    const skip = new Set(exclude);
    // 钢笔悬停时每动一下都要问：文档和视图没变时直接用上次的
    const cacheKey = `${this.store.version}|${this.state.viewMode}|${this.activeArtboard?.id ?? ''}|${[...skip].join(',')}`;
    if (this.pointTargetCache?.key === cacheKey) return this.pointTargetCache.targets;
    const visit = (node: SceneNode): void => {
      if (!node.visible || skip.has(node.id)) return;
      if (node.type === 'path') {
        const m = worldTransform(this.store, node.id);
        const at = (x: number, y: number): Point => {
          const [wx, wy] = applyToPoint(m, x, y);
          return { x: wx, y: wy };
        };
        for (const sub of node.subpaths) {
          const n = sub.anchors.length;
          sub.anchors.forEach((a) => points.push(at(a.x, a.y)));
          const segments = sub.closed ? n : n - 1;
          for (let i = 0; i < segments; i++) {
            const a = sub.anchors[i]!;
            const b = sub.anchors[(i + 1) % n]!;
            const cubic = { a: at(a.x, a.y), c1: at(a.outX, a.outY), c2: at(b.inX, b.inY), b: at(b.x, b.y) };
            curves.push(cubic);
            // 线段中点：t = 0.5 处
            points.push({
              x: (cubic.a.x + 3 * cubic.c1.x + 3 * cubic.c2.x + cubic.b.x) / 8,
              y: (cubic.a.y + 3 * cubic.c1.y + 3 * cubic.c2.y + cubic.b.y) / 8,
            });
          }
        }
      }
      if (node.type !== 'path') this.store.children(node.id).forEach(visit);
    };
    for (const id of this.roots()) {
      const root = this.store.get(id);
      if (root) visit(root);
    }
    const targets = { points, curves };
    this.pointTargetCache = { key: cacheKey, targets };
    return targets;
  }

  /** 当前视图里带着版面网格的画板和画框（看得见的），以及它们的世界变换 */
  layoutGridContainers(): { node: SceneNode; world: Matrix; grids: readonly LayoutGrid[] }[] {
    const out: { node: SceneNode; world: Matrix; grids: readonly LayoutGrid[] }[] = [];
    const { store } = this;
    const visit = (node: SceneNode): void => {
      if (!node.visible) return;
      if (node.type === 'frame' || node.type === 'artboard') {
        const grids = (node.layoutGrids ?? []).filter((g) => !g.hidden);
        if (grids.length > 0) out.push({ node, world: worldTransform(store, node.id), grids });
      }
      if (node.type === 'artboard' || node.type === 'frame' || node.type === 'group' || node.type === 'page') {
        store.children(node.id).forEach(visit);
      }
    };
    for (const id of this.roots()) {
      const root = store.get(id);
      if (root) visit(root);
    }
    return out;
  }

  /** 版面网格里列和行的边，世界坐标。只算没转角度的容器（转过的容器的边不和画布对齐） */
  private layoutGridLines(): { axis: 'x' | 'y'; value: number; range: Rect }[] {
    const lines: { axis: 'x' | 'y'; value: number; range: Rect }[] = [];
    for (const { node, world, grids } of this.layoutGridContainers()) {
      if (Math.abs(world[1]) > 1e-9 || Math.abs(world[2]) > 1e-9 || world[0] <= 0 || world[3] <= 0) continue;
      const range = this.geometry.worldBounds(node);
      const padding = node.type === 'frame' && node.layout ? node.layout.padding : undefined;
      for (const grid of grids) {
        if (grid.type === 'grid') {
          // 方格：屏幕上每格不小于 8 像素时格线也吸（再密就吸得满处都是，没法用）
          if (
            grid.size * world[0] * this.camera.zoom < SQUARE_SNAP_MIN ||
            grid.size * world[3] * this.camera.zoom < SQUARE_SNAP_MIN
          )
            continue;
          for (const v of squareGridLines(grid.size, node.size[0]))
            lines.push({ axis: 'x', value: world[4] + v * world[0], range });
          for (const v of squareGridLines(grid.size, node.size[1]))
            lines.push({ axis: 'y', value: world[5] + v * world[3], range });
          continue;
        }
        const columns = grid.type === 'columns';
        for (const band of containerStripeBands(grid, node.size, padding)) {
          for (const edge of [band.start, band.start + band.size]) {
            lines.push({
              axis: columns ? 'x' : 'y',
              value: columns ? world[4] + edge * world[0] : world[5] + edge * world[3],
              range,
            });
          }
        }
      }
    }
    return lines;
  }

  /** 当前视图里的辅助线，换算到世界坐标：页面的辅助线画满画布，画板的辅助线只画在画板里 */
  worldGuides(): { id: string; container: NodeId; axis: 'x' | 'y'; value: number; range: Rect | null }[] {
    const out: { id: string; container: NodeId; axis: 'x' | 'y'; value: number; range: Rect | null }[] = [];
    const { store } = this;
    if (this.state.viewMode === 'canvas') {
      for (const guide of (store.root as PageNode).guides ?? []) {
        out.push({ id: guide.id, container: store.root.id, axis: guide.axis, value: guide.offset, range: null });
      }
    }
    const boards =
      this.state.viewMode === 'slides' ? (this.activeArtboard ? [this.activeArtboard] : []) : artboards(store);
    for (const board of boards) {
      if (!board.visible || !board.guides) continue;
      const rect = this.geometry.worldBounds(board);
      for (const guide of board.guides) {
        const value = guide.axis === 'x' ? rect.x + guide.offset : rect.y + guide.offset;
        out.push({ id: guide.id, container: board.id, axis: guide.axis, value, range: rect });
      }
    }
    return out;
  }

  /** 拖动时要画的智能参考线和等间距标记；拖完设回 null */
  get snapFeedback(): SnapFeedback | null {
    return this.snapFeedbackValue;
  }

  setSnapFeedback(feedback: SnapFeedback | null): void {
    const empty =
      !feedback || (feedback.lines.length === 0 && feedback.spacing.length === 0 && !feedback.points?.length);
    const next = empty ? null : feedback;
    if (next === this.snapFeedbackValue) return;
    this.snapFeedbackValue = next;
    this.requestRender();
  }

  /** 对齐/调整按钮悬停时画在画布上的坐标可视化预览；移开时设回 null */
  get alignPreview(): AlignPreview | null {
    return this.alignPreviewValue;
  }

  setAlignPreview(preview: AlignPreview | null): void {
    if (preview === this.alignPreviewValue) return;
    this.alignPreviewValue = preview;
    this.requestRender();
  }

  /** 按着 Alt、没在拖动：覆盖层画出选区到鼠标下对象的距离 */
  get measuring(): boolean {
    return this.measuringValue;
  }

  setMeasuring(on: boolean): void {
    if (on === this.measuringValue) return;
    this.measuringValue = on;
    this.requestRender();
  }

  /** 鼠标停在哪个对象上（画布上用细线描出来）。只影响覆盖层，不进状态 */
  get hover(): NodeId | null {
    return this.hoverId;
  }

  setHover(id: NodeId | null): void {
    if (this.hoverId === id) return;
    this.hoverId = id;
    this.requestRender();
  }

  /** 拖放图片或图标时高亮的目标节点（只影响覆盖层，不进状态） */
  get dropTarget(): NodeId | null {
    return this.dropTargetId;
  }

  setDropTarget(id: NodeId | null): void {
    if (this.dropTargetId === id) return;
    this.dropTargetId = id;
    this.requestRender();
  }

  /**
   * 某个容器里、位于这个点下面的那个直接子节点。双击编组"进入"它时用。
   * 这个点下面没有该容器的内容时返回 null。
   */
  pickInside(world: Point, containerId: NodeId): SceneNode | null {
    if (this.store.get(containerId)?.type === 'boolean') return this.pickInBoolean(world, containerId);
    const hit = this.geometry.hitTest(world.x, world.y, this.roots(), 4 / this.camera.zoom);
    if (!hit) return null;
    return [hit, ...ancestors(this.store, hit.id)].find((n) => n.parent === containerId) ?? null;
  }

  /** 世界坐标里的一点离节点的轮廓线不到 tolerance（世界单位）*/
  private nearOutline(node: SceneNode, world: Point, tolerance: number): boolean {
    const m = worldTransform(this.store, node.id);
    const inverse = invert(m);
    if (!inverse) return false;
    const [x, y] = applyToPoint(inverse, world.x, world.y);
    // 容差换到节点自己的坐标里（节点可能缩放过）
    const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
    const band = this.geometry.outlineOf(node).makeStroked({ width: (tolerance * 2) / scale });
    if (!band) return false;
    const hit = band.contains(x, y);
    band.delete();
    return hit;
  }

  /**
   * 布尔组里鼠标下面的那个运算对象（从上往下找，按它自己的形状算，被减掉、没画出来的部分也点得中）。
   * 布尔组的子节点不单独画，命中测试只认整个布尔组，所以单独一个个查
   */
  private pickInBoolean(world: Point, booleanId: NodeId): SceneNode | null {
    const tolerance = 4 / this.camera.zoom;
    const kids = this.store.children(booleanId);
    for (let i = kids.length - 1; i >= 0; i--) {
      if (this.geometry.hitTest(world.x, world.y, [kids[i]!.id], tolerance)) return kids[i]!;
    }
    return null;
  }

  /**
   * 选中一个节点，并让它出现在视口里：幻灯片视图里切到它所在的那一页（不在幻灯片上时切回画布视图），
   * 画布视图里它不在视口里时把它挪到中间，放不下时缩小到正好放下
   */
  reveal(id: NodeId): void {
    const node = this.store.get(id);
    if (!node) return;
    if (this.state.viewMode === 'slides') {
      const board = artboardOf(this.store, id);
      if (board?.deck) this.setActiveArtboard(board.id);
      else this.setViewMode('canvas');
    }
    this.select([id]);
    if (this.state.viewMode !== 'canvas') return;
    const bounds = this.geometry.worldBounds(node);
    const topLeft = this.screenToWorld(0, 0);
    const bottomRight = this.screenToWorld(this.viewport.width, this.viewport.height);
    const visible =
      bounds.x >= topLeft.x &&
      bounds.y >= topLeft.y &&
      bounds.x + bounds.w <= bottomRight.x &&
      bounds.y + bounds.h <= bottomRight.y;
    if (visible) return;
    const fits =
      bounds.w * this.camera.zoom <= this.viewport.width - FIT_PADDING * 2 &&
      bounds.h * this.camera.zoom <= this.viewport.height - FIT_PADDING * 2;
    if (!fits) {
      this.zoomToFit(bounds);
      return;
    }
    this.stopZoomAnimation();
    this.clearContinuousCamera();
    const { zoom } = this.camera;
    this.autoFit = false;
    this.camera = {
      zoom,
      x: this.viewport.width / 2 - (bounds.x + bounds.w / 2) * zoom,
      y: this.viewport.height / 2 - (bounds.y + bounds.h / 2) * zoom,
    };
    this.requestRender();
  }

  /** 没指定位置时新东西放在哪：幻灯片视图里是这一页的中间，画布视图里是视口的中间 */
  defaultInsertPoint(): Point {
    const board = this.activeArtboard;
    if (board && this.state.viewMode === 'slides') return rectCenter(this.geometry.worldBounds(board));
    return this.screenToWorld(this.viewport.width / 2, this.viewport.height / 2);
  }

  /**
   * 新建对象、拖动结束时应该放进哪个容器：这一点下面最里层的画框，否则是所在画板，再否则是页面。
   * exclude 里的画框不算（拖动的就是这个画框时，它不能放进自己里面）
   */
  containerAt(world: Point, exclude?: ReadonlySet<NodeId>): SceneNode {
    let container: SceneNode = this.store.root;
    if (this.state.viewMode === 'slides') container = this.activeArtboard ?? this.store.root;
    else {
      const boards = artboards(this.store);
      for (let i = boards.length - 1; i >= 0; i--) {
        const board = boards[i]!;
        if (board.visible && rectContainsPoint(this.geometry.worldBounds(board), world.x, world.y)) {
          container = board;
          break;
        }
      }
    }
    return this.frameAt(container.id, world, exclude) ?? container;
  }

  /**
   * 容器里这一点下面最上层的画框，再往里找它里面的画框。看不见、锁定的、组件实例里的不算。
   * 编组本身不收东西，但会往编组里面找：编组里的画框也能放东西进去
   */
  private frameAt(containerId: NodeId, world: Point, exclude?: ReadonlySet<NodeId>): SceneNode | null {
    const kids = this.store.children(containerId);
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i]!;
      // 拖的就是它（或者它在拖的编组里）：不能放进自己里面
      if (exclude?.has(child.id) || !child.visible || child.locked || isInstanceCopy(child)) continue;
      if (child.type === 'group') {
        const inner = this.frameAt(child.id, world, exclude);
        if (inner) return inner;
        continue;
      }
      if (child.type !== 'frame') continue;
      const inverse = invert(worldTransform(this.store, child.id));
      if (!inverse) continue;
      const [x, y] = applyToPoint(inverse, world.x, world.y);
      if (!this.geometry.outlineOf(child).contains(x, y)) continue;
      return this.frameAt(child.id, world, exclude) ?? child;
    }
    return null;
  }

  /** 框选等操作的候选对象：当前视图里所有画板和页面的直接子节点（不含画板本身） */
  selectableNodes(): SceneNode[] {
    const out: SceneNode[] = [];
    for (const rootId of this.roots()) {
      const root = this.store.get(rootId);
      if (!root) continue;
      const containers = root.type === 'page' ? [root, ...artboards(this.store)] : [root];
      for (const container of containers) {
        for (const child of this.store.children(container.id)) {
          if (child.type !== 'artboard' && child.visible && !child.locked) out.push(child);
        }
      }
    }
    return out;
  }

  // ───────────── 挂载与绘制 ─────────────

  /** 把编辑器画布挂到一个 DOM 容器里 */
  mount(container: HTMLElement): void {
    this.unmount();
    this.mountContainer = container;
    const scene = document.createElement('canvas');
    const top = document.createElement('canvas');
    for (const el of [scene, top]) {
      // 触屏上长按弹的是自己的右键菜单：不要 iPad 的放大镜、选字和系统的长按菜单
      el.style.cssText =
        'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;' +
        'user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;';
      container.appendChild(el);
    }
    top.tabIndex = 0;
    top.style.outline = 'none';
    this.mountedElements = [scene, top];
    this.renderer = new Renderer(this.ck, scene, this.store, this.nodeTypes, this.geometry, this.images);
    this.overlay = new Overlay(top, this);
    this.input = new InputController(top, this);
    this.input.setCursor(this.tool.cursor);

    this.resizeObserver = new ResizeObserver(() => this.onResize(container));
    this.resizeObserver.observe(container);
    this.onResize(container);
    this.syncAntsTimer();
  }

  unmount(): void {
    cancelAnimationFrame(this.frame);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    if (this.antsTimer) clearInterval(this.antsTimer);
    this.antsTimer = null;
    this.frame = 0;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.input?.dispose();
    this.input = null;
    this.overlay = null;
    this.renderer?.dispose();
    this.renderer = null;
    for (const el of this.mountedElements) el.remove();
    this.mountedElements = [];
    this.mountContainer = null;
  }

  /** 画布所在的 DOM 容器；未挂载时为 null。工具需要往里放自己的元素时用它 */
  get container(): HTMLElement | null {
    return this.mountContainer;
  }

  private onResize(container: HTMLElement): void {
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width === 0 || height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    this.viewport = { width, height };
    this.renderer?.resize(width, height, dpr);
    this.overlay?.resize(width, height, dpr);
    if (this.autoFit) this.zoomToFit();
    // 尺寸变化后画布内容被清空，必须同步重画，否则会闪一帧空白
    this.renderNow();
  }

  setTheme(theme: CanvasTheme): void {
    this.theme = theme;
    this.requestRender();
  }

  requestRender(): void {
    if (this.frame || !this.renderer) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.renderNow();
    });
  }

  /** 拖动对象期间（非自动布局实时推挤、非调整填充、非像素修图）可以走动静分层快照的活动节点集合 */
  private activeDragIds(): Set<NodeId> | null {
    if (
      !this.pointerDown ||
      this.state.tool !== 'select' ||
      this.state.selection.length === 0 ||
      this.layoutDrag?.target != null ||
      this.state.fillEditing !== null
    ) {
      return null;
    }
    return new Set(this.state.selection);
  }

  private renderNow(): void {
    if (!this.renderer || !this.overlay) return;
    // 缩放比例每帧最多通知界面一次（见 applyZoom）；这一帧已经在画了，不再请求重画
    if (this.state.zoom !== this.camera.zoom) this.publish({ zoom: this.camera.zoom });
    const scene = this.animationScene();
    this.renderer.render(this.camera, {
      background: this.theme.background,
      roots: this.roots(),
      ghost: this.ghostTarget(),
      quick: performance.now() < this.quickCameraUntil,
      activeIds: this.activeDragIds(),
      ...(scene ? { poses: scene.poses, posesKey: `${scene.slideId}@${scene.time}` } : {}),
    });
    this.overlay.draw();
  }

  /**
   * 画布上屏幕坐标 (x, y)（CSS 像素，相对画布左上角）画出来的颜色，不含叠加层的选区框、参考线。
   * 取色器在没有浏览器吸管的地方靠它在画布上取色。没挂载时返回 null
   */
  sampleColorAt(x: number, y: number): Color | null {
    if (!this.renderer) return null;
    const scene = this.animationScene();
    return this.renderer.sampleColor(
      this.camera,
      {
        background: this.theme.background,
        roots: this.roots(),
        ...(scene ? { poses: scene.poses, posesKey: `${scene.slideId}@${scene.time}` } : {}),
      },
      x,
      y,
    );
  }

  /** 鼠标是不是在画布上按着（拖动中）；没挂载时 false */
  get pointerDown(): boolean {
    return this.input?.isDown ?? false;
  }

  get overlayLayer(): Overlay | null {
    return this.overlay;
  }

  /** 最近一帧的绘制统计，用于性能观察 */
  get frameStats(): FrameStats | null {
    return this.renderer?.stats ?? null;
  }

  /** GPU 与图片解码缓存统计，用于大图性能排查 */
  get cacheStats(): {
    gpuUsageBytes: number;
    gpuLimitBytes: number;
    imageCacheBytes: number;
    bakedEffects: number;
  } {
    return {
      gpuUsageBytes: this.renderer?.gpuCacheUsageBytes ?? 0,
      gpuLimitBytes: this.renderer?.gpuCacheLimitBytes ?? 0,
      imageCacheBytes: this.images.cachedBytes,
      bakedEffects: this.renderer?.bakedEffectCount ?? 0,
    };
  }

  get renderBackend(): string | null {
    return this.renderer?.backend ?? null;
  }

  /**
   * 把一段图片字节收进资源库。不是能解码的图片时返回 null。
   * 内容相同的图片只存一份，重复导入会得到同一个资源。
   */
  async importImage(bytes: Uint8Array, info: { mime: string; name?: string }): Promise<AssetMeta | null> {
    // 先看文件头（大图不用整张解码一遍）；认不出的格式解码试试
    const size = encodedImageSize(bytes) ?? this.images.probe(bytes);
    if (!size) return null;
    return this.assets.add(bytes, { ...info, ...size });
  }

  /** 等某个节点（含后代）里所有文本用到的字体加载完。导出之前调用，否则可能缺字 */
  async fontsReady(id: NodeId): Promise<void> {
    const root = this.store.get(id);
    if (!root) return;
    const waits: Promise<void>[] = [];
    for (const node of [root, ...descendants(this.store, id)]) {
      if (node.type === 'text') waits.push(ensureTextFonts(this.fonts, node));
    }
    await Promise.all(waits);
    // 字体的"加载完成"通知排在微任务里，等它把排版缓存清掉再继续
    await Promise.resolve();
  }

  /**
   * 把一个节点导出成 PNG（导出 JPEG 时先导出 PNG 再转）。编辑器未挂载、节点不存在或尺寸超过上限时返回 null。
   * @param scale 导出倍率，2 表示两倍图
   */
  async exportPng(id: NodeId, scale: number): Promise<Uint8Array | null> {
    await this.fontsReady(id);
    const node = this.store.get(id);
    if (!node || !this.renderer) return null;
    const renderer = this.renderer;
    // 画板按自己的大小导出；别的对象按画出来的范围，描边不会被切掉一半
    return this.withOriginals(() =>
      renderer.renderToPng(id, scale, node.type === 'artboard' ? 0 : this.geometry.drawnBounds(node)),
    );
  }

  /**
   * 把选中的几个对象合成一张 PNG，画面正好框住它们（和导出 SVG 选中的对象一样）。ids 按从下到上的顺序给。
   * 只有一个对象时和 exportPng 一样。编辑器未挂载、没有能画的对象或尺寸超过上限时返回 null
   */
  async exportPngNodes(ids: readonly NodeId[], scale: number): Promise<Uint8Array | null> {
    if (ids.length === 1) return this.exportPng(ids[0]!, scale);
    await Promise.all(ids.map((id) => this.fontsReady(id)));
    if (!this.renderer) return null;
    const renderer = this.renderer;
    return this.withOriginals(() => renderer.renderNodesToPng(ids, scale)?.png ?? null);
  }

  /**
   * 导出时用大图的原图（编辑时用的是缩小的代理图，见 ImageCache），导完放掉原图。
   * 期间画布上重画的话也会用原图，只是慢一点
   */
  private async withOriginals<T>(fn: () => T | Promise<T>): Promise<T> {
    this.images.useOriginals = true;
    try {
      return await fn();
    } finally {
      this.images.useOriginals = false;
      this.images.releaseOriginals();
    }
  }

  /**
   * 把一个节点渲染成透明背景的图片，播放器用它作图层的内容。
   * 图片范围比节点的几何边界大一圈，这样描边不会被切掉；box 是这张图片对应的本地坐标范围。
   * @param scale 希望的倍率；节点太大时会自动降低，保证图片单边不超过 4096 像素
   */
  async snapshot(id: NodeId, scale: number): Promise<{ png: Uint8Array; box: Rect } | null> {
    await this.fontsReady(id);
    return this.rasterize(id, scale);
  }

  /**
   * 同 snapshot，画的是给的这个节点（不在文档里，比如按关键帧改了宽高、圆角、颜色的样子）。范围在它自己的本地坐标里
   */
  async snapshotNode(node: SceneNode, scale: number): Promise<{ png: Uint8Array; box: Rect } | null> {
    await this.fontsReady(node.id);
    if (!this.renderer) return null;
    const drawn = this.geometry.drawnBounds(node);
    const box = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
    const limited = Math.min(scale, 4096 / Math.max(box.w, box.h, 1));
    const png = this.renderer.renderNodeToPng(node, limited, box);
    return png ? { png, box } : null;
  }

  /**
   * 只画一个节点里的一部分（编组、画框里的对象单独加了动画时，编译演示稿把外面那一层拆成几块），
   * 范围是节点本地坐标里的 area。filter 见渲染器的 paintFilter
   */
  async snapshotPart(
    id: NodeId,
    scale: number,
    area: Rect,
    filter: (node: SceneNode) => PaintPart,
    overrides?: ReadonlyMap<NodeId, SceneNode>,
  ): Promise<Uint8Array | null> {
    await this.fontsReady(id);
    if (!this.renderer || area.w <= 0 || area.h <= 0) return null;
    const limited = Math.min(scale, 4096 / Math.max(area.w, area.h, 1));
    return this.renderer.renderFilteredToPng(id, limited, area, filter, overrides);
  }

  /**
   * 画框（容器）自己的样子，不画里面的东西：原型里会滚动的画框，外壳和滚动的内容分开放。范围同 snapshot
   */
  snapshotShell(id: NodeId, scale: number): { png: Uint8Array; box: Rect } | null {
    const node = this.store.get(id);
    if (!node || !this.renderer) return null;
    const drawn = this.geometry.drawnBounds(node);
    const box = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
    const limited = Math.min(scale, 4096 / Math.max(box.w, box.h, 1));
    const png = this.renderer.renderShellToPng(id, limited, box);
    return png ? { png, box } : null;
  }

  /**
   * 几个对象合成一张图，范围是它们画出来的范围（世界坐标）。原型里会滚动的画框的内容用它。
   * 太大时降低倍率，长边不超过 8192 像素
   */
  async snapshotNodes(ids: readonly NodeId[], scale: number): Promise<{ png: Uint8Array; box: Rect } | null> {
    await Promise.all(ids.map((id) => this.fontsReady(id)));
    const renderer = this.renderer;
    if (!renderer || ids.length === 0) return null;
    const box = unionRects(
      ids.flatMap((id) => {
        const node = this.store.get(id);
        return node?.visible ? [transformRect(worldTransform(this.store, id), this.geometry.drawnBounds(node))] : [];
      }),
    );
    if (!box) return null;
    return renderer.renderNodesToPng(ids, Math.min(scale, 8000 / Math.max(1, box.w, box.h)));
  }

  /**
   * 把一组对象导出成矢量 PDF，一个一页：画板按自己的大小，别的对象按画出来的范围。见渲染器的 pdf.ts。
   * 字体要先加载完，排版结果才是最终的；嵌进 PDF 的字体文件在导出时另取。
   */
  async exportPdf(roots: readonly NodeId[], options: PdfExportOptions = {}): Promise<Uint8Array> {
    // 导出器只在这里用到，用到时才加载
    const [{ exportPdf }] = await Promise.all([
      import('@shiba/renderer/pdf'),
      ...roots.map((id) => this.fontsReady(id)),
    ]);
    return this.withOriginals(() => exportPdf(this.exportContext(options.rasterScale), roots, options));
  }

  /** 把一组画板导出成静态 PPTX（用到时才加载） */
  async exportPptx(roots: readonly NodeId[], options: PptxExportOptions = {}): Promise<Uint8Array> {
    const [{ exportPptx }] = await Promise.all([
      import('@shiba/renderer/pptx'),
      ...roots.map((id) => this.fontsReady(id)),
    ]);
    return this.withOriginals(() => exportPptx(this.exportContext(), roots, options));
  }

  /** 把一个画板导出成可编辑的分层 PSD（用到时才加载） */
  async exportPsd(artboard: NodeId, options: PsdExportOptions = {}): Promise<Uint8Array> {
    const [{ exportPsd }] = await Promise.all([import('@shiba/renderer/psd'), this.fontsReady(artboard)]);
    return this.withOriginals(() => exportPsd(this.psdContext(), artboard, options));
  }

  /** 把一个画板导出成 SVG 文件的内容。见渲染器的 svg.ts */
  async exportSvg(artboard: NodeId, options: SvgExportOptions): Promise<string> {
    const [{ exportSvg }] = await Promise.all([import('@shiba/renderer/svg'), this.fontsReady(artboard)]);
    return this.withOriginals(() => exportSvg(this.exportContext(), artboard, options));
  }

  /**
   * 把选中的几个对象导出成一个 SVG 文件的内容，画面正好框住它们。见渲染器 svg.ts 的 exportSvgNodes。
   * ids 按从下到上的顺序给
   */
  async exportSvgNodes(ids: readonly NodeId[], options: SvgExportOptions): Promise<string> {
    const [{ exportSvgNodes }] = await Promise.all([
      import('@shiba/renderer/svg'),
      ...ids.map((id) => this.fontsReady(id)),
    ]);
    return this.withOriginals(() => exportSvgNodes(this.exportContext(), ids, options));
  }

  /**
   * 把一批节点各自写成可以内联进网页的 SVG，网页播放器用它们当图层。用完要 dispose。
   * mode 为 outline 时文字写成轮廓（不要字体，可以当图片画，导出视频时文本动画的各部分用它）
   */
  async svgLayers(nodes: readonly NodeId[], mode: SvgTextMode = 'text'): Promise<SvgLayers> {
    const [{ SvgLayers }] = await Promise.all([
      import('@shiba/renderer/svg'),
      ...nodes.map((id) => this.fontsReady(id)),
    ]);
    return this.withOriginals(() => SvgLayers.create(this.exportContext(), nodes, mode));
  }

  /**
   * 文字转轮廓：把这些文本节点换成它们转出来的路径，样子不变，之后可以当形状改。一步撤销。
   * 要等字体加载完、取字体文件读字形，所以是异步的；读不出字形的文字（字体文件取不到、不是 TrueType 轮廓）保持原样。
   * 返回换掉了的节点，它们的 id 不变，换完会被选中
   */
  async outlineText(ids: readonly NodeId[]): Promise<NodeId[]> {
    const [{ outlineTexts }] = await Promise.all([
      import('@shiba/renderer/text-outline'),
      ...ids.map((id) => this.fontsReady(id)),
    ]);
    // 字体加载完之后再取节点：等的这段时间里可能改过
    // 实例里的文字不能换成路径：实例的结构由主组件决定
    const nodes = ids
      .map((id) => this.store.get(id))
      .filter((node): node is TextNode => node?.type === 'text' && node.source === undefined);
    const emoji = new Map<NodeId, readonly ShapedEmoji[]>();
    const results = await outlineTexts(
      { ck: this.ck, layouts: this.textLayouts, fonts: this.fonts, appearances: this.textAppearances },
      nodes,
      emoji,
    );
    const outlines = new Map<TextNode, TextOutlinePart[]>();
    for (const node of nodes) {
      const parts = results.get(node.id);
      if (parts) outlines.set(node, parts);
    }
    // 彩色表情不在字形轮廓里：图片放进资源库，转出来是一个个填了这张图的方块
    const pictures = new Map<string, string | null>();
    const emojiParts = new Map<TextNode, { assetId: string; place: ShapedEmoji }[]>();
    for (const node of nodes) {
      for (const place of emoji.get(node.id) ?? []) {
        if (!pictures.has(place.cluster)) {
          const meta = await this.importImage(place.png, { mime: 'image/png', name: place.cluster });
          pictures.set(place.cluster, meta?.id ?? null);
        }
        const assetId = pictures.get(place.cluster);
        if (assetId) emojiParts.set(node, [...(emojiParts.get(node) ?? []), { assetId, place }]);
      }
    }
    try {
      const replaced = replaceTextWithOutlines(this, outlines, emojiParts);
      if (replaced.length > 0) this.select(replaced);
      return replaced;
    } finally {
      for (const parts of results.values()) for (const part of parts ?? []) part.path.delete();
    }
  }

  /** 导出 PDF、SVG 共用的上下文；rasterScale 控制非矢量效果和回退内容的光栅化倍率（默认 2） */
  private exportContext(rasterScale = 2): PdfExportContext {
    const scale = Math.max(0.5, Math.min(4, Number.isFinite(rasterScale) ? rasterScale : 2));
    return {
      ck: this.ck,
      store: this.store,
      registry: this.nodeTypes,
      geometry: this.geometry,
      layouts: this.textLayouts,
      fonts: this.fonts,
      appearances: this.textAppearances,
      images: this.images,
      assets: this.assets,
      // 不知道怎么写成矢量的节点按倍率画成图放进去
      rasterize: (node) => this.rasterize(node.id, scale),
      // 效果（PDF 里没有模糊）也按同一倍率画成图
      rasterizeEffects: (node, part) => this.rasterizeEffects(node.id, part, scale),
      // Photoshop 独有的混合模式：连同下面的东西烤成图
      rasterizeComposite: (node) => this.renderer?.renderComposite(node.id, scale) ?? null,
    };
  }

  /** 导出 PSD 用的上下文：在公共上下文基础上补充画板和单图层的 RGBA 渲染 */
  private psdContext(): PsdExportContext {
    return {
      ...this.exportContext(),
      renderArtboardRgba: (artboardId, scale) => this.renderer?.renderArtboardToRgba(artboardId, scale) ?? null,
      renderLayerRgba: (nodeId, artboardId, scale, options) =>
        this.renderer?.renderLayerToRgba(nodeId, artboardId, scale, options) ?? null,
    };
  }

  /** 把节点的效果画成图片，范围是画出来的范围（含投影、模糊）再多一像素 */
  private rasterizeEffects(id: NodeId, part: EffectPart, scale: number): { png: Uint8Array; box: Rect } | null {
    const node = this.store.get(id);
    if (!node || !this.renderer) return null;
    const drawn = this.geometry.drawnBounds(node);
    const box = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
    const limited = Math.min(scale, 4096 / Math.max(box.w, box.h, 1));
    const png = this.renderer.renderEffectsToPng(id, part, limited, box);
    return png ? { png, box } : null;
  }

  /** snapshot 的同步部分：字体已经加载好时直接画 */
  private rasterize(id: NodeId, scale: number): { png: Uint8Array; box: Rect } | null {
    const node = this.store.get(id);
    if (!node || !this.renderer) return null;
    // 画出来的范围：描边、箭头、投影、模糊都算在内，再多留一像素给抗锯齿
    const drawn = this.geometry.drawnBounds(node);
    const box = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
    const limited = Math.min(scale, 4096 / Math.max(box.w, box.h, 1));
    const png = this.renderer.renderToPng(id, limited, box);
    return png ? { png, box } : null;
  }

  /**
   * 按一个图片填充的调整（不含全局模糊，带可选修补层和局部调整）把图片画成 width × height 的小图，
   * 铺满、居中裁切。图片面板里滤镜预设的缩略图用它，编辑器没挂载也能画。图片还没解码好时返回 null
   */
  imagePreview(fill: ImageFill, width: number, height: number): Bitmap | null {
    const image = this.images.get(fill.assetId);
    if (!image) return null;
    const cube = fill.lut ? this.images.lut(fill.lut.assetId) : null;
    const retouchId = activeRetouchId(fill);
    const retouch = retouchId ? this.images.get(retouchId) : null;
    const hasLocals = activeLocalAdjustments(fill).length > 0;
    const data = renderImagePreview(
      this.ck,
      image,
      fill,
      width,
      height,
      cube,
      retouch,
      hasLocals
        ? (stageImage, stagePixelToDoc) =>
            composeLocalAdjustments(this.ck, stageImage, fill, {
              stagePixelToDoc,
              getImage: (id) => this.images.get(id),
              getLut: (id) => this.images.lut(id),
            })
        : undefined,
    );
    return data ? { width, height, data } : null;
  }

  /**
   * 图片填充"进曲线之前"的直方图（曲线编辑器画在曲线后面）：其余的调色、滤镜、HSL、锐化都算上，只是不算曲线本身，
   * 和 Photoshop 的曲线对话框一样。传了 localId 时只统计该局部调整蒙版覆盖区域、且是进这条局部曲线之前的分布。
   * 按长边 256 像素的预览统计，按图片和调色参数缓存（拖滑块时只算变了的）。图片还没到时返回 null
   */
  imageHistogram(fill: ImageFill, localId?: string | null): ImageHistogram | null {
    const image = this.images.get(fill.assetId);
    if (!image) return null;
    const localList = fill.localAdjustments ?? [];
    const localIndex = localId ? localList.findIndex((it) => it.id === localId) : -1;
    const localTarget = localIndex >= 0 ? localList[localIndex]! : null;

    let input: ImageFill;
    if (localTarget) {
      // 局部曲线直方图：先算全局和排在前面的局部调整，再算当前这条去掉 curves 后的效果
      const before = localList.slice(0, localIndex);
      const { curves: _c, hidden: _h, ...ownNoCurves } = localTarget;
      input = { ...fill, localAdjustments: [...before, ownNoCurves] };
    } else {
      input = { ...fill, curves: undefined };
    }

    const key = `${localTarget ? `local:${localTarget.id}:${localTarget.maskAssetId}:${localTarget.invert ? 1 : 0}|` : ''}${JSON.stringify(input)}`;
    const cached = this.histograms.get(key);
    if (cached) return cached;
    const scale = Math.min(1, HISTOGRAM_SIDE / Math.max(image.width(), image.height()));
    const width = Math.max(1, Math.round(image.width() * scale));
    const height = Math.max(1, Math.round(image.height() * scale));
    const cube = input.lut ? this.images.lut(input.lut.assetId) : null;
    const retouchId = activeRetouchId(input);
    const retouch = retouchId ? this.images.get(retouchId) : null;
    const hasLocals = activeLocalAdjustments(input).length > 0;
    const pixels = renderImagePreview(
      this.ck,
      image,
      input,
      width,
      height,
      cube,
      retouch,
      hasLocals
        ? (stageImage, stagePixelToDoc) =>
            composeLocalAdjustments(this.ck, stageImage, input, {
              stagePixelToDoc,
              getImage: (id) => this.images.get(id),
              getLut: (id) => this.images.lut(id),
            })
        : undefined,
    );
    if (!pixels) return null;

    // 局部模式：按蒙版灰度权重统计直方图（羽化边缘自然按权重平滑过渡，不把极淡拖尾当 100% 计入）
    if (localTarget) {
      const maskImg = this.images.get(localTarget.maskAssetId);
      if (maskImg) {
        const surf = this.ck.MakeSurface(width, height);
        if (surf) {
          const canvas = surf.getCanvas();
          canvas.clear(this.ck.TRANSPARENT);
          const paint = new this.ck.Paint();
          const shader = maskImg.makeShaderOptions(
            this.ck.TileMode.Clamp,
            this.ck.TileMode.Clamp,
            this.ck.FilterMode.Linear,
            this.ck.MipmapMode.None,
            [width / Math.max(1, maskImg.width()), 0, 0, 0, height / Math.max(1, maskImg.height()), 0, 0, 0, 1],
          );
          paint.setShader(shader);
          canvas.drawRect(this.ck.LTRBRect(0, 0, width, height), paint);
          paint.delete();
          shader.delete();
          const snap = surf.makeImageSnapshot();
          const maskPx = snap.readPixels(0, 0, {
            width,
            height,
            colorType: this.ck.ColorType.RGBA_8888,
            alphaType: this.ck.AlphaType.Unpremul,
            colorSpace: this.ck.ColorSpace.SRGB,
          });
          snap.delete();
          surf.delete();
          if (maskPx) {
            const inv = Boolean(localTarget.invert);
            const weighted: ImageHistogram = {
              rgb: new Uint32Array(256),
              red: new Uint32Array(256),
              green: new Uint32Array(256),
              blue: new Uint32Array(256),
            };
            for (let i = 0; i < width * height; i++) {
              const at = i * 4;
              if (pixels[at + 3]! < 8) continue;
              const raw = maskPx[at + 3]!;
              const w = inv ? 255 - raw : raw;
              if (w < 8) continue;
              const r = pixels[at]!;
              const g = pixels[at + 1]!;
              const b = pixels[at + 2]!;
              weighted.red[r] = (weighted.red[r] ?? 0) + w;
              weighted.green[g] = (weighted.green[g] ?? 0) + w;
              weighted.blue[b] = (weighted.blue[b] ?? 0) + w;
              const luma = Math.min(255, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b));
              weighted.rgb[luma] = (weighted.rgb[luma] ?? 0) + w;
            }
            if (this.histograms.size >= 8) this.histograms.delete(this.histograms.keys().next().value!);
            this.histograms.set(key, weighted);
            return weighted;
          }
        }
      }
    }

    const histogram = imageHistogram(pixels);
    // 只留最近的几份：拖滑块时每一帧参数都不一样
    if (this.histograms.size >= 8) this.histograms.delete(this.histograms.keys().next().value!);
    this.histograms.set(key, histogram);
    return histogram;
  }

  /**
   * 把一个节点画成缩略图。缩略图画在离屏的位图上，不需要挂载：没挂载的编辑器（比如给模板画预览时临时建的）
   * 用一个只做离屏绘制的渲染器。没有 DOM 的环境里、编辑器又没挂载时返回 null
   */
  renderThumbnail(id: NodeId, maxWidth: number, maxHeight: number, options?: ThumbnailOptions): Bitmap | null {
    return this.thumbnailRenderer()?.renderToBitmap(id, maxWidth, maxHeight, options) ?? null;
  }

  private thumbnailRenderer(): Renderer | null {
    if (this.renderer) return this.renderer;
    if (!this.offscreen && typeof document !== 'undefined') {
      this.offscreen = new Renderer(
        this.ck,
        document.createElement('canvas'),
        this.store,
        this.nodeTypes,
        this.geometry,
        this.images,
      );
    }
    return this.offscreen;
  }

  dispose(): void {
    this.stopZoomAnimation();
    this.unmount();
    this.offscreen?.dispose();
    this.offscreen = null;
    this.textLayouts.dispose();
    this.textAppearances.dispose();
    this.images.dispose();
    this.geometry.dispose();
    this.listeners.clear();
  }
}

/** 方格网格的格线在屏幕上至少隔这么多像素才进吸附的候选 */
const SQUARE_SNAP_MIN = 8;

/** 拖动中的自动布局预览，见 Editor.layoutDrag */
export interface LayoutDragPreview {
  moving: ReadonlySet<NodeId>;
  /** 空位留在哪个自动布局画框里；鼠标不在自动布局画框上时 null */
  target: NodeId | null;
  /** 空位在排列顺序里的第几个（不算正在拖的） */
  position: number;
  /** 一个个空位的宽高，按插进去的先后（拖的东西在画框坐标里的大小，拖好几个时每个一个） */
  sizes: readonly (readonly [number, number])[];
}

/** 对齐基准只在选了两个以上、而且它在选区里时有效 */
function validKey(id: NodeId | null, selection: readonly NodeId[]): NodeId | null {
  return id !== null && selection.length > 1 && selection.includes(id) ? id : null;
}

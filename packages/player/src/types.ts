/**
 * 播放器吃的数据。这是一份"编译好"的演示稿：
 * 每个对象已经写成一段 SVG（或者渲染成一张图片），每条动画已经算成浏览器能直接执行的关键帧和时刻。
 * 播放器本身不认识文档模型，也不依赖编辑器的任何代码。
 */

/** 一帧关键帧：CSS 属性名 → 值 */
export type PlayerKeyframe = Record<string, string | number>;

export interface PlayerLayer {
  id: string;
  /** 跨页配对用的标识。两页上标识相同的图层，在"平滑"切换时会被当成同一个对象补间 */
  key: string;
  /**
   * 图层的内容：一段 SVG（矢量，文字可以选中和搜索），或者一张图片的地址（data: 或 blob:）。两者有一个就行，
   * 都有时用 SVG。SVG 的 viewBox 对应图层的盒子，宽高写成 100%。
   * SVG 里元素的 id 以字符 U+0001 开头，播放器每次放进网页时把它换成唯一的前缀，免得几份同样的图层 id 冲突
   */
  svg?: string;
  src?: string;
  /** 图层盒子的大小，幻灯片坐标 */
  width: number;
  height: number;
  /** 把图层盒子放到幻灯片上的仿射变换 [a, b, c, d, e, f]，以盒子左上角为原点 */
  matrix: [number, number, number, number, number, number];
  /** CSS mix-blend-mode 的取值 */
  blend: string;
  /** 进入这一页时先不显示，等它的进入动画开始 */
  hidden: boolean;
  /**
   * 拆开播放的文字（文本动画）：图层的内容是这几部分，每部分有自己的位置、平移和效果，
   * 整个图层的动画照样作用于整个图层。有它时不看 svg、src。
   * 编组、画框里单独加了动画的对象也是这样放：图层是外面那一层，它是唯一的一部分（两边的动画叠在一起）
   */
  parts?: PlayerPart[];
  /**
   * 背景模糊：图层下面的画面按对象的轮廓模糊（CSS 的 backdrop-filter）。
   * 播放器在图层内容的下面放一个单独的元素，效果动画（缩放、旋转、透明度、擦除）也作用在它上面
   */
  backdrop?: PlayerBackdrop;
  /**
   * 原型里会滚动的画框：图层的内容（svg、src）只是画框的外壳，里面的东西放在一个能滚动的区域里，
   * 固定不动的子对象盖在上面
   */
  scroll?: PlayerScroll;
  /**
   * 胶片（关键帧改了宽高、圆角、颜色时）：对象每一刻的样子各画一格，竖着排成一列，从一个窗口里只露出一格；
   * 动画按时刻一格一格地挪这一列（PlayerAnimation.cells）。第 0 格是图层本来的内容（svg、src）
   */
  strip?: PlayerStrip;
}

/** 胶片：窗口在图层盒子里的位置和大小（所有格子的范围合起来），和第 1 格起的样子（每格的位置也在图层盒子里） */
export interface PlayerStrip {
  x: number;
  y: number;
  width: number;
  height: number;
  cells: PlayerPiece[];
}

/** 一块图片（或 SVG）内容和它的位置，同 PlayerLayer 的 svg、src */
export interface PlayerPiece {
  id: string;
  svg?: string;
  src?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlayerScroll {
  direction: 'vertical' | 'horizontal' | 'both';
  /** 可视范围（画框）在图层盒子里的位置和大小 */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 画框的轮廓，可视范围坐标里的 SVG 路径（圆角的画框按它裁）；省略时按矩形 */
  path?: string;
  /** 滚动的内容，位置相对可视范围的左上角（没滚动时的样子） */
  content: PlayerPiece;
  /** 滚动时不动的子对象，位置相对可视范围的左上角，从下到上 */
  fixed?: PlayerPiece[];
}

export interface PlayerBackdrop {
  /** 模糊的程度：CSS blur() 的标准差，幻灯片坐标里的像素 */
  blur: number;
  /** 对象的轮廓，图层盒子坐标里的一段 SVG 路径（d 属性） */
  path: string;
  /** 轮廓按奇偶规则填充 */
  evenOdd?: boolean;
}

/** 图层里拆开的一部分文字 */
export interface PlayerPart {
  id: string;
  /** 内容：一段 SVG 或者一张图片的地址，同 PlayerLayer */
  svg?: string;
  src?: string;
  /** 这一部分在图层盒子里的位置和大小 */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 进入这一页时先不显示，等它的进入动画开始 */
  hidden: boolean;
  /** 这一部分是一段的最后一部分：跨部分复制文字时它后面换行（别的部分之间直接接上） */
  br?: boolean;
  /** 文字有背景模糊时这一部分自己的那一块（轮廓在这一部分的盒子坐标里），跟着这一部分一起动 */
  backdrop?: PlayerBackdrop;
  /**
   * 不跟着这一部分动的裁剪：轮廓在图层盒子的坐标里（编组、画框里单独加了动画的对象，外面的画框裁着它，
   * 它飞出画框时裁剪留在原处）。整个图层的动画照样带着它走
   */
  clip?: { path: string; evenOdd?: boolean };
  /**
   * 胶片（#205，编组、画框里单独加了动画的对象改了宽高、圆角、颜色）：同 PlayerLayer.strip，位置都按这一部分的盒子算，
   * 第 0 格是这一部分本来的内容
   */
  strip?: PlayerStrip;
}

export interface PlayerAnimation {
  /** 作用的图层 id */
  layer: string;
  /** 作用于图层里的哪一部分（PlayerPart.id）；省略表示整个图层 */
  part?: string;
  /** 相对这一步开始的时刻，毫秒 */
  start: number;
  /** 播一遍的时长 */
  duration: number;
  /** 播几遍，省略表示一遍 */
  iterations?: number;
  /** 一直重复，直到下一次前进（不算"正在播"，前进时停在播完一遍的样子） */
  loop?: boolean;
  easing: string;
  /** 作用在图层自身上的关键帧：缩放、旋转、透明度、裁剪 */
  fx?: PlayerKeyframe[];
  /** 让图层在幻灯片上整体平移的关键帧 */
  move?: PlayerKeyframe[];
  /**
   * 胶片换格的关键帧（图层有 strip 时）：作用在那一列格子上的 translate，每一帧用 steps(1, end)，一格一格地换，
   * 第 n 格是往上挪 n 个窗口高
   */
  cells?: PlayerKeyframe[];
  /** 这条动画开始时放的声音（翻到别的页时停） */
  sound?: PlayerSound;
  /** 开始时显示图层 */
  show: boolean;
  /** 结束时隐藏图层 */
  hide: boolean;
}

export interface PlayerTransition {
  effect: 'none' | 'fade' | 'push' | 'zoom' | 'smooth';
  duration: number;
  direction?: 'left' | 'right' | 'top' | 'bottom';
}

/** 原型的热区：点它跳到另一页 */
export interface PlayerLink {
  /** 热区在幻灯片坐标里的外框（scroll 时是画框滚动内容里的坐标） */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 跳到第几页（从 0 数）；-1 表示回到上一个看过的页（开着弹窗时是关掉最上面的弹窗）。给了 url、overlay、close、swap 时不看它 */
  target: number;
  /** 触发方式：hover 鼠标移上去，press 按下，drag 按住拖动。省略是点击 */
  trigger?: 'hover' | 'press' | 'drag';
  /** 过渡效果；省略时跳页用目标页自己的切换效果，弹窗淡入 */
  transition?: PlayerTransition;
  /** 在新窗口打开这个网址（编译时已经检查过只有 http、https、mailto、tel） */
  url?: string;
  /** 弹出一个画板（PresentationData.overlays 里的第几个） */
  overlay?: PlayerOverlayOpen;
  /** 关掉最上面的弹窗 */
  close?: boolean;
  /** 鼠标停在上面、按住的时候换成这个样子（hover、press 才有），移开、松开时换回来 */
  swap?: PlayerSwap;
  /**
   * 热区跟着哪个图层（点的对象所在的、这一页的直接子对象）：那一层没出现（进入动画还没播）、
   * 已经退出时热区点不中，被动作路径挪走时热区跟着走。省略时一直在原处
   */
  layer?: string;
  /** 同一个对象的几条交互：共用一个热区（标识一样） */
  node?: string;
  /** 对象在 layer 那个会滚动的画框的滚动内容里：热区放进滚动内容，跟着滚 */
  scroll?: boolean;
}

export interface PlayerOverlayOpen {
  index: number;
  position: 'center' | 'top' | 'bottom' | 'left' | 'right';
  /** 点弹窗外面时关掉 */
  closeOutside: boolean;
  /** 弹窗后面压一层半透明的黑 */
  dim: boolean;
}

export interface PlayerSwap {
  svg?: string;
  src?: string;
  width: number;
  height: number;
  /**
   * 把换上去的样子（width × height 的盒子）放到 layer 图层盒子里的变换（scroll 时是滚动内容里的；没有 layer 时是幻灯片坐标）
   */
  matrix: [number, number, number, number, number, number];
  /** 换的时候藏起图层原来的内容（对象就是这一页的直接子对象时） */
  hide?: boolean;
}

export interface PlayerSlide {
  width: number;
  height: number;
  /** CSS 颜色 */
  background: string;
  /** 从下到上 */
  layers: PlayerLayer[];
  /** 原型的热区，从下到上。省略表示没有 */
  links?: PlayerLink[];
  /** 第 0 步进入页面后自动播放，之后每前进一次播放一步 */
  steps: PlayerAnimation[][];
  /** 进入这一页时的切换效果 */
  transition: PlayerTransition;
  /** 自动翻页：这一页的步骤都播完以后停这么多毫秒自动前进；省略表示不自动翻页 */
  advance?: number;
  /** 这一页的声音（旁白、音效）：这一页出现时（或者等 delay）放一遍，翻走时停（设了 across 时连着放几页） */
  sound?: PlayerSlideSound;
}

/** 一段声音：音频的地址（data: 或 blob:）和音量 0–1 */
export interface PlayerSound {
  src: string;
  volume: number;
  /** 剪辑：从音频的第几毫秒开始、放到第几毫秒为止（循环时在这一段里循环）。省略是从头、到完 */
  start?: number;
  end?: number;
  /** 开头淡入、结尾淡出各多少毫秒（循环的只在第一遍淡入）。省略是不淡 */
  fadeIn?: number;
  fadeOut?: number;
  /** 动画带的声音：翻页时不停、接着放完（#206）。省略是翻页时停 */
  keep?: boolean;
}

/** 一页的声音：另外可以晚一点放、连着放几页 */
export interface PlayerSlideSound extends PlayerSound {
  /** 这一页出现以后等多少毫秒再放 */
  delay?: number;
  /** 连着放几页（含这一页）；后面某一页有自己的声音、往回翻时停 */
  across?: number;
  /** 循环播放，直到停止（#206）：剪辑的那一段放完了从头再放 */
  loop?: boolean;
}

export interface PresentationData {
  title: string;
  slides: PlayerSlide[];
  /** SVG 图层里的文字用到的字体（@font-face 规则），所有图层共用一份 */
  fonts?: string;
  /** 循环播放：最后一页播完以后前进（单击或者自动翻页）回到第一页 */
  loop?: boolean;
  /** 原型里弹出来的画板（PlayerLink.overlay 指的），不在翻页的顺序里 */
  overlays?: PlayerSlide[];
  /** 背景音乐：从第一页开始放、循环，演示结束时停 */
  soundtrack?: PlayerSound;
}

export interface PlayerOptions {
  /** 从第几页开始，从 0 数 */
  startSlide?: number;
  /**
   * 时间不自己走，由 PlayerHandle.advance 推进（导出视频时逐帧取画面用）。
   * 这时动画按虚拟的时钟播放，播放器也不会抢焦点
   */
  manual?: boolean;
  /** 右下角显示页码，默认显示。演讲者视图里的镜像自己有标签，不要它 */
  counter?: boolean;
  /** 不放声音（演讲者视图的镜像、预览一条动画、录视频时用）。manual 时总是不放 */
  muted?: boolean;
  /** 用户按了 Esc */
  onExit?: () => void;
  /** 页码或步骤变化时 */
  onChange?: (state: PlayerState) => void;
  /**
   * 动画开始放它带的声音时（不出声的时候也调用）：录视频时靠它知道什么时刻放了哪段声音。
   * time 是虚拟时钟的毫秒（manual 时），否则是 Date.now()
   */
  onSound?: (sound: PlayerSound, time: number) => void;
}

export interface PlayerState {
  slide: number;
  slides: number;
  /** 当前页已经播到第几步 */
  step: number;
  /** 当前页一共有几步（含自动播放的第 0 步） */
  steps: number;
  /** 是否有动画或切换正在进行 */
  busy: boolean;
}

export interface PlayerHandle {
  /** 前进：播下一步动画，没有了就翻到下一页。动画进行中时先把它直接播完 */
  next(): void;
  /** 回到上一页的开头 */
  previous(): void;
  goTo(slide: number): void;
  state(): PlayerState;
  /** 把时间往前推这么多毫秒。只在 manual 模式下有用，平时什么都不做 */
  advance(ms: number): void;
  /** 停止播放并移除播放器创建的所有元素 */
  destroy(): void;
}

import type { Editor } from '../editor';

/**
 * 命令：一个有 id 的可执行操作。按钮、菜单、快捷键都只引用命令 id。
 * 新增功能：写一个 Command，调用 editor.commands.register(command)。
 */
export interface Command<A = void> {
  id: string;
  run(editor: Editor, args: A): void;
  /** 当前是否可执行；不提供时始终可执行 */
  enabled?(editor: Editor, args: A): boolean;
  /**
   * 不能执行时为什么：一个原因 id（界面翻译成 reason.<id>，比如 inInstance），说不清时返回 null。
   * 只在 enabled 返回 false 时调用。不提供时查 setReason 登记的（见 reasons.ts 的 DEFAULT_REASONS）
   */
  reason?(editor: Editor, args: A): string | null;
}

export class CommandRegistry {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private commands = new Map<string, Command<any>>();
  private reasons = new Map<string, (editor: Editor, args?: unknown) => string | null>();

  constructor(private readonly editor: Editor) {}

  register<A>(command: Command<A>): this {
    this.commands.set(command.id, command);
    return this;
  }

  /** 给一个命令登记"不能执行时为什么"（命令自己没写 reason 时用） */
  setReason(id: string, reason: (editor: Editor, args?: unknown) => string | null): this {
    this.reasons.set(id, reason);
    return this;
  }

  /** 命令现在不能执行的原因 id；能执行、没有这个命令或者说不清时返回 null */
  reason(id: string, args?: unknown): string | null {
    const command = this.commands.get(id);
    if (!command || this.canRun(id, args)) return null;
    const explain = command.reason ?? this.reasons.get(id);
    return explain ? explain(this.editor, args) : null;
  }

  has(id: string): boolean {
    return this.commands.has(id);
  }

  canRun(id: string, args?: unknown): boolean {
    const command = this.commands.get(id);
    if (!command) return false;
    return command.enabled ? command.enabled(this.editor, args) : true;
  }

  /** 执行命令；命令不存在或当前不可用时返回 false */
  run(id: string, args?: unknown): boolean {
    const command = this.commands.get(id);
    if (!command) {
      console.warn(`[shiba] 未注册的命令：${id}`);
      return false;
    }
    if (command.enabled && !command.enabled(this.editor, args)) return false;
    command.run(this.editor, args);
    return true;
  }

  list(): string[] {
    return [...this.commands.keys()];
  }
}

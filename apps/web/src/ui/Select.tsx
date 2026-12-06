import { Check, ChevronDown } from 'lucide-react';
import { createPortal } from 'react-dom';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export interface SelectOption {
  value: string;
  label: string;
  /** 右侧弱化显示的附注（例如图标集的开源许可） */
  meta?: string;
  /** 可选分组名（连续相同分组前显示一个极简分组标题，如混合模式、动画分类） */
  group?: string;
  /** 是否禁用该选项 */
  disabled?: boolean;
}

/**
 * 美化后的下拉选择框：
 * - 触发按钮单行显示，文字过长自动省略（绝不折两行），带平滑旋转单箭头；
 * - 下拉列表通过 Portal 挂到 body，带圆角阴影、毛玻璃、6px 细滚动条、分组标题、选中勾选和键盘导航；
 * - 列表带 menu-list 类名，在收起停靠区的弹出面板里点击不会被当成"点到外面"而收起面板。
 */
export function Select(props: {
  id?: string;
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  title?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}): ReactNode {
  const { id, value, options, onChange, ariaLabel, title, placeholder, disabled, className } = props;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number; maxHeight: number; up: boolean }>({
    left: 0,
    top: 0,
    minWidth: 160,
    maxHeight: 280,
    up: false,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const matched = options.find((o) => o.value === value);
  const selected = matched ?? (placeholder !== undefined ? undefined : options[0]);
  const displayLabel = selected?.label ?? placeholder ?? '';
  const fullLabel = selected ? (selected.meta ? `${selected.label} · ${selected.meta}` : selected.label) : displayLabel;

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const gap = 4;
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const up = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(280, (up ? spaceAbove : spaceBelow) - gap));
    const minWidth = Math.max(rect.width, 140);
    const maxWidth = Math.min(280, window.innerWidth - margin * 2);
    const width = Math.min(Math.max(minWidth, 160), maxWidth);
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const top = up ? rect.top - gap : rect.bottom + gap;
    setPos({ left, top, minWidth: Math.max(rect.width, 140), maxHeight, up });
  }, [open]);

  // 展开时把当前选中项滚进视野
  useEffect(() => {
    if (!open || !listRef.current) return;
    const active = listRef.current.querySelector<HTMLElement>('.is-selected');
    active?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  // 点击外部、按 Esc、窗口缩放时关闭
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || listRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onResize = (): void => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const isPlaceholder = !matched && placeholder !== undefined;
  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const enabled = options.filter((o) => !o.disabled);
      if (enabled.length === 0) return;
      const idx = enabled.findIndex((o) => o.value === value);
      const nextIdx =
        idx < 0 ? 0 : event.key === 'ArrowDown' ? Math.min(enabled.length - 1, idx + 1) : Math.max(0, idx - 1);
      const next = enabled[nextIdx];
      if (next && next.value !== value) onChange(next.value);
    }
  };

  return (
    <>
      <button
        id={id}
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        title={title ? `${title}: ${fullLabel}` : fullLabel}
        className={`select-trigger${open ? ' is-open' : ''}${isPlaceholder ? ' is-placeholder' : ''}${className ? ` ${className}` : ''}`}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="select-trigger-label">{displayLabel}</span>
        <ChevronDown size={13} className="select-trigger-arrow" aria-hidden="true" />
      </button>
      {open &&
        !disabled &&
        createPortal(
          <div
            ref={listRef}
            role="listbox"
            aria-label={ariaLabel}
            className="select-popover menu-list"
            style={{
              left: pos.left,
              top: pos.top,
              minWidth: pos.minWidth,
              maxHeight: pos.maxHeight,
              transform: pos.up ? 'translateY(-100%)' : undefined,
            }}
          >
            {options.map((option, idx) => {
              const active = option.value === value;
              const showGroup = option.group && option.group !== options[idx - 1]?.group;
              return (
                <Fragment key={`${option.group ?? ''}:${option.value}:${idx}`}>
                  {showGroup && <div className={`select-group-label${idx > 0 ? ' has-sep' : ''}`}>{option.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    disabled={option.disabled}
                    className={`select-option${active ? ' is-selected' : ''}`}
                    title={option.meta ? `${option.label} · ${option.meta}` : option.label}
                    onClick={() => {
                      if (option.disabled) return;
                      onChange(option.value);
                      setOpen(false);
                    }}
                  >
                    <span className="select-option-check" aria-hidden="true">
                      {active && <Check size={12} />}
                    </span>
                    <span className="select-option-label">{option.label}</span>
                    {option.meta && <span className="select-option-meta">{option.meta}</span>}
                  </button>
                </Fragment>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}

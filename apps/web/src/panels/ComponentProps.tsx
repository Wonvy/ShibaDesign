import { Plus, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  NUMBER_TARGETS,
  canSwapInstance,
  componentOf,
  componentSetOf,
  components,
  exposedInstances,
  isComponent,
  isComponentSet,
  isInstance,
  isInstanceCopy,
  propOwnerOf,
  propsOf,
  readNumberTarget,
  variantProperties,
  variantsOf,
  type ComponentProp,
  type ComponentPropType,
  type GroupNode,
  type NodeId,
  type NumberTarget,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { displayName } from '../names';
import { NumberField } from '../ui/controls';

/**
 * 组件面板里变体和组件属性的几块（数据见 core 的 component-props.ts，命令见 editor 的 commands/variants.ts）
 */

/** 改完（失焦、回车）才提交的单行输入框；Esc 放弃 */
function CommitText(props: {
  value: string;
  label: string;
  title?: string;
  list?: string;
  onCommit: (value: string) => void;
}): ReactNode {
  return (
    <input
      className="field-input"
      aria-label={props.label}
      title={props.title ?? props.label}
      list={props.list}
      defaultValue={props.value}
      key={props.value}
      onBlur={(e) => {
        const value = e.target.value.trim();
        if (value && value !== props.value) props.onCommit(value);
        else e.target.value = props.value;
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'Escape') {
          e.currentTarget.value = props.value;
          e.currentTarget.blur();
        }
        e.stopPropagation();
      }}
    />
  );
}

function IconAction(props: { title: string; onClick: () => void; disabled?: boolean; children: ReactNode }): ReactNode {
  return (
    <button
      type="button"
      className="icon-btn"
      title={props.title}
      aria-label={props.title}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

/** 选中的几个主组件能不能合并成变体；能时给出按钮 */
export function CombineVariants({ editor, nodes }: { editor: Editor; nodes: readonly SceneNode[] }): ReactNode {
  const { t } = useTranslation();
  if (!editor.commands.canRun('component.combineVariants')) return null;
  const first = nodes[0]!;
  return (
    <div className="action-row">
      <button
        type="button"
        className="text-btn action-btn"
        title={t('component.combineHint')}
        onClick={() =>
          editor.commands.run('component.combineVariants', {
            name: displayName(first, t),
            property: t('component.variantPropertyName', { n: 1 }),
            values: nodes.map((n) => displayName(n, t)),
          })
        }
      >
        {t('component.combineVariants')}
      </button>
    </div>
  );
}

/** 变体集：几个变体，变体属性（改名、删掉、加一个），加变体 */
export function VariantSetInfo({ editor, set }: { editor: Editor; set: SceneNode }): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  const properties = variantProperties(store, set.id);
  const count = variantsOf(store, set.id).length;
  return (
    <>
      <p className="component-kind">
        {t('component.variantSet')}
        <span className="field-note">{t('component.variants', { count })}</span>
      </p>
      <p className="field-label">{t('component.variantProperties')}</p>
      {properties.map((property) => (
        <div className="prop-row" key={property.name}>
          <div className="prop-controls">
            <CommitText
              value={property.name}
              label={t('component.renameVariantProperty')}
              title={t('component.variantValues', { values: property.values.join(', ') })}
              onCommit={(to) =>
                editor.commands.run('component.renameVariantProperty', { setId: set.id, from: property.name, to })
              }
            />
            <IconAction
              title={t('component.removeVariantProperty', { name: property.name })}
              disabled={properties.length <= 1}
              onClick={() =>
                editor.commands.run('component.removeVariantProperty', { setId: set.id, name: property.name })
              }
            >
              <Trash2 size={13} />
            </IconAction>
          </div>
        </div>
      ))}
      <div className="action-row">
        <button
          type="button"
          className="text-btn action-btn"
          onClick={() =>
            editor.commands.run('component.addVariantProperty', {
              setId: set.id,
              name: nextName(
                properties.map((p) => p.name),
                (n) => t('component.variantPropertyName', { n }),
              ),
              value: t('component.variantDefaultValue'),
            })
          }
        >
          <Plus size={13} />
          {t('component.addVariantProperty')}
        </button>
        <button
          type="button"
          className="text-btn action-btn"
          onClick={() => editor.commands.run('component.addVariant')}
        >
          <Plus size={13} />
          {t('component.addVariant')}
        </button>
      </div>
    </>
  );
}

/** 一个变体主组件：它在集里每个属性上的值（可以改），加变体 */
export function VariantValues({ editor, main }: { editor: Editor; main: GroupNode }): ReactNode {
  const { t } = useTranslation();
  const set = componentSetOf(editor.store, main);
  if (!set) return null;
  const properties = variantProperties(editor.store, set.id);
  return (
    <>
      <p className="menu-hint">{t('component.variantOf', { name: displayName(set, t) })}</p>
      {properties.map((property) => {
        const listId = `variant-values-${set.id}-${property.name}`;
        return (
          <div className="prop-row" key={property.name}>
            <span className="prop-label">{property.name}</span>
            <div className="prop-controls">
              <CommitText
                value={main.variant?.[property.name] ?? ''}
                label={property.name}
                title={t('component.variantValueHint', { name: property.name })}
                list={listId}
                onCommit={(value) =>
                  editor.commands.run('component.setVariantValue', { id: main.id, property: property.name, value })
                }
              />
              <datalist id={listId}>
                {property.values.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </div>
          </div>
        );
      })}
      <div className="action-row">
        <button
          type="button"
          className="text-btn action-btn"
          onClick={() => editor.commands.run('component.addVariant')}
        >
          <Plus size={13} />
          {t('component.addVariant')}
        </button>
      </div>
    </>
  );
}

/**
 * 实例的变体：每个属性一个下拉框，选了就换成对得上的变体。ids 给了时改的是它们（外层实例里列出来的嵌套实例）
 */
export function InstanceVariants({
  editor,
  instance,
  ids,
}: {
  editor: Editor;
  instance: GroupNode;
  ids?: readonly NodeId[];
}): ReactNode {
  const main = instance.instanceOf ? editor.store.get(instance.instanceOf) : undefined;
  const set = componentSetOf(editor.store, main);
  if (!set || main?.type !== 'group') return null;
  return (
    <>
      {variantProperties(editor.store, set.id).map((property) => (
        <div className="prop-row" key={property.name}>
          <span className="prop-label">{property.name}</span>
          <div className="prop-controls">
            <select
              className="select"
              aria-label={property.name}
              value={main.variant?.[property.name] ?? ''}
              onChange={(e) =>
                editor.commands.run('component.setInstanceVariant', {
                  property: property.name,
                  value: e.target.value,
                  ...(ids ? { ids } : {}),
                })
              }
            >
              {property.values.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * 实例的组件属性：布尔属性一个勾选框，文字属性一个输入框，数字属性一个数字框，换组件属性一个组件的下拉框。
 * ids 给了时改的是它们（外层实例里列出来的嵌套实例）；heading 是这一块的标题（省略时是"组件属性"）
 */
export function InstanceProps({
  editor,
  instance,
  ids,
  heading,
}: {
  editor: Editor;
  instance: GroupNode;
  ids?: readonly NodeId[];
  heading?: string;
}): ReactNode {
  const { t } = useTranslation();
  if (!instance.instanceOf) return null;
  const props = propsOf(editor.store, instance.instanceOf);
  if (props.length === 0) return null;
  const main = editor.store.get(instance.instanceOf);
  const set = (propId: string, value: boolean | string | number): void => {
    editor.commands.run('component.setPropValue', { propId, value, ...(ids ? { ids } : {}) });
  };
  return (
    <>
      <p className="field-label">{heading ?? t('component.props')}</p>
      {props.map((prop) => {
        const value = instance.propValues?.[prop.id];
        if (prop.type === 'boolean') {
          return (
            <label className="check-row" key={prop.id} title={t('component.propValueHint')}>
              <input
                type="checkbox"
                checked={typeof value === 'boolean' ? value : typeof prop.default === 'boolean' ? prop.default : true}
                onChange={(e) => set(prop.id, e.target.checked)}
              />
              {prop.name}
            </label>
          );
        }
        if (prop.type === 'number') {
          const fallback =
            typeof prop.default === 'number' ? prop.default : main ? (defaultNumber(editor, main.id, prop.id) ?? 0) : 0;
          return (
            <div className="prop-row" key={prop.id}>
              <span className="prop-label">{prop.name}</span>
              <div className="prop-controls">
                <NumberField
                  label=""
                  value={typeof value === 'number' ? value : fallback}
                  min={0}
                  max={10000}
                  onCommit={(v) => set(prop.id, v)}
                />
              </div>
            </div>
          );
        }
        if (prop.type === 'instance') {
          const bound = boundCopies(editor, instance.id, prop.id);
          const current = bound[0] && isInstance(bound[0]) ? bound[0].instanceOf : '';
          // 能换过去的组件：不会套住自己的（现在的那个也列着）
          const choices = components(editor.store).filter(
            (c) =>
              !c.slideMaster && (c.id === current || bound.every((b) => canSwapInstance(editor.store, b.id, c.id))),
          );
          return (
            <div className="prop-row" key={prop.id}>
              <span className="prop-label">{prop.name}</span>
              <div className="prop-controls">
                <select
                  className="select"
                  aria-label={prop.name}
                  title={t('component.swapPropHint')}
                  value={current}
                  onChange={(e) => set(prop.id, e.target.value)}
                >
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {displayName(c, t, editor.store)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          );
        }
        const fallback = main ? defaultText(editor, main.id, prop.id) : '';
        return (
          <div className="prop-row" key={prop.id}>
            <span className="prop-label">{prop.name}</span>
            <div className="prop-controls">
              <CommitText
                value={typeof value === 'string' ? value : fallback}
                label={prop.name}
                title={t('component.propValueHint')}
                onCommit={(text) => set(prop.id, text)}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}

/**
 * 外层实例里列出来的嵌套实例（主组件里标了"在实例上列出"的）：每个一小块，它的变体和组件属性，
 * 不用深选进去就能改
 */
export function ExposedInstances({ editor, instance }: { editor: Editor; instance: GroupNode }): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  // 没有变体、也没有组件属性的不列（列出来也没东西改）
  const exposed = exposedInstances(store, instance.id).filter(
    (copy) =>
      !!copy.instanceOf &&
      (propsOf(store, copy.instanceOf).length > 0 || componentSetOf(store, store.get(copy.instanceOf)) !== null),
  );
  if (exposed.length === 0) return null;
  return (
    <>
      {exposed.map((copy) => (
        <div className="exposed-instance" key={copy.id}>
          <p className="field-label">{displayName(copy, t, editor.store)}</p>
          <InstanceVariants editor={editor} instance={copy} ids={[copy.id]} />
          <InstanceProps editor={editor} instance={copy} ids={[copy.id]} heading="" />
        </div>
      ))}
    </>
  );
}

/** 实例里绑着这个换组件属性的嵌套实例（副本） */
function boundCopies(editor: Editor, instanceId: NodeId, propId: string): SceneNode[] {
  const { store } = editor;
  const out: SceneNode[] = [];
  const visit = (id: NodeId): void => {
    for (const child of store.children(id)) {
      const source = child.source ? store.get(child.source) : undefined;
      if (isInstance(child) && source?.propRefs?.swap === propId) out.push(child);
      visit(child.id);
    }
  };
  visit(instanceId);
  return out;
}

/** 数字属性在主组件里的默认数值：绑定它的第一项的值 */
function defaultNumber(editor: Editor, mainId: string, propId: string): number | null {
  const { store } = editor;
  const visit = (id: string): number | null => {
    for (const child of store.children(id)) {
      for (const [target, ref] of Object.entries(child.propRefs?.numbers ?? {}) as [NumberTarget, string][]) {
        if (ref === propId) return readNumberTarget(child, target);
      }
      const found = visit(child.id);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(mainId);
}

/** 文字属性在主组件里的默认文字：绑定它的第一段文本的内容 */
function defaultText(editor: Editor, mainId: string, propId: string): string {
  const { store } = editor;
  const visit = (id: string): string | null => {
    for (const child of store.children(id)) {
      if (child.type === 'text' && child.propRefs?.text === propId) return child.text;
      const found = visit(child.id);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(mainId) ?? '';
}

/** 主组件（或变体集）的组件属性：改名、布尔属性的默认值、删掉，加不绑定的属性 */
export function PropDefinitions({ editor, owner }: { editor: Editor; owner: SceneNode }): ReactNode {
  const { t } = useTranslation();
  const props: readonly ComponentProp[] =
    owner.type === 'group' || owner.type === 'frame' ? (owner.componentProps ?? []) : [];
  const add = (type: 'boolean' | 'text'): void => {
    const base = type === 'boolean' ? t('component.propBoolean') : t('component.propText');
    editor.commands.run('component.addProp', {
      type,
      ownerId: owner.id,
      name: nextName(
        props.map((p) => p.name),
        (n) => `${base} ${n}`,
      ),
    });
  };
  return (
    <>
      <p className="field-label">{t('component.props')}</p>
      {props.length === 0 && <p className="menu-hint">{t('component.propsEmpty')}</p>}
      {props.map((prop) => (
        <div className="prop-row" key={prop.id}>
          <span className="prop-label">{t(`component.propType.${prop.type}`)}</span>
          <div className="prop-controls">
            <CommitText
              value={prop.name}
              label={t('component.propName')}
              onCommit={(name) =>
                editor.commands.run('component.updateProp', { ownerId: owner.id, propId: prop.id, name })
              }
            />
            {prop.type === 'number' && (
              <NumberField
                label=""
                value={typeof prop.default === 'number' ? prop.default : 0}
                min={0}
                max={10000}
                onCommit={(value) =>
                  editor.commands.run('component.updateProp', { ownerId: owner.id, propId: prop.id, default: value })
                }
              />
            )}
            {prop.type === 'boolean' && (
              <input
                type="checkbox"
                title={t('component.propDefault')}
                aria-label={t('component.propDefault')}
                checked={typeof prop.default === 'boolean' ? prop.default : true}
                onChange={(e) =>
                  editor.commands.run('component.updateProp', {
                    ownerId: owner.id,
                    propId: prop.id,
                    default: e.target.checked,
                  })
                }
              />
            )}
            <IconAction
              title={t('component.removeProp', { name: prop.name })}
              onClick={() => editor.commands.run('component.removeProp', { ownerId: owner.id, propId: prop.id })}
            >
              <Trash2 size={13} />
            </IconAction>
          </div>
        </div>
      ))}
      <div className="action-row">
        <button type="button" className="text-btn action-btn" onClick={() => add('boolean')}>
          <Plus size={13} />
          {t('component.addBooleanProp')}
        </button>
        <button type="button" className="text-btn action-btn" onClick={() => add('text')}>
          <Plus size={13} />
          {t('component.addTextProp')}
        </button>
      </div>
    </>
  );
}

/** 选中的是主组件里的图层（不是主组件自己、不在实例里） */
export function layerInMain(editor: Editor, node: SceneNode | null): GroupNode | null {
  if (!node || isComponent(node) || isComponentSet(node) || isInstanceCopy(node)) return null;
  return componentOf(editor.store, node.parent);
}

/**
 * 主组件里的图层绑到组件属性：显示隐藏绑布尔属性，文本的文字绑文字属性，嵌套实例换成哪个组件绑换组件属性，
 * 圆角、字号这些数值绑数字属性；也可以新建一个属性顺便绑上。嵌套实例还能勾"在实例上列出"
 */
export function LayerBindings({ editor, layer }: { editor: Editor; layer: SceneNode }): ReactNode {
  const { t } = useTranslation();
  const main = layerInMain(editor, layer);
  if (!main) return null;
  const owner = propOwnerOf(editor.store, main.id);
  const props = propsOf(editor.store, main.id);
  const name = displayName(layer, t, editor.store);
  const row = (
    type: ComponentPropType,
    label: string,
    current: string | undefined,
    newName: string,
    target?: NumberTarget,
  ): ReactNode => (
    <div className="prop-row" key={`${type}-${target ?? ''}`}>
      <span className="prop-label">{label}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={label}
          title={t('component.bindHint')}
          value={current ?? ''}
          onChange={(e) => {
            const value = e.target.value;
            if (value === '__new__') {
              editor.commands.run('component.addProp', {
                type,
                layerId: layer.id,
                name: newName,
                ...(target ? { target } : {}),
              });
            } else {
              editor.commands.run('component.bindProp', {
                layerId: layer.id,
                type,
                propId: value || null,
                ...(target ? { target } : {}),
              });
            }
          }}
        >
          <option value="">{t('component.bindNone')}</option>
          {props
            .filter((p) => p.type === type)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          <option value="__new__">{t('component.bindNew')}</option>
        </select>
      </div>
    </div>
  );
  const targets = NUMBER_TARGETS.filter((target) => readNumberTarget(layer, target) !== null);
  return (
    <>
      <p className="field-label">{t('component.props')}</p>
      {row('boolean', t('component.bindVisible'), layer.propRefs?.visible, t('component.newBooleanProp', { name }))}
      {layer.type === 'text' &&
        row('text', t('component.bindText'), layer.propRefs?.text, t('component.newTextProp', { name }))}
      {isInstance(layer) &&
        row('instance', t('component.bindSwap'), layer.propRefs?.swap, t('component.newSwapProp', { name }))}
      {targets.map((target) =>
        row(
          'number',
          t(`component.target.${target}`),
          layer.propRefs?.numbers?.[target],
          t('component.newNumberProp', { name, target: t(`component.target.${target}`) }),
          target,
        ),
      )}
      {isInstance(layer) && (
        <label className="check-row" title={t('component.exposeHint')}>
          <input
            type="checkbox"
            checked={(layer as GroupNode).exposed === true}
            onChange={(e) =>
              editor.commands.run('component.setExposed', { layerId: layer.id, exposed: e.target.checked })
            }
          />
          {t('component.expose')}
        </label>
      )}
      {owner && <p className="menu-hint">{t('component.bindHint')}</p>}
    </>
  );
}

/** 不和已有的重名的名字：make(1)、make(2)…… */
function nextName(taken: readonly string[], make: (n: number) => string): string {
  for (let n = 1; ; n++) {
    const name = make(n);
    if (!taken.includes(name)) return name;
  }
}

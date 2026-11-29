import { Plus, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  componentOf,
  componentSetOf,
  isComponent,
  isComponentSet,
  isInstanceCopy,
  propOwnerOf,
  propsOf,
  variantProperties,
  variantsOf,
  type ComponentProp,
  type GroupNode,
  type PropRefs,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { displayName } from '../names';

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

/** 实例的变体：每个属性一个下拉框，选了就换成对得上的变体 */
export function InstanceVariants({ editor, instance }: { editor: Editor; instance: GroupNode }): ReactNode {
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
                editor.commands.run('component.setInstanceVariant', { property: property.name, value: e.target.value })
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

/** 实例的组件属性：布尔属性一个勾选框，文字属性一个输入框 */
export function InstanceProps({ editor, instance }: { editor: Editor; instance: GroupNode }): ReactNode {
  const { t } = useTranslation();
  if (!instance.instanceOf) return null;
  const props = propsOf(editor.store, instance.instanceOf);
  if (props.length === 0) return null;
  const main = editor.store.get(instance.instanceOf);
  return (
    <>
      <p className="field-label">{t('component.props')}</p>
      {props.map((prop) => {
        const value = instance.propValues?.[prop.id];
        if (prop.type === 'boolean') {
          return (
            <label className="check-row" key={prop.id} title={t('component.propValueHint')}>
              <input
                type="checkbox"
                checked={typeof value === 'boolean' ? value : (prop.default ?? true)}
                onChange={(e) =>
                  editor.commands.run('component.setPropValue', { propId: prop.id, value: e.target.checked })
                }
              />
              {prop.name}
            </label>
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
                onCommit={(text) => editor.commands.run('component.setPropValue', { propId: prop.id, value: text })}
              />
            </div>
          </div>
        );
      })}
    </>
  );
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
          <span className="prop-label">
            {prop.type === 'boolean' ? t('component.propBoolean') : t('component.propText')}
          </span>
          <div className="prop-controls">
            <CommitText
              value={prop.name}
              label={t('component.propName')}
              onCommit={(name) =>
                editor.commands.run('component.updateProp', { ownerId: owner.id, propId: prop.id, name })
              }
            />
            {prop.type === 'boolean' && (
              <input
                type="checkbox"
                title={t('component.propDefault')}
                aria-label={t('component.propDefault')}
                checked={prop.default ?? true}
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

/** 主组件里的图层绑到组件属性：显示隐藏绑布尔属性，文本的文字绑文字属性；也可以新建一个属性顺便绑上 */
export function LayerBindings({ editor, layer }: { editor: Editor; layer: SceneNode }): ReactNode {
  const { t } = useTranslation();
  const main = layerInMain(editor, layer);
  if (!main) return null;
  const owner = propOwnerOf(editor.store, main.id);
  const props = propsOf(editor.store, main.id);
  const row = (key: keyof PropRefs, type: 'boolean' | 'text', label: string): ReactNode => (
    <div className="prop-row" key={key}>
      <span className="prop-label">{label}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={label}
          title={t('component.bindHint')}
          value={layer.propRefs?.[key] ?? ''}
          onChange={(e) => {
            const value = e.target.value;
            if (value === '__new__') {
              const name = displayName(layer, t, editor.store);
              editor.commands.run('component.addProp', {
                type,
                layerId: layer.id,
                name:
                  type === 'boolean' ? t('component.newBooleanProp', { name }) : t('component.newTextProp', { name }),
              });
            } else editor.commands.run('component.bindProp', { layerId: layer.id, key, propId: value || null });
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
  return (
    <>
      <p className="field-label">{t('component.props')}</p>
      {row('visible', 'boolean', t('component.bindVisible'))}
      {layer.type === 'text' && row('text', 'text', t('component.bindText'))}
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

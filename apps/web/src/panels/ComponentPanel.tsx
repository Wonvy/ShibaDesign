import { Component, Crosshair, Diamond, RotateCcw, Unlink } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canSwapInstance,
  components,
  descendants,
  instancesOf,
  isComponent,
  isComponentSet,
  propOwnerOf,
  isInstance,
  isInstanceCopy,
  outerInstanceOf,
  type SceneNode,
} from '@shiba/core';
import { mainOf, type Editor } from '@shiba/editor';
import { displayName } from '../names';
import {
  CombineVariants,
  ExposedInstances,
  InstanceProps,
  InstanceVariants,
  LayerBindings,
  PropDefinitions,
  VariantSetInfo,
  VariantValues,
  layerInMain,
} from './ComponentProps';
import type { PanelProps } from './registry';

/** 当前选区是否已是组件、实例、变体集或主组件内层 */
export function hasComponentContext(editor: Editor, nodes: readonly SceneNode[]): boolean {
  return (
    nodes.some((n) => isComponent(n) || isInstance(n) || isInstanceCopy(n) || isComponentSet(n)) ||
    (nodes.length === 1 && layerInMain(editor, nodes[0]!) !== null)
  );
}

/** 只有已是组件上下文时才在右侧展开组件分区；普通对象的"创建组件"放在顶部栏快捷图标 */
export function showComponentPanel(editor: Editor, nodes: readonly SceneNode[]): boolean {
  return hasComponentContext(editor, nodes);
}

/** 这个节点（连同里面的东西）改过几项 */
function overrideCount(editor: Editor, node: SceneNode): number {
  return [node, ...descendants(editor.store, node.id)].reduce((sum, n) => sum + (n.overrides?.length ?? 0), 0);
}

function ActionButton(props: { onClick: () => void; disabled?: boolean; children: ReactNode }): ReactNode {
  return (
    <button type="button" className="text-btn action-btn" disabled={props.disabled} onClick={props.onClick}>
      {props.children}
    </button>
  );
}

/** 换主组件：列出能换成的别的主组件，选一个就换（覆盖按图层名尽量保留） */
function SwapSelect({ editor, instance }: { editor: Editor; instance: SceneNode }): ReactNode {
  const { t } = useTranslation();
  const choices = components(editor.store).filter((c) => canSwapInstance(editor.store, instance.id, c.id));
  if (choices.length === 0) return null;
  return (
    <div className="prop-row">
      <span className="prop-label">{t('component.swap')}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={t('component.swap')}
          title={t('component.swapHint')}
          value=""
          onChange={(e) => {
            if (e.target.value) editor.commands.run('component.swap', e.target.value);
          }}
        >
          <option value="">{t('component.swapPick')}</option>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {displayName(c, t)}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/**
 * 组件：选中主组件时显示有几个实例、放一个实例；选中实例时可以跳到主组件、换主组件、重置、分离；
 * 选中实例里的对象时说明能改什么，可以只重置它；其余能做成组件的选区显示"创建组件"
 */
export function ComponentPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  const only = nodes.length === 1 ? nodes[0]! : null;

  if (only && isComponentSet(only)) {
    return (
      <div className="component-info">
        <VariantSetInfo editor={editor} set={only} />
        <PropDefinitions editor={editor} owner={only} />
      </div>
    );
  }

  if (only && isComponent(only)) {
    const count = instancesOf(store, only.id).length;
    const owner = propOwnerOf(store, only.id);
    return (
      <div className="component-info">
        <p className="component-kind">
          <Component size={14} />
          {t('component.main')}
          <span className="field-note">{t('component.instances', { count })}</span>
        </p>
        <div className="action-row">
          <ActionButton onClick={() => editor.commands.run('component.place', { componentId: only.id })}>
            {t('component.place')}
          </ActionButton>
        </div>
        {only.variant && <VariantValues editor={editor} main={only} />}
        {owner && <PropDefinitions editor={editor} owner={owner} />}
      </div>
    );
  }

  if (only && isInstance(only) && !isInstanceCopy(only)) {
    const main = mainOf(editor, only);
    const changed = overrideCount(editor, only);
    return (
      <div className="component-info">
        <p className="component-kind">
          <Diamond size={14} />
          {main ? t('component.instanceOf', { name: displayName(main, t) }) : t('component.missing')}
        </p>
        {changed > 0 && <p className="menu-hint">{t('component.overrides', { count: changed })}</p>}
        <InstanceVariants editor={editor} instance={only} />
        <SwapSelect editor={editor} instance={only} />
        <InstanceProps editor={editor} instance={only} />
        <ExposedInstances editor={editor} instance={only} />
        {/* 主组件里的嵌套实例：也能绑到组件属性（显示隐藏、换组件），能在外层实例上列出 */}
        {layerInMain(editor, only) && <LayerBindings editor={editor} layer={only} />}
        <div className="prop-row">
          <span className="prop-label">{t('component.resizeMode')}</span>
          <div className="prop-controls">
            <select
              className="select"
              aria-label={t('component.resizeMode')}
              value={only.instanceBox ? 'constraints' : 'scale'}
              onChange={(e) =>
                editor.commands.run('component.resizeMode', { mode: e.target.value as 'scale' | 'constraints' })
              }
            >
              <option value="scale">{t('component.resizeScale')}</option>
              <option value="constraints">{t('component.resizeConstraints')}</option>
            </select>
          </div>
        </div>
        {only.instanceBox && <p className="menu-hint">{t('component.resizeConstraintsHint')}</p>}
        <div className="action-row">
          <ActionButton disabled={!main} onClick={() => editor.commands.run('component.goToMain')}>
            <Crosshair size={13} />
            {t('component.goToMain')}
          </ActionButton>
          <ActionButton disabled={changed === 0} onClick={() => editor.commands.run('component.reset')}>
            <RotateCcw size={13} />
            {t('component.reset')}
          </ActionButton>
          <ActionButton onClick={() => editor.commands.run('component.detach')}>
            <Unlink size={13} />
            {t('component.detach')}
          </ActionButton>
        </div>
      </div>
    );
  }

  if (only && isInstanceCopy(only)) {
    const outer = outerInstanceOf(store, only.id);
    const changed = overrideCount(editor, only);
    const source = only.source ? store.get(only.source) : undefined;
    return (
      <div className="component-info">
        <p className="menu-hint">{t('component.copyHint', { name: outer ? displayName(outer, t, store) : '' })}</p>
        {changed > 0 && <p className="menu-hint">{t('component.overrides', { count: changed })}</p>}
        {/* 嵌套在实例里的实例也能换主组件 */}
        {isInstance(only) && <InstanceVariants editor={editor} instance={only} />}
        {isInstance(only) && <SwapSelect editor={editor} instance={only} />}
        {isInstance(only) && <InstanceProps editor={editor} instance={only} />}
        {isInstance(only) && <ExposedInstances editor={editor} instance={only} />}
        <div className="action-row">
          <ActionButton disabled={!source} onClick={() => source && editor.reveal(source.id)}>
            <Crosshair size={13} />
            {t('component.findInMain')}
          </ActionButton>
          <ActionButton disabled={changed === 0} onClick={() => editor.commands.run('component.reset')}>
            <RotateCcw size={13} />
            {t('component.resetItem')}
          </ActionButton>
        </div>
      </div>
    );
  }

  // 主组件里的图层：可以绑到组件属性上
  if (only && layerInMain(editor, only)) {
    return (
      <div className="component-info">
        <LayerBindings editor={editor} layer={only} />
      </div>
    );
  }

  return (
    <>
      <CombineVariants editor={editor} nodes={nodes} />
      <div className="action-row">
        <ActionButton
          disabled={!editor.commands.canRun('component.create')}
          onClick={() => editor.commands.run('component.create')}
        >
          <Component size={13} />
          {t('component.create')}
        </ActionButton>
      </div>
    </>
  );
}

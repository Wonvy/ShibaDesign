import { ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  compoundOf,
  effectExpressions,
  type ExpressionProperty,
  type KeyframeExpressions,
  type NodeId,
  type SlideAnimation,
  type TrackProperty,
} from '@shiba/core';
import { expressionContextOf, patchAnimation } from '@shiba/editor';
import { useEditor } from '../editor/context';
import { ExpressionField, expressionOwner, layerNamesOf, linkExpression, unlinkExpression } from './ExpressionField';

/** 进入、强调这些效果上能写表达式的属性 */
const PROPERTIES: readonly TrackProperty[] = ['x', 'y', 'scaleX', 'scaleY', 'rotate', 'opacity'];

/**
 * 进入、强调、退出、动作路径这些效果上的表达式（#204，见 core 的 effect-expressions.ts）：属性栏动画设置里一节，
 * 默认收着（写了表达式时展开）。每个属性一行，"="加、打开表达式；value 是效果本来的值（比如飞入时挪了多少）
 */
export function EffectExpressions(props: { slideId: NodeId; animation: SlideAnimation }): ReactNode {
  const { slideId, animation } = props;
  const editor = useEditor();
  const { t } = useTranslation();
  const expressions = animation.expressions ?? {};
  const written = Object.keys(effectExpressions(expressions)).length > 0;
  const [expanded, setExpanded] = useState(written);
  const [editing, setEditing] = useState<ReadonlySet<ExpressionProperty>>(new Set());
  const slide = editor.store.get(slideId);
  if (slide?.type !== 'artboard') return null;
  const context = expressionContextOf(editor, slide, animation);
  const save = (next: KeyframeExpressions): void =>
    patchAnimation(editor, slideId, animation.id, {
      expressions: Object.keys(next).length > 0 ? next : undefined,
    });
  const toggle = (property: ExpressionProperty, open: boolean, also?: ExpressionProperty): void => {
    const next = new Set(editing);
    if (open) next.add(property);
    else next.delete(property);
    if (also) next.delete(also);
    setEditing(next);
  };
  const setExpression = (property: ExpressionProperty, source: string | undefined): void => {
    const { [property]: _old, ...rest } = expressions;
    save(source === undefined ? rest : { ...rest, [property]: source });
    if (source === undefined) toggle(property, false);
  };

  return (
    <div className="anim-expressions">
      <button
        type="button"
        className="anim-expressions-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{t('expression.effectTitle')}</span>
        {written && (
          <span className="anim-expressions-count">{Object.keys(effectExpressions(expressions)).length}</span>
        )}
      </button>
      {expanded && (
        <div className="kf-rows anim-expressions-rows">
          <p className="menu-hint">{t('expression.effectHint')}</p>
          {PROPERTIES.map((property) => {
            const owner = expressionOwner(expressions, property);
            const compound = compoundOf(property);
            const linked = owner !== null && owner !== property;
            const open = owner !== null && editing.has(owner) && (!linked || compound?.index === 0);
            const source = owner ? expressions[owner] : undefined;
            return (
              <Fragment key={property}>
                <div className="kf-row">
                  <span className="kf-label anim-expressions-label">
                    <button
                      type="button"
                      className={`kf-expr-toggle${owner ? ' is-on' : ''}`}
                      aria-pressed={open}
                      title={owner ? t('expression.edit') : t('expression.add')}
                      aria-label={owner ? t('expression.edit') : t('expression.add')}
                      onClick={() => {
                        if (!owner) {
                          setExpression(property, 'value');
                          toggle(property, true);
                        } else toggle(owner, !editing.has(owner));
                      }}
                    >
                      =
                    </button>
                    <span className="kf-label-text">{t(`keyframes.props.${property}`)}</span>
                  </span>
                  {owner && !open && <code className="anim-expressions-code">{source}</code>}
                </div>
                {open && owner && source !== undefined && (
                  <div className="kf-expr-row">
                    <ExpressionField
                      property={owner}
                      source={source}
                      tracks={{}}
                      duration={animation.duration}
                      context={context}
                      expressions={expressions}
                      layerNames={layerNamesOf(editor, slideId)}
                      onChange={(next) => setExpression(owner, next)}
                      {...(compound
                        ? {
                            link: {
                              linked,
                              onToggle: () => {
                                if (linked) {
                                  save(unlinkExpression(expressions, compound.compound, property));
                                  toggle(property, true, compound.compound);
                                } else {
                                  const next = linkExpression(expressions, property);
                                  if (!next) return;
                                  save(next.expressions);
                                  toggle(next.open, true, property);
                                }
                              },
                            },
                          }
                        : {})}
                    />
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

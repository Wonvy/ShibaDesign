import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor } from '../editor/context';
import { SAVE_FORMAT_LIST, saveDocumentAsFormat, saveFormatOf, type SaveFormat } from '../files';
import { Dialog, DialogOption } from '../ui/Dialog';

/**
 * 浏览器不支持系统文件保存框（Safari、Firefox）时的"另存为"对话框：
 * 可以改文件名并选择保存格式（.shiba / .ai / .pdf / .svg / .psd / .pptx），存出的兼容格式里同样附带无损可编辑数据。
 */
export function SaveAsDialog(props: { initialName: string; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const initialFormat = saveFormatOf(props.initialName);
  const initialBase = props.initialName.replace(/\.(shiba|pdf|ai|pptx|ps[db]|svg)$/i, '') || t('file.untitled');
  const [baseName, setBaseName] = useState(initialBase);
  const [format, setFormat] = useState<SaveFormat>(initialFormat);

  const submit = (): void => {
    const cleanBase = baseName.trim() || t('file.untitled');
    props.onClose();
    void saveDocumentAsFormat(editor, cleanBase, format);
  };

  return (
    <Dialog
      title={t('file.saveAsTitle')}
      submitLabel={t('file.save')}
      cancelLabel={t('file.cancel')}
      onSubmit={submit}
      onClose={props.onClose}
    >
      <label className="dialog-text-field dialog-field">
        <span className="dialog-hint">{t('file.fileName')}</span>
        <input
          type="text"
          className="field-input"
          value={baseName}
          onChange={(e) => setBaseName(e.target.value)}
          autoFocus
        />
      </label>

      <fieldset className="dialog-field">
        <legend>{t('file.saveFormat')}</legend>
        {SAVE_FORMAT_LIST.map((item) => (
          <DialogOption
            key={item.format}
            name="save-format"
            checked={format === item.format}
            onSelect={() => setFormat(item.format)}
            label={`${item.label} (${item.extension})`}
            hint={t(`file.saveFormatHint.${item.format}`)}
          />
        ))}
      </fieldset>
    </Dialog>
  );
}

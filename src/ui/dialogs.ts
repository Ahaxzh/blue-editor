// 通用皮肤化确认弹窗与输入弹窗；只操作固定 DOM，不依赖 main.ts

import { $ } from './dom';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  primaryText: string;
  secondaryText?: string;
  cancelText?: string;
  danger?: boolean;
  onCompare?: () => void;
}

export function showConfirmDialog(
  opts: ConfirmDialogOptions
): Promise<'primary' | 'secondary' | 'cancel'> {
  const dlg = $<HTMLDialogElement>('confirm-dialog');
  if (dlg.open) return Promise.resolve('cancel');
  const compareBtn = document.getElementById('confirm-btn-compare');
  compareBtn?.classList.toggle('hidden', !opts.onCompare);
  const titleEl = $('confirm-title');
  const msgEl = $('confirm-message');
  const cancelBtn = $<HTMLButtonElement>('confirm-btn-cancel');
  const secondaryBtn = $<HTMLButtonElement>('confirm-btn-secondary');
  const primaryBtn = $<HTMLButtonElement>('confirm-btn-primary');

  titleEl.textContent = opts.title;
  msgEl.textContent = opts.message;
  cancelBtn.textContent = opts.cancelText || '取消';
  primaryBtn.textContent = opts.primaryText;

  if (opts.secondaryText) {
    secondaryBtn.textContent = opts.secondaryText;
    secondaryBtn.classList.remove('hidden');
  } else {
    secondaryBtn.classList.add('hidden');
  }

  if (opts.danger) {
    primaryBtn.style.background = 'var(--ui-danger)';
    primaryBtn.style.borderColor = 'var(--ui-danger)';
  } else {
    primaryBtn.style.background = '';
    primaryBtn.style.borderColor = '';
  }

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      cancelBtn.removeEventListener('click', onCancel);
      compareBtn?.removeEventListener('click', onCompare);
      secondaryBtn.removeEventListener('click', onSecondary);
      primaryBtn.removeEventListener('click', onPrimary);
      dlg.removeEventListener('close', onClose);
    };
    const finish = (choice: 'primary' | 'secondary' | 'cancel') => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(choice);
    };
    const onPrimary = () => finish('primary');
    const onSecondary = () => finish('secondary');
    const onCancel = () => finish('cancel');
    const onClose = () => { if (!dlg.open) finish('cancel'); };
    const onCompare = () => {
      finish('cancel');
      opts.onCompare?.();
    };
    compareBtn?.addEventListener('click', onCompare);

    cancelBtn.addEventListener('click', onCancel);
    secondaryBtn.addEventListener('click', onSecondary);
    primaryBtn.addEventListener('click', onPrimary);
    dlg.addEventListener('close', onClose);

    dlg.showModal();
    (opts.danger ? cancelBtn : primaryBtn).focus();
  });
}

export interface InputDialogOptions {
  title: string;
  label: string;
  value: string;
  placeholder?: string;
  validate?: (val: string) => string | null;
}

export function showInputDialog(opts: InputDialogOptions): Promise<string | null> {
  const dlg = $<HTMLDialogElement>('input-dialog');
  const titleEl = $('input-title');
  const labelEl = $('input-label');
  const field = $<HTMLInputElement>('input-field');
  const errorEl = $('input-error');
  const cancelBtn = $<HTMLButtonElement>('input-btn-cancel');
  const okBtn = $<HTMLButtonElement>('input-btn-ok');

  titleEl.textContent = opts.title;
  labelEl.textContent = opts.label;
  field.value = opts.value;
  field.placeholder = opts.placeholder || '';
  errorEl.textContent = '';
  errorEl.classList.add('hidden');

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      cancelBtn.removeEventListener('click', onCancel);
      okBtn.removeEventListener('click', onOk);
      field.removeEventListener('keydown', onKey);
      field.removeEventListener('input', onInput);
      dlg.removeEventListener('close', onClose);
    };
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const submit = () => {
      const val = field.value;
      const err = opts.validate ? opts.validate(val) : null;
      if (err) {
        errorEl.textContent = err;
        errorEl.classList.remove('hidden');
        field.focus();
        return;
      }
      finish(val);
    };
    const onOk = () => submit();
    const onCancel = () => finish(null);
    const onClose = () => { if (!dlg.open) finish(null); };
    const onInput = () => {
      if (!errorEl.classList.contains('hidden')) {
        errorEl.textContent = '';
        errorEl.classList.add('hidden');
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    };

    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOk);
    field.addEventListener('keydown', onKey);
    field.addEventListener('input', onInput);
    dlg.addEventListener('close', onClose);

    dlg.showModal();
    field.focus();
    const dot = field.value.lastIndexOf('.');
    if (dot > 0) field.setSelectionRange(0, dot);
    else field.select();
  });
}

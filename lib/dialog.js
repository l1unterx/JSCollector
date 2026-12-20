// In-page confirmation dialog, used instead of the browser's confirm().
// Built on <dialog>.showModal(): it sits in the top layer, traps focus, and Esc cancels.
// Text is only ever set with textContent, so site names can't inject markup.

const ICONS = {
  trash:
    '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
};

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

/**
 * Ask the user to confirm an action. Resolves true only if they press the confirm button.
 * @param {object} o
 * @param {string} o.title       Heading, e.g. "Delete this site?"
 * @param {string} [o.subject]   Shown highlighted under the heading (site name, count…)
 * @param {string} [o.message]   Explanation of what will happen
 * @param {string} [o.confirmText='OK']
 * @param {string} [o.cancelText='Cancel']
 * @param {boolean} [o.danger=false]  Red confirm button + warning icon
 * @param {'trash'|'alert'} [o.icon]
 */
export function confirmDialog({ title, subject, message, confirmText = 'OK', cancelText = 'Cancel', danger = false, icon } = {}) {
  return new Promise((resolve) => {
    const dlg = el('dialog', 'modal' + (danger ? ' danger' : ''));
    dlg.setAttribute('aria-labelledby', 'modal-title');
    const form = el('form');
    form.method = 'dialog';

    const head = el('div', 'modal-head');
    const name = icon || (danger ? 'alert' : null);
    if (name) {
      const badge = el('span', 'modal-icon');
      badge.innerHTML = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`; // static markup only
      head.appendChild(badge);
    }
    const h = el('h3', null, title);
    h.id = 'modal-title';
    head.appendChild(h);
    form.appendChild(head);

    if (subject) form.appendChild(el('div', 'modal-subject', subject));
    if (message) form.appendChild(el('p', 'modal-msg', message));

    const actions = el('div', 'modal-actions');
    const cancel = el('button', 'modal-cancel', cancelText);
    cancel.value = 'cancel';
    cancel.autofocus = true; // the safe choice gets focus, so Enter does not delete
    const ok = el('button', danger ? 'modal-ok danger-solid' : 'modal-ok primary', confirmText);
    ok.value = 'ok';
    actions.append(cancel, ok);
    form.appendChild(actions);
    dlg.appendChild(form);

    // A click on the backdrop lands on the <dialog> itself (the form fills its box).
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close('cancel');
    });
    dlg.addEventListener('close', () => {
      resolve(dlg.returnValue === 'ok');
      dlg.remove();
    });

    document.body.appendChild(dlg);
    dlg.showModal();
  });
}

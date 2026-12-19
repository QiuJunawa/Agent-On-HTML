/* ============================================================
   controls.js · 通用自定义下拉（保留原生 select 作为状态源）
   ============================================================ */
(function () {
  const AH = (window.AH = window.AH || {});
  const controls = (AH.controls = {});

  let seq = 0;
  let openState = null;

  function closeAll(returnFocus) {
    if (!openState) return;
    const prev = openState;
    openState = null;
    prev.menu.hidden = true;
    prev.trigger.classList.remove('cs-open');
    prev.trigger.setAttribute('aria-expanded', 'false');
    if (returnFocus) prev.trigger.focus();
  }

  function syncTrigger(s) {
    const opt = [...s.sel.options].find((o) => o.value === s.sel.value) || s.sel.options[0];
    s.label.textContent = opt ? opt.textContent : '';
    s.trigger.title = opt ? opt.textContent : '';
  }

  function buildMenu(s) {
    s.menu.innerHTML = '';
    [...s.sel.options].forEach((opt) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cs-option' + (opt.value === s.sel.value ? ' selected' : '');
      item.role = 'option';
      item.ariaSelected = String(opt.value === s.sel.value);
      item.dataset.value = opt.value;
      item.textContent = opt.textContent;
      item.addEventListener('click', () => {
        s.sel.value = opt.value;
        s.sel.dispatchEvent(new Event('change', { bubbles: true }));
        refresh(s.sel);
        closeAll(true);
      });
      s.menu.appendChild(item);
    });
  }

  function positionMenu(s) {
    const r = s.trigger.getBoundingClientRect();
    const menuH = Math.min(s.menu.scrollHeight || 220, 260);
    const width = Math.min(Math.max(r.width, 150), 320, window.innerWidth - 16);
    let left = r.left;
    if (left + width > window.innerWidth - 8) left = Math.max(8, r.right - width);
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    const below = window.innerHeight - r.bottom;
    const above = r.top;
    const openBelow = below >= menuH + 8 || below >= above;
    let top = openBelow ? r.bottom + 6 : r.top - menuH - 6;
    top = Math.max(8, Math.min(top, Math.max(8, window.innerHeight - menuH - 8)));
    s.menu.style.left = left + 'px';
    s.menu.style.top = top + 'px';
    s.menu.style.width = width + 'px';
  }

  function openMenu(s) {
    closeAll(false);
    buildMenu(s);
    syncTrigger(s);
    openState = s;
    s.menu.hidden = false;
    positionMenu(s);
    s.trigger.classList.add('cs-open');
    s.trigger.setAttribute('aria-expanded', 'true');
    const selected = s.menu.querySelector('.cs-option.selected') || s.menu.querySelector('.cs-option');
    if (selected) selected.focus();
  }

  function refresh(sel) {
    const wrapper = sel.closest('.custom-select');
    if (!wrapper) { enhance(sel); return; }
    const s = wrapper._cs;
    if (!s) return;
    buildMenu(s);
    syncTrigger(s);
  }

  function enhance(sel) {
    if (sel.dataset.csDone) return;
    sel.dataset.csDone = '1';

    const wrapper = document.createElement('div');
    wrapper.className = 'custom-select' + (sel.className ? ' ' + sel.className : '');
    sel.classList.remove('profile-select');
    sel.parentNode.insertBefore(wrapper, sel);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'cs-trigger';
    trigger.id = 'cs-trigger-' + (++seq);
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const ariaLabel = sel.getAttribute('aria-label') || sel.title;
    if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
    sel.tabIndex = -1;

    const label = document.createElement('span');
    label.className = 'cs-trigger-label';
    trigger.appendChild(label);

    const menu = document.createElement('div');
    menu.className = 'cs-menu';
    menu.id = 'cs-menu-' + seq;
    menu.role = 'listbox';
    menu.setAttribute('aria-labelledby', trigger.id);
    menu.hidden = true;

    wrapper.appendChild(trigger);
    wrapper.appendChild(sel);
    // 菜单挂到 body，用 fixed 相对视口定位：不被设置页/聊天头的 overflow、backdrop-filter 裁剪或偏移。
    document.body.appendChild(menu);
    sel.classList.add('cs-native');

    const s = { sel, wrapper, trigger, menu, label };
    wrapper._cs = s;

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openState === s) closeAll(true);
      else openMenu(s);
    });
    trigger.addEventListener('keydown', (e) => {
      if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        openMenu(s);
      } else if (e.key === 'Escape') {
        closeAll(true);
      }
    });
    menu.addEventListener('keydown', (e) => {
      const items = [...menu.querySelectorAll('.cs-option')];
      const idx = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        (items[(idx + 1 + items.length) % items.length] || items[0])?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        (items[(idx - 1 + items.length) % items.length] || items[items.length - 1])?.focus();
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        document.activeElement?.click();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeAll(true);
      }
    });
    sel.addEventListener('change', () => refresh(sel));

    buildMenu(s);
    syncTrigger(s);
  }

  document.addEventListener('pointerdown', (e) => {
    if (openState && !openState.wrapper.contains(e.target) && !openState.menu.contains(e.target)) closeAll(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAll(false);
  });
  window.addEventListener('resize', () => closeAll(false));
  window.addEventListener('scroll', (e) => {
    if (!openState) return;
    if (openState.menu.contains(e.target)) return;
    // 设置页等容器滚动时只跟随触发控件重新定位，不再直接关闭下拉。
    positionMenu(openState);
  }, true);

  controls.init = (root) => {
    (root || document).querySelectorAll('select').forEach(enhance);
  };
  controls.refresh = refresh;
  controls.refreshAll = (root) => {
    (root || document).querySelectorAll('select').forEach(refresh);
  };
  controls.closeAll = closeAll;
})();

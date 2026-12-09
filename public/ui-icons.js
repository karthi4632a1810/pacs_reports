/* PACS interface icons. No font/CDN or third-party icon runtime needed. */
(() => {
  'use strict';
  const ns = 'http://www.w3.org/2000/svg';
  const doc = 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Zm-1 0v6h7';
  const chat = 'M21 11.5a8.5 8.5 0 0 1-12.7 7.4L3 21l2.1-5.3A8.5 8.5 0 1 1 21 11.5Z';
  const shield = 'M12 22s7-3 7-9V5l-7-3-7 3v8c0 6 7 9 7 9Z';
  // Each entry is [outline, optional tonal fill], on a shared 24px grid.
  const glyphs = {
    activity: ['M4 5h16v14H4zM7 12h2l2-4 2 8 2-4h2', 'M4 5h16v14H4z'],
    alert: ['M10.3 4.3 3 17a2 2 0 0 0 1.7 3h14.6a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0ZM12 9v4m0 3.5h.01', 'M12 2.8 22 20H2Z'],
    arrow: ['M4 12h16m-6-6 6 6-6 6'],
    calendar: ['M4 5h16v16H4zM8 3v4m8-4v4M4 10h16m-11 5h.01m3 0h.01m3 0h.01', 'M4 5h16v5H4z'],
    chart: ['M3 4v16a1 1 0 0 0 1 1h17M7 13h2v4H7zm5-7h2v11h-2zm5 3h2v8h-2z', 'M7 13h2v4H7zm5-7h2v11h-2zm5 3h2v8h-2z'],
    check: ['m5 12 4.5 4.5L19 7'],
    checks: ['m3 12 4.5 4.5L17 7m-5 8 1.5 1.5L23 7'],
    verified: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-4 9 2.7 2.7L16 9.5', 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z'],
    checkbox: ['M4 7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3Zm4 5 2.7 2.7L16 9.5'],
    down: ['m6 9 6 6 6-6'],
    up: ['m6 15 6-6 6 6'],
    left: ['m15 6-6 6 6 6'],
    right: ['m9 6 6 6-6 6'],
    cloud: ['M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z'],
    clipboard: ['M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 3h8v4H8zm0 9h8m-8 4h5', 'M8 3h8v4H8z'],
    clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v5l3 2'],
    code: [doc + ' m9 12-2 2 2 2m6-4 2 2-2 2m-2-5-2 6'],
    copy: ['M8 10a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2Zm7-6H6a2 2 0 0 0-2 2v9', 'M8 8h12v12H8Z'],
    crown: ['m3 6 5 4 4-6 4 6 5-4-2 11H5ZM6 21h12', 'm3 6 5 4 4-6 4 6 5-4-2 11H5Z'],
    database: ['M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0Zm0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0', 'M4 6v12a8 3 0 0 0 16 0V6a8 3 0 0 1-16 0Z'],
    download: ['M12 3v12m-4-4 4 4 4-4M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'],
    edit: ['m14.5 6.5 3 3M5 19l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10ZM5 22h14', 'm14.5 6.5 3 3 2-2-3-3Z'],
    external: ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3'],
    eye: ['M2.5 12s3.2-6 9.5-6 9.5 6 9.5 6-3.2 6-9.5 6-9.5-6-9.5-6Zm9.5-2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z', 'M2.5 12s3.2-6 9.5-6 9.5 6 9.5 6-3.2 6-9.5 6-9.5-6-9.5-6Z'],
    eyeOff: ['m3 3 18 18M10.1 6.2A10 10 0 0 1 12 6c6.3 0 9.5 6 9.5 6a14 14 0 0 1-2.7 3.2m-2.4 1.6A9.4 9.4 0 0 1 12 18c-6.3 0-9.5-6-9.5-6a14 14 0 0 1 3.7-4'],
    file: [doc + ' M8 13h8m-8 4h6', 'M13 3v6h7Z'],
    filter: ['M3 5h18l-7 8v6l-4 2v-8Z', 'M3 5h18l-7 8v6l-4 2v-8Z'],
    flask: ['M9 3h6m-5 0v6l-5.8 8.5A2.2 2.2 0 0 0 6 21h12a2.2 2.2 0 0 0 1.8-3.5L14 9V3m-6 10h8', 'M8 13h8l3.8 5A2 2 0 0 1 18 21H6a2 2 0 0 1-1.8-3Z'],
    folder: ['M5 5h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm-2 5h18', 'M3 10h18v8l-2 2H5l-2-2z'],
    globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c5 4 5 14 0 18-5-4-5-14 0-18Z'],
    hospital: ['M4 21V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14M2 21h20M10 21v-4h4v4m-2-13v6m-3-3h6', 'M5 5h14v16H5Z'],
    image: ['M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3Zm1 10 5-4 3 2.5 3-3.5 5 5M9 9H9.01', 'm4 17 5-4 3 2.5 3-3.5 5 5v3H4Z'],
    inbox: ['M5 5h14l2 8v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Zm-2 8h5l2 3h4l2-3h5', 'M3 13h5l2 3h4l2-3h5v7H3Z'],
    key: ['M8 5a4 4 0 1 0 0 8 4 4 0 1 0 0-8Zm3 7 9 9m-2-2 2-2m-5-1 2-2'],
    layers: ['m12 3 9 5-9 5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5', 'm12 3 9 5-9 5-9-5Z'],
    logout: ['M10 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4m5 4 4 5-4 5m4-5H9'],
    lock: ['M5 12a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Zm3-2V7a4 4 0 1 1 8 0v3m-4 5v2', 'M5 10h14v11H5Z'],
    medical: ['M3 10a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3Zm6-3V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-3 4v5m-2.5-2.5h5', 'M3 7h18v13H3Z'],
    microscope: ['m10 3 4 2-4 7-4-2Zm1.5 10a4 4 0 0 1 4 4H6m8-9a6 6 0 0 1-1 12m-9 1h16'],
    moon: ['M20.5 14A9 9 0 0 1 10 3.5 8.7 8.7 0 1 0 20.5 14Z', 'M20.5 14A9 9 0 0 1 10 3.5 8.7 8.7 0 1 0 20.5 14Z'],
    package: ['m12 3 9 4.5v9L12 21l-9-4.5v-9Zm-9 4.5 9 4.5 9-4.5M12 12v9M7.5 5.25l9 4.5', 'm12 12 9-4.5v9L12 21Z'],
    palette: ['M12 3a9 9 0 0 0 0 18h1.5a1.7 1.7 0 0 0 1-3c-1-.9-.4-2.5 1-2.5H18a3 3 0 0 0 3-3C21 7.3 17 3 12 3ZM7.5 11h.01m3-4h.01m4 0h.01m3 3h.01'],
    pause: ['M9 5v14m6-14v14'],
    phone: ['M7.5 3H5a2 2 0 0 0-2 2.2A18 18 0 0 0 18.8 21a2 2 0 0 0 2.2-2v-2.5l-4.2-1.4-1.5 1.7a14 14 0 0 1-7.1-7.1l1.7-1.5Z'],
    pin: ['m15 3 6 6-4 1-3 3v3l-2 2-6-6 2-2h3l3-3Zm-6 12-6 6'],
    play: ['m8 5 12 7-12 7Z', 'm8 5 12 7-12 7Z'],
    plus: ['M12 5v14M5 12h14'],
    print: ['M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-4a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v4a2 2 0 0 1-2 2h-2m0-5h.01M7 14h10v7H7z', 'M4 8h16v6H4Z'],
    refresh: ['M20 5v5h-5M4 19v-5h5M5.2 9a7.5 7.5 0 0 1 12.4-3L20 10M4 14l2.4 4A7.5 7.5 0 0 0 18.8 15'],
    save: ['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2ZM7 3v6h9V3m1 18v-7H7v7', 'M4 5h16v9H4Z'],
    scale: ['M12 3v17m-5 1h10M4 6h16M6 6l-3 7h6Zm12 0-3 7h6Z'],
    scan: ['M3 9V6a3 3 0 0 1 3-3h3m6 0h3a3 3 0 0 1 3 3v3m0 6v3a3 3 0 0 1-3 3h-3m-6 0H6a3 3 0 0 1-3-3v-3m4-3h10', 'M7 8h10v8H7Z'],
    search: ['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM16 16l4.5 4.5', 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z'],
    send: ['m3 10 18-7-7 18-3-8Zm8 3L21 3', 'm3 10 18-7-7 18-3-8Z'],
    server: ['M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01'],
    settings: ['M10 3h4l.6 2.5 2.3 1.3 2.5-.7 2 3.5-1.8 1.8v2.6l1.8 1.7-2 3.5-2.5-.7-2.3 1.3L14 22h-4l-.6-2.2-2.3-1.3-2.5.7-2-3.5 1.8-1.7v-2.6L2.6 9.6l2-3.5 2.5.7 2.3-1.3Zm2 6.7a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z'],
    shield: [shield + ' M9 12l2 2 4-4', shield],
    shieldLock: [shield + ' M9 11h6v5H9zm1.5 0v-1a1.5 1.5 0 0 1 3 0v1', shield],
    spark: ['m13 2-9 12h7l-1 8 10-12h-7Z', 'm13 2-9 12h7l-1 8 10-12h-7Z'],
    spreadsheet: [doc + ' M8 12h8v5H8Zm4 0v5m-4-2.5h8', 'M13 3v6h7Z'],
    stethoscope: ['M5 4H3v5a5 5 0 0 0 10 0V4h-2M8 14v2a4.5 4.5 0 0 0 9 0v-2m-12-11v2m6-2v2m6 4a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z'],
    sun: ['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z'],
    timer: ['M12 5a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM9 2h6m3 4 1.5-1.5M12 9v4l2.5 1.5'],
    trash: ['M4 6h16M9 6V3h6v3m3 0-1 13a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L6 6m4 4v7m4-7v7'],
    upload: ['M12 16V4m-4 4 4-4 4 4M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3'],
    user: ['M12 3.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7ZM4.5 20v-1a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v1', 'M4.5 20v-1a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v1Z'],
    users: ['M9 4.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m1-15a3 3 0 0 1 0 6m2 3a4.5 4.5 0 0 1 3 4v2'],
    whatsapp: [chat + ' M8.3 8.1c.6-.6 1.2-.5 1.5.1l.7 1.5c.2.4 0 .6-.6 1.2.7 1.4 1.8 2.4 3.2 3.1.6-.7.9-1 1.3-.8l1.6.8c.5.3.4 1-.1 1.5-.8.9-2.3 1-4.7-.4-2.1-1.3-3.5-3.2-3.6-4.7 0-.8.2-1.8.7-2.3Z', chat],
    worklist: ['M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 3h8v4H8zm0 11 2.5 2.5 5-5', 'M8 3h8v4H8Z'],
    x: ['m6 6 12 12M18 6 6 18'],
    error: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-3 6 6 6m0-6-6 6'],
  };

  function render(name) {
    if (!Object.hasOwn(glyphs, name)) return null;
    const [outline, tone] = glyphs[name];
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'ui-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (tone) {
      const fill = document.createElementNS(ns, 'path');
      fill.setAttribute('d', tone);
      fill.setAttribute('class', 'ui-icon-tone');
      svg.append(fill);
    }
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', outline);
    svg.append(path);
    return svg;
  }

  // A small compatibility layer for the existing HTML-string renderers. Only
  // presentation nodes are adapted; form values, exports and API data are not.
  const legacy = {
    '👨‍⚕': 'medical', '👑': 'crown', '🩺': 'stethoscope', '🔬': 'microscope', '📋': 'clipboard',
    '👀': 'eye', '⚙': 'settings', '🌙': 'moon', '☀': 'sun', '📁': 'folder', '🏥': 'hospital',
    '⚡': 'spark', '✏': 'edit', '⚠': 'alert', '✅': 'verified', '⏳': 'clock', '🧪': 'flask',
    '🔄': 'refresh', '🌐': 'globe', '📊': 'chart', '📗': 'spreadsheet', '📄': 'file',
    '📝': 'edit', '🖨': 'print', '📅': 'calendar', '👁': 'eye', '👤': 'user', '🗂': 'layers',
    '🚀': 'send', '☑': 'checkbox', '📌': 'pin', '📥': 'download', '💾': 'save', '💬': 'whatsapp',
    '👥': 'users', '🔐': 'shieldLock', '🧹': 'filter', '🗑': 'trash', '📦': 'package', '🖼': 'image',
    '📱': 'phone', '🔑': 'key', '⚖': 'scale', '➕': 'plus', '🛡': 'shield', '❌': 'error', '🔒': 'lock',
    '📜': 'clipboard', '⏱': 'timer', '🩻': 'scan', '⏸': 'pause', '📲': 'whatsapp', '🍃': 'database',
    '📭': 'inbox', '📞': 'phone', '⛔': 'error', '⚪': 'file', '🎨': 'palette', '▶': 'play', '⬆': 'upload',
    '✓': 'check', '✓✓': 'checks', '✕': 'x', '✗': 'x', '×': 'x', '▲': 'up', '▼': 'down', '→': 'arrow',
  };
  const symbols = Object.keys(legacy).sort((a, b) => b.length - a.length).join('|');
  const tokens = new RegExp(`(${symbols})\\uFE0F?(?=\\s|[)!.,:]|$)`, 'gu');
  const presentation = [
    'button', '.badge', '.live-badge', '.pipe-step', '.pipe-arrow', '.kpi-icon', '.admin-header-icon', '.demo-role-name',
    '.demo-roles-title > span', '.menu-section-title', '.switch-role-item > span:first-child', '.perm-item > span:first-child',
    '.modal-header span', '.admin-card-title span', '.wm-export-item span', '.wm-view-tab span', '.admin-nav-tab span',
    '.admin-card span', '.admin-card div[style*="font-weight:700"]', '.admin-card-title + .admin-card-body > div',
    '.admin-rbac-table td', '.a-card-title', '.state-message div', '.user-avatar', '[id^="wmChevron_"]',
    '#tabContentWhatsApp span[style*="JetBrains Mono"]', '#whatsappModeIcon', '[id$="Status"], [id$="StatusNotice"]',
    '#btnReportWhatsAppText', '#btnBulkStartText', '#btnToggleWmCharts > span', '#wmAuditModalBody strong',
  ].join(',');
  const skip = 'script, style, pre, code, select, option, textarea, [contenteditable], [data-icon]';
  const knownOnly = new Set(['×', '▲', '▼', '→']);

  function upgrade(element) {
    if (element.closest(skip)) return;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: node => node.parentElement?.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    // TreeWalker is not iterable in Chrome, so collect the text nodes first.
    const textNodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) textNodes.push(node);
    for (const text of textNodes) {
      if (text.nodeType !== Node.TEXT_NODE) continue;
      const value = text.data;
      const matches = [...value.matchAll(tokens)].filter(match => {
        if (knownOnly.has(match[1])) return value.trim() === match[0];
        const before = value.slice(0, match.index).trim();
        return !before || /^(?:Sent|Delivered|Read)(?: \()?$/u.test(before);
      });
      if (!matches.length) continue;
      const fragment = document.createDocumentFragment();
      let pos = 0;
      for (const match of matches) {
        let name = legacy[match[1]];
        if (name === 'clipboard' && /copy/i.test(element.title)) name = 'copy';
        if (element.id === 'btnReportWhatsAppText' && name === 'whatsapp') {
          // The report button already has a leading WhatsApp icon.
          fragment.append(value.slice(pos, match.index));
        } else {
          fragment.append(value.slice(pos, match.index), render(name));
        }
        pos = match.index + match[0].length;
      }
      fragment.append(value.slice(pos));
      text.replaceWith(fragment);
    }
    if (element.tagName === 'BUTTON' && !element.textContent.trim() && element.querySelector('.ui-icon')) {
      if (element.classList.contains('btn-icon')) element.setAttribute('aria-label', 'Close dialog');
      else if (!element.hasAttribute('aria-label') && element.title) element.setAttribute('aria-label', element.title);
    }
  }

  function applyIcon(placeholder) {
    const name = placeholder.dataset.icon;
    if (placeholder.firstElementChild?.dataset.glyph === name) return;
    const icon = render(name);
    if (!icon) return;
    icon.dataset.glyph = name;
    placeholder.replaceChildren(icon);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const selector = `[data-icon],${presentation}`;
    const apply = el => el.hasAttribute('data-icon') ? applyIcon(el) : upgrade(el);
    document.querySelectorAll(selector).forEach(apply);
    const observer = new MutationObserver(records => {
      const candidates = new Set();
      for (const record of records) {
        const target = record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
        if (target?.matches(selector)) candidates.add(target);
        for (const node of record.addedNodes) {
          // Never reprocess the generated icon trees.
          if (node.nodeType !== Node.ELEMENT_NODE || node.namespaceURI === ns) continue;
          if (node.matches(selector)) candidates.add(node);
          node.querySelectorAll(selector).forEach(el => candidates.add(el));
        }
      }
      for (const el of candidates) if (el.isConnected) apply(el);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-icon'] });
  });

  // Runtime helpers for view code that rebuilds markup or swaps a single icon.
  window.UI = Object.freeze({
    setIcon(element, name) {
      if (!element) return;
      const icon = render(name);
      if (!icon) return;
      element.replaceChildren(icon);
    },
    html(name) {
      if (!Object.hasOwn(glyphs, name)) return '';
      const [outline, tone] = glyphs[name];
      const fill = tone ? '<path class="ui-icon-tone" d="' + tone + '"/>' : '';
      return '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">'
        + fill + '<path d="' + outline + '"/></svg>';
    },
  });
})();

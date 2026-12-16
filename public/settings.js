'use strict';
// Settings tab: reads and saves /api/settings. Saving restarts the node.
(function () {
  const $ = (id) => document.getElementById(id);
  const form = $('settings-form');
  if (!form) return;
  const inputs = [...form.querySelectorAll('[data-key]')];
  const msg = $('settings-msg');
  const save = $('settings-save');
  let info = null;
  let restarting = false;

  function show(values) {
    for (const el of inputs) {
      const v = values[el.dataset.key];
      if (el.type === 'checkbox') el.checked = v === 1;
      else el.value = String(v);
    }
    changed();
  }

  function read() {
    return Object.fromEntries(inputs.map((el) => [el.dataset.key, el.type === 'checkbox' ? Number(el.checked) : Number(el.value)]));
  }

  function changed() {
    if (!info || restarting) return;
    const now = read();
    const dirty = Object.keys(now).some((k) => now[k] !== info.values[k]);
    save.disabled = !dirty;
  }

  // The same limits the server checks, with the field named
  function check(values) {
    for (const el of inputs) {
      const lim = info.limits[el.dataset.key];
      const v = values[el.dataset.key];
      if (!lim.bool && (!Number.isInteger(v) || v < lim.min || v > lim.max)) {
        const label = form.querySelector(`label[for="${el.id}"]`).firstChild.textContent.trim();
        el.focus();
        return `${label} must be a whole number from ${lim.min.toLocaleString('en-US')} to ${lim.max.toLocaleString('en-US')}.`;
      }
    }
    return null;
  }

  async function load() {
    try {
      info = await getJson('api/settings');
    } catch {
      msg.textContent = 'The settings cannot be read right now.';
      return;
    }
    $('settings-off').hidden = info.enabled;
    form.hidden = !info.enabled;
    if (!info.enabled) return;
    for (const el of inputs) {
      const lim = info.limits[el.dataset.key];
      if (!lim.bool) { el.min = lim.min; el.max = lim.max; }
    }
    const gb = info.memoryMib / 1024;
    $('dbcache-note').textContent = `This device has ${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB of memory. More cache makes the first sync faster; 1,000 is plenty once the node has caught up.`;
    show(info.values);
  }

  // Waits for the node to stop answering and then to answer again
  async function waitForRestart() {
    let down = false;
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      let s;
      try { s = await getJson('api/status'); } catch { continue; }
      if (s.state !== 'running') down = true;
      else if (down || i > 15) return true;
    }
    return false;
  }

  form.addEventListener('input', () => { if (!restarting) msg.textContent = ''; changed(); });
  form.addEventListener('change', changed);
  $('settings-defaults').addEventListener('click', () => {
    msg.textContent = '';
    show(Object.fromEntries(Object.entries(info.limits).map(([k, l]) => [k, l.def])));
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = read();
    const problem = check(values);
    if (problem) { msg.textContent = problem; msg.className = 'small bad'; return; }
    save.disabled = true;
    restarting = true;
    msg.className = 'small';
    msg.textContent = 'Saving…';
    let r;
    try {
      const res = await fetch('api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
      r = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    } catch {
      r = { error: 'The dashboard cannot reach its server.' };
    }
    if (r.error) {
      restarting = false;
      msg.className = 'small bad';
      msg.textContent = r.error;
      changed();
      return;
    }
    info.values = values;
    msg.textContent = 'Saved. The node is restarting with the new settings…';
    const back = await waitForRestart();
    restarting = false;
    msg.className = back ? 'small ok' : 'small bad';
    msg.textContent = back ? 'The node is running again with the new settings.' : 'The node has not come back yet. Its logs in the Umbrel app menu say why.';
    changed();
  });

  document.querySelector('.tabs [data-tab="settings"]').addEventListener('click', () => { if (!restarting) load(); });
})();

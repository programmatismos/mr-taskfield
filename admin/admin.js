const blankFilters = () => ({ q: '', status: 'all' });
const state = {
  signedIn: null, data: null, tab: 'orders', editing: null, error: '', message: '',
  filters: { orders: blankFilters(), licences: blankFilters(), accounts: blankFilters(), actions: blankFilters() },
};

const app = document.getElementById('app');
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`./api/${path}`, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const fmtDate = (iso) => (iso ? new Date(iso).toISOString().slice(0, 10) : 'Never');
const money = (cents, currency) => `${(Number(cents) / 100).toFixed(2)} ${currency}`;
const badge = (text) => `<span class="badge ${esc(text)}">${esc(text)}</span>`;
const keyCell = (licence) => (licence
  ? `<code class="key">${esc(licence.key)}</code><button type="button" class="small" data-copy="${esc(licence.key)}">Copy key</button>`
  : '<span class="muted">—</span>');

const haystack = (parts) => parts.filter((v) => v !== null && v !== undefined && v !== '').join(' ').toLowerCase();
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function filterBar({ tab, noun, placeholder, options, total, shown }) {
  const f = state.filters[tab];
  const status = options.some(([value]) => value === f.status) ? f.status : 'all';
  const opts = options.map(([value, label, count]) => `<option value="${esc(value)}"${status === value ? ' selected' : ''}>${esc(label)} (${count})</option>`).join('');
  const active = f.q.trim() !== '' || status !== 'all';
  return `<div class="filters">
      <input type="search" data-filter="q" value="${esc(f.q)}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" autocomplete="off">
      <select data-filter="status" aria-label="Filter by status">${opts}</select>
      <span class="muted small">Showing ${shown} of ${total} ${esc(noun)}</span>
      ${active ? '<button type="button" class="small" data-action="clear-filters">Clear filters</button>' : ''}
    </div>`;
}

async function refresh() {
  try {
    const session = await api('session');
    state.signedIn = session.signedIn;
    state.data = session.signedIn ? await api('overview') : null;
  } catch (err) {
    state.error = err.message;
    state.signedIn = false;
  }
  render();
}

async function run(fn, okMessage) {
  try {
    state.error = '';
    const out = await fn();
    state.message = typeof okMessage === 'function' ? okMessage(out) : (okMessage || '');
    await refresh();
  } catch (err) {
    state.message = '';
    state.error = err.message;
    render();
  }
}

function loginView() {
  return `<div class="login-wrap">
    <form class="card login" data-form="login">
      <h1>Mr. TaskField admin</h1>
      <p class="muted">This page is private. Enter the admin password.</p>
      ${state.error ? `<p class="error">${esc(state.error)}</p>` : ''}
      <label>Password
        <input type="password" name="password" required autofocus autocomplete="current-password">
      </label>
      <p></p>
      <button class="primary" type="submit">Sign in</button>
    </form>
  </div>`;
}

function attentionView(data) {
  const unpaid = data.attention?.unpaid ?? [];
  const failed = data.attention?.emailFailed ?? [];
  const holds = data.attention?.replacementPending ?? [];
  const expiring = data.attention?.expiring ?? [];
  const recent = data.attention?.unpaidRecent ?? 0;
  if (!unpaid.length && !failed.length && !holds.length && !expiring.length) return '';
  const unpaidList = unpaid.length
    ? `<h3>Payment link not paid yet (${unpaid.length})</h3>
      <ul class="attention-list">${unpaid.map((o) => `<li>
        <span><strong>${esc(o.customerEmail)}</strong> · ${esc(money(o.amountCents, o.currency))} · ${esc(o.checkoutAt ? `link made ${fmtDateTime(o.checkoutAt)}` : `order added ${fmtDateTime(o.createdAt)}`)}</span>
        <button type="button" class="small" data-action="check-order" data-id="${esc(o.id)}">Check Polar now</button>
      </li>`).join('')}</ul>`
    : '';
  const failedList = failed.length
    ? `<h3>Paid orders with an email failure (${failed.length})</h3>
      <ul class="attention-list">${failed.map((o) => `<li>
        <span><strong>${esc(o.customerEmail)}</strong> · ${esc(money(o.amountCents, o.currency))} · <span class="attn-error muted small" title="${esc(o.emailError)}">${esc(o.emailError)}</span></span>
        <button type="button" class="small" data-action="email-order" data-id="${esc(o.id)}">${o.emailSentAt ? 'Resend key' : 'Email key'}</button>
      </li>`).join('')}</ul>`
    : '';
  const holdList = holds.length
    ? `<h3>Replacement key not activated (${holds.length})</h3>
      <ul class="attention-list">${holds.map((o) => `<li>
        <span><strong>${esc(o.customerEmail)}</strong> · old key holds ${esc(o.reissueHold.seats)} seat${o.reissueHold.seats === 1 ? '' : 's'}${o.reissueHold.devices ? ` · ${esc(o.reissueHold.devices)} device${o.reissueHold.devices === 1 ? '' : 's'} signed in` : ''} · new key ${esc(o.seats)} seat${o.seats === 1 ? '' : 's'}</span>
        <button type="button" class="small" data-action="end-hold" data-id="${esc(o.id)}">End hold</button>
      </li>`).join('')}</ul>`
    : '';
  const expiringList = expiring.length
    ? `<h3>Licences expiring soon (${expiring.length})</h3>
      <ul class="attention-list">${expiring.map((l) => `<li>
        <span><strong>${esc(l.customerEmail)}</strong> · ${esc(l.seats)} seat${l.seats === 1 ? '' : 's'} · <span class="nowrap">expires ${esc(fmtDate(l.expiresAt))}</span></span>
      </li>`).join('')}</ul>`
    : '';
  const recentNote = recent
    ? `<p class="muted small attention-recent">${recent === 1 ? '1 new payment link was' : `${recent} new payment links were`} made in the last 10 minutes. ${recent === 1 ? 'It shows' : 'They show'} here after 10 minutes if still unpaid.</p>`
    : '';
  return `<div class="card attention">
      <h2>Needs attention</h2>
      ${holdList}
      ${expiringList}
      ${unpaidList}
      ${failedList}
      ${recentNote}
    </div>`;
}

function editRow(o) {
  const paid = o.status === 'paid';
  // On a paid order the amount and currency stay fixed. Seats and expiry can change:
  // the old key is revoked and a new key is issued with the new values.
  const dis = paid ? ' disabled' : '';
  const expires = o.expiresAt ? String(o.expiresAt).slice(0, 10) : '';
  const amount = (Number(o.amountCents) / 100).toFixed(2);
  return `<tr class="edit-row"><td colspan="8">
    <form class="grid-form edit-form" data-form="edit-order" data-id="${esc(o.id)}">
      <h2>Edit order</h2>
      ${paid ? '<p class="wide muted small">On a paid order, changing the seats or expiry revokes the old licence key and issues a new one. The email state clears, so you can then send the new key to the customer. The amount and currency stay fixed; refund this order and make a new one to change them.</p>' : ''}
      <label>Customer email <input name="customerEmail" type="email" required value="${esc(o.customerEmail)}"></label>
      <label>Customer name (optional) <input name="customerName" maxlength="120" value="${esc(o.customerName ?? '')}"></label>
      <label>Seats <input name="seats" type="number" min="1" max="100" required value="${esc(o.seats)}"></label>
      <label>Amount <input name="amount" type="number" min="0" step="0.01" required value="${esc(amount)}"${dis}></label>
      <label>Currency <input name="currency" maxlength="3" required value="${esc(o.currency)}"${dis}></label>
      <label>Licence expires (optional) <input name="expiresAt" type="date" value="${esc(expires)}"></label>
      <label class="wide">Notes (optional) <input name="notes" maxlength="1000" value="${esc(o.notes ?? '')}"></label>
      <div class="wide actions">
        <button class="primary" type="submit">Save changes</button>
        <button type="button" data-action="edit-cancel">Cancel</button>
      </div>
    </form>
  </td></tr>`;
}

function ordersView(data) {
  const polarOn = Boolean(data.payments?.polar?.checkout);
  const emailOn = Boolean(data.payments?.email);
  const f = state.filters.orders;
  const q = f.q.trim().toLowerCase();
  const orderMatches = (o) => (f.status === 'all'
    || (f.status === 'reissue_hold' ? !!o.reissueHold : o.status === f.status))
    && (!q || haystack([o.customerEmail, o.customerName, o.notes, o.currency, o.status,
      money(o.amountCents, o.currency), o.providerOrderId, o.checkoutId, o.licence?.key,
      o.reissueHold ? 'replacement pending hold' : '']).includes(q));
  const shownOrders = data.orders.filter(orderMatches);
  const orderStatuses = ['pending', 'paid', 'refunded', 'cancelled'];
  const orderOptions = [
    ['all', 'All statuses', data.orders.length],
    ...orderStatuses.map((s) => [s, cap(s), data.orders.filter((o) => o.status === s).length]),
    ['reissue_hold', 'Replacement pending', data.orders.filter((o) => o.reissueHold).length],
  ];
  const rows = shownOrders.map((o) => {
    let actions = '<span class="muted">—</span>';
    if (o.status === 'pending') {
      actions = `<button type="button" class="primary small" data-action="pay-order" data-id="${esc(o.id)}">Mark paid &amp; issue key</button>`
        + `<button type="button" class="small" data-action="cancel-order" data-id="${esc(o.id)}">Cancel</button>`;
      if (polarOn && o.amountCents > 0) {
        actions += `<button type="button" class="small" data-action="checkout-order" data-id="${esc(o.id)}">${o.checkoutUrl ? 'New payment link' : 'Polar payment link'}</button>`;
      }
      if (o.checkoutUrl) actions += `<button type="button" class="small" data-copy="${esc(o.checkoutUrl)}">Copy payment link</button>`;
      if (polarOn && o.checkoutUrl) actions += `<button type="button" class="small" data-action="check-order" data-id="${esc(o.id)}">Check Polar now</button>`;
      actions += `<button type="button" class="small" data-action="edit-order" data-id="${esc(o.id)}">Edit</button>`;
    } else if (o.status === 'paid') {
      actions = o.provider === 'polar'
        ? '<span class="muted small">Refund in Polar; the key revokes by itself</span>'
        : `<button type="button" class="danger small" data-action="refund-order" data-id="${esc(o.id)}">Refund &amp; revoke</button>`;
      if (emailOn && o.licence && o.licence.status === 'active') {
        actions += `<button type="button" class="small" data-action="email-order" data-id="${esc(o.id)}">${o.emailSentAt ? 'Resend key' : 'Email key'}</button>`;
      }
      if (o.reissueHold) {
        actions += `<button type="button" class="small" data-action="end-hold" data-id="${esc(o.id)}">End hold</button>`;
      }
      actions += `<button type="button" class="small" data-action="edit-order" data-id="${esc(o.id)}">Edit</button>`;
    }
    let emailNote = '';
    if (o.emailSentAt) emailNote += '<br><span class="muted small status-note">Key emailed</span>';
    if (emailOn && o.status === 'paid' && o.emailError) {
      const label = o.emailSentAt ? 'Resend failed' : 'Email failed';
      emailNote += `<br><span class="muted small status-note" title="${esc(o.emailError)}">${label}</span>`;
    }
    const row = `<tr>
      <td>${esc(fmtDateTime(o.createdAt))}</td>
      <td>${esc(o.customerEmail)}${o.customerName ? `<br><span class="muted small">${esc(o.customerName)}</span>` : ''}${o.notes ? `<br><span class="muted small">${esc(o.notes)}</span>` : ''}</td>
      <td class="num">${esc(o.seats)}</td>
      <td class="num">${esc(money(o.amountCents, o.currency))}</td>
      <td>${esc(fmtDate(o.expiresAt))}</td>
      <td>${badge(o.status)}${o.reissueHold ? `<br><span class="badge pending">Replacement pending</span><br><span class="muted small status-note">Old key holds ${esc(o.reissueHold.seats)} seat${o.reissueHold.seats === 1 ? '' : 's'}</span>` : ''}${o.provider === 'polar' && o.status !== 'pending' ? '<br><span class="muted small status-note">via Polar</span>' : ''}${emailNote}</td>
      <td class="key-cell">${keyCell(o.licence)}</td>
      <td class="actions-cell"><div class="cell-actions">${actions}</div></td>
    </tr>`;
    return state.editing === o.id && (o.status === 'pending' || o.status === 'paid') ? row + editRow(o) : row;
  }).join('');

  return `${attentionView(data)}<form class="card grid-form" data-form="new-order">
      <h2>New order</h2>
      ${polarOn ? `<p class="wide muted small">Add the order, then use "Polar payment link" to create a checkout link for the customer. Payment marks the order paid${emailOn ? ', issues the key and emails it to the customer.' : ' and issues the key by itself.'}</p>` : ''}
      <label>Customer email <input name="customerEmail" type="email" required></label>
      <label>Seats <input name="seats" type="number" min="1" max="100" value="1" required></label>
      <label>Amount <input name="amount" type="number" min="0" step="0.01" value="0" required></label>
      <label>Currency <input name="currency" value="USD" maxlength="3" required></label>
      <label>Licence expires (optional) <input name="expiresAt" type="date"></label>
      <label>Customer name (optional) <input name="customerName" maxlength="120"></label>
      <label class="wide">Notes (optional) <input name="notes" maxlength="1000"></label>
      <div class="wide actions"><button class="primary" type="submit">Add order</button></div>
    </form>
    ${filterBar({ tab: 'orders', noun: 'orders', placeholder: 'Search orders', options: orderOptions, total: data.orders.length, shown: shownOrders.length })}
    <div class="table-wrap">
      ${rows ? `<table>
        <thead><tr><th>Created</th><th>Customer</th><th>Seats</th><th>Amount</th><th>Expires</th><th>Status</th><th>Licence key</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<p class="empty">${data.orders.length ? 'No orders match the search and status filter.' : 'No orders yet.'}</p>`}
    </div>`;
}

function licencesView(data) {
  const f = state.filters.licences;
  const q = f.q.trim().toLowerCase();
  const licenceMatches = (l) => (f.status === 'all' || l.status === f.status)
    && (!q || haystack([l.customerEmail, l.status, l.key, l.activatedBy, l.plan, l.seats, fmtDate(l.expiresAt)]).includes(q));
  const shownLicences = data.licences.filter(licenceMatches);
  const known = ['active', 'revoked', 'expired'];
  const extras = [...new Set(data.licences.map((l) => l.status))].filter((s) => !known.includes(s));
  const licenceOptions = [
    ['all', 'All statuses', data.licences.length],
    ...[...known, ...extras].map((s) => [s, cap(s), data.licences.filter((l) => l.status === s).length]),
  ];
  const heldLicenceIds = new Set(data.orders.filter((o) => o.reissueHold && o.licenceId).map((o) => o.licenceId));
  const expiringIds = new Set((data.attention?.expiring ?? []).map((l) => l.id));
  const rows = shownLicences.map((l) => {
    const actions = l.status === 'active'
      ? `<button type="button" class="danger small" data-action="revoke-licence" data-id="${esc(l.id)}">Revoke key</button>`
      : '<span class="muted">—</span>';
    return `<tr>
      <td>${esc(fmtDateTime(l.createdAt))}</td>
      <td>${esc(l.customerEmail)}</td>
      <td class="num">${esc(l.seats)}</td>
      <td>${esc(fmtDate(l.expiresAt))}</td>
      <td>${badge(l.status)}${expiringIds.has(l.id) ? '<br><span class="badge pending">Expires soon</span>' : ''}${heldLicenceIds.has(l.id) ? '<br><span class="muted small status-note">Old key holds seats</span>' : ''}</td>
      <td class="key-cell">${keyCell(l)}</td>
      <td>${l.activatedBy ? esc(l.activatedBy) : '<span class="muted">Not activated</span>'}</td>
      <td class="actions-cell">${actions}</td>
    </tr>`;
  }).join('');

  return `<form class="card grid-form" data-form="new-licence">
      <h2>Issue a licence</h2>
      <label>Customer email <input name="customerEmail" type="email" required></label>
      <label>Seats <input name="seats" type="number" min="1" max="100" value="1" required></label>
      <label>Expires (optional) <input name="expiresAt" type="date"></label>
      <div class="actions"><button class="primary" type="submit">Issue licence</button></div>
    </form>
    ${filterBar({ tab: 'licences', noun: 'licences', placeholder: 'Search licences', options: licenceOptions, total: data.licences.length, shown: shownLicences.length })}
    <div class="table-wrap">
      ${rows ? `<table>
        <thead><tr><th>Created</th><th>Customer</th><th>Seats</th><th>Expires</th><th>Status</th><th>Licence key</th><th>Activated by</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<p class="empty">${data.licences.length ? 'No licences match the search and status filter.' : 'No licences issued from this portal yet.'}</p>`}
    </div>`;
}

function accountsView(data) {
  const f = state.filters.accounts;
  const q = f.q.trim().toLowerCase();
  const accountMatches = (a) => (f.status === 'all' || a.plan === f.status)
    && (!q || haystack([a.email, a.name, a.plan, a.licence?.hint]).includes(q));
  const shownAccounts = data.accounts.filter(accountMatches);
  const accountOptions = [
    ['all', 'All plans', data.accounts.length],
    ['pro', 'Pro', data.accounts.filter((a) => a.plan === 'pro').length],
    ['free', 'Free', data.accounts.filter((a) => a.plan === 'free').length],
  ];
  const rows = shownAccounts.map((a) => {
    const l = a.licence;
    const action = l
      ? `<button type="button" class="danger small" data-action="deactivate-account" data-id="${esc(l.activationId)}">Deactivate</button>`
      : '<span class="muted">—</span>';
    return `<tr>
      <td>${esc(a.email)}${a.name ? `<br><span class="muted small">${esc(a.name)}</span>` : ''}</td>
      <td>${esc(fmtDateTime(a.createdAt))}</td>
      <td>${badge(a.plan)}</td>
      <td class="num">${esc(a.liveDevices)}</td>
      <td>${l ? esc(l.hint) : '<span class="muted">—</span>'}</td>
      <td>${l ? esc(l.seats) : '<span class="muted">—</span>'}</td>
      <td>${l ? esc(fmtDate(l.expiresAt)) : '<span class="muted">—</span>'}</td>
      <td class="actions-cell">${action}</td>
    </tr>`;
  }).join('');

  return `${filterBar({ tab: 'accounts', noun: 'accounts', placeholder: 'Search accounts', options: accountOptions, total: data.accounts.length, shown: shownAccounts.length })}
    <div class="table-wrap">
      ${rows ? `<table>
        <thead><tr><th>Account</th><th>Joined</th><th>Plan</th><th>Devices</th><th>Key hint</th><th>Seats</th><th>Licence expires</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<p class="empty">${data.accounts.length ? 'No accounts match the search and status filter.' : 'No accounts yet.'}</p>`}
    </div>`;
}

const ACTION_LABELS = {
  paid_order_edit: 'Paid order edit',
  reissue: 'Reissue',
  refund: 'Refund',
  revoke: 'Revoke key',
  end_hold: 'End hold',
  deactivate: 'Deactivate',
};
const actionLabel = (action) => ACTION_LABELS[action] || cap(String(action || '').replace(/_/g, ' '));

function actionsView(data) {
  const actions = data.actions ?? [];
  const f = state.filters.actions;
  const q = f.q.trim().toLowerCase();
  const matches = (a) => (f.status === 'all' || a.action === f.status)
    && (!q || haystack([actionLabel(a.action), a.action, a.orderId, a.licenceId, a.customerEmail, a.reason]).includes(q));
  const shown = actions.filter(matches);
  const known = Object.keys(ACTION_LABELS).filter((a) => actions.some((x) => x.action === a));
  const extras = [...new Set(actions.map((a) => a.action))].filter((a) => !known.includes(a));
  const options = [
    ['all', 'All actions', actions.length],
    ...[...known, ...extras].map((a) => [a, actionLabel(a), actions.filter((x) => x.action === a).length]),
  ];
  const rows = shown.map((a) => `<tr>
      <td>${esc(fmtDateTime(a.createdAt))}</td>
      <td><span class="badge">${esc(actionLabel(a.action))}</span></td>
      <td>${a.orderId ? `<code>${esc(a.orderId)}</code>` : '<span class="muted">—</span>'}</td>
      <td>${a.licenceId ? `<code>${esc(a.licenceId)}</code>` : '<span class="muted">—</span>'}</td>
      <td>${a.customerEmail ? esc(a.customerEmail) : '<span class="muted">—</span>'}</td>
      <td>${esc(a.reason)}</td>
    </tr>`).join('');

  return `${filterBar({ tab: 'actions', noun: 'actions', placeholder: 'Search action log', options, total: actions.length, shown: shown.length })}
    <div class="table-wrap">
      ${rows ? `<table>
        <thead><tr><th>Time</th><th>Action</th><th>Order</th><th>Licence</th><th>Customer</th><th>Reason</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<p class="empty">${actions.length ? 'No actions match the search and action filter.' : 'No admin actions recorded yet.'}</p>`}
    </div>`;
}

function dashboardView() {
  const data = state.data ?? { orders: [], licences: [], accounts: [], actions: [] };
  const counts = { orders: data.orders.length, licences: data.licences.length, accounts: data.accounts.length, actions: (data.actions ?? []).length };
  const usage = data.usage ?? { signups: data.accounts.length, paidOrders: 0, failedEmails: 0 };
  const plural = (n, one, many) => `${esc(n)} ${n === 1 ? one : many}`;
  const usageLine = `<div class="usage-line" data-usage>
      <span>${plural(usage.signups, 'sign-up', 'sign-ups')}</span>
      <span>${plural(usage.paidOrders, 'paid order', 'paid orders')}</span>
      <span class="${usage.failedEmails ? 'bad' : ''}">${plural(usage.failedEmails, 'failed email', 'failed emails')}</span>
    </div>`;
  let body = '';
  if (state.tab === 'orders') body = ordersView(data);
  else if (state.tab === 'licences') body = licencesView(data);
  else if (state.tab === 'accounts') body = accountsView(data);
  else body = actionsView(data);

  return `<div class="topbar">
      <h1>Mr. TaskField admin</h1>
      <button type="button" data-action="logout">Sign out</button>
    </div>
    <div class="tabs">
      <button type="button" data-tab="orders" class="${state.tab === 'orders' ? 'active' : ''}">Orders (${counts.orders})</button>
      <button type="button" data-tab="licences" class="${state.tab === 'licences' ? 'active' : ''}">Licences (${counts.licences})</button>
      <button type="button" data-tab="accounts" class="${state.tab === 'accounts' ? 'active' : ''}">Accounts (${counts.accounts})</button>
      <button type="button" data-tab="actions" class="${state.tab === 'actions' ? 'active' : ''}">Action log (${counts.actions})</button>
    </div>
    ${usageLine}
    ${state.message ? `<p class="notice">${esc(state.message)}</p>` : ''}
    ${state.error ? `<p class="error">${esc(state.error)}</p>` : ''}
    ${body}`;
}

function render() {
  if (state.signedIn === null) {
    app.innerHTML = '<p class="center muted">Loading…</p>';
    return;
  }
  app.innerHTML = state.signedIn ? dashboardView() : loginView();
}

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form).entries());
  const kind = form.dataset.form;
  if (kind === 'login') {
    run(async () => { await api('login', { method: 'POST', body: { password: data.password } }); }, 'Signed in.');
  } else if (kind === 'new-order') {
    run(async () => { await api('orders', { method: 'POST', body: data }); }, 'Order added.');
  } else if (kind === 'edit-order') {
    const orderId = form.dataset.id;
    run(async () => {
      const res = await api(`orders/${encodeURIComponent(orderId)}`, { method: 'PATCH', body: data });
      state.editing = null;
      return res;
    }, (res) => {
      if (res?.keyReissued) {
        return state.data?.payments?.email
          ? 'Order updated. A new key was issued and the old key is revoked. Use Email key or Resend key to send the new key to the customer.'
          : 'Order updated. A new key was issued and the old key is revoked.';
      }
      return res?.emailCleared ? 'Order updated. Use Email key or Resend key to send the key to the new address.' : 'Order updated.';
    });
  } else if (kind === 'new-licence') {
    run(async () => { await api('licences', { method: 'POST', body: data }); }, 'Licence issued.');
  }
});

// Search and status filters. Re-rendering replaces the inputs, so put focus and
// the caret back in the same field to keep typing smooth.
function onFilterChange(event) {
  const el = event.target.closest('[data-filter]');
  if (!el || !state.signedIn) return;
  const filters = state.filters[state.tab];
  if (!filters) return;
  const key = el.dataset.filter;
  if (filters[key] === el.value) return;
  filters[key] = el.value;
  const caret = el.selectionStart;
  render();
  const again = document.querySelector(`[data-filter="${key}"]`);
  if (!again) return;
  again.focus();
  if (typeof caret === 'number' && again.setSelectionRange) {
    try { again.setSelectionRange(caret, caret); } catch { /* a select has no caret */ }
  }
}
document.addEventListener('input', onFilterChange);
document.addEventListener('change', onFilterChange);

document.addEventListener('click', (event) => {
  const tab = event.target.closest('[data-tab]');
  if (tab) {
    state.tab = tab.dataset.tab;
    state.editing = null;
    state.error = '';
    state.message = '';
    render();
    return;
  }

  const copy = event.target.closest('[data-copy]');
  if (copy) {
    navigator.clipboard.writeText(copy.dataset.copy).then(
      () => { state.error = ''; state.message = 'Copied.'; render(); },
      () => { state.message = ''; state.error = 'Could not copy. Select the key text and copy it by hand.'; render(); },
    );
    return;
  }

  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  const id = button.dataset.id;
  const enc = encodeURIComponent(id ?? '');

  if (action === 'logout') {
    run(async () => { await api('logout', { method: 'POST', body: {} }); }, 'Signed out.');
  } else if (action === 'pay-order') {
    run(async () => { await api(`orders/${enc}/pay`, { method: 'POST', body: {} }); }, 'Order marked paid. Licence key issued.');
  } else if (action === 'checkout-order') {
    run(async () => { await api(`orders/${enc}/checkout`, { method: 'POST', body: {} }); }, 'Payment link created. Copy it and send it to the customer.');
  } else if (action === 'email-order') {
    run(async () => api(`orders/${enc}/email`, { method: 'POST', body: {} }), (res) => (res?.sent ? 'Licence key emailed to the customer.' : 'No email was sent.'));
  } else if (action === 'clear-filters') {
    state.filters[state.tab] = blankFilters();
    render();
    const search = document.querySelector('.filters input[data-filter="q"]');
    if (search) search.focus();
  } else if (action === 'edit-order') {
    state.editing = id;
    state.error = '';
    state.message = '';
    render();
  } else if (action === 'edit-cancel') {
    state.editing = null;
    state.error = '';
    state.message = '';
    render();
  } else if (action === 'check-order') {
    run(async () => api(`orders/${enc}/check`, { method: 'POST', body: {} }), (res) => {
      if (res?.state === 'paid') return res.issued ? 'Polar shows this order paid. The key was issued.' : 'Polar shows this order paid.';
      if (res?.state === 'refunded') return 'Polar shows this order paid and then refunded. The order is refunded and its key is revoked.';
      if (res?.state === 'other') return 'Polar shows an order for another product. No licence was issued.';
      if (res?.state === 'changed') return 'This order changed while checking. Check the list again.';
      return 'Polar shows no payment for this link yet.';
    });
  } else if (action === 'cancel-order') {
    if (!confirm('Cancel this pending order?')) return;
    run(async () => { await api(`orders/${enc}/cancel`, { method: 'POST', body: {} }); }, 'Order cancelled.');
  } else if (action === 'refund-order') {
    if (!confirm('Refund this order and revoke its licence key? The customer loses the licence at once.')) return;
    run(async () => { await api(`orders/${enc}/refund`, { method: 'POST', body: {} }); }, 'Order refunded. Licence key revoked.');
  } else if (action === 'end-hold') {
    if (!confirm("End the old key's hold? The account drops to Free at once and extra devices are signed out. The replacement key stays valid and the order stays paid.")) return;
    run(async () => { await api(`orders/${enc}/end-hold`, { method: 'POST', body: {} }); }, 'Hold ended. The account dropped to Free; the replacement key can still be activated.');
  } else if (action === 'revoke-licence') {
    if (!confirm('Revoke this licence key? The customer cannot activate it again.')) return;
    run(async () => { await api(`licences/${enc}/revoke`, { method: 'POST', body: {} }); }, 'Licence key revoked.');
  } else if (action === 'deactivate-account') {
    if (!confirm('Deactivate this account\'s licence? The account drops to the free plan at once.')) return;
    run(async () => { await api(`accounts/${enc}/deactivate`, { method: 'POST', body: {} }); }, 'Licence deactivated.');
  }
});

refresh();

const statusEl = document.getElementById('buy-status');
const priceEl = document.getElementById('buy-price');
const termsEl = document.getElementById('buy-terms');
const form = document.getElementById('buy-form');
const submit = document.getElementById('buy-submit');

function showStatus(message, tone = 'warn') {
  statusEl.textContent = message;
  statusEl.className = `banner ${tone}`;
  statusEl.hidden = false;
}

function termLabel(days) {
  if (days % 365 === 0) {
    const years = days / 365;
    return `${years} year${years === 1 ? '' : 's'}`;
  }
  return `${days} day${days === 1 ? '' : 's'}`;
}

const params = new URLSearchParams(location.search);
if (params.get('paid') === '1' || params.get('success') === '1') {
  showStatus('Payment received. Check your email for your licence key. If it does not arrive soon, contact support below.', 'ok');
}

try {
  const res = await fetch('/api/buy');
  const offer = await res.json().catch(() => ({}));
  if (!res.ok || !offer.enabled) {
    priceEl.textContent = '—';
    termsEl.textContent = 'Buying is not open right now. Please try again later.';
    if (params.get('paid') !== '1' && params.get('success') !== '1') {
      showStatus('Buying is not open right now. Please try again later.');
    }
  } else {
    const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: offer.currency }).format(offer.price);
    priceEl.textContent = money;
    termsEl.textContent = `${offer.seats} device seat${offer.seats === 1 ? '' : 's'} · valid for ${termLabel(offer.termDays)} · one-time payment`;
    form.hidden = false;
  }
} catch {
  priceEl.textContent = '—';
  termsEl.textContent = 'Could not load the offer.';
  showStatus('Could not load the offer. Check your connection, then reload the page.');
}

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = form.elements.email.value.trim();
  const name = form.elements.name.value.trim();
  if (!email) return;
  submit.disabled = true;
  const original = submit.textContent;
  submit.textContent = 'Opening secure payment…';
  try {
    const res = await fetch('/api/buy/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || typeof data.checkoutUrl !== 'string') {
      showStatus(data.error || 'Could not start the payment. Please try again.');
      submit.disabled = false;
      submit.textContent = original;
      return;
    }
    location.assign(data.checkoutUrl);
  } catch {
    showStatus('Could not reach the server. Check your connection, then try again.');
    submit.disabled = false;
    submit.textContent = original;
  }
});

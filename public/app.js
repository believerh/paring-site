(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const socket = io();

  const el = {
    formCard: $('formCard'),
    progressCard: $('progressCard'),
    successCard: $('successCard'),
    errorBanner: $('errorBanner'),
    errorText: $('errorText'),
    errorRetry: $('errorRetry'),
    phone: $('phone'),
    phoneError: $('phoneError'),
    startBtn: $('startBtn'),
    cancelBtn: $('cancelBtn'),
    restartBtn: $('restartBtn'),
    statusText: $('statusText'),
    codeBox: $('codeBox'),
    pairCode: $('pairCode'),
    countdown: $('countdown'),
    copyCodeBtn: $('copyCodeBtn'),
    sessionId: $('sessionId'),
    copySessionBtn: $('copySessionBtn'),
    downloadBtn: $('downloadBtn'),
    dmNote: $('dmNote'),
    steps: Array.from(document.querySelectorAll('#steps li')),
  };

  let busy = false; // a pairing session is in progress
  let countdownTimer = null;
  let currentSessionId = null;

  /* ---------------- Validation (mirrors the server) ---------------- */

  function normalizePhone(input) {
    const phone = String(input || '').replace(/[\s+\-().]/g, '');
    if (!phone) return { ok: false, error: 'Please enter your phone number.' };
    if (!/^\d+$/.test(phone)) return { ok: false, error: 'Use digits only, for example 233501234567.' };
    if (phone.startsWith('0')) return { ok: false, error: 'Start with your country code (not 0), for example 233501234567.' };
    if (phone.length < 8) return { ok: false, error: 'That number is too short. Include your country code.' };
    if (phone.length > 15) return { ok: false, error: 'That number is too long (maximum 15 digits).' };
    return { ok: true, phone };
  }

  /* ---------------- UI helpers ---------------- */

  const show = (node) => node.classList.remove('hidden');
  const hide = (node) => node.classList.add('hidden');

  function showPhoneError(message) {
    el.phoneError.textContent = message;
    show(el.phoneError);
    el.phone.classList.add('border-red-500');
  }

  function clearPhoneError() {
    hide(el.phoneError);
    el.phone.classList.remove('border-red-500');
  }

  function showError(message) {
    el.errorText.textContent = message;
    show(el.errorBanner);
  }

  function clearError() {
    hide(el.errorBanner);
  }

  const DOT = {
    done: 'step-dot flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-xs font-semibold text-slate-950',
    active: 'step-dot flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-sky-500 text-xs font-semibold text-slate-950 animate-pulse',
    pending: 'step-dot flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-700 text-xs font-semibold text-slate-400',
  };

  /** step = the step currently in progress (1-3). Pass 4 to mark everything complete. */
  function setStep(step) {
    el.steps.forEach((li, index) => {
      const n = index + 1;
      const dot = li.querySelector('.step-dot');
      if (n < step) {
        dot.className = DOT.done;
        dot.textContent = '✓';
      } else if (n === step) {
        dot.className = DOT.active;
        dot.textContent = String(n);
      } else {
        dot.className = DOT.pending;
        dot.textContent = String(n);
      }
    });
  }

  function stopCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  function startCountdown(ms) {
    stopCountdown();
    const end = Date.now() + ms;
    const tick = () => {
      const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      el.countdown.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      if (left === 0) stopCountdown();
    };
    tick();
    countdownTimer = setInterval(tick, 500);
  }

  function resetToForm() {
    busy = false;
    currentSessionId = null;
    stopCountdown();
    el.sessionId.value = '';
    el.pairCode.textContent = '----';
    hide(el.codeBox);
    hide(el.progressCard);
    hide(el.successCard);
    show(el.formCard);
    el.startBtn.disabled = false;
    el.startBtn.textContent = 'Get pairing code';
  }

  async function copyText(text, button, doneLabel) {
    const original = button.textContent;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for non-HTTPS contexts / older browsers
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(area);
      }
    }
    button.textContent = doneLabel;
    setTimeout(() => (button.textContent = original), 1800);
  }

  /** SESSION~<base64(creds.json)> -> creds.json text */
  function sessionIdToCredsJson(sessionId) {
    const b64 = sessionId.replace(/^SESSION~/, '');
    const binary = atob(b64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  function downloadCreds() {
    if (!currentSessionId) return;
    const json = sessionIdToCredsJson(currentSessionId);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'creds.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------------- Actions ---------------- */

  function startPairing() {
    clearError();
    clearPhoneError();

    const parsed = normalizePhone(el.phone.value);
    if (!parsed.ok) return showPhoneError(parsed.error);
    if (!socket.connected) return showError('Not connected to the server. Please wait a moment and try again.');

    busy = true;
    el.startBtn.disabled = true;
    el.startBtn.textContent = 'Starting...';

    hide(el.formCard);
    show(el.progressCard);
    hide(el.codeBox);
    el.statusText.textContent = 'Initializing session...';
    setStep(1);

    socket.emit('pair:start', { phone: parsed.phone });
  }

  function cancelPairing() {
    socket.emit('pair:cancel');
    clearError();
    resetToForm();
  }

  /* ---------------- Socket events ---------------- */

  socket.on('pair:status', ({ step, message }) => {
    el.statusText.textContent = message;
    setStep(step);
    if (step === 3) {
      hide(el.codeBox);
      stopCountdown();
    }
  });

  socket.on('pair:code', ({ code, expiresInMs }) => {
    el.pairCode.textContent = code;
    show(el.codeBox);
    startCountdown(expiresInMs || 120000);
    setStep(2);
  });

  socket.on('pair:success', ({ sessionId, dmSent }) => {
    busy = false;
    currentSessionId = sessionId;
    stopCountdown();
    setStep(4);
    el.sessionId.value = sessionId;
    el.dmNote.textContent = dmSent
      ? 'We also sent it to your WhatsApp "Message yourself" chat.'
      : 'We could not message it to your WhatsApp, so copy it from here.';
    hide(el.progressCard);
    hide(el.formCard);
    show(el.successCard);
  });

  socket.on('pair:error', ({ message, field }) => {
    const wasPhoneError = field === 'phone';
    resetToForm();
    if (wasPhoneError) showPhoneError(message);
    else showError(message);
  });

  socket.on('disconnect', () => {
    if (busy) {
      resetToForm();
      showError('Lost connection to the server. Please try again.');
    }
  });

  socket.on('connect_error', () => {
    if (busy) {
      resetToForm();
      showError('Could not reach the server. Please try again.');
    }
  });

  /* ---------------- Wire up the UI ---------------- */

  el.startBtn.addEventListener('click', startPairing);
  el.phone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') startPairing();
  });
  el.phone.addEventListener('input', clearPhoneError);
  el.cancelBtn.addEventListener('click', cancelPairing);
  el.restartBtn.addEventListener('click', () => {
    clearError();
    el.phone.value = '';
    resetToForm();
  });
  el.errorRetry.addEventListener('click', () => {
    clearError();
    el.phone.focus();
  });
  el.copyCodeBtn.addEventListener('click', () => copyText(el.pairCode.textContent, el.copyCodeBtn, 'Copied!'));
  el.copySessionBtn.addEventListener('click', () => copyText(el.sessionId.value, el.copySessionBtn, 'Copied!'));
  el.downloadBtn.addEventListener('click', downloadCreds);
})();

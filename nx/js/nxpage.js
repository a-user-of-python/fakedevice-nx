// FakeDevice NX — browser adapter. The page UI (unchanged from the fork's
// site) calls a global createMachine(onUart, onLog); here that builds an NX
// machine from the pre-compiled nxcore.wasm module. Buttons stay disabled
// until the module is ready, and the stats area shows the live backend.
(function () {
  var pill = document.getElementById('nxpill');
  var bootBtn = document.getElementById('boot'), selfBtn = document.getElementById('selftest');
  if (bootBtn) bootBtn.disabled = true;
  if (selfBtn) selfBtn.disabled = true;
  var mod = null;
  fetch('nxcore.wasm').then(function (r) { return r.arrayBuffer(); })
    .then(function (b) { return WebAssembly.compile(b); })
    .then(function (m) {
      mod = m;
      if (bootBtn) bootBtn.disabled = false;
      if (selfBtn) selfBtn.disabled = false;
      if (pill) { pill.textContent = 'NX — WebAssembly core'; pill.className = 'pill live'; }
    })
    .catch(function (e) { if (pill) pill.textContent = 'NX core failed to load: ' + e.message; });
  window.createMachine = function (onUart, onLog) {
    if (!mod) throw new Error('NX WebAssembly core is still loading — try again in a moment');
    return createNxMachineFromModule(mod, onUart, onLog);
  };
  setInterval(function () {
    var el = document.getElementById('s_core'); if (!el) return;
    var jit = document.getElementById('jitbox');
    var on = !!(jit && jit.checked);
    el.textContent = !mod ? 'Wasm · loading' : (window.fakedevice ? (on ? 'Wasm · JIT' : 'Wasm · interpreter') : 'Wasm · ready');
  }, 400);
})();

"use strict";
/*
 * FakeDevice NX equivalence oracle.
 *
 * Boots the real 14.8 kernelcache on either core (repo JS interpreter or the
 * NX WebAssembly core) with the same machine construction as build/snap.cjs,
 * runs to a fixed instruction count and prints a state fingerprint:
 * registers, PC/SP, status, exception counts, a SHA-256 over every RAM page
 * (sorted by page key) and a SHA-256 over the UART byte stream. Two cores are
 * equivalent at N instructions iff their fingerprints match exactly.
 *
 *   node nx/tools/equiv.cjs <js|nx> <icount> [uartOutFile] [jsonOutFile]
 *
 * Env: KC=<kernelcache path> (default kernelcache/kernelcache.raw),
 *      NODEV=1 skips device attach, JIT=1 enables the JS JIT (js core only),
 *      NXJIT=1 enables the NX JIT tier (nx core only).
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..', '..');
const B = require(path.join(ROOT, 'build', 'boot.js'));
const D = require(path.join(ROOT, 'build', 'devices.js'));
const KC = process.env.KC || path.join(ROOT, 'kernelcache', 'kernelcache.raw');

function jsMachine(onUart) {
  const E = require(path.join(ROOT, 'build', 'emu.js'));
  const m = E.createMachine(onUart, () => {});
  B.bootKernel(m, fs.readFileSync(KC), () => {});
  m.dev = process.env.NODEV ? {} : D.attachDevices(m, B.BUILTIN_PACK, () => {}, { overlay: process.env.OVERLAY || path.join(ROOT, 'rootfs', 'volumes.overlay') });
  if (process.env.JIT) m.setJit(true);
  return m;
}
function nxMachine(onUart) {
  const NX = require(path.join(__dirname, '..', 'js', 'nxemu.js'));
  const wasm = fs.readFileSync(path.join(__dirname, '..', 'nxcore.wasm'));
  const m = NX.createNxMachineSync(wasm, onUart, () => {});
  B.bootKernel(m, fs.readFileSync(KC), () => {});
  m.dev = process.env.NODEV ? {} : D.attachDevices(m, B.BUILTIN_PACK, () => {}, { overlay: process.env.OVERLAY || path.join(ROOT, 'rootfs', 'volumes.overlay') });
  if (process.env.NXJIT) m.setJit(true);
  return m;
}
function runTo(m, n) {
  while (m.icount < n && m.status === 'ready') m.run(Math.min(2000000, n - m.icount));
}
function fingerprint(m, uart, secs) {
  const snap = m.snapshot();
  const h = crypto.createHash('sha256');
  const pages = snap.pages.slice().sort((a, b) => a[0] - b[0]);
  for (const [k, p] of pages) { h.update(Buffer.from(new Uint32Array([k]).buffer)); h.update(p); }
  const uh = crypto.createHash('sha256').update(uart, 'binary').digest('hex');
  return {
    ic: m.icount, pc: '0x' + m.pc.toString(16), status: m.status, trap: m.trapInfo || '',
    exc: m.exceptions, async: m.asyncExceptions, daif: '0x' + m.daif.toString(16),
    regs: m.regs.map(r => '0x' + r.toString(16)), sp: '0x' + m.sp.toString(16),
    npages: pages.length, ramHash: h.digest('hex'), uartLen: uart.length, uartHash: uh,
    secs: +secs.toFixed(2), ips: Math.round(m.icount / secs),
  };
}
if (require.main === module) {
  const [core, nArg, uartFile, jsonFile] = process.argv.slice(2);
  const N = Number(nArg);
  let uart = '';
  const mk = core === 'nx' ? nxMachine : jsMachine;
  const m = mk(ch => { uart += String.fromCharCode(ch); });
  const t0 = Date.now();
  runTo(m, N);
  const dt = (Date.now() - t0) / 1000;
  const fp = fingerprint(m, uart, dt);
  console.log(JSON.stringify(fp, null, 1));
  if (uartFile) fs.writeFileSync(uartFile, uart, 'binary');
  if (jsonFile) fs.writeFileSync(jsonFile, JSON.stringify(fp, null, 1));
}
module.exports = { jsMachine, nxMachine, runTo, fingerprint };

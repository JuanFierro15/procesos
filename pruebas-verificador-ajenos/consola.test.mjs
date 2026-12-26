// AsignarConsola: que hosts de consola entran en el job segun la consola del
// asignado. Todo cuelga de un proceso propio con consola propia, para que el host
// "compartido" tambien sea de esta prueba.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LIB = new URL('../lib/procesos.mjs', import.meta.url).href;

const ESCENARIO = `
import { spawn } from 'node:child_process';
const [, , lib, modo] = process.argv;
const { iniciarJob, listarProcesos } = await import(lib);
const DUERME = ['-e', 'setInterval(() => {}, 1000)'];
const OPCIONES = {
  heredada: { stdio: 'inherit' },
  sinConsola: { stdio: 'ignore', detached: true },
  propia: { stdio: 'ignore', windowsHide: true },
  comoLanzador: { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true },
};
const hostDe = (lista, pid) => lista.find((uno) => uno.ppid === pid && uno.nombre.toLowerCase() === 'conhost.exe');
const vivo = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const job = await iniciarJob();
const hijo = spawn(process.execPath, DUERME, OPCIONES[modo]);
try {
  await new Promise((r) => setTimeout(r, 1500));
  const antes = await listarProcesos();
  const mio = hostDe(antes, process.pid);
  const suyo = hostDe(antes, hijo.pid);
  const inicio = Date.now();
  const asignado = await job.asignar(hijo.pid);
  const ms = Date.now() - inicio;
  const pids = await job.cerrar();
  await new Promise((r) => setTimeout(r, 700));
  process.stdout.write(JSON.stringify({ asignado, ms, pids, hijo: hijo.pid, hostMio: mio?.pid ?? null, hostSuyo: suyo?.pid ?? null, hostMioVivo: mio ? vivo(mio.pid) : null }) + '\\n');
} finally {
  await job.cerrar();
  hijo.kill();
}
process.exit(0);
`;

async function escenario(modo) {
  const carpeta = await fsp.mkdtemp(path.join(os.tmpdir(), 'verif-consola-'));
  try {
    const archivo = path.join(carpeta, 'escenario.mjs');
    await fsp.writeFile(archivo, ESCENARIO);
    const corrida = spawn(process.execPath, [archivo, LIB, modo], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let salida = '';
    let errores = '';
    corrida.stdout.on('data', (d) => { salida += d; });
    corrida.stderr.on('data', (d) => { errores += d; });
    const limite = setTimeout(() => corrida.kill(), 60000);
    const codigo = await new Promise((r) => corrida.on('close', r));
    clearTimeout(limite);
    return { codigo, errores, datos: salida.trim() ? JSON.parse(salida) : null };
  } finally {
    await fsp.rm(carpeta, { recursive: true, force: true });
  }
}

const SOLO = { skip: process.platform !== 'win32' && 'solo Windows', timeout: 120000 };

for (const modo of ['heredada', 'sinConsola', 'propia', 'comoLanzador']) {
  test(`consola ${modo}: solo entra el asignado y, si es suyo, su host`, SOLO, async (t) => {
    const { codigo, errores, datos } = await escenario(modo);
    t.diagnostic(JSON.stringify(datos));
    assert.equal(codigo, 0, errores);
    assert.ok(datos.hostMio, 'el escenario tiene host propio');
    assert.equal(datos.asignado, true);
    assert.deepEqual([...datos.pids].sort(), [datos.hijo, datos.hostSuyo].filter(Boolean).sort());
    assert.equal(datos.hostMioVivo, true);
  });
}

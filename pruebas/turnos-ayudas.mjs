// Lo que comparten las pruebas de los turnos.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  RAIZ,
  borrarEstado,
  crearEstado,
  entorno,
  escribirScript,
  esperar,
  esperarCierre,
  limpiarVigilados,
  vigilar,
} from './ayudas.mjs';

export const TURNOS_MJS = path.join(RAIZ, 'turnos.mjs');
export const TIEMPO = { timeout: 120000 };

// Anota cuando entra y cuando sale. Con ms 0 sale cuando existe `<nombre>.salir`.
const TRABAJO = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [, , carpeta, nombre, ms] = process.argv;
const anotar = (que) => appendFileSync(carpeta + '/bitacora.txt', que + ' ' + nombre + '\\n');
const salir = () => { anotar('sale'); process.exit(0); };
writeFileSync(carpeta + '/' + nombre + '.pid', process.pid + '\\n');
anotar('entra');
if (Number(ms) > 0) setTimeout(salir, Number(ms));
else setInterval(() => { if (existsSync(carpeta + '/' + nombre + '.salir')) salir(); }, 50);
`;

export async function conCarpetas(accion) {
  const estado = await crearEstado();
  const turnos = path.join(estado, 'turnos');
  const trabajo = await escribirScript(estado, 'trabajo.mjs', TRABAJO);
  const deTurnos = (extra = {}) => entorno(estado, { PROCESOS_TURNOS: turnos, ...extra });

  const correr = (nombre, opciones, { ms = 0, extra = {}, node = [], comando = [process.execPath, trabajo, estado, nombre, String(ms)] } = {}) => {
    const proceso = spawn(process.execPath, [...node, CON_LIMITE, ...opciones, '--etiqueta', nombre, '--', ...comando], {
      cwd: RAIZ,
      env: deTurnos(extra),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    vigilar(proceso);
    const yo = { proceso, errores: '' };
    proceso.stdout.on('data', () => {});
    proceso.stderr.on('data', (trozo) => { yo.errores += trozo; });
    const cerrado = new Promise((resolver) => proceso.on('close', resolver));
    yo.fin = async (codigo) => {
      assert.equal(await esperarCierre(cerrado, { limiteMs: 60000 }), codigo, `${nombre}: ${yo.errores}`);
    };
    yo.dice = (forma) => esperar(() => forma.test(yo.errores), { limiteMs: 30000, descripcion: `que ${nombre} diga ${forma}: ${yo.errores}` });
    return yo;
  };
  const yo = {
    estado,
    turnos,
    correr,
    deTurnos,
    bitacora: async () => (await fsp.readFile(path.join(estado, 'bitacora.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean),
    archivos: async () => (await fsp.readdir(turnos)).filter((nombre) => !nombre.endsWith('.tmp')),
    soltar: (nombre) => fsp.writeFile(path.join(estado, `${nombre}.salir`), ''),
    entro: (nombre) =>
      esperar(async () => (await yo.bitacora()).includes(`entra ${nombre}`), { limiteMs: 40000, descripcion: `que entre ${nombre}` }),
  };
  try {
    await accion(yo);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

// Cada "entra" va seguido de su "sale": nunca hubo dos adentro.
export function deAUno(bitacora, cuantos) {
  assert.equal(bitacora.length, cuantos * 2, bitacora.join(', '));
  const orden = [];
  for (let i = 0; i < bitacora.length; i += 2) {
    const nombre = bitacora[i].replace('entra ', '');
    assert.deepEqual(bitacora.slice(i, i + 2), [`entra ${nombre}`, `sale ${nombre}`], bitacora.join(', '));
    orden.push(nombre);
  }
  return orden;
}

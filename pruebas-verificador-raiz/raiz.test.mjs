// Pruebas del verificador para el bloque o4b-raiz-temprana.
// No toca nada fuera de esta carpeta (esta). Usa procesos reales y limpia al final.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  RAIZ,
  borrarEstado,
  crearEstado,
  durmiente,
  ejecutarArchivo,
  escribirScript,
  esperar,
  estaVivo,
  limpiarVigilados,
  matarSolo,
  vigilar,
  vigilarProceso,
} from '../pruebas/ayudas.mjs';
import { crearPropios } from '../lib/procesos.mjs';

// Lanza un nieto desacoplado, deja su PID en un archivo y termina en menos de 300 ms.
const LANZA_Y_MUERE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const nieto = spawn(process.execPath, [process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true });
nieto.unref();
writeFileSync(process.argv[3], String(nieto.pid));
setTimeout(() => process.exit(0), 100);
`;

const NIETO = 'setInterval(() => {}, 1000);\n';

function proceso(pid, ppid, inicioMs, nombre = 'node.exe', comando = `comando ${pid}`) {
  return { pid, ppid, nombre, comando, inicioMs };
}

async function conEstado(prueba) {
  const estado = await crearEstado();
  try {
    await prueba(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

after(async () => {
  await limpiarVigilados();
});

test('RV-C1: con PROCESOS_POLL_MS=2000, comando rapido (<300 ms) y el nieto queda cerrado y cerrados>=1', { skip: process.platform !== 'win32' && 'sin job no se puede: esta en Limites conocidos', timeout: 240000 }, async () => {
  await conEstado(async (estado) => {
    const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
    const lanza = await escribirScript(estado, 'lanza-y-muere.mjs', LANZA_Y_MUERE);
    const archivoPid = path.join(estado, 'nieto.pid');
    const log = path.join(estado, 'log.txt');
    const externo = durmiente();
    vigilar(externo.pid);
    const infoExterno = await vigilarProceso(externo.pid);
    assert.ok(infoExterno);
    try {
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        ['--log', log, '--', process.execPath, lanza, nieto, archivoPid],
        { env: { ...process.env, PROCESOS_ESTADO: estado, PROCESOS_POLL_MS: '2000', PROCESOS_EDAD_NAVEGADOR_MIN: '1000000' } },
      );
      assert.equal(resultado.codigo, 0, resultado.errores);

      let pidNieto = null;
      await esperar(
        async () => {
          let texto = '';
          try {
            texto = (await fsp.readFile(archivoPid, 'utf8')).trim();
          } catch {
            return false; // El archivo aun no existe; abajo hay asercion con el log.
          }
          pidNieto = Number(texto);
          return Number.isInteger(pidNieto) && pidNieto > 0;
        },
        { descripcion: 'que exista el archivo con el PID del nieto' },
      );
      vigilar(pidNieto);
      await esperar(async () => !(await estaVivo(pidNieto)), {
        descripcion: 'que el nieto del comando rapido deje de existir',
      });

      const contenido = await fsp.readFile(log, 'utf8');
      const lineas = contenido.trimEnd().split(/\r?\n/);
      const coincidencia = /^\[con-limite\] fin codigo=0 segundos=\d+ cerrados=(\d+)$/.exec(
        lineas[lineas.length - 1],
      );
      assert.ok(coincidencia, `log inesperado:\n${contenido}`);
      assert.ok(Number(coincidencia[1]) >= 1, `cerrados debe ser >= 1. Log:\n${contenido}`);
      assert.equal(await estaVivo(externo.pid), true);
    } finally {
      await matarSolo(externo.pid);
      if (archivoPid !== null) {
        const texto = await fsp.readFile(archivoPid, 'utf8').catch(() => null);
        const pidNieto = texto === null ? null : Number(texto.trim());
        if (Number.isInteger(pidNieto) && pidNieto > 0) await matarSolo(pidNieto);
      }
    }
  });
});

test('RV-C2: un proceso lanzado por fuera de con-limite mientras corre sigue vivo al terminar', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const script = await escribirScript(estado, 'duerme.mjs', NIETO);
    const conLimite = spawn(
      process.execPath,
      [CON_LIMITE, '--minutos', '0.08', '--', process.execPath, script],
      {
        cwd: RAIZ,
        env: { ...process.env, PROCESOS_ESTADO: estado, PROCESOS_POLL_MS: '200', PROCESOS_EDAD_NAVEGADOR_MIN: '1000000' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const externo = durmiente();
    vigilar(externo.pid);
    const infoExterno = await vigilarProceso(externo.pid);
    assert.ok(infoExterno);
    try {
      let termino = false;
      await esperar(
        async () => {
          termino = conLimite.exitCode !== null || !conLimite.pid || !(await estaVivo(conLimite.pid));
          return termino;
        },
        { descripcion: 'que con-limite termine', limiteMs: 30000 },
      );
      // Con-limite ya termino: el ajeno debe seguir vivo, ahora y unos segundos despues.
      assert.equal(await estaVivo(externo.pid), true, 'el proceso ajeno murio al terminar con-limite');
      await new Promise((r) => setTimeout(r, 2000));
      assert.equal(await estaVivo(externo.pid), true, 'el proceso ajeno murio despues de terminar con-limite');
    } finally {
      if (conLimite.exitCode === null) conLimite.kill();
      await matarSolo(externo.pid);
    }
  });
});

// PID que reconoce la regla de Windows con una sola lista.
function reconocidos(lista, comando) {
  const { propios, agregarLista } = crearPropios({ windows: true });
  agregarLista(lista, comando, 0);
  return [...propios.keys()].sort((a, b) => a - b);
}

test('RV-C2 unidad: se descartan los hijos del PID viejo aunque haya un arbol real en la misma lista', () => {
  const comando = { pid: 10, desdeMs: 10000, lanzadoMs: 10000, existeMs: 0, hastaMs: null };
  const lista = [
    // Quedaron vivos de otro proceso con ese PID, muerto antes del lanzamiento.
    proceso(20, 10, 4000, 'node.exe', 'hijo-del-viejo'),
    proceso(30, 20, 5000, 'node.exe', 'nieto-del-viejo'),
    // El arbol real del comando.
    proceso(10, 1, 10000, 'node.exe', 'comando'),
    proceso(21, 10, 10100, 'node.exe', 'hijo-real'),
    proceso(31, 21, 10200, 'node.exe', 'nieto-real'),
  ];
  assert.deepEqual(reconocidos(lista, comando), [10, 21, 31]);
});

test('RV-C2 unidad: el PID viejo queda fuera por 1 ms, sin tolerancia', () => {
  const comando = { pid: 10, desdeMs: 10000, lanzadoMs: 10000, existeMs: 0, hastaMs: null };
  assert.deepEqual(reconocidos([proceso(10, 1, 9999), proceso(20, 10, 9999)], comando), []);
  assert.deepEqual(reconocidos([proceso(10, 1, 10000), proceso(20, 10, 10001)], comando), [10, 20]);
});

test('RV-C2 unidad: se reconoce a los hijos reales aunque el comando murio antes de observarse', () => {
  const comando = { pid: 10, desdeMs: 10000, lanzadoMs: 10000, existeMs: 0, hastaMs: 10150 };
  const lista = [
    proceso(20, 10, 10100, 'node.exe', 'hijo'),
    proceso(30, 20, 10200, 'node.exe', 'nieto'),
    proceso(40, 99, 10300, 'node.exe', 'ajeno'),
  ];
  assert.deepEqual(reconocidos(lista, comando), [20, 30]);
});

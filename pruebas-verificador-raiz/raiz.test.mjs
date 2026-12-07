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
import { armarArbol } from '../lib/procesos.mjs';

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

test('RV-C1: con PROCESOS_POLL_MS=2000, comando rapido (<300 ms) y el nieto queda cerrado y cerrados>=1', { timeout: 120000 }, async () => {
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

test('RV-C2 unidad: armarArbol con raiz provisional descarta el PID viejo y sus hijos aunque haya arbol real en la misma lista', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const lista = [
    // El PID viejo nacio 7 s antes del lanzamiento, con su arbol entero.
    proceso(10, 1, 3000, 'node.exe', 'viejo'),
    proceso(20, 10, 4000, 'node.exe', 'hijo-del-viejo'),
    proceso(30, 20, 5000, 'node.exe', 'nieto-del-viejo'),
    // El provisional de con-limite y el arbol real del comando.
    proceso(10, 1, 10000, 'node.exe', 'provisional'),
    proceso(21, 10, 10100, 'node.exe', 'hijo-real'),
    proceso(31, 21, 10200, 'node.exe', 'nieto-real'),
  ];
  const descendientes = armarArbol({ raiz, procesos: lista });
  assert.deepEqual(
    descendientes.map((item) => item.pid),
    [21, 31],
    `descendientes: ${JSON.stringify(descendientes)}`,
  );
});

test('RV-C2 unidad: el limite del PID viejo queda a mas de 2 s (2001 ms) y no a 2000 ms', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  // Nacido exactamente 2001 ms antes: no es la raiz (y no desciende de nada).
  const lista2001 = [proceso(10, 1, 7999), proceso(20, 10, 8100)];
  assert.deepEqual(armarArbol({ raiz, procesos: lista2001 }), [], 'a 2001 ms debe excluir');
  // Nacido exactamente 2000 ms antes: la tolerancia de mismoInicio (Disenada para
  // absorber la dispersion al medir el arranque) lo trata como la raiz, y su hijo
  // si es un descendiente. El criterio solo excluye a quien nacio MAS de 2 s antes.
  const lista2000 = [proceso(10, 1, 8000), proceso(20, 10, 8100)];
  assert.deepEqual(
    armarArbol({ raiz, procesos: lista2000 }).map((item) => item.pid),
    [20],
    'a 2000 ms exactos es la raiz, y su hijo si es descendiente',
  );
});

test('RV-C2 unidad: la raiz provisional reconoce a los hijos reales aunque el comando murio antes de observarse', () => {
  const raiz = { pid: 10, inicioMs: 10000 };
  const lista = [
    proceso(10, 1, 10000, 'node.exe', 'comando (provisional, ya muerto)'),
    proceso(20, 10, 10100, 'node.exe', 'hijo'),
    proceso(30, 20, 10200, 'node.exe', 'nieto'),
    proceso(40, 99, 10300, 'node.exe', 'ajeno'),
  ];
  const descendientes = armarArbol({ raiz, procesos: lista });
  assert.deepEqual(
    descendientes.map((item) => item.pid),
    [20, 30],
  );
});

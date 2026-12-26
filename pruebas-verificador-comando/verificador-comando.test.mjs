// Verificacion independiente del bloque o4c-raiz-en-registro (C1, C2, C3).
// C4 se comprueba con npm test y una revision de procesos vivos despues.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  HUERFANOS,
  RAIZ,
  borrarEstado,
  crearEstado,
  dormir,
  durmiente,
  entorno,
  escribirRegistroFalso,
  escribirScript,
  estaVivo,
  ejecutarArchivo,
  esperar,
  limpiarVigilados,
  matarSolo,
  registrosDe,
  vigilar,
  vigilarProceso,
} from '../pruebas/ayudas.mjs';
import { elegirHuerfanos } from '../lib/procesos.mjs';

after(async () => {
  await limpiarVigilados();
});

async function conEstado(prueba) {
  const estado = await crearEstado();
  try {
    await prueba(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

function lanzar(archivo, argumentos, env) {
  const hijo = spawn(process.execPath, [archivo, ...argumentos], {
    cwd: RAIZ,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const salida = { texto: '', errores: '' };
  hijo.stdout.setEncoding('utf8');
  hijo.stderr.setEncoding('utf8');
  hijo.stdout.on('data', (trozo) => {
    salida.texto += trozo;
  });
  hijo.stderr.on('data', (trozo) => {
    salida.errores += trozo;
  });
  const cerrado = new Promise((resolver) => {
    hijo.on('close', (codigo) => resolver(codigo === null ? -1 : codigo));
  });
  return { hijo, salida, cerrado };
}

// Comando largo que escribe su PID y sigue vive hasta que lo cierren.
const VICTIMA = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

// Comando largo que lanza un hijo, escribe "pid hijo" y sigue vive.
const COMANDO_HIJO = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const hijo = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
writeFileSync(process.argv[2], process.pid + ' ' + hijo.pid);
setInterval(() => {}, 1000);
`;

async function leerEntradasDelComando(estado, pidComando) {
  const registros = await registrosDe(estado);
  const datos = registros[0] ? registros[0].datos : null;
  if (!datos || !Array.isArray(datos.descendientes)) return null;
  return datos.descendientes.filter((entrada) => entrada.pid === pidComando);
}

test(
  'VC1: mientras corre, el registro tiene exactamente una entrada del comando con su inicio real',
  { timeout: 150000 },
  async () => {
    await conEstado(async (estado) => {
      const archivoPid = path.join(estado, 'comando.pid');
      const script = await escribirScript(estado, 'victima-c1.mjs', VICTIMA);
      const { hijo, cerrado } = lanzar(
        CON_LIMITE,
        ['--minutos', '0.25', '--etiqueta', 'vc1', '--', process.execPath, script, archivoPid],
        entorno(estado),
      );
      try {
        let pidComando = null;
        await esperar(
          async () => {
            try {
              pidComando = Number((await fsp.readFile(archivoPid, 'utf8')).trim());
            } catch {
              return false;
            }
            return Number.isInteger(pidComando) && pidComando > 0;
          },
          { descripcion: 'que el comando escriba su PID' },
        );
        vigilar(pidComando);
        const real = await vigilarProceso(pidComando);
        assert.ok(real, 'el comando aparece en la lista de procesos');

        // Exactamente una entrada, con un inicio a 2 s o menos del real.
        await esperar(
          async () => {
            const entradas = await leerEntradasDelComando(estado, pidComando);
            return (
              entradas !== null &&
              entradas.length === 1 &&
              Math.abs(entradas[0].inicioMs - real.inicioMs) <= 2000
            );
          },
          { descripcion: 'que el registro tenga una sola entrada del comando con su inicio real' },
        );

        // Releer despues de mas de un ciclo de registro (2 s): sin duplicados.
        await dormir(2600);
        const deNuevo = await leerEntradasDelComando(estado, pidComando);
        assert.ok(deNuevo !== null, 'el registro sigue existiendo con descendientes');
        assert.equal(deNuevo.length, 1, JSON.stringify(deNuevo));
        assert.ok(Math.abs(deNuevo[0].inicioMs - real.inicioMs) <= 2000);

        assert.equal(await cerrado, 124);
        await esperar(async () => (await registrosDe(estado)).length === 0, {
          descripcion: 'que con-limite borre su registro al terminar',
        });
        assert.equal(await estaVivo(pidComando, real.inicioMs), false);
      } finally {
        await matarSolo(hijo.pid);
      }
    });
  },
);

test('VC2: elegirHuerfanos con el comando vivo de un registro abandonado, en el borde de 2 s', () => {
  const registro = () => ({
    version: 2,
    pid: 100,
    inicioMs: 1000,
    comando: 'node con-limite.mjs -- node largo.mjs',
    etiqueta: 'vc2',
    descendientes: [
      { pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node largo.mjs', inicioMs: 5000 },
    ],
  });
  const opciones = { ahoraMs: 1000000, edadNavegadorMs: 60000000000 };

  // El con-limite ya no vive. En Windows el inicio tiene que ser exacto; en los
  // demas se admiten hasta 2 s.
  const conInicio = (inicioMs, windows) =>
    elegirHuerfanos({
      registros: [registro()],
      procesos: [{ pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node largo.mjs', inicioMs }],
      ...opciones,
      windows,
    }).map((item) => [item.pid, item.origen]);
  assert.deepEqual(conInicio(5000, true), [[200, 'vc2']]);
  assert.deepEqual(conInicio(5001, true), []);
  assert.deepEqual(conInicio(4999, true), []);
  assert.deepEqual(conInicio(7000, false), [[200, 'vc2']]);
  assert.deepEqual(conInicio(7001, false), []);

  // Si el con-limite del registro sigue vivo, el comando no se devuelve.
  const conLimiteVivo = elegirHuerfanos({
    registros: [registro()],
    procesos: [
      { pid: 100, ppid: 1, nombre: 'node.exe', comando: 'con-limite', inicioMs: 1000 },
      { pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node largo.mjs', inicioMs: 5000 },
    ],
    ...opciones,
  });
  assert.deepEqual(conLimiteVivo, []);

  // El comando con el PID del propio con-limite del registro vivo otra hora: tampoco.
  const pidReutilizado = elegirHuerfanos({
    registros: [registro()],
    procesos: [
      { pid: 100, ppid: 1, nombre: 'node.exe', comando: 'otro', inicioMs: 900000 },
      { pid: 200, ppid: 100, nombre: 'node.exe', comando: 'node largo.mjs', inicioMs: 5000 },
    ],
    ...opciones,
  });
  assert.deepEqual(
    pidReutilizado.map((item) => item.pid),
    [200],
  );
});

test(
  'VC3: un registro armado a mano lista y cierra el comando vivo y su hijo, y deja vivos los de fuera',
  { timeout: 180000 },
  async () => {
    await conEstado(async (estado) => {
      const externo = durmiente();
      vigilar(externo.pid);
      const procesoExterno = await vigilarProceso(externo.pid);
      assert.ok(procesoExterno, 'el proceso externo de la prueba aparece en la lista de procesos');

      // Fase 1: registro con el comando y su hijo.
      const archivoPids = path.join(estado, 'pids-1.txt');
      const script = await escribirScript(estado, 'victima-c3.mjs', COMANDO_HIJO);
      const { hijo: primera, salida } = lanzar(script, [archivoPids], entorno(estado));
      let pidComando = null;
      let pidHijo = null;
      try {
        await esperar(
          async () => {
            try {
              const texto = await fsp.readFile(archivoPids, 'utf8');
              const coincidencia = /^(\d+) (\d+)$/m.exec(texto.trim());
              if (!coincidencia) return false;
              pidComando = Number(coincidencia[1]);
              pidHijo = Number(coincidencia[2]);
              return true;
            } catch {
              return false;
            }
          },
          { descripcion: 'que el comando escriba los dos PID' },
        );
        vigilar(pidComando);
        vigilar(pidHijo);
        const infoComando = await vigilarProceso(pidComando);
        const infoHijo = await vigilarProceso(pidHijo);
        assert.ok(infoComando);
        assert.ok(infoHijo);

        await escribirRegistroFalso(estado, {
          version: 2,
          pid: 2147483200,
          inicioMs: 1,
          comando: 'node con-limite.mjs -- node victima-c3.mjs',
          carpeta: RAIZ,
          etiqueta: 'vc3',
          descendientes: [
            {
              pid: infoComando.pid,
              ppid: 1,
              nombre: infoComando.nombre,
              comando: infoComando.comando,
              inicioMs: infoComando.inicioMs,
            },
            {
              pid: infoHijo.pid,
              ppid: infoComando.pid,
              nombre: infoHijo.nombre,
              comando: infoHijo.comando,
              inicioMs: infoHijo.inicioMs,
            },
          ],
        });

        const listado = await ejecutarArchivo(HUERFANOS, [], { env: entorno(estado) });
        assert.equal(listado.codigo, 0, listado.errores);
        assert.match(listado.salida, new RegExp(`^${infoComando.pid} \\S+ \\d+ min vc3 `, 'm'));
        assert.match(listado.salida, new RegExp(`^${infoHijo.pid} \\S+ \\d+ min vc3 `, 'm'));
        assert.match(listado.salida, /^2 procesos huerfanos$/m);
        assert.equal(await estaVivo(infoComando.pid, infoComando.inicioMs), true);
        assert.equal(await estaVivo(infoHijo.pid, infoHijo.inicioMs), true);
        assert.equal(await estaVivo(externo.pid, procesoExterno.inicioMs), true);

        const cerrando = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
        assert.equal(cerrando.codigo, 0, cerrando.errores);
        assert.equal(cerrando.salida.trim(), 'cerrados: 2');
        await esperar(
          async () =>
            !(await estaVivo(infoComando.pid, infoComando.inicioMs)) &&
            !(await estaVivo(infoHijo.pid, infoHijo.inicioMs)),
          { descripcion: 'que --cerrar cierre al comando y a su hijo' },
        );
        assert.equal((await registrosDe(estado)).length, 0);
        assert.equal(await estaVivo(externo.pid, procesoExterno.inicioMs), true);
      } finally {
        await matarSolo(primera.pid);
      }

      // Fase 2: registro que nombra solo el comando, con un hijo vivo sin listar.
      const archivoPids2 = path.join(estado, 'pids-2.txt');
      const { hijo: segunda, salida: salida2 } = lanzar(script, [archivoPids2], entorno(estado));
      try {
        let pidComando2 = null;
        let pidHijo2 = null;
        await esperar(
          async () => {
            try {
              const texto = await fsp.readFile(archivoPids2, 'utf8');
              const coincidencia = /^(\d+) (\d+)$/m.exec(texto.trim());
              if (!coincidencia) return false;
              pidComando2 = Number(coincidencia[1]);
              pidHijo2 = Number(coincidencia[2]);
              return true;
            } catch {
              return false;
            }
          },
          { descripcion: 'que el segundo comando escriba los dos PID' },
        );
        vigilar(pidComando2);
        vigilar(pidHijo2);
        const infoComando2 = await vigilarProceso(pidComando2);
        const infoHijo2 = await vigilarProceso(pidHijo2);
        assert.ok(infoComando2);
        assert.ok(infoHijo2);

        await escribirRegistroFalso(estado, {
          version: 2,
          pid: 2147483201,
          inicioMs: 1,
          comando: 'node con-limite.mjs -- node victima-c3.mjs',
          carpeta: RAIZ,
          etiqueta: 'vc3solo-comando',
          descendientes: [
            {
              pid: infoComando2.pid,
              ppid: 1,
              nombre: infoComando2.nombre,
              comando: infoComando2.comando,
              inicioMs: infoComando2.inicioMs,
            },
          ],
        });

        const cerrando2 = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
        assert.equal(cerrando2.codigo, 0, cerrando2.errores);
        assert.equal(cerrando2.salida.trim(), 'cerrados: 1');
        // En Windows el hijo muere con el comando, porque Node tiene un job para sus
        // hijos. En Linux y macOS queda vivo: el registro no lo nombra.
        const hijoSigue = process.platform !== 'win32';
        await esperar(
          async () =>
            !(await estaVivo(infoComando2.pid, infoComando2.inicioMs)) &&
            (await estaVivo(infoHijo2.pid, infoHijo2.inicioMs)) === hijoSigue,
          { descripcion: `que se cierre el comando y su hijo ${hijoSigue ? 'siga vivo' : 'muera con el'}` },
        );
        assert.equal((await registrosDe(estado)).length, 0);

        // Repeticion: una segunda pasada no cierra nada y no falla.
        const otra = await ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado) });
        assert.equal(otra.codigo, 0, otra.errores);
        assert.equal(otra.salida.trim(), 'cerrados: 0');
        assert.equal((await registrosDe(estado)).length, 0);
        assert.equal(await estaVivo(externo.pid, procesoExterno.inicioMs), true);
      } finally {
        await matarSolo(segunda.pid);
      }
    });
  },
);

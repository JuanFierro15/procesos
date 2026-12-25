// Lo que con-limite tarda en terminar: un solo plazo para listar, cerrar y
// esperar, y el registro queda si no se pudo comprobar el cierre.

import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { cerrarProceso, crearPlazo, esWindows, esperarQueMueran, listarProcesos } from '../lib/procesos.mjs';
import {
  CON_LIMITE,
  borrarEstado,
  buscarProceso,
  crearEstado,
  ejecutarArchivo,
  entorno,
  esperar,
  estaVivo,
  limpiarVigilados,
  registrosDe,
  vigilar,
} from './ayudas.mjs';

const SIN_TIEMPO = { message: 'no queda tiempo para listar procesos' };
const falla = (tarda) => ({ tarda, error: new Error('falla') });

function reloj(...pasos) {
  let ms = 0;
  const limites = [];
  return {
    limites,
    ahora: () => ms,
    async consultar(limiteMs) {
      const paso = pasos[limites.length];
      limites.push(limiteMs);
      ms += paso.tarda;
      throw paso.error;
    },
  };
}

test('un plazo da lo que queda y nunca menos de 0', () => {
  let ms = 100;
  const plazo = crearPlazo(50, () => ms);
  assert.equal(plazo.queda(), 50);
  ms = 149;
  assert.equal(plazo.queda(), 1);
  ms = 500;
  assert.equal(plazo.queda(), 0);
});

test('el limite de un listado incluye el reintento', async () => {
  const casos = [
    [9000, [9000, 5000], { message: 'falla' }],
    [40000, [30000, 10000], { message: 'falla' }],
    // Al reintento no le queda nada: no se hace.
    [4000, [4000], SIN_TIEMPO],
  ];
  for (const [limiteMs, esperados, error] of casos) {
    const { limites, ...opciones } = reloj(falla(4000), falla(0));
    await assert.rejects(listarProcesos({ ...opciones, limiteMs }), error, `${limiteMs}`);
    assert.deepEqual(limites, esperados, `${limiteMs}`);
  }
  const { limites, ...opciones } = reloj(falla(0));
  await assert.rejects(listarProcesos({ ...opciones, limiteMs: 0 }), SIN_TIEMPO);
  assert.deepEqual(limites, []);
});

test('sin plazo que gastar, la espera devuelve que no lo sabe', async () => {
  const objetivos = [{ pid: 7, inicioMs: 5 }];
  const resultado = await esperarQueMueran(objetivos, { plazo: crearPlazo(0) });
  assert.equal(resultado.lista, null);
  assert.deepEqual(resultado.vivos, objetivos);
  assert.equal(resultado.error.message, SIN_TIEMPO.message);
});

test('sin tiempo no se lanza taskkill', { skip: !esWindows() && 'solo Windows' }, async () => {
  const original = childProcess.spawn;
  const lanzados = [];
  childProcess.spawn = (programa, ...resto) => {
    lanzados.push(programa);
    return original(programa, ...resto);
  };
  syncBuiltinESMExports();
  try {
    // Ningun sistema llega a este PID.
    for (const limiteMs of [0, -1, NaN]) assert.equal(await cerrarProceso(2147483987, { limiteMs }), false);
    assert.deepEqual(lanzados, []);
    assert.equal(await cerrarProceso(2147483987, { limiteMs: 30000 }), false);
    assert.deepEqual(lanzados, ['taskkill.exe']);
  } finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
});

// Cada caso: que consulta falla y como, y lo que se avisa. Sin job, para que
// solo cuenten el listado y el registro.
const CASOS = [
  ['el listado final se cuelga', 'bien,cuelga', /no se pudo listar procesos al terminar; el registro queda/],
  ['se cuelga el de comprobar el cierre', 'bien,bien,cuelga', /no se pudo comprobar el cierre del comando: .*no respondio a tiempo.*; el registro queda/s],
  ['falla dos veces el de comprobar el cierre', 'bien,bien,falla,falla', /no se pudo comprobar el cierre del comando: .*falla simulada.*; el registro queda/s],
];

for (const [nombre, listado, aviso] of CASOS) {
  test(
    `si ${nombre}, el comando se cierra, el registro queda y se termina a tiempo`,
    { skip: !esWindows() && 'solo Windows', timeout: 120000 },
    async () => {
      const estado = await crearEstado();
      try {
        const archivoPid = path.join(estado, 'comando.pid');
        const log = path.join(estado, 'corrida.log');
        const script = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)";
        const inicio = Date.now();
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          ['--minutos', '0.05', '--log', log, '--', process.execPath, '-e', script, archivoPid],
          { env: entorno(estado, { PROCESOS_PRUEBA_LISTADO: listado, PROCESOS_SIN_JOB: '1' }) },
        );
        const tardo = Date.now() - inicio;
        const pid = Number(await fsp.readFile(archivoPid, 'utf8'));
        const proceso = await buscarProceso(pid);
        if (proceso) vigilar(pid, proceso.inicioMs);
        assert.equal(resultado.codigo, 124, resultado.errores);
        assert.match(resultado.errores, aviso);
        // El tope de 30 s sale sin escribir esta linea.
        assert.match(await fsp.readFile(log, 'utf8'), /\[con-limite\] fin codigo=124 segundos=\d+ cerrados=1\n$/);
        assert.ok(tardo < 40000, `tardo ${tardo} ms`);
        await esperar(async () => !(await estaVivo(pid)), { limiteMs: 5000, descripcion: 'que muera el comando' });
        const registros = await registrosDe(estado);
        assert.equal(registros.length, 1);
        assert.ok(registros[0].datos.descendientes.some((uno) => uno.pid === pid));
      } finally {
        await limpiarVigilados();
        await borrarEstado(estado);
      }
    },
  );
}

// El comando termina bien y deja un hijo, que se cierra aparte.
const QUEDA = [
  ['no se pudo comprobar su cierre', async () => ({ PROCESOS_PRUEBA_LISTADO: 'bien,bien,falla,falla' }), false,
    () => /no se pudo comprobar el cierre: .*falla simulada.*; el registro queda/s],
  ['no se dejo cerrar', sinTaskkill, true,
    (pid) => new RegExp(`siguen vivos: ${pid} node\\.exe; el registro queda para huerfanos\\.mjs`)],
];

// Un taskkill.exe que siempre falla, por delante del real en el PATH.
async function sinTaskkill(estado) {
  const carpeta = path.join(estado, 'falso');
  await fsp.mkdir(carpeta);
  await fsp.copyFile(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(carpeta, 'taskkill.exe'));
  const clave = Object.keys(process.env).find((nombre) => nombre.toUpperCase() === 'PATH');
  return { [clave]: `${carpeta}${path.delimiter}${process.env[clave]}` };
}

for (const [nombre, preparar, quedaVivo, aviso] of QUEDA) {
  test(
    `si el comando deja un hijo y ${nombre}, el registro queda y se avisa`,
    { skip: !esWindows() && 'solo Windows', timeout: 120000 },
    async () => {
      const estado = await crearEstado();
      try {
        const archivoPid = path.join(estado, 'hijo.pid');
        const script =
          "const h = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], " +
          "{ detached: true, stdio: 'ignore', windowsHide: true }); h.unref(); " +
          "require('fs').writeFileSync(process.argv[1], String(h.pid))";
        const resultado = await ejecutarArchivo(CON_LIMITE, ['--', process.execPath, '-e', script, archivoPid], {
          env: entorno(estado, { PROCESOS_SIN_JOB: '1', ...(await preparar(estado)) }),
        });
        const pid = Number(await fsp.readFile(archivoPid, 'utf8'));
        const proceso = await buscarProceso(pid);
        if (proceso) vigilar(pid, proceso.inicioMs);
        assert.equal(resultado.codigo, 0, resultado.errores);
        assert.match(resultado.errores, aviso(pid));
        assert.equal(Boolean(proceso), quedaVivo);
        const registros = await registrosDe(estado);
        assert.equal(registros.length, 1);
        assert.ok(registros[0].datos.descendientes.some((uno) => uno.pid === pid));
      } finally {
        await limpiarVigilados();
        await borrarEstado(estado);
      }
    },
  );
}

// `huerfanos --cerrar` no borra el registro de un con-limite muerto mientras
// siga vivo alguno de sus procesos: es lo unico que dice que era nuestro.

import test from 'node:test';
import assert from 'node:assert/strict';
import { esWindows } from '../lib/procesos.mjs';
import {
  HUERFANOS,
  borrarEstado,
  crearEstado,
  durmienteVigilado,
  ejecutarArchivo,
  entorno,
  escribirRegistroFalso,
  estaVivo,
  limpiarVigilados,
  procesos,
  registrosDe,
} from './ayudas.mjs';

// Ningun sistema llega a estos PIDs: esos con-limite estan muertos.
const MUERTOS = [2147483991, 2147483995, 2147483999];
const YA_NO_ESTA = { pid: 2147483987, ppid: 1, nombre: 'node.exe', comando: 'node', inicioMs: 1000 };

async function conEstado(accion) {
  const estado = await crearEstado();
  try {
    await accion(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

function abandonado(estado, pid, descendientes) {
  return escribirRegistroFalso(estado, { version: 2, pid, inicioMs: 1000, comando: 'x', etiqueta: 'x', descendientes });
}

const pidsRegistrados = async (estado) =>
  (await registrosDe(estado)).map((registro) => registro.datos.pid).sort((a, b) => a - b);

const cerrar = (estado, extra) => ejecutarArchivo(HUERFANOS, ['--cerrar'], { env: entorno(estado, extra) });

test(
  'si un proceso no se deja cerrar, queda su registro, se avisa cual es y el siguiente --cerrar lo cierra',
  { skip: !esWindows() && 'solo Windows', timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const vivo = await durmienteVigilado();
      await abandonado(estado, MUERTOS[0], [YA_NO_ESTA]);
      await abandonado(estado, MUERTOS[1], [YA_NO_ESTA, vivo]);
      await abandonado(estado, MUERTOS[2], []);

      const primero = await cerrar(estado, { PROCESOS_PRUEBA_FALLA_CIERRE: '1' });
      assert.equal(primero.codigo, 0);
      assert.equal(primero.salida, 'cerrados: 0\n');
      assert.equal(primero.errores, `siguen vivos y su registro queda: ${vivo.pid} ${vivo.nombre}\n`);
      assert.equal(await estaVivo(vivo), true);
      assert.deepEqual(await pidsRegistrados(estado), [MUERTOS[1]]);

      const segundo = await cerrar(estado);
      assert.equal(segundo.codigo, 0);
      assert.equal(segundo.salida, 'cerrados: 1\n');
      assert.equal(segundo.errores, '');
      assert.equal(await estaVivo(vivo), false);
      assert.deepEqual(await pidsRegistrados(estado), []);
    });
  },
);

test('el registro queda aunque el vivo sea un antepasado de huerfanos, que no se cierra', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    // Su PID es suyo mientras corre.
    const yo = (await procesos()).find((uno) => uno.pid === process.pid);
    await abandonado(estado, MUERTOS[0], [yo]);
    const resultado = await cerrar(estado);
    assert.equal(resultado.codigo, 0);
    assert.equal(resultado.salida, 'cerrados: 0\n');
    assert.equal(resultado.errores, `siguen vivos y su registro queda: ${yo.pid} ${yo.nombre}\n`);
    assert.deepEqual(await pidsRegistrados(estado), [MUERTOS[0]]);
  });
});

test('si el PID ya es de otro proceso, el registro se borra y al otro no se le toca', { timeout: 120000 }, async () => {
  await conEstado(async (estado) => {
    const ajeno = await durmienteVigilado();
    await abandonado(estado, MUERTOS[0], [{ ...ajeno, inicioMs: ajeno.inicioMs - 60000 }]);
    const resultado = await cerrar(estado);
    assert.equal(resultado.codigo, 0);
    assert.equal(resultado.salida, 'cerrados: 0\n');
    assert.equal(resultado.errores, '');
    assert.equal(await estaVivo(ajeno), true);
    assert.deepEqual(await pidsRegistrados(estado), []);
  });
});

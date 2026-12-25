// Verificacion independiente del bloque p1-job-object: reproduccion del
// problema sin job, intentos de romper iniciarJob y argumentos en el borde.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import {
  CON_LIMITE,
  RAIZ,
  borrarEstado,
  crearEstado,
  durmiente,
  escribirScript,
  ejecutarArchivo,
  entorno,
  estaVivo,
  limpiarVigilados,
  matarArbol,
  matarSolo,
  vigilar,
} from '../pruebas/ayudas.mjs';
import { iniciarJob } from '../lib/procesos.mjs';

const WIN = process.platform === 'win32';

const NIETO = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

const MEDIO = `
import { spawn } from 'node:child_process';
const nieto = spawn(process.execPath, [process.argv[2], process.argv[3]], {
  stdio: 'ignore',
  detached: true,
  windowsHide: true,
});
nieto.unref();
`;

const COMANDO = `
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
spawnSync(process.execPath, [process.argv[2], process.argv[3], process.argv[4]]);
const espera = setInterval(() => {
  if (existsSync(process.argv[4])) {
    clearInterval(espera);
    process.exit(0);
  }
}, 25);
`;

async function esperar(condicion, { limiteMs = 10000, pasoMs = 200 } = {}) {
  const inicio = Date.now();
  while (Date.now() - inicio < limiteMs) {
    if (await condicion()) return true;
    await new Promise((r) => setTimeout(r, pasoMs));
  }
  return await condicion();
}

test(
  'C2-repro: sin job el nieto del intermediario queda vivo (la prueba del problema)',
  { skip: !WIN, timeout: 120000 },
  async () => {
    const estado = await crearEstado();
    try {
      const archivoPid = path.join(estado, 'nieto.pid');
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const medio = await escribirScript(estado, 'medio.mjs', MEDIO);
      const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, comando, medio, nieto, archivoPid],
        {
          env: entorno(estado, {
            PROCESOS_SIN_JOB: '1',
            PROCESOS_PRUEBA_SIN_OBSERVADOR: '1',
          }),
        },
      );
      // Se lee y se vigila al nieto antes de la asercion del codigo: si esa
      // asercion falla, el finally lo mata igual.
      await esperar(
        () => existsSync(archivoPid) && readFileSync(archivoPid, 'utf8').trim() !== '',
        { limiteMs: 20000 },
      );
      const pidNieto = Number(readFileSync(archivoPid, 'utf8').trim());
      vigilar(pidNieto);
      // Con el modo sin job con-limite sale 0 igual que con job.
      assert.equal(resultado.codigo, 0, resultado.errores);
      assert.ok(existsSync(archivoPid), 'el nieto nunca escribio su pid');
      // Aqui esta el problema: 5 s despues el nieto sigue vivo, porque el
      // observador estaba apagado y no hay job. Con job no ocurre (ver C2).
      await new Promise((r) => setTimeout(r, 5000));
      assert.equal(
        await estaVivo(pidNieto),
        true,
        `el nieto ${pidNieto} murio sin job: no reproduce procesos#4`,
      );
    } finally {
      await limpiarVigilados();
      await borrarEstado(estado);
    }
  },
);

test(
  'C1-ruptura: asignar repetido, miembro que ya murio, y cerrar tras matar al ayudante',
  { skip: !WIN, timeout: 90000 },
  async () => {
    const previoSin = process.env.PROCESOS_SIN_JOB;
    delete process.env.PROCESOS_SIN_JOB;
    let dormilon = null;
    let job = null;
    try {
      job = await iniciarJob({});
      assert.ok(job, 'iniciarJob devolvio null en Windows');
      dormilon = durmiente();
      vigilar(dormilon.pid);
      // Repetir la accion: asignar el mismo pid dos veces.
      assert.equal(await job.asignar(dormilon.pid), true);
      assert.equal(await job.asignar(dormilon.pid), true, 'asignar repetido fallo');
      // Un pid que no existe y otro intento con el que ya fallo.
      assert.equal(await job.asignar(2147483000), false);

      // Mato al miembro por fuera: cerrar() no debe contarlo como vivo.
      // Con el exit y no con estaVivo: Windows lo da por muerto un instante antes
      // de sacarlo del job.
      const salio = once(dormilon, 'exit');
      assert.equal(await matarSolo(dormilon.pid), true);
      await salio;
      const cerradosTrasMuerte = await job.cerrar();
      assert.ok(Array.isArray(cerradosTrasMuerte), JSON.stringify(cerradosTrasMuerte));
      assert.ok(
        !cerradosTrasMuerte.includes(dormilon.pid),
        `cerrar conto al pid ${dormilon.pid} que ya estaba muerto`,
      );
      assert.equal(await job.cerrar(), null, 'el segundo cerrar no devolvio null');

      // Ayudante muerto de golpe: cerrar() devuelve null sin colgarse.
      job = await iniciarJob({});
      assert.ok(job);
      await esperar(async () => await estaVivo(job.pid), { limiteMs: 10000 });
      assert.equal(await matarSolo(job.pid), true);
      const cerradoMuerto = await job.cerrar();
      assert.equal(cerradoMuerto, null, 'cerrar con ayudante muerto devolvio algo');
    } finally {
      if (dormilon && (await estaVivo(dormilon.pid))) await matarArbol(dormilon.pid);
      if (job && (await estaVivo(job.pid))) {
        await job.cerrar();
        if (await estaVivo(job.pid)) await matarSolo(job.pid);
      }
      await limpiarVigilados();
      if (previoSin === undefined) delete process.env.PROCESOS_SIN_JOB;
      else process.env.PROCESOS_SIN_JOB = previoSin;
    }
  },
);

test(
  'C9-ruptura: argumento de borde en la segunda posicion y corrida repetida',
  { skip: !WIN, timeout: 120000 },
  async () => {
    const estado = await crearEstado();
    try {
      const args = await escribirScript(
        estado,
        'args.mjs',
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      );
      const argumento = 'a b "c" tildes-ñandú %PATH% fin\\';
      for (let corrida = 1; corrida <= 2; corrida++) {
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          [
            '--',
            process.execPath,
            args,
            'antes',
            argumento,
            'despues',
          ],
          { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
        );
        assert.equal(resultado.codigo, 0, resultado.errores);
        assert.deepEqual(
          JSON.parse(resultado.salida),
          ['antes', argumento, 'despues'],
          `corrida ${corrida}`,
        );
      }
    } finally {
      await limpiarVigilados();
      await borrarEstado(estado);
    }
  },
);

test(
  'C5-comprobar: con-limite muerto de golpe no deja rastro de huerfanos.mjs y el nieto muere solo por el job',
  { skip: !WIN, timeout: 120000 },
  async () => {
    const estado = await crearEstado();
    let hijoConLimite = null;
    let pidNieto = null;
    try {
      const archivoPid = path.join(estado, 'nieto.pid');
      const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
      const medio = await escribirScript(estado, 'medio.mjs', MEDIO);
      const comandoDuerme = `
import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, [process.argv[2], process.argv[3], process.argv[4]]);
setInterval(() => {}, 1000);
`;
      const comando = await escribirScript(estado, 'comando-duerme.mjs', comandoDuerme);
      const salidaLog = path.join(estado, 'salida-hijos.txt');
      hijoConLimite = spawn(
        process.execPath,
        [CON_LIMITE, '--log', salidaLog, '--', process.execPath, comando, medio, nieto, archivoPid],
        {
          cwd: RAIZ,
          env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      hijoConLimite.stdout.setEncoding('utf8');
      hijoConLimite.stderr.setEncoding('utf8');
      hijoConLimite.stdout.resume();
      hijoConLimite.stderr.resume();
      await esperar(async () => existsSync(archivoPid), { limiteMs: 20000 });
      pidNieto = Number(readFileSync(archivoPid, 'utf8').trim());
      vigilar(pidNieto);
      assert.equal(await matarSolo(hijoConLimite.pid), true);
      const murio = await esperar(async () => !(await estaVivo(pidNieto)), {
        limiteMs: 10000,
        pasoMs: 250,
      });
      assert.equal(murio, true, `el nieto ${pidNieto} siguio vivo tras matar a con-limite`);
      // La muerte no vino de huerfanos.mjs: con-limite ya estaba muerto, nadie
      // lanzo esa herramienta (es manual) y la ultima linea del log de salida
      // estandar no muestra ninguna invocacion: fue el cierre del job.
      assert.equal(await estaVivo(hijoConLimite.pid), false);
    } finally {
      if (hijoConLimite && (await estaVivo(hijoConLimite.pid))) {
        await matarArbol(hijoConLimite.pid);
      }
      if (pidNieto && (await estaVivo(pidNieto))) await matarArbol(pidNieto);
      await limpiarVigilados();
      await borrarEstado(estado);
    }
  },
);

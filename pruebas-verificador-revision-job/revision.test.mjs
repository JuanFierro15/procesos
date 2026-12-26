// Verificacion independiente del bloque p1b (revision del PR): intenta romper el
// protocolo del ayudante (C1 a C7 de criterios.md) con ayudantes falsos propios.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CON_LIMITE,
  CON_LIMITE_EN_VENTANA,
  RAIZ,
  borrarEstado,
  crearEstado,
  dormir,
  durmiente,
  ejecutarArchivo,
  entornoVentana,
  escribirScript,
  esperar,
  estaVivo,
  limpiarVigilados,
  matarSolo,
  vigilar,
} from '../pruebas/ayudas.mjs';
import { iniciarJob } from '../lib/procesos.mjs';

const WIN = process.platform === 'win32';

// Ayudante falso que responde 'ok' a asignar 1500 ms despues de recibirlo y
// 'cerrados 11,22' a cerrar enseguida. Escribe la marca cuando salio el ok.
const ATRASADO = String.raw`
const { writeFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    if (linea.startsWith('asignar ')) {
      setTimeout(() => {
        decir('ok');
        writeFileSync(process.argv[2], 'ok');
      }, 1500);
    } else if (linea === 'cerrar') {
      decir('cerrados 11,22');
      process.exit(0);
    }
  }
});
`;

// Ayudante falso que registra las lineas y responde 'ok' a asignar tras 300 ms
// y 'cerrados 33' a cerrar enseguida.
const ORDEN = String.raw`
const { appendFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    appendFileSync(process.argv[2], linea + '\n');
    if (linea.startsWith('asignar ')) {
      setTimeout(() => decir('ok'), 300);
    } else if (linea === 'cerrar') {
      decir('cerrados 33');
      process.exit(0);
    }
  }
});
`;

// Ayudante falso que responde 'cerrados 44,55' a cerrar y sale enseguida.
const SALE = String.raw`
const decir = (texto) => process.stdout.write(texto + '\n');
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    if (linea === 'cerrar') {
      decir('cerrados 44,55');
      process.exit(0);
    }
  }
});
`;

// Ayudante falso que nunca responde a cerrar; registra las lineas.
const MUDO = String.raw`
const { appendFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    appendFileSync(process.argv[2], linea + '\n');
    if (linea.startsWith('asignar ')) decir('ok');
  }
});
`;

// Ayudante falso que responde a cerrar con una lista sucia de borde.
const BORDE = String.raw`
const { appendFileSync } = require('node:fs');
const decir = (texto) => process.stdout.write(texto + '\n');
decir('listo');
let pendiente = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (trozo) => {
  pendiente += trozo;
  let corte;
  while ((corte = pendiente.indexOf('\n')) !== -1) {
    const linea = pendiente.slice(0, corte);
    pendiente = pendiente.slice(corte + 1);
    if (process.argv[2]) appendFileSync(process.argv[2], linea + '\n');
    if (linea === 'cerrar') {
      decir('cerrados 0,-5,abc,7');
      process.exit(0);
    }
  }
});
`;

async function conEstado(prueba) {
  const estado = await crearEstado();
  try {
    await prueba(estado);
  } finally {
    await limpiarVigilados();
    await borrarEstado(estado);
  }
}

async function cerrarJob(job) {
  if (!job) return;
  await job.cerrar();
  if (await estaVivo(job.pid)) await matarSolo(job.pid);
}

function leerLineasDe(hijo) {
  const recibidas = [];
  const esperadores = [];
  let pendiente = '';
  hijo.stdout.setEncoding('utf8');
  hijo.stdout.on('data', (trozo) => {
    pendiente += trozo;
    let corte;
    while ((corte = pendiente.indexOf('\n')) !== -1) {
      const linea = pendiente.slice(0, corte).replace(/\r$/, '');
      pendiente = pendiente.slice(corte + 1);
      if (esperadores.length > 0) esperadores.shift()(linea);
      else recibidas.push(linea);
    }
  });
  return () =>
    recibidas.length > 0
      ? Promise.resolve(recibidas.shift())
      : new Promise((resolver) => esperadores.push(resolver));
}

async function siguienteLinea(siguiente, { limiteMs = 30000 } = {}) {
  let limite = null;
  try {
    return await Promise.race([
      siguiente(),
      new Promise((_, rechazar) => {
        limite = setTimeout(
          () => rechazar(new Error('no llego la linea del guardian a tiempo')),
          limiteMs,
        );
      }),
    ]);
  } finally {
    if (limite) clearTimeout(limite);
  }
}

test(
  'verif-C1: cerrar no se lleva el ok atrasado de asignar',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const marca = path.join(estado, 'ok-atrasado.txt');
      const falso = await escribirScript(estado, 'atrasado.cjs', ATRASADO);
      let job = null;
      let dormilon = null;
      try {
        dormilon = durmiente();
        vigilar(dormilon.pid);
        job = await iniciarJob({ ayudante: [process.execPath, falso, marca], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null');
        vigilar(job.pid);
        const inicio = Date.now();
        const asignado = await job.asignar(dormilon.pid);
        const ms = Date.now() - inicio;
        assert.equal(asignado, false, `asignar devolvio ${asignado}`);
        assert.ok(ms >= 400 && ms < 1400, `asignar tardo ${ms} ms, no ~500`);
        // El ok atrasado llega despues del plazo: la marca lo confirma.
        await esperar(() => existsSync(marca), {
          limiteMs: 5000,
          descripcion: 'que llegue el ok atrasado',
        });
        const cerrados = await job.cerrar();
        assert.deepEqual(cerrados, [11, 22], `cerrar devolvio ${JSON.stringify(cerrados)}`);
      } finally {
        await cerrarJob(job);
        if (dormilon && (await estaVivo(dormilon.pid))) await matarSolo(dormilon.pid);
      }
    });
  },
);

test(
  'verif-C2: asignar y cerrar con Promise.all se encolan y quedan en orden',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const registro = path.join(estado, 'lineas.txt');
      const falso = await escribirScript(estado, 'orden.cjs', ORDEN);
      let job = null;
      let dormilon = null;
      try {
        dormilon = durmiente();
        vigilar(dormilon.pid);
        // Con holgura: aqui se mira el orden, no el plazo.
        job = await iniciarJob({ ayudante: [process.execPath, falso, registro], plazoMs: 10000 });
        assert.ok(job, 'iniciarJob devolvio null');
        vigilar(job.pid);
        const inicio = Date.now();
        const [asignado, cerrados] = await Promise.all([job.asignar(dormilon.pid), job.cerrar()]);
        const ms = Date.now() - inicio;
        assert.equal(asignado, true);
        assert.deepEqual(cerrados, [33]);
        assert.ok(ms < 9000, `las dos promesas tardaron ${ms} ms`);
        const lineas = readFileSync(registro, 'utf8').trimEnd().split(/\r?\n/);
        assert.equal(lineas[0], `asignar ${dormilon.pid}`, `primera linea: ${lineas[0]}`);
        assert.equal(lineas[1], 'cerrar', `segunda linea: ${lineas[1]}`);
        assert.equal(lineas.length, 2, `llegaron lineas de mas: ${JSON.stringify(lineas)}`);
      } finally {
        await cerrarJob(job);
        if (dormilon && (await estaVivo(dormilon.pid))) await matarSolo(dormilon.pid);
      }
    });
  },
);

test(
  'verif-C3: la ultima linea se recibe aunque el ayudante salga: 20 vueltas',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const falso = await escribirScript(estado, 'sale.cjs', SALE);
      for (let vuelta = 1; vuelta <= 20; vuelta++) {
        let job = null;
        try {
          job = await iniciarJob({ ayudante: [process.execPath, falso], plazoMs: 500 });
          assert.ok(job, `vuelta ${vuelta}: iniciarJob devolvio null`);
          vigilar(job.pid);
          const cerrados = await job.cerrar();
          assert.deepEqual(cerrados, [44, 55], `vuelta ${vuelta}: ${JSON.stringify(cerrados)}`);
        } finally {
          await cerrarJob(job);
        }
      }
    });
  },
);

test(
  'verif-C4: cerrar sin respuesta devuelve null, mata al ayudante y no escribe de mas',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const registro = path.join(estado, 'lineas.txt');
      const falso = await escribirScript(estado, 'mudo.cjs', MUDO);
      let job = null;
      try {
        job = await iniciarJob({ ayudante: [process.execPath, falso, registro], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null');
        vigilar(job.pid);
        const inicio = Date.now();
        const primero = await job.cerrar();
        const ms = Date.now() - inicio;
        assert.equal(primero, null, `primer cerrar devolvio ${JSON.stringify(primero)}`);
        assert.ok(ms < 1500, `el primer cerrar tardo ${ms} ms`);
        await esperar(async () => !(await estaVivo(job.pid)), {
          limiteMs: 2000,
          descripcion: 'que el ayudante falso muera',
        });
        const antes = existsSync(registro)
          ? readFileSync(registro, 'utf8').trimEnd().split(/\r?\n/).filter(Boolean)
          : [];
        const inicioSegundo = Date.now();
        const segundo = await job.cerrar();
        const msSegundo = Date.now() - inicioSegundo;
        assert.equal(segundo, null, 'el segundo cerrar no devolvio null');
        assert.ok(msSegundo < 100, `el segundo cerrar tardo ${msSegundo} ms`);
        assert.equal(
          antes.filter((linea) => linea === 'cerrar').length,
          1,
          `el ayudante recibio mas de un cerrar: ${JSON.stringify(antes)}`,
        );
        assert.ok(!antes.includes('asignar'), 'el ayudante recibio asignar sin pedirse');
      } finally {
        await cerrarJob(job);
      }
    });
  },
);

test(
  'verif-C5: el ayudante real no se cae con pids invalidos ni con asignar abc',
  { skip: !WIN, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      let job = null;
      let dormilon = null;
      let guardian = null;
      try {
        job = await iniciarJob();
        assert.ok(job, 'iniciarJob devolvio null');
        vigilar(job.pid);
        for (const valor of [0, -3, 1.5, 'x']) {
          const asignado = await job.asignar(valor);
          assert.equal(asignado, false, `asignar(${JSON.stringify(valor)}) devolvio ${asignado}`);
        }
        assert.equal(await estaVivo(job.pid), true, 'el ayudante real murio con pids invalidos');
        dormilon = durmiente();
        vigilar(dormilon.pid);
        const asignado = await job.asignar(dormilon.pid);
        assert.equal(asignado, true, 'asignar valido fallo tras los invalidos');

        const ruta = path.join(RAIZ, 'lib', 'guardian.ps1');
        guardian = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ruta],
          { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
        );
        vigilar(guardian.pid);
        const siguiente = leerLineasDe(guardian);
        assert.equal(await siguienteLinea(siguiente), 'listo');
        guardian.stdin.write('asignar abc\n');
        assert.equal(await siguienteLinea(siguiente), 'error 87');
        assert.equal(await estaVivo(guardian.pid), true, 'el guardian murio con asignar abc');
        guardian.stdin.write('asignar abc\n');
        assert.equal(await siguienteLinea(siguiente), 'error 87', 'la segunda asignar abc fallo');
        guardian.stdin.write('cerrar\n');
        assert.match(await siguienteLinea(siguiente), /^cerrados/);
      } finally {
        if (guardian && (await estaVivo(guardian.pid))) await matarSolo(guardian.pid);
        await cerrarJob(job);
        if (dormilon && (await estaVivo(dormilon.pid))) await matarSolo(dormilon.pid);
      }
    });
  },
);

test(
  'verif-bordes: lista sucia, doble cerrar concurrente y asignar tras cerrar',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const registro = path.join(estado, 'lineas.txt');
      const borde = await escribirScript(estado, 'borde.cjs', BORDE);
      const mudo = await escribirScript(estado, 'mudo.cjs', MUDO);

      // Lista de borde: solo el ultimo elemento es un pid valido.
      let job = null;
      try {
        job = await iniciarJob({ ayudante: [process.execPath, borde], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null con el ayudante de borde');
        vigilar(job.pid);
        assert.deepEqual(await job.cerrar(), [7], 'la lista sucia no se filtro como se esperaba');
      } finally {
        await cerrarJob(job);
      }

      // Doble cerrar concurrente: solo una peticion va al ayudante.
      try {
        job = await iniciarJob({ ayudante: [process.execPath, borde, registro], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null (doble cerrar)');
        vigilar(job.pid);
        const [primero, segundo] = await Promise.all([job.cerrar(), job.cerrar()]);
        assert.deepEqual(primero, [7], `el primer cerrar devolvio ${JSON.stringify(primero)}`);
        assert.equal(segundo, null, 'el segundo cerrar concurrente no devolvio null');
        const lineas = existsSync(registro)
          ? readFileSync(registro, 'utf8').trimEnd().split(/\r?\n/).filter(Boolean)
          : [];
        assert.equal(
          lineas.filter((linea) => linea === 'cerrar').length,
          1,
          `se escribieron varios cerrar: ${JSON.stringify(lineas)}`,
        );
      } finally {
        await cerrarJob(job);
      }

      // asignar despues de cerrar y con el ayudante muerto: false sin escribir.
      try {
        job = await iniciarJob({ ayudante: [process.execPath, mudo, registro], plazoMs: 500 });
        assert.ok(job, 'iniciarJob devolvio null (asignar tras cerrar)');
        vigilar(job.pid);
        assert.equal(await job.cerrar(), null, 'el primer cerrar no devolvio null');
        const dormilon = durmiente();
        vigilar(dormilon.pid);
        try {
          const trasCerrar = await job.asignar(dormilon.pid);
          assert.equal(trasCerrar, false, `asignar tras cerrar devolvio ${trasCerrar}`);
          // El cerrar vencido ya mato al ayudante: confirmar que muere solo.
          await esperar(async () => !(await estaVivo(job.pid)), { limiteMs: 5000, descripcion: 'que muera el ayudante' });
          const trasMuerte = await job.asignar(dormilon.pid);
          assert.equal(trasMuerte, false, `asignar con ayudante muerto devolvio ${trasMuerte}`);
          const cerrarMuerto = await job.cerrar();
          assert.equal(cerrarMuerto, null, `cerrar con ayudante muerto devolvio ${JSON.stringify(cerrarMuerto)}`);
        } finally {
          if (await estaVivo(dormilon.pid)) await matarSolo(dormilon.pid);
        }
      } finally {
        await cerrarJob(job);
      }
    });
  },
);

test(
  'verif-C7: exit 3221225477 sale igual con job y con PROCESOS_SIN_JOB=1',
  { skip: !WIN, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const codigo = 3221225477;
      const conJob = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, '-e', `process.exit(${codigo})`],
        { env: { ...process.env, PROCESOS_ESTADO: estado } },
      );
      const sinJob = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, '-e', `process.exit(${codigo})`],
        { env: { ...process.env, PROCESOS_ESTADO: estado, PROCESOS_SIN_JOB: '1' } },
      );
      assert.equal(conJob.codigo, codigo, `con job salio ${conJob.codigo}: ${conJob.errores}`);
      assert.equal(sinJob.codigo, codigo, `sin job salio ${sinJob.codigo}: ${sinJob.errores}`);
    });
  },
);

test(
  'verif-C6: no quedan temporizadores si el lanzador muere en la ventana',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const comando = await escribirScript(
        estado,
        'duerme.cjs',
        String.raw`
const { writeFileSync } = require('node:fs');
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`,
      );
      const archivoPid = path.join(estado, 'comando.pid');
      const hijo = spawn(
        process.execPath,
        [...CON_LIMITE_EN_VENTANA, '--', process.execPath, comando, archivoPid],
        {
          env: {
            ...process.env,
            PROCESOS_ESTADO: estado,
            PROCESOS_POLL_MS: '200',
            ...entornoVentana(estado),
            PROCESOS_PRUEBA_SIN_OBSERVADOR: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      hijo.stdout.resume();
      let errores = '';
      hijo.stderr.setEncoding('utf8');
      hijo.stderr.on('data', (trozo) => {
        errores += trozo;
      });
      vigilar(hijo.pid);
      try {
        // El lanzador es un hijo de con-limite.
        let lanzadorPid = null;
        await esperar(async () => {
          const { listarProcesos } = await import('../lib/procesos.mjs');
          const lista = await listarProcesos();
          const encontrado = lista.find(
            (proceso) =>
              proceso.ppid === hijo.pid && /lanzador\.mjs/.test(proceso.comando || ''),
          );
          if (encontrado) lanzadorPid = encontrado.pid;
          return lanzadorPid !== null;
        }, { limiteMs: 20000, descripcion: 'que aparezca el lanzador' });
        vigilar(lanzadorPid);
        assert.equal(await matarSolo(lanzadorPid), true, 'no se pudo matar al lanzador');
        await new Promise((resolver, rechazar) => {
          const limite = setTimeout(() => rechazar(new Error('con-limite no salio a tiempo')), 25000);
          hijo.on('close', (valor) => {
            clearTimeout(limite);
            resolver(valor);
          });
        });
        assert.ok(
          existsSync(path.join(estado, 'termino-solo')),
          `quedo un temporizador vivo y con-limite tuvo que forzar su salida: ${errores}`,
        );
        // 1 s despues de que sale, la carpeta de estado no tiene registros.
        await dormir(1000);
        const registros = (await fsp.readdir(estado)).filter((nombre) =>
          /^\d+-\d+\.json$/.test(nombre),
        );
        assert.deepEqual(registros, [], `quedaron registros: ${JSON.stringify(registros)}`);
      } finally {
        if (await estaVivo(hijo.pid)) await matarSolo(hijo.pid);
        if (existsSync(archivoPid)) {
          const pid = Number(readFileSync(archivoPid, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0 && (await estaVivo(pid))) await matarSolo(pid);
        }
      }
    });
  },
);

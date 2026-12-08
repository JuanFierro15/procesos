// Pruebas del Job Object de Windows: C1 a C10 de criterios.md.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CON_LIMITE,
  RAIZ,
  buscarPidConComando,
  borrarEstado,
  crearEstado,
  durmiente,
  ejecutarArchivo,
  entorno,
  escribirScript,
  esperar,
  esperarCierre,
  estaVivo,
  limpiarVigilados,
  matarArbol,
  matarSolo,
  procesos,
  puertoLibre,
  puertoResponde,
  vigilar,
} from './ayudas.mjs';
import { iniciarJob } from '../lib/procesos.mjs';

const WIN = process.platform === 'win32';
const LANZADOR = path.join(RAIZ, 'lib', 'lanzador.mjs');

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

// El comando lanza al intermediario, espera el archivo de PID del nieto y sale 0.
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

// El comando lanza al intermediario y despues sigue vivo 60 s.
const COMANDO_DUERME = `
import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, [process.argv[2], process.argv[3], process.argv[4]]);
setInterval(() => {}, 1000);
`;

const ESCRIBE_PID_DUERME = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

const SALE_7 = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
process.exit(7);
`;

const ESCRIBE_PPID = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.ppid));
`;

const SERVIDOR = `
import http from 'node:http';
import { writeFileSync } from 'node:fs';
const puerto = Number(process.argv[2]);
writeFileSync(process.argv[3], String(process.pid));
const servidor = http.createServer((peticion, respuesta) => respuesta.end('ok'));
servidor.listen(puerto, '127.0.0.1');
setInterval(() => {}, 1000);
`;

const INTERMEDIO = `
import { spawn } from 'node:child_process';
const hijo = spawn(process.execPath, process.argv.slice(2), {
  stdio: 'inherit',
  windowsHide: true,
});
hijo.on('exit', (codigo) => process.exit(codigo ?? 0));
`;

const hayBash = (() => {
  try {
    return spawnSync('bash', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();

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

async function crearArbol(estado) {
  const archivoPid = path.join(estado, 'nieto.pid');
  const nieto = await escribirScript(estado, 'nieto.mjs', NIETO);
  const medio = await escribirScript(estado, 'medio.mjs', MEDIO);
  const comando = await escribirScript(estado, 'comando.mjs', COMANDO);
  const comandoDuerme = await escribirScript(estado, 'comando-duerme.mjs', COMANDO_DUERME);
  return { archivoPid, nieto, medio, comando, comandoDuerme };
}

async function leerPid(archivo) {
  await esperar(
    () => existsSync(archivo) && readFileSync(archivo, 'utf8').trim() !== '',
    { limiteMs: 20000, descripcion: `que exista ${path.basename(archivo)}` },
  );
  return Number(readFileSync(archivo, 'utf8').trim());
}

async function esperarHijo(ppid, patron, descripcion) {
  let encontrado = null;
  await esperar(
    async () => {
      encontrado = await buscarPidConComando(patron, { ppid });
      return encontrado !== null;
    },
    { limiteMs: 20000, intervaloMs: 100, descripcion },
  );
  return encontrado;
}

test(
  'C1: iniciarJob asigna, cierra y respeta PROCESOS_SIN_JOB y FALLA_JOB',
  { skip: !WIN, timeout: 90000 },
  async () => {
    const previoSin = process.env.PROCESOS_SIN_JOB;
    const previoFalla = process.env.PROCESOS_PRUEBA_FALLA_JOB;
    let dormilon = null;
    try {
      delete process.env.PROCESOS_SIN_JOB;
      delete process.env.PROCESOS_PRUEBA_FALLA_JOB;
      let avisos = 0;
      const job = await iniciarJob({ onAviso: () => { avisos++; } });
      assert.ok(job, 'iniciarJob devolvio null en Windows');
      assert.equal(typeof job.pid, 'number');
      assert.equal(typeof job.asignar, 'function');
      assert.equal(typeof job.cerrar, 'function');
      try {
        dormilon = durmiente();
        vigilar(dormilon.pid);
        assert.equal(await job.asignar(dormilon.pid), true);
        assert.equal(await job.asignar(2147483000), false);
        const quedaban = await job.cerrar();
        assert.ok(Array.isArray(quedaban), `cerrar devolvio ${JSON.stringify(quedaban)}`);
        assert.ok(quedaban.includes(dormilon.pid), `cerrar devolvio ${JSON.stringify(quedaban)}`);
        await esperar(async () => !(await estaVivo(dormilon.pid)), {
          limiteMs: 5000,
          descripcion: 'que el proceso asignado muera al cerrar el job',
        });
        assert.equal(await job.cerrar(), null);
        await esperar(async () => !(await estaVivo(job.pid)), {
          limiteMs: 5000,
          descripcion: 'que el ayudante termine',
        });
      } finally {
        if (dormilon && (await estaVivo(dormilon.pid))) await matarArbol(dormilon.pid);
      }

      // PROCESOS_SIN_JOB: null y ningun guardian nuevo.
      process.env.PROCESOS_SIN_JOB = '1';
      const antes = await procesos();
      const guardianesAntes = new Set(
        antes.filter((proceso) => /guardian\.ps1/.test(proceso.comando || '')).map((proceso) => proceso.pid),
      );
      const sinJob = await iniciarJob({ onAviso: () => { avisos++; } });
      assert.equal(sinJob, null);
      const despues = await procesos();
      const nuevos = despues.filter(
        (proceso) => /guardian\.ps1/.test(proceso.comando || '') && !guardianesAntes.has(proceso.pid),
      );
      assert.deepEqual(nuevos.map((proceso) => proceso.pid), []);
      delete process.env.PROCESOS_SIN_JOB;

      // PROCESOS_PRUEBA_FALLA_JOB: null y un aviso.
      process.env.PROCESOS_PRUEBA_FALLA_JOB = '1';
      avisos = 0;
      const falla = await iniciarJob({ onAviso: () => { avisos++; } });
      assert.equal(falla, null);
      assert.equal(avisos, 1);
    } finally {
      if (previoSin === undefined) delete process.env.PROCESOS_SIN_JOB;
      else process.env.PROCESOS_SIN_JOB = previoSin;
      if (previoFalla === undefined) delete process.env.PROCESOS_PRUEBA_FALLA_JOB;
      else process.env.PROCESOS_PRUEBA_FALLA_JOB = previoFalla;
    }
  },
);

test(
  'C2: cierra al nieto de un intermediario que el observador no vio',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const arbol = await crearArbol(estado);
      const log = path.join(estado, 'log.txt');
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--log',
          log,
          '--',
          process.execPath,
          arbol.comando,
          arbol.medio,
          arbol.nieto,
          arbol.archivoPid,
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(resultado.codigo, 0, resultado.errores);
      const pidNieto = await leerPid(arbol.archivoPid);
      vigilar(pidNieto);
      await esperar(async () => !(await estaVivo(pidNieto)), {
        limiteMs: 5000,
        descripcion: `que el nieto ${pidNieto} quede muerto`,
      });
      const contenido = await fsp.readFile(log, 'utf8');
      const lineas = contenido.trimEnd().split(/\r?\n/);
      assert.match(
        lineas[lineas.length - 1],
        /^\[con-limite\] fin codigo=0 segundos=\d+ cerrados=1$/,
      );
    });
  },
);

test(
  'C3: cierra el servidor que bash deja huerfano tras un intermediario',
  { skip: !WIN || !hayBash, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const servidor = await escribirScript(estado, 'servidor.mjs', SERVIDOR);
      const archivoPid = path.join(estado, 'servidor.pid');
      const puerto = await puertoLibre();
      const exec = process.execPath;
      const comprobar = `"${exec}" -e "const s=require('net').connect(${puerto},'127.0.0.1');s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1))"`;
      const guion = `("${exec}" "${servidor}" ${puerto} "${archivoPid}" &); for i in $(seq 1 200); do if ${comprobar}; then exit 0; fi; sleep 0.1; done; exit 1`;
      try {
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          ['--', 'bash', '-c', guion],
          { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
        );
        assert.equal(resultado.codigo, 0, resultado.errores);
        await esperar(async () => !(await puertoResponde(puerto)), {
          limiteMs: 5000,
          descripcion: `que el puerto ${puerto} deje de responder`,
        });
      } finally {
        if (existsSync(archivoPid)) {
          const pid = Number(readFileSync(archivoPid, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0) {
            vigilar(pid);
            if (await estaVivo(pid)) await matarArbol(pid);
          }
        }
      }
    });
  },
);

test(
  'C4: con el tiempo agotado cierra el arbol y sale con 124',
  { skip: !WIN, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const arbol = await crearArbol(estado);
      const log = path.join(estado, 'log-tiempo.txt');
      const resultado = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--minutos',
          '0.05',
          '--log',
          log,
          '--',
          process.execPath,
          arbol.comandoDuerme,
          arbol.medio,
          arbol.nieto,
          arbol.archivoPid,
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(resultado.codigo, 124, resultado.errores);
      const pidNieto = await leerPid(arbol.archivoPid);
      vigilar(pidNieto);
      await esperar(async () => !(await estaVivo(pidNieto)), {
        limiteMs: 5000,
        descripcion: `que el nieto ${pidNieto} quede muerto`,
      });
      const contenido = await fsp.readFile(log, 'utf8');
      assert.ok(contenido.includes('[con-limite] tiempo agotado tras 0.05 min'));
    });
  },
);

test(
  'C5: si matan a con-limite de golpe, el job se lleva al nieto',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      // Caso A: taskkill /F solo a con-limite.
      const arbol = await crearArbol(estado);
      const primera = lanzar(
        CON_LIMITE,
        ['--', process.execPath, arbol.comandoDuerme, arbol.medio, arbol.nieto, arbol.archivoPid],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
      );
      vigilar(primera.hijo.pid);
      let pidNieto = null;
      try {
        pidNieto = await leerPid(arbol.archivoPid);
        vigilar(pidNieto);
        assert.equal(await matarSolo(primera.hijo.pid), true);
        await esperar(async () => !(await estaVivo(pidNieto)), {
          limiteMs: 10000,
          descripcion: `que el nieto ${pidNieto} muera tras matar a con-limite`,
        });
      } finally {
        if (await estaVivo(primera.hijo.pid)) await matarArbol(primera.hijo.pid);
        if (pidNieto && (await estaVivo(pidNieto))) await matarArbol(pidNieto);
      }

      // Caso B: taskkill /T /F al node intermedio que lanzo con-limite.
      const arbolB = await crearArbol(estado);
      const intermedio = await escribirScript(estado, 'intermedio.mjs', INTERMEDIO);
      const segunda = lanzar(
        intermedio,
        [
          CON_LIMITE,
          '--',
          process.execPath,
          arbolB.comandoDuerme,
          arbolB.medio,
          arbolB.nieto,
          arbolB.archivoPid,
        ],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
      );
      vigilar(segunda.hijo.pid);
      let pidNietoB = null;
      try {
        pidNietoB = await leerPid(arbolB.archivoPid);
        vigilar(pidNietoB);
        await matarArbol(segunda.hijo.pid);
        await esperar(async () => !(await estaVivo(pidNietoB)), {
          limiteMs: 10000,
          descripcion: `que el nieto ${pidNietoB} muera tras matar al padre`,
        });
      } finally {
        if (await estaVivo(segunda.hijo.pid)) await matarArbol(segunda.hijo.pid);
        if (pidNietoB && (await estaVivo(pidNietoB))) await matarArbol(pidNietoB);
      }
    });
  },
);

test(
  'C6: si muere el ayudante, el comando muere y con-limite sale 1 con el aviso',
  { skip: !WIN, timeout: 90000 },
  async () => {
    await conEstado(async (estado) => {
      const comando = await escribirScript(estado, 'escribe-pid.mjs', ESCRIBE_PID_DUERME);
      const archivoPid = path.join(estado, 'comando.pid');
      const { hijo, salida, cerrado } = lanzar(
        CON_LIMITE,
        ['--', process.execPath, comando, archivoPid],
        entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }),
      );
      vigilar(hijo.pid);
      let pidComando = null;
      try {
        pidComando = await leerPid(archivoPid);
        vigilar(pidComando);
        const ayudante = await esperarHijo(hijo.pid, /guardian\.ps1/, 'que aparezca el ayudante');
        assert.equal(await matarSolo(ayudante.pid), true);
        const codigo = await esperarCierre(cerrado, {
          limiteMs: 30000,
          descripcion: 'que con-limite termine',
        });
        assert.equal(codigo, 1, salida.errores);
        assert.ok(
          salida.errores.includes(
            '[con-limite] el comando termino sin informar su codigo (job cerrado desde fuera)',
          ),
          salida.errores,
        );
        await esperar(async () => !(await estaVivo(pidComando)), {
          limiteMs: 5000,
          descripcion: `que el comando ${pidComando} quede muerto`,
        });
      } finally {
        if (await estaVivo(hijo.pid)) await matarArbol(hijo.pid);
        if (pidComando && (await estaVivo(pidComando))) await matarArbol(pidComando);
      }
    });
  },
);

test(
  'C7: no se cuelga si matan al ayudante o al lanzador en la ventana de asignacion',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const sale7 = await escribirScript(estado, 'sale-7.mjs', SALE_7);
      const env = entorno(estado, {
        PROCESOS_PRUEBA_SIN_OBSERVADOR: '1',
        PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS: '3000',
      });

      // Caso A: matan al ayudante en la ventana. El comando corre y sale 7.
      const primera = lanzar(
        CON_LIMITE,
        ['--', process.execPath, sale7, path.join(estado, 'sale7.pid')],
        env,
      );
      vigilar(primera.hijo.pid);
      try {
        await esperarHijo(primera.hijo.pid, /lanzador\.mjs/, 'que aparezca el lanzador');
        const ayudante = await esperarHijo(primera.hijo.pid, /guardian\.ps1/, 'que aparezca el ayudante');
        assert.equal(await matarSolo(ayudante.pid), true);
        const codigo = await esperarCierre(primera.cerrado, {
          limiteMs: 30000,
          descripcion: 'que con-limite termine tras matar al ayudante',
        });
        assert.equal(codigo, 7, primera.salida.errores);
        assert.ok(
          primera.salida.errores.includes(
            '[con-limite] no se pudo asignar el comando al job: sin respuesta',
          ),
          primera.salida.errores,
        );
      } finally {
        if (await estaVivo(primera.hijo.pid)) await matarArbol(primera.hijo.pid);
      }

      // Caso B: matan al lanzador en la ventana. El comando nunca se lanza.
      const archivoPid = path.join(estado, 'nunca.pid');
      const segunda = lanzar(
        CON_LIMITE,
        ['--', process.execPath, sale7, archivoPid],
        env,
      );
      vigilar(segunda.hijo.pid);
      try {
        const lanzador = await esperarHijo(segunda.hijo.pid, /lanzador\.mjs/, 'que aparezca el lanzador');
        assert.equal(await matarSolo(lanzador.pid), true);
        const codigo = await esperarCierre(segunda.cerrado, {
          limiteMs: 30000,
          descripcion: 'que con-limite termine tras matar al lanzador',
        });
        assert.notEqual(codigo, 0, segunda.salida.errores);
        assert.equal(existsSync(archivoPid), false, 'el comando se lanzo igual');
      } finally {
        if (await estaVivo(segunda.hijo.pid)) await matarArbol(segunda.hijo.pid);
        if (existsSync(archivoPid)) {
          const pid = Number(readFileSync(archivoPid, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0 && (await estaVivo(pid))) await matarArbol(pid);
        }
      }
    });
  },
);

test(
  'C8: sin job avisa y corre como hoy; con job el padre del comando es el lanzador',
  { skip: !WIN, timeout: 120000 },
  async () => {
    await conEstado(async (estado) => {
      const falla = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, '-e', "console.log('hola'); process.exit(3)"],
        { env: entorno(estado, { PROCESOS_PRUEBA_FALLA_JOB: '1' }) },
      );
      assert.equal(falla.codigo, 3, falla.errores);
      assert.equal(falla.salida.trim(), 'hola');
      const lineasJob = falla.errores
        .split(/\r?\n/)
        .filter((linea) => linea.includes('job'));
      assert.deepEqual(lineasJob, [
        '[con-limite] job no disponible: se sigue solo con el observador',
      ]);

      const ppid = await escribirScript(estado, 'ppid.mjs', ESCRIBE_PPID);
      const archivoSinJob = path.join(estado, 'ppid-sin-job.txt');
      const sinJob = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, ppid, archivoSinJob],
        { env: entorno(estado, { PROCESOS_SIN_JOB: '1' }) },
      );
      assert.equal(sinJob.codigo, 0, sinJob.errores);
      assert.doesNotMatch(sinJob.errores, /job/i);
      assert.equal(Number(readFileSync(archivoSinJob, 'utf8').trim()), sinJob.pid);

      const archivoConJob = path.join(estado, 'ppid-con-job.txt');
      const conJob = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, ppid, archivoConJob],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(conJob.codigo, 0, conJob.errores);
      const ppidReal = Number(readFileSync(archivoConJob, 'utf8').trim());
      assert.notEqual(ppidReal, conJob.pid);
      assert.ok(ppidReal > 0);
    });
  },
);

test(
  'C9: con job se mantienen codigos, argumentos, shell, salida grande y stdin cerrado',
  { skip: !WIN, timeout: 180000 },
  async () => {
    await conEstado(async (estado) => {
      for (const esperado of [0, 3, 255]) {
        const resultado = await ejecutarArchivo(
          CON_LIMITE,
          ['--', process.execPath, '-e', `process.exit(${esperado})`],
          { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
        );
        assert.equal(resultado.codigo, esperado, resultado.errores);
      }

      const inexistente = await ejecutarArchivo(
        CON_LIMITE,
        ['--', 'comando-que-no-existe-xyz', 'arg'],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(inexistente.codigo, 127, inexistente.errores);
      assert.match(inexistente.errores, /\[con-limite\] error del comando: .*/);

      const args = await escribirScript(
        estado,
        'args.mjs',
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      );
      const argumento = 'a b "c" tildes-ñandú %PATH% fin\\';
      const conArgs = await ejecutarArchivo(
        CON_LIMITE,
        ['--', process.execPath, args, argumento],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(conArgs.codigo, 0, conArgs.errores);
      assert.deepEqual(JSON.parse(conArgs.salida), [argumento]);

      const shell = await ejecutarArchivo(
        CON_LIMITE,
        ['--', 'echo hola-shell'],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(shell.codigo, 0, shell.errores);
      assert.match(shell.salida, /hola-shell/);

      const log = path.join(estado, 'log-grande.txt');
      const grande = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--log',
          log,
          '--',
          process.execPath,
          '-e',
          "process.stdout.write('x'.repeat(2097152));",
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(grande.codigo, 0, grande.errores);
      const contenido = await fsp.readFile(log, 'utf8');
      assert.ok(contenido.startsWith('x'.repeat(2097152)), `el log mide ${contenido.length}`);
      assert.match(
        contenido,
        /\[con-limite\] fin codigo=0 segundos=\d+ cerrados=0\r?\n$/,
      );

      const cerrada = await ejecutarArchivo(
        CON_LIMITE,
        [
          '--',
          process.execPath,
          '-e',
          "process.stdin.resume(); process.stdin.on('end', () => { console.log('entrada-cerrada'); process.exit(0); });",
        ],
        { env: entorno(estado, { PROCESOS_PRUEBA_SIN_OBSERVADOR: '1' }) },
      );
      assert.equal(cerrada.codigo, 0, cerrada.errores);
      assert.match(cerrada.salida, /entrada-cerrada/);
    });
  },
);

function ejecutarLanzador(argumentos, { entrada }) {
  return new Promise((resolver) => {
    const hijo = spawn(process.execPath, [LANZADOR, ...argumentos], {
      cwd: RAIZ,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let fd3 = '';
    let salida = '';
    let errores = '';
    hijo.stdio[3].setEncoding('utf8');
    hijo.stdio[3].on('data', (trozo) => {
      fd3 += trozo;
    });
    hijo.stdout.setEncoding('utf8');
    hijo.stderr.setEncoding('utf8');
    hijo.stdout.on('data', (trozo) => {
      salida += trozo;
    });
    hijo.stderr.on('data', (trozo) => {
      errores += trozo;
    });
    hijo.on('close', (codigo) => {
      resolver({ codigo: codigo === null ? -1 : codigo, fd3, salida, errores });
    });
    hijo.stdin.end(entrada);
  });
}

test(
  'C10: el lanzador sin byte en stdin no lanza nada y con byte informa el codigo',
  { skip: !WIN, timeout: 60000 },
  async () => {
    await conEstado(async (estado) => {
      const marca = path.join(estado, 'marca.txt');
      const crea = `require('fs').writeFileSync(${JSON.stringify(marca)}, 'x')`;
      const sinByte = await ejecutarLanzador([process.execPath, '-e', crea], { entrada: '' });
      assert.equal(sinByte.codigo, 125, sinByte.errores);
      assert.equal(existsSync(marca), false);

      const conByte = await ejecutarLanzador([process.execPath, '-e', crea], { entrada: 'x' });
      assert.equal(conByte.codigo, 0, conByte.errores);
      assert.equal(existsSync(marca), true);
      assert.match(conByte.fd3, /(^|\r?\n)codigo 0(\r?\n|$)/);
    });
  },
);

// Pruebas del verificador para el bloque q2-limites-posix.
// Valores escritos a mano a partir de los criterios, con datos distintos de
// los del implementador cuando aplica.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  armarArbol,
  cerrarArbolPosix,
  esNavegadorHeadless,
  listarPosix,
  parsearComm,
  parsearPs,
} from '../lib/procesos.mjs';

const proceso = (pid, ppid, inicioMs, extra = {}) => ({
  pid,
  ppid,
  nombre: 'n',
  comando: 'c',
  inicioMs,
  ...extra,
});

test('C1/C2/C4: tolerancia de la raiz con datos del verificador', () => {
  const raiz = { pid: 7, inicioMs: 20000 };
  const observados = [proceso(7, 1, 20000), proceso(8, 7, 19000), proceso(9, 8, 19000)];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 1000 }).map((p) => p.pid),
    [8, 9],
  );
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 0 }).map((p) => p.pid),
    [],
  );
  const enElLimite = [proceso(7, 1, 20000), proceso(8, 7, 19000)];
  const unMsAntes = [proceso(7, 1, 20000), proceso(8, 7, 18999)];
  assert.deepEqual(
    armarArbol({ raiz, procesos: enElLimite, toleranciaRaizMs: 1000 }).map((p) => p.pid),
    [8],
  );
  assert.deepEqual(
    armarArbol({ raiz, procesos: unMsAntes, toleranciaRaizMs: 1000 }).map((p) => p.pid),
    [],
  );
});

test('C4: PID reutilizado con tolerancia no une la cadena vieja', () => {
  const raiz = { pid: 15, inicioMs: 9000 };
  const observados = [
    proceso(15, 1, 2000),
    proceso(25, 15, 3000),
    proceso(15, 1, 9000),
  ];
  assert.deepEqual(armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 1000 }), []);
});

test('C3: la tolerancia grande no se aplica a eslabones que no son la raiz', () => {
  const raiz = { pid: 7, inicioMs: 5000 };
  const observados = [proceso(7, 1, 5000), proceso(80, 7, 6000), proceso(90, 80, 5500)];
  assert.deepEqual(
    armarArbol({ raiz, procesos: observados, toleranciaRaizMs: 5000 }).map((p) => p.pid),
    [80],
  );
});

test('C6: parsearComm ignora lineas sin pid numerico y lineas solo con pid', () => {
  const nombres = parsearComm('abc sin pid\n   42\n 43 foo bar  \n\nx 99 y\n');
  assert.ok(nombres instanceof Map);
  assert.equal(nombres.size, 1);
  assert.equal(nombres.get(43), 'foo bar');
  assert.equal(nombres.has(99), false);
  assert.equal(nombres.has(42), false);
});

test('C7: parsearPs con comm sin ruta y con pid fuera del mapa', () => {
  const linea =
    '  55     1 Fri Dec 18 10:20:00 2026 Google Chrome --headless\n' +
    '  56     1 Fri Dec 18 10:20:00 2026 /usr/bin/node index.mjs\n';
  const nombres = parsearComm('  55 Google Chrome\n');
  const procesos = parsearPs(linea, nombres);
  assert.equal(procesos[0].nombre, 'Google Chrome');
  assert.equal(procesos[1].nombre, 'node');
});

test('C8: esNavegadorHeadless con nombres de macOS del verificador', () => {
  for (const nombre of ['Google Chrome', 'google CHROME', 'Google Chrome for Testing', 'microsoft edge', 'Chromium']) {
    assert.equal(
      esNavegadorHeadless({ nombre, comando: `${nombre} --headless` }),
      true,
      nombre,
    );
  }
  for (const nombre of ['Microsoft Edge Helper', 'Google']) {
    assert.equal(
      esNavegadorHeadless({ nombre, comando: `${nombre} --headless` }),
      false,
      nombre,
    );
  }
  assert.equal(
    esNavegadorHeadless({ nombre: 'Google Chrome', comando: 'Google Chrome --type=zygote --headless' }),
    false,
  );
});

test('C9: listarPosix sigue sin nombres cuando ps comm no responde', async () => {
  const ejecutarFn = async (programa, argumentos) => {
    if (argumentos.includes('pid=,ppid=,lstart=,args=')) {
      return '  77     1 Fri Dec 18 10:20:00 2026 /usr/bin/node srv.mjs\n';
    }
    if (argumentos.includes('pid=,comm=')) {
      throw new Error('ps comm colgado');
    }
    throw new Error('no deberia llegar');
  };
  const procesos = await listarPosix(ejecutarFn);
  assert.equal(procesos.length, 1);
  assert.equal(procesos[0].nombre, 'node');
});

test('C10/C11: cerrarArbolPosix mata cada pid una vez y no mata a los ajenos', async () => {
  const lista = [
    proceso(100, 1, 1000),
    proceso(101, 100, 1100),
    proceso(102, 101, 1200),
    proceso(103, 100, 1300),
    proceso(200, 1, 1500),
    proceso(201, 200, 1600),
  ];
  const muertos = [];
  let llamadasLista = 0;
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => {
      llamadasLista++;
      return lista;
    },
    matar: (p) => muertos.push(p),
  });
  assert.equal(resultado, true);
  assert.equal(llamadasLista, 1);
  assert.deepEqual(muertos, [100, 101, 102, 103]);
  assert.equal(muertos.includes(200), false);
  assert.equal(muertos.includes(201), false);
});

test('C11: si matar la raiz lanza igual mata a los descendientes y devuelve false', async () => {
  const lista = [proceso(100, 1, 1000), proceso(101, 100, 1100), proceso(102, 101, 1200)];
  const muertos = [];
  const resultado = await cerrarArbolPosix(100, {
    listar: async () => lista,
    matar: (p) => {
      muertos.push(p);
      if (p === 100) throw new Error('ESRCH');
    },
  });
  assert.equal(resultado, false);
  assert.deepEqual(muertos, [100, 101, 102]);
});

test('C12: pid invalido no toca nada y process.pid profundo no se mata', async () => {
  let llamadas = 0;
  assert.equal(await cerrarArbolPosix('100', { listar: async () => { llamadas++; return []; }, matar: () => { llamadas++; } }), false);
  assert.equal(await cerrarArbolPosix(-1, { listar: async () => { llamadas++; return []; }, matar: () => { llamadas++; } }), false);
  assert.equal(llamadas, 0);

  const lista = [
    proceso(300, 1, 1000),
    proceso(301, 300, 1100),
    proceso(process.pid, 301, 1200),
  ];
  const muertos = [];
  const resultado = await cerrarArbolPosix(300, {
    listar: async () => lista,
    matar: (p) => muertos.push(p),
  });
  assert.equal(resultado, true);
  assert.deepEqual(muertos, [300, 301]);
  assert.equal(muertos.includes(process.pid), false);
});

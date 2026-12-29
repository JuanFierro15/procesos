// Lo que otro programa le hace a un registro entre que huerfanos.mjs lo lee y lo borra.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { HUERFANOS, borrarEstado, crearEstado, entorno, escribirRegistroFalso, registrosDe } from './ayudas.mjs';

const T = 1_800_000_000_000;
const proceso = (pid, nombre) => ({ pid, ppid: 100, nombre, comando: `node ${nombre}.mjs`, inicioMs: T + pid });
const PRIMERO = proceso(200, 'primero');
const SEGUNDO = proceso(300, 'segundo');
const OTRO = { pid: 1, ppid: 0, nombre: 'init', comando: 'init', inicioMs: 1 };
const registro = (descendientes, pid = 100) => ({
  version: 2, pid, inicioMs: T, comando: 'node trabajo.mjs', etiqueta: '', descendientes,
});

const PRECARGA = `
  import { registerHooks } from 'node:module';
  registerHooks({
    resolve: (cual, contexto, seguir) =>
      cual === './lib/procesos.mjs'
        ? { url: ${JSON.stringify(new URL('./sistema-simulado.mjs', import.meta.url).href)}, shortCircuit: true }
        : seguir(cual, contexto),
  });`;

function cerrar(estado, vivos, alListar) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(PRECARGA)}`, HUERFANOS, '--cerrar'],
    {
      encoding: 'utf8',
      env: entorno(estado, { SIMULADOS: JSON.stringify([OTRO, ...vivos]), AL_LISTAR: JSON.stringify(alListar ?? null) }),
      windowsHide: true,
      timeout: 60000,
    },
  );
  assert.equal(status, 0, stderr);
  return { salida: stdout, errores: stderr };
}

// Un registro que nombra a PRIMERO, y lo que le pasa mientras huerfanos.mjs corre.
async function conRegistro(probar) {
  const estado = await crearEstado();
  try {
    await probar(estado, await escribirRegistroFalso(estado, registro([PRIMERO])));
  } finally {
    await borrarEstado(estado);
  }
}

const pidsAnotados = async (estado) =>
  (await registrosDe(estado)).map(({ datos }) => datos.descendientes.map(({ pid }) => pid));

for (const [caso, vivos, cerrados] of [
  ['sin nada que cerrar', [SEGUNDO], ''],
  ['despues de cerrar a otro', [PRIMERO, SEGUNDO], 'se cierra 200\n'],
]) {
  test(`--cerrar conserva el registro si nombra a uno nuevo, ${caso}`, () =>
    conRegistro(async (estado, archivo) => {
      const texto = JSON.stringify(registro([PRIMERO, SEGUNDO]));
      assert.deepEqual(cerrar(estado, vivos, { archivo, texto }), {
        salida: `${cerrados}cerrados: ${cerrados ? 1 : 0}\n`,
        errores: 'siguen vivos y su registro queda: 300 segundo\n',
      });
      assert.deepEqual(await pidsAnotados(estado), [[200, 300]]);

      // El siguiente ya lo conoce: lo cierra y borra el registro.
      assert.deepEqual(cerrar(estado, [SEGUNDO]), { salida: 'se cierra 300\ncerrados: 1\n', errores: '' });
      assert.deepEqual(await pidsAnotados(estado), []);
    }));
}

test('--cerrar borra el registro si el nuevo que nombra ya murio', () =>
  conRegistro(async (estado, archivo) => {
    const texto = JSON.stringify(registro([PRIMERO, SEGUNDO]));
    assert.deepEqual(cerrar(estado, [], { archivo, texto }), { salida: 'cerrados: 0\n', errores: '' });
    assert.deepEqual(await pidsAnotados(estado), []);
  }));

test('--cerrar sigue con los demas registros si uno desaparece o no se puede leer', async () => {
  for (const [texto, errores, quedan] of [
    [undefined, /^$/, 0],
    ['{ a medias', /^no se pudo volver a leer .*100-1800000000000\.json; queda: .*JSON.*\n$/, 1],
  ]) {
    await conRegistro(async (estado, archivo) => {
      await escribirRegistroFalso(estado, registro([], 101));
      const r = cerrar(estado, [], { archivo, texto });
      assert.equal(r.salida, 'cerrados: 0\n');
      assert.match(r.errores, errores);
      assert.deepEqual((await registrosDe(estado)).map((uno) => uno.archivo), quedan ? [archivo] : []);
    });
  }
});

// Utilidades compartidas por las pruebas.
//
// Las que miran o cierran procesos no aceptan un PID suelto: Windows los reutiliza,
// y podria ser ya de un programa ajeno. Aceptan el ChildProcess que lanzo la prueba,
// una identidad creada aqui o el job de arrancarJob.

import { ChildProcess, spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  cerrarPorIdentidad,
  crearPropios,
  esWindows,
  iniciarJob,
  listarProcesos,
  MARGEN_RELOJ_MS,
  mismaIdentidad,
  propiosDe,
  TOLERANCIA_INICIO_MS,
} from '../lib/procesos.mjs';

export const RAIZ = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const CON_LIMITE = path.join(RAIZ, 'con-limite.mjs');
export const HUERFANOS = path.join(RAIZ, 'huerfanos.mjs');

// Para lanzar con-limite con la ventana de asignacion abierta (ventana.mjs):
// los argumentos de node y el entorno.
export const CON_LIMITE_EN_VENTANA = [
  '--import',
  pathToFileURL(path.join(RAIZ, 'pruebas', 'ventana.mjs')).href,
  CON_LIMITE,
];
export function entornoVentana(estado) {
  return { PROCESOS_PRUEBA_VENTANA: estado, PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS: '86400000' };
}

const vigilados = new Set();
const estados = [];
const identidades = new WeakSet();
const jobs = new WeakMap(); // job -> identidad de su ayudante

export async function crearEstado() {
  const estado = await fsp.mkdtemp(path.join(os.tmpdir(), 'procesos-prueba-'));
  estados.push(estado);
  return estado;
}

export function entorno(estado, extra = {}) {
  return {
    ...process.env,
    PROCESOS_ESTADO: estado,
    PROCESOS_POLL_MS: '200',
    PROCESOS_EDAD_NAVEGADOR_MIN: '1000000',
    ...extra,
  };
}

export function dormir(ms) {
  return new Promise((resolver) => setTimeout(resolver, ms));
}

export async function esperar(condicion, { limiteMs = 25000, intervaloMs = 100, descripcion = 'la condicion' } = {}) {
  const inicio = Date.now();
  for (;;) {
    if (await condicion()) return true;
    if (Date.now() - inicio >= limiteMs) {
      throw new Error(`se agoto el tiempo esperando ${descripcion}`);
    }
    await dormir(intervaloMs);
  }
}

export async function procesos() {
  return listarProcesos();
}

export async function listarConReintento(listar = listarProcesos, intentos = 3) {
  let ultimoError = null;
  for (let intento = 0; intento < intentos; intento++) {
    try {
      return await listar();
    } catch (error) {
      ultimoError = error;
    }
  }
  throw ultimoError;
}

// Una identidad es { pid, inicioMs, ppid, nombre, comando }, tomada de una lista, o
// { pid, vistoMs }: quien tenia ese PID en ese momento.
function crearIdentidad(datos) {
  const identidad = Object.freeze({ ...datos });
  identidades.add(identidad);
  return identidad;
}

// El ChildProcess o la identidad de `quien`. Todo lo demas lanza.
function comprobar(quien) {
  if (quien instanceof ChildProcess || identidades.has(quien)) return quien;
  if (jobs.has(quien)) return jobs.get(quien);
  throw new TypeError('se espera un ChildProcess, una identidad de ayudas.mjs o un job de arrancarJob');
}

function margenMs() {
  return esWindows() ? MARGEN_RELOJ_MS : TOLERANCIA_INICIO_MS;
}

// Quien tenia el PID en vistoMs empezo antes de ese momento: dos procesos no tienen
// el mismo PID a la vez.
function coincide(proceso, identidad) {
  if (identidad.vistoMs === undefined) return mismaIdentidad(proceso, identidad);
  return proceso.pid === identidad.pid && proceso.inicioMs <= identidad.vistoMs + margenMs();
}

// Mientras Node no avisa su fin tiene abierto el proceso, y nadie mas recibe su PID.
function sinTerminar(hijo) {
  return hijo.exitCode === null && hijo.signalCode === null;
}

// Los que puede haber lanzado la prueba: ni ella, ni sus antepasados, ni quien
// empezo antes. Los antepasados van aparte porque en Linux el margen los deja pasar.
// Si uno ya murio, su PID puede ser de un hijo de la prueba, que empezo despues. Si es
// de un nieto no se distingue de un antepasado con la hora mal: no se toca.
function dePrueba(lista) {
  const propios = propiosDe(process.pid, lista);
  const yo = lista.find((proceso) => proceso.pid === process.pid);
  const esHijo = ({ ppid, inicioMs }) => ppid === process.pid && inicioMs > yo.inicioMs + margenMs();
  const esPropio = (proceso) =>
    proceso.pid === process.pid || (propios.has(proceso.pid) && !esHijo(proceso));
  const desdeMs = performance.timeOrigin - margenMs();
  return lista.filter((proceso) => !esPropio(proceso) && proceso.inicioMs >= desdeMs);
}

async function listarDePrueba() {
  return dePrueba(await listarConReintento());
}

// Se llama despues de listar: si un ChildProcess termino mientras tanto, el de la
// lista puede ser otro.
function buscarEnLista(lista, quien) {
  if (quien instanceof ChildProcess) {
    return sinTerminar(quien) ? lista.find((proceso) => proceso.pid === quien.pid) : undefined;
  }
  return lista.find((proceso) => coincide(proceso, quien));
}

// Los de `quienes` que estan en la lista y, despues, sus descendientes.
function arbolEnLista(lista, quienes) {
  const { propios, agregarLista } = crearPropios();
  for (const quien of quienes) {
    const proceso = buscarEnLista(lista, quien);
    if (proceso) propios.set(proceso.pid, proceso);
  }
  agregarLista(lista);
  return [...propios.values()];
}

export async function buscarProceso(quien) {
  const este = comprobar(quien);
  const proceso = buscarEnLista(await listarDePrueba(), este);
  return proceso ? crearIdentidad(proceso) : null;
}

// El primero del arbol de `raiz`, sin ella, que cumple la condicion.
export async function buscarEnArbol(raiz, condicion) {
  const este = comprobar(raiz);
  const [, ...descendientes] = arbolEnLista(await listarDePrueba(), [este]);
  const proceso = descendientes.find((descendiente) => condicion(descendiente));
  return proceso ? crearIdentidad(proceso) : null;
}

// El que lleva `texto` en su comando. Se exige una carpeta de crearEstado() porque
// es unica: con otro texto podria coincidir un programa ajeno.
export async function buscarPorComando(texto) {
  if (!estados.some((estado) => texto.includes(path.basename(estado)))) {
    throw new TypeError('el texto debe incluir una carpeta de crearEstado()');
  }
  const encontrados = (await listarDePrueba()).filter((proceso) => proceso.comando.includes(texto));
  if (encontrados.length > 1) {
    throw new Error(`varios procesos llevan ese texto: ${encontrados.map(describir).join(', ')}`);
  }
  return encontrados.length === 1 ? crearIdentidad(encontrados[0]) : null;
}

// Espera el PID que escribe el mismo proceso, o su padre apenas lo lanza.
export async function leerPid(archivo) {
  let pid = 0;
  await esperar(
    async () => {
      pid = Number(await fsp.readFile(archivo, 'utf8').catch(() => ''));
      return esPid(pid);
    },
    { descripcion: `un PID en ${archivo}` },
  );
  // Redondeada: la fecha llega con decimales que no son exactos.
  return crearIdentidad({ pid, vistoMs: Math.round((await fsp.stat(archivo)).mtimeMs) });
}

export async function arrancarJob(opciones, iniciar = iniciarJob) {
  const arranque = iniciar(opciones);
  // iniciarJob lanza al ayudante antes de su primera espera: aqui ya tiene su PID.
  const vistoMs = Date.now();
  const job = await arranque;
  if (job) jobs.set(job, crearIdentidad({ pid: job.pid, vistoMs }));
  return job;
}

function esPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

// Si alguien tiene ese PID ahora, sea quien sea. Es la unica que recibe un PID.
export async function pidEnUso(pid) {
  if (!esPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

// Si el listado falla, lanza: no contesta que esta muerto.
export async function estaVivo(quien) {
  const este = comprobar(quien);
  if (este instanceof ChildProcess) return sinTerminar(este) && pidEnUso(este.pid);
  if (!(await pidEnUso(este.pid))) return false;
  const lista = await listarConReintento();
  // Pudo morir mientras se listaba.
  return lista.some((proceso) => coincide(proceso, este)) && pidEnUso(este.pid);
}

function describir({ pid, nombre }) {
  return nombre ? `PID ${pid} (${nombre})` : `PID ${pid}`;
}

// En una sola linea: el motivo puede traer varias.
function avisar(quien, error) {
  console.error(`puede haber quedado vivo: ${quien}: ${error.message.replace(/\s+/g, ' ')}`);
}

async function avisarEnUso(procesos, error) {
  for (const proceso of procesos) {
    if (await pidEnUso(proceso.pid)) avisar(describir(proceso), error);
  }
}

// Cierra a cada uno, sin sus hijos, si sigue siendo el mismo. Devuelve los que cerro.
async function cerrar(procesos) {
  let falla = null;
  const cerrados = await cerrarPorIdentidad(procesos, {
    onAviso: (error) => {
      falla = error;
    },
  });
  if (falla) await avisarEnUso(procesos.filter((proceso) => !cerrados.includes(proceso)), falla);
  return cerrados;
}

// Cierra a cada uno con su arbol, con una sola lista. Devuelve los que cerro y los que
// pueden quedar vivos, para volver a intentarlo. Si falla el listado cierra a los
// ChildProcess, pero no los cuenta.
async function cerrarArboles(quienes) {
  let lista = [];
  let falla = null;
  try {
    lista = await listarDePrueba();
  } catch (error) {
    falla = error;
  }
  const arbol = arbolEnLista(lista, quienes);
  const hijos = quienes.filter((quien) => quien instanceof ChildProcess && sinTerminar(quien));
  const matados = hijos.filter((hijo) => hijo.kill('SIGKILL'));
  const sinHijos = (procesos) => procesos.filter(({ pid }) => !hijos.some((hijo) => hijo.pid === pid));

  if (falla) {
    for (const hijo of hijos) {
      avisar(`los hijos de ${describir({ pid: hijo.pid, nombre: path.basename(hijo.spawnfile) })}`, falla);
    }
    // El mismo PID puede venir varias veces: queda uno, con nombre si se sabe.
    const porPid = new Map();
    for (const quien of sinHijos(quienes.filter((uno) => !(uno instanceof ChildProcess)))) {
      if (!porPid.get(quien.pid)?.nombre) porPid.set(quien.pid, quien);
    }
    await avisarEnUso(porPid.values(), falla);
    return { cerrados: [], quedan: quienes };
  }
  const porIdentidad = await cerrar(sinHijos(arbol));
  const quedan = [];
  for (const proceso of arbol) {
    if (porIdentidad.includes(proceso) || matados.some((hijo) => hijo.pid === proceso.pid)) continue;
    // El cierre se corto o el sistema no lo permitio.
    if (await pidEnUso(proceso.pid)) quedan.push(crearIdentidad(proceso));
  }
  const cerrados = quienes.filter(
    (quien) => matados.includes(quien) || porIdentidad.some((proceso) => coincide(proceso, quien)),
  );
  return { cerrados, quedan };
}

// Cierra solo al proceso, sin su arbol. Devuelve si lo cerro.
export async function matarSolo(quien) {
  const este = comprobar(quien);
  if (este instanceof ChildProcess) return este.kill('SIGKILL');
  let proceso = este;
  if (este.vistoMs !== undefined) {
    try {
      proceso = buscarEnLista(await listarDePrueba(), este);
    } catch (error) {
      await avisarEnUso([este], error);
      return false;
    }
  }
  return proceso !== undefined && (await cerrar([proceso])).length === 1;
}

// Cierra al proceso con su arbol. Devuelve si lo cerro a el.
export async function matarArbol(quien) {
  const { cerrados } = await cerrarArboles([comprobar(quien)]);
  return cerrados.length === 1;
}

export function vigilar(quien) {
  vigilados.add(comprobar(quien));
  return quien;
}

// Para un finally: cierra con su arbol al que escribio su PID en ese archivo. Si no hay
// un PID no lo espera, y si no se puede leer avisa: lanzar taparia el error de la prueba.
export async function cerrarDeArchivo(archivo) {
  let quien;
  try {
    if (!esPid(Number(await fsp.readFile(archivo, 'utf8')))) return;
    quien = await leerPid(archivo);
  } catch (error) {
    if (error.code !== 'ENOENT') avisar(`el que escribio su PID en ${path.basename(archivo)}`, error);
    return;
  }
  await matarArbol(vigilar(quien));
}

export async function vigilarProceso(quien) {
  const proceso = await buscarProceso(quien);
  if (proceso) vigilar(proceso);
  return proceso;
}

// Los que pueden quedar vivos siguen vigilados, para la proxima limpieza. Tambien los
// que se vigilen mientras tanto: solo se olvidan los de esta.
export async function limpiarVigilados() {
  if (vigilados.size === 0) return;
  const estos = [...vigilados];
  const { quedan } = await cerrarArboles(estos);
  for (const quien of estos) vigilados.delete(quien);
  for (const quien of quedan) vigilados.add(quien);
}

export function durmiente() {
  const hijo = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return hijo;
}

export async function durmienteVigilado() {
  const hijo = vigilar(durmiente());
  const proceso = await vigilarProceso(hijo);
  if (proceso) return proceso;
  const { pid, exitCode, signalCode } = hijo;
  throw new Error(`el durmiente ${pid} no salio en la lista (codigo ${exitCode}, senal ${signalCode})`);
}

// Espera el codigo de cierre de un proceso y falla si no llega dentro del limite.
export async function esperarCierre(
  cerrado,
  { limiteMs = 30000, descripcion = 'que el proceso termine' } = {},
) {
  let limite = null;
  try {
    return await Promise.race([
      cerrado,
      new Promise((_, rechazar) => {
        limite = setTimeout(
          () => rechazar(new Error(`se agoto el tiempo esperando ${descripcion}`)),
          limiteMs,
        );
      }),
    ]);
  } finally {
    if (limite) clearTimeout(limite);
  }
}

export function puertoLibre() {
  return new Promise((resolver, rechazar) => {
    const servidor = net.createServer();
    servidor.on('error', rechazar);
    servidor.listen(0, '127.0.0.1', () => {
      const { port } = servidor.address();
      servidor.close(() => resolver(port));
    });
  });
}

export function puertoResponde(puerto, { limiteMs = 500 } = {}) {
  return new Promise((resolver) => {
    const socket = net.connect({ port: puerto, host: '127.0.0.1' });
    let resuelto = false;
    const terminar = (valor) => {
      if (resuelto) return;
      resuelto = true;
      socket.destroy();
      resolver(valor);
    };
    socket.setTimeout(limiteMs, () => terminar(false));
    socket.on('connect', () => terminar(true));
    socket.on('error', () => terminar(false));
  });
}

// Lanza "node <archivo> <args...>" y devuelve salida, errores y codigo.
export function ejecutarArchivo(archivo, argumentos = [], { env, cwd = RAIZ, limiteMs = 90000 } = {}) {
  return new Promise((resolver) => {
    const hijo = spawn(process.execPath, [archivo, ...argumentos], {
      cwd,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let salida = '';
    let errores = '';
    let terminado = false;
    hijo.stdout.setEncoding('utf8');
    hijo.stderr.setEncoding('utf8');
    hijo.stdout.on('data', (trozo) => {
      salida += trozo;
    });
    hijo.stderr.on('data', (trozo) => {
      errores += trozo;
    });
    const temporizador = setTimeout(async () => {
      if (terminado) return;
      terminado = true;
      await matarArbol(hijo);
      resolver({ codigo: -2, salida, errores, pid: hijo.pid });
    }, limiteMs);
    hijo.on('error', (error) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(temporizador);
      resolver({ codigo: -1, salida, errores: `${errores}${error.message}`, pid: hijo.pid });
    });
    hijo.on('close', (codigo) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(temporizador);
      resolver({ codigo: codigo === null ? -1 : codigo, salida, errores, pid: hijo.pid });
    });
  });
}

export async function registrosDe(estado) {
  let nombres = [];
  try {
    nombres = await fsp.readdir(estado);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const registros = [];
  for (const nombre of nombres) {
    if (!/^\d+-\d+\.json$/.test(nombre)) continue;
    const archivo = path.join(estado, nombre);
    let datos = null;
    let error = null;
    try {
      datos = JSON.parse(await fsp.readFile(archivo, 'utf8'));
    } catch (causa) {
      error = causa;
    }
    registros.push({ nombre, archivo, datos, error });
  }
  return registros;
}

export async function escribirRegistroFalso(estado, datos) {
  await fsp.mkdir(estado, { recursive: true });
  const archivo = path.join(estado, `${datos.pid}-${datos.inicioMs}.json`);
  await fsp.writeFile(archivo, JSON.stringify(datos, null, 2), 'utf8');
  return archivo;
}

export async function borrarEstado(estado) {
  await fsp.rm(estado, { recursive: true, force: true });
}

export function extraerNumeros(texto) {
  return (String(texto).match(/\d+/g) || []).map(Number);
}

export async function escribirScript(estado, nombre, contenido) {
  const archivo = path.join(estado, nombre);
  await fsp.writeFile(archivo, contenido, 'utf8');
  return archivo;
}

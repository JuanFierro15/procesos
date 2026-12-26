// Utilidades compartidas por las pruebas.

import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { esWindows, listarProcesos, mismoInicio } from '../lib/procesos.mjs';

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

const vigilados = new Map();

export async function crearEstado() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'procesos-prueba-'));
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

// Cierra un proceso con su arbol: taskkill /PID /T /F en Windows, SIGKILL en otros.
// Con `limiteMs`, un taskkill que no termina a tiempo cuenta como que no cerro.
export async function cerrarProceso(pid, { limiteMs = Infinity } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (esWindows()) {
    if (!(limiteMs > 0)) return false;
    return new Promise((resolve) => {
      const hijo = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const limite = Number.isFinite(limiteMs)
        ? setTimeout(() => {
            hijo.kill('SIGKILL');
            resolve(false);
          }, limiteMs)
        : null;
      hijo.on('error', () => {
        clearTimeout(limite);
        resolve(false);
      });
      hijo.on('close', (codigo) => {
        clearTimeout(limite);
        resolve(codigo === 0);
      });
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

export async function buscarProceso(pid) {
  const lista = await listarConReintento();
  return lista.find((proceso) => proceso.pid === pid) || null;
}

export async function estaVivo(pid, inicioMs = null) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  if (inicioMs === null) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  }
  const proceso = await buscarProceso(pid);
  if (!proceso) return false;
  return mismoInicio(proceso.inicioMs, inicioMs);
}

export function vigilar(pid, inicioMs = null) {
  vigilados.set(pid, inicioMs);
  return pid;
}

export async function vigilarProceso(pid) {
  const proceso = await buscarProceso(pid);
  if (proceso) vigilar(pid, proceso.inicioMs);
  return proceso;
}

export async function limpiarVigilados() {
  if (vigilados.size === 0) return;
  let lista = [];
  try {
    lista = await listarConReintento();
  } catch {
    return;
  }
  for (const [pid, inicioMs] of vigilados) {
    const vivo = lista.some(
      (proceso) => proceso.pid === pid && (inicioMs === null || mismoInicio(proceso.inicioMs, inicioMs)),
    );
    if (vivo) await cerrarProceso(pid);
  }
  vigilados.clear();
}

export function durmiente() {
  const hijo = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return hijo;
}

// Mata solo al proceso, sin su arbol (taskkill /F en Windows).
export function matarSolo(pid) {
  return new Promise((resolver) => {
    if (process.platform === 'win32') {
      const hijo = spawn('taskkill.exe', ['/PID', String(pid), '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      hijo.on('error', () => resolver(false));
      hijo.on('close', (codigo) => resolver(codigo === 0));
      return;
    }
    try {
      process.kill(pid, 'SIGKILL');
      resolver(true);
    } catch {
      resolver(false);
    }
  });
}

// Mata un proceso con su arbol (taskkill /T /F en Windows).
export function matarArbol(pid) {
  return new Promise((resolver) => {
    if (process.platform === 'win32') {
      const hijo = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      hijo.on('error', () => resolver(false));
      hijo.on('close', (codigo) => resolver(codigo === 0));
      return;
    }
    try {
      process.kill(pid, 'SIGKILL');
      resolver(true);
    } catch {
      resolver(false);
    }
  });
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

// Primer proceso cuyo comando coincide con el patron; opcionalmente, hijo de ppid.
export async function buscarPidConComando(patron, { ppid = null } = {}) {
  const lista = await listarProcesos();
  return (
    lista.find(
      (proceso) =>
        (ppid === null || proceso.ppid === ppid) && patron.test(proceso.comando || ''),
    ) || null
  );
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
      await cerrarProceso(hijo.pid);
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

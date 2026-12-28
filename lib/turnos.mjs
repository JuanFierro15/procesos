// Turnos: lo que no puede correr dos veces a la vez en este PC y para este usuario.
//
// Un turno es de quien tiene tomado un nombre del sistema operativo, que lo da a uno
// solo y lo suelta cuando ese proceso muere, como sea que muera. Los archivos no
// deciden quien lo tiene: guardan el orden de llegada y lo que muestra turnos.mjs. Si
// se danan se pierde el orden, nunca la exclusion.
//
// Archivos de la carpeta, donde <id> es <turno>.<ambito>.<llegadaMs>.<pid>.<azar>:
//   <id>.papel  quien pide el turno. Esta vivo mientras tenga tomado su propio nombre.
//   <id>.marca  tuvo el turno y lanzo algo; dice donde esta su registro.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, promises as fsp, realpathSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as dormir } from 'node:timers/promises';
import { leerRegistro, listarProcesos, propiosDe, vivosDeRegistro } from './procesos.mjs';

// Siempre se toman en este orden: asi dos corridas que piden los mismos dos no se
// quedan esperando la una a la otra. La suite va al final porque un ciclo que ya tiene el
// navegador puede correrla por dentro.
export const TURNOS = ['gemini', 'navegador', 'suite'];
export const ESPERA_MIN_DEFECTO = 60;
// "Intentar mas tarde" en sysexits.h: el comando no corrio.
export const CODIGO_SIN_TURNO = 75;
export const VARIABLE_HEREDADOS = 'PROCESOS_TURNOS_HEREDADOS';

const PAUSA_MS = 1000;
const PAUSA_RESTOS_MS = 5000;
const AMBITO_GENERAL = '0';
const FORMA_ARCHIVO = /^(([a-z]+)\.([0-9a-f]+)\.(\d+)\.(\d+)\.([0-9a-f]+))\.(papel|marca)$/;

// La misma para todas las copias de la herramienta. No sale de HOME ni de USERPROFILE:
// una sesion que los cambie tendria otros turnos.
export function carpetaTurnos(entorno = process.env) {
  const pedida = (entorno.PROCESOS_TURNOS || '').trim();
  return pedida !== '' ? path.resolve(pedida) : path.join(os.userInfo().homedir, '.procesos-turnos');
}

// Distingue los nombres de este usuario y de esta carpeta de los demas.
function huellaDe(carpeta) {
  let real = carpeta;
  try {
    mkdirSync(carpeta, { recursive: true });
    real = realpathSync.native(carpeta);
  } catch {
    // Sin la carpeta se pierde el orden; el nombre sale de la ruta pedida.
  }
  if (process.platform === 'win32') real = real.toLowerCase();
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

// Toma un nombre del sistema. Devuelve como soltarlo, o null si lo tiene otro.
// `unico`: nadie mas va a pedir ese nombre despues, asi que se puede borrar su archivo.
export async function tomarNombre(nombre, { unico = false } = {}) {
  if (process.platform === 'darwin') {
    // macOS: el bloqueo es del archivo abierto y se va con el proceso.
    const O_EXLOCK = 0x20;
    const archivo = path.join(os.userInfo().homedir, '.procesos-turnos-nombres', nombre);
    mkdirSync(path.dirname(archivo), { recursive: true });
    try {
      const abierto = openSync(archivo, constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK, 0o600);
      return async () => {
        if (unico) rmSync(archivo, { force: true });
        closeSync(abierto);
      };
    } catch (error) {
      if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') return null;
      throw error;
    }
  }
  // Windows: el tubo se crea como primera instancia, y el sistema se lo niega al segundo.
  // Linux: el nombre que empieza con un byte nulo vive en el nucleo, no en un archivo.
  const direccion = process.platform === 'win32' ? `\\\\.\\pipe\\${nombre}` : `\0${nombre}`;
  const servidor = net.createServer((conexion) => conexion.destroy());
  return new Promise((resolver, rechazar) => {
    servidor.once('error', (error) => (error.code === 'EADDRINUSE' ? resolver(null) : rechazar(error)));
    servidor.listen({ path: direccion, exclusive: true }, () => {
      servidor.on('error', () => {});
      servidor.unref();
      resolver(() => new Promise((listo) => servidor.close(listo)));
    });
  });
}

// Los papeles y las marcas de la carpeta, por orden de llegada.
async function leerFila(carpeta) {
  const porId = new Map();
  for (const archivo of await fsp.readdir(carpeta)) {
    const partes = FORMA_ARCHIVO.exec(archivo);
    if (!partes) continue;
    const [, id, turno, ambito, llegada, pid, , tipo] = partes;
    if (!porId.has(id)) porId.set(id, { id, turno, ambito, llegadaMs: Number(llegada), pid: Number(pid), papel: false, marca: false });
    porId.get(id)[tipo] = true;
  }
  return [...porId.values()].sort((a, b) => a.llegadaMs - b.llegadaMs || (a.id < b.id ? -1 : 1));
}

async function leerJson(archivo) {
  try {
    const datos = JSON.parse(await fsp.readFile(archivo, 'utf8'));
    return datos && typeof datos === 'object' ? datos : null;
  } catch {
    return null;
  }
}

// Escribe un archivo que no existia, entero o nada.
async function escribirNuevo(archivo, datos) {
  await fsp.writeFile(`${archivo}.tmp`, JSON.stringify(datos), { encoding: 'utf8', flag: 'wx' });
  await fsp.rename(`${archivo}.tmp`, archivo);
}

const borrar = (carpeta, id) =>
  Promise.all(['papel', 'marca'].map((tipo) => fsp.rm(path.join(carpeta, `${id}.${tipo}`), { force: true }))).catch(() => {});

export function abrirTurnos({ carpeta = carpetaTurnos() } = {}) {
  const huella = huellaDe(carpeta);
  const nombreDe = (que) => `procesos-${huella}-${que}`;

  // Si sigue vivo quien dejo un papel.
  const estaVivo = async (id) => {
    const soltar = await tomarNombre(nombreDe(id), { unico: true });
    if (!soltar) return true;
    await soltar();
    return false;
  };

  // Los turnos de la corrida que lanzo a esta. La variable pudo quedar de antes, o ser de
  // otra carpeta: solo vale si el que la puso sigue vivo.
  const heredados = async (entorno = process.env) => {
    const validos = {};
    for (const par of (entorno[VARIABLE_HEREDADOS] || '').split(';')) {
      const [turno, id] = par.split('=');
      if (TURNOS.includes(turno) && FORMA_ARCHIVO.test(`${id}.papel`) && (await estaVivo(id))) validos[turno] = id;
    }
    return validos;
  };

  // Lo que sigue vivo de lo que lanzo un dueno que ya no esta. Una marca o un registro
  // danados no dicen nada: se siguen de largo, porque nadie los va a arreglar.
  const restosDe = async (id) => {
    const marca = await leerJson(path.join(carpeta, `${id}.marca`));
    if (!marca || typeof marca.registro !== 'string') return [];
    let registro = null;
    try {
      registro = await leerRegistro(marca.registro);
    } catch (error) {
      if (error.code) throw error;
    }
    if (!registro) return [];
    const procesos = await listarProcesos();
    // Quien pregunta puede ser uno de esos: no se espera a si mismo.
    const propios = propiosDe(process.pid, procesos);
    return vivosDeRegistro(registro, procesos).filter(({ pid }) => !propios.has(pid));
  };

  return {
    carpeta,
    nombreDe,
    estaVivo,
    heredados,
    restosDe,
    leerFila: () => leerFila(carpeta),
    leerPapel: (id) => leerJson(path.join(carpeta, `${id}.papel`)),
    leerMarca: (id) => leerJson(path.join(carpeta, `${id}.marca`)),
  };
}

const describirProceso = ({ pid, nombre, comando }) => `${pid} ${nombre} (${(comando || '').slice(0, 100)})`;

export function haceCuanto(ms) {
  const minutos = Math.floor(ms / 60000);
  return minutos < 1 ? 'menos de 1 min' : `${minutos} min`;
}

export class SinTurno extends Error {}

// Espera los turnos pedidos y los toma. Devuelve:
// - entorno: lo que hay que pasarle al comando para que sus corridas los hereden;
// - marcar(registro): se llama antes de lanzar el comando;
// - soltar({ conRestos }): con restos, el papel y la marca quedan para el siguiente.
//
// Lanza SinTurno si no los consiguio. `senal` (AbortSignal) corta la espera: devuelve null.
export async function tomarTurnos(pedidos, {
  esperaMs,
  datos,
  avisar,
  senal = new AbortController().signal,
  huerfanos = 'huerfanos.mjs',
  turnos = abrirTurnos(),
}) {
  const inicio = performance.now();
  const queda = () => esperaMs - (performance.now() - inicio);
  const tomados = [];
  let sinOrden = false;

  const avisarSinOrden = (error) => {
    if (sinOrden) return;
    sinOrden = true;
    avisar(`turnos: no se puede usar ${turnos.carpeta} (${error.message}); se respeta el turno, pero no el orden de llegada`);
  };

  const soltarUno = async ({ id, soltarTurno, soltarPapel }, conRestos) => {
    if (!conRestos) await borrar(turnos.carpeta, id);
    await soltarTurno?.();
    await soltarPapel();
  };
  let marcado = Promise.resolve();
  const soltar = async ({ conRestos = false } = {}) => {
    // Una marca a medio escribir quedaria suelta en la carpeta.
    await marcado;
    for (const tomado of tomados.splice(0).reverse()) await soltarUno(tomado, conRestos);
  };

  const heredados = await turnos.heredados();
  const orden = TURNOS.filter((turno) => pedidos.includes(turno));
  const mayorHeredado = Math.max(-1, ...Object.keys(heredados).map((turno) => TURNOS.indexOf(turno)));
  const cruzado = orden.find((turno) => !heredados[turno] && TURNOS.indexOf(turno) < mayorHeredado);
  if (cruzado) {
    throw new SinTurno(
      `el turno ${cruzado} se pide junto con ${TURNOS[mayorHeredado]}, en la corrida de afuera: pedirlo desde adentro puede dejar a dos esperandose`,
    );
  }

  // Quien esta antes en la fila y sigue vivo, y los duenos muertos que dejaron marca:
  // estos se miran todos, tambien los de una corrida que iba dentro de otra.
  const mirarFila = async (turno, ambito, id) => {
    let fila;
    try {
      fila = await turnos.leerFila();
    } catch (error) {
      avisarSinOrden(error);
      return { antes: [], muertos: [] };
    }
    const antes = [];
    const muertos = [];
    let despues = false;
    for (const otro of fila) {
      if (otro.id === id) despues = true;
      if (otro.id === id || otro.turno !== turno) continue;
      const delante = !despues && otro.ambito === ambito;
      if (!delante && !otro.marca) continue;
      if (await turnos.estaVivo(otro.id)) {
        if (delante) antes.push(otro);
      } else if (otro.marca) muertos.push(otro);
      else await borrar(turnos.carpeta, otro.id);
    }
    return { antes, muertos };
  };

  const describirDueno = async (antes) => {
    if (antes.length === 0) return 'otra corrida';
    const papel = (await turnos.leerPapel(antes[0].id)) || {};
    const marca = await turnos.leerMarca(antes[0].id);
    const quien = `${papel.etiqueta || papel.comando || 'otra corrida'} (pid ${antes[0].pid})`;
    return marca ? `${quien}, desde hace ${haceCuanto(Date.now() - marca.desdeMs)}` : quien;
  };

  const tomarUno = async (turno) => {
    const ambito = heredados[turno] ? heredados[turno].split('.').at(-1) : AMBITO_GENERAL;
    const nombre = `${turno}.${ambito}`;
    const id = `${nombre}.${Date.now()}.${process.pid}.${randomBytes(6).toString('hex')}`;
    const soltarPapel = await tomarNombre(turnos.nombreDe(id), { unico: true });
    if (!soltarPapel) throw new Error(`el nombre ${id} ya estaba tomado`);
    const actual = { id, turno, soltarPapel, soltarTurno: null };
    tomados.push(actual);
    try {
      await escribirNuevo(path.join(turnos.carpeta, `${id}.papel`), datos);
    } catch (error) {
      avisarSinOrden(error);
    }

    // Se avisa una vez por cada cosa que se espera, no en cada vuelta.
    let avisado = null;
    const avisarCambio = (clave, texto) => {
      if (clave !== avisado) avisar(texto);
      avisado = clave;
    };
    let motivo = '';
    for (;;) {
      if (senal.aborted) return false;
      let { antes, muertos } = await mirarFila(turno, ambito, id);
      if (!actual.soltarTurno && antes.length === 0) {
        actual.soltarTurno = await tomarNombre(turnos.nombreDe(nombre));
        // Otro pudo tenerlo y morir despues de mirar la fila.
        if (actual.soltarTurno) ({ antes, muertos } = await mirarFila(turno, ambito, id));
      }
      let pausa = PAUSA_MS;
      if (actual.soltarTurno) {
        // El turno ya es de esta corrida. Falta que no quede nada del dueno anterior.
        const vivos = [];
        try {
          for (const muerto of muertos) {
            const restos = await turnos.restosDe(muerto.id);
            if (restos.length === 0) await borrar(turnos.carpeta, muerto.id);
            else vivos.push(...restos);
          }
          if (vivos.length === 0) return !senal.aborted;
          motivo = `una corrida anterior murio y dejo corriendo ${vivos.map(describirProceso).join(', ')}. Se cierra con: node "${huerfanos}" --cerrar`;
        } catch (error) {
          motivo = `no se pudo comprobar si una corrida anterior dejo algo corriendo: ${error.message}`;
        }
        avisarCambio(motivo, `turno ${turno}: ${motivo}`);
        pausa = PAUSA_RESTOS_MS;
      } else {
        motivo = `lo tiene ${await describirDueno(antes)}`;
        const otros = antes.length > 1 ? `; hay ${antes.length - 1} mas antes en la fila` : '';
        avisarCambio(antes[0]?.id, `esperando el turno ${turno}: ${motivo}${otros}. Se espera hasta ${Math.ceil(queda() / 60000)} min`);
      }
      if (queda() <= 0) {
        throw new SinTurno(`no se consiguio el turno ${turno} en ${haceCuanto(esperaMs)}: ${motivo}. El comando no corrio`);
      }
      // Con pausas distintas, dos que miran al mismo papel no se estorban siempre.
      await dormir(Math.max(1, Math.min(queda(), pausa * (0.8 + Math.random() * 0.4))), null, { signal: senal }).catch(() => {});
    }
  };

  try {
    for (const turno of orden) {
      if (await tomarUno(turno)) continue;
      await soltar();
      return null;
    }
  } catch (error) {
    await soltar();
    if (error instanceof SinTurno) throw error;
    throw new SinTurno(`no se pudo tomar el turno: ${error.message}. El comando no corrio`);
  }

  return {
    entorno: {
      [VARIABLE_HEREDADOS]: Object.entries({ ...heredados, ...Object.fromEntries(tomados.map(({ turno, id }) => [turno, id])) })
        .map((par) => par.join('='))
        .join(';'),
    },
    marcar(registro) {
      marcado = (async () => {
        for (const { id } of tomados) {
          try {
            await escribirNuevo(path.join(turnos.carpeta, `${id}.marca`), { desdeMs: Date.now(), registro });
          } catch (error) {
            avisar(`turnos: no se pudo anotar que se tiene el turno: ${error.message}`);
          }
        }
      })();
      return marcado;
    },
    soltar,
  };
}

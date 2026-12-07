#!/usr/bin/env node
// Lanza un comando con limite de tiempo opcional, registra el arbol de procesos
// que va creando y, al terminar (bien, por tiempo o por una senal), cierra todo
// lo que quede vivo de ese arbol. Nunca cierra procesos que no haya lanzado.

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import {
  armarArbol,
  borrarRegistro,
  carpetaEstado,
  cerrarProceso,
  escribirRegistro,
  esperarQueMueran,
  iniciarObservador,
  intervaloPollMs,
  listarProcesos,
  mismoInicio,
  nombreRegistro,
} from './lib/procesos.mjs';

const USO =
  'uso: node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] -- <comando> [args...]';

function leerArgumentos(argv) {
  let minutos = null;
  let minutosTexto = null;
  let log = null;
  let etiqueta = '';
  let separador = -1;

  for (let i = 0; i < argv.length; i++) {
    const argumento = argv[i];
    if (argumento === '--') {
      separador = i;
      break;
    }
    if (argumento === '--minutos' || argumento === '--log' || argumento === '--etiqueta') {
      const valor = argv[i + 1];
      if (valor === undefined) {
        return { error: argumento === '--minutos' ? 'minutos' : 'uso' };
      }
      i++;
      if (argumento === '--minutos') {
        const numero = Number(valor);
        if (!Number.isFinite(numero) || numero <= 0) return { error: 'minutos' };
        minutos = numero;
        minutosTexto = valor;
      } else if (argumento === '--log') {
        log = valor;
      } else {
        etiqueta = valor;
      }
      continue;
    }
    return { error: 'uso' };
  }

  if (separador === -1) return { error: 'uso' };
  const comandoArgs = argv.slice(separador + 1);
  if (comandoArgs.length === 0) return { error: 'uso' };
  return { minutos, minutosTexto, log, etiqueta, comandoArgs };
}

async function main() {
  const config = leerArgumentos(process.argv.slice(2));
  if (config.error) {
    if (config.error === 'minutos') {
      process.stderr.write('--minutos debe ser un numero mayor que 0\n');
    } else {
      process.stderr.write(`${USO}\n`);
    }
    process.exitCode = 2;
    return;
  }
  const estado = carpetaEstado();
  const pollMs = intervaloPollMs();
  const inicio = Date.now();
  const comandoTexto = config.comandoArgs.join(' ');

  let flujoLog = null;
  if (config.log) {
    flujoLog = createWriteStream(path.resolve(config.log), { flags: 'w' });
    flujoLog.on('error', (error) => {
      process.stderr.write(`no se pudo escribir el log: ${error.message}\n`);
    });
  }

  const avisar = (mensaje) => {
    process.stderr.write(`[con-limite] ${mensaje}\n`);
  };

  const observados = new Map();
  let hijo = null;
  let raiz = null;
  let inicioLanzamiento = null;
  let codigoHijo = null;
  let fase = 'corriendo';
  let promesaFinal = null;
  let temporizador = null;
  let intervaloRegistro = null;
  let promesaEscritura = Promise.resolve();
  let provisional = null;

  const observador = iniciarObservador({
    intervaloMs: pollMs,
    onLista(lista) {
      for (const proceso of lista) {
        const clave = `${proceso.pid}|${proceso.inicioMs}`;
        if (!observados.has(clave)) observados.set(clave, proceso);
        if (
          hijo !== null &&
          proceso.pid === hijo.pid &&
          inicioLanzamiento !== null &&
          proceso.inicioMs >= inicioLanzamiento - 2000 &&
          (raiz === null || raiz.inicioMs !== proceso.inicioMs)
        ) {
          raiz = { pid: proceso.pid, inicioMs: proceso.inicioMs };
          encolarEscritura();
        }
      }
    },
    onAviso(error) {
      avisar(`observador: ${error.message}`);
    },
  });

  // Identidad propia (PID + hora de inicio) para el registro.
  let inicioPropio = Date.now();
  try {
    const procesos = await listarProcesos();
    const propio = procesos.find((proceso) => proceso.pid === process.pid);
    if (propio) inicioPropio = propio.inicioMs;
  } catch (error) {
    avisar(`no se pudo listar procesos al arrancar: ${error.message}`);
  }

  const archivo = path.join(estado, nombreRegistro(process.pid, inicioPropio));

  const esRaizRegistrada = (proceso) =>
    Boolean(raiz) && proceso.pid === raiz.pid && mismoInicio(proceso.inicioMs, raiz.inicioMs);

  // Descendientes del registro: el arbol observado mas el comando lanzado, que
  // armarArbol deja afuera por ser la raiz. Va una sola vez: el proceso real si
  // ya se vio, o el provisional del lanzamiento si todavia no aparece.
  const descendientesConRaiz = (procesos) => {
    if (!raiz) return [];
    const descendientes = armarArbol({ raiz, procesos });
    if (descendientes.some(esRaizRegistrada)) return descendientes;
    const real = procesos.find((proceso) => proceso !== provisional && esRaizRegistrada(proceso));
    const entrada = real || provisional;
    if (entrada) descendientes.push(entrada);
    return descendientes;
  };

  const escribirAhora = async () => {
    const descendientes = descendientesConRaiz([...observados.values()]);
    await escribirRegistro(estado, {
      pid: process.pid,
      inicioMs: inicioPropio,
      comando: comandoTexto,
      carpeta: process.cwd(),
      etiqueta: config.etiqueta,
      descendientes,
    });
  };

  const encolarEscritura = () => {
    promesaEscritura = promesaEscritura
      .then(() => escribirAhora())
      .catch((error) => avisar(`no se pudo escribir el registro: ${error.message}`));
    return promesaEscritura;
  };

  try {
    await escribirAhora();
  } catch (error) {
    avisar(`no se pudo escribir el registro: ${error.message}`);
  }

  const opcionesHijo = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
  inicioLanzamiento = Date.now();
  try {
    if (config.comandoArgs.length === 1) {
      hijo = spawn(config.comandoArgs[0], { ...opcionesHijo, shell: true });
    } else {
      hijo = spawn(config.comandoArgs[0], config.comandoArgs.slice(1), opcionesHijo);
    }
  } catch (error) {
    avisar(`no se pudo lanzar el comando: ${error.message}`);
    codigoHijo = 127;
  }

  // Raiz provisional: el comando pudo terminar antes de la primera observacion.
  // Con esto sus hijos se reconocen y se cierran igual.
  if (hijo && Number.isInteger(hijo.pid) && hijo.pid > 0) {
    raiz = { pid: hijo.pid, inicioMs: inicioLanzamiento };
    provisional = {
      pid: hijo.pid,
      ppid: process.pid,
      nombre: path.basename(config.comandoArgs[0]),
      comando: comandoTexto,
      inicioMs: inicioLanzamiento,
    };
    observados.set(`${provisional.pid}|${provisional.inicioMs}`, provisional);
    encolarEscritura();
  }

  const destinoSalida = flujoLog || process.stdout;
  const destinoErrores = flujoLog || process.stderr;

  const esperarFinSalida = (limiteMs) => {
    if (!hijo) return Promise.resolve();
    const flujos = [hijo.stdout, hijo.stderr].filter(
      (flujo) => flujo && !flujo.readableEnded && !flujo.destroyed,
    );
    if (flujos.length === 0) return Promise.resolve();
    return Promise.race([
      Promise.all(
        flujos.map(
          (flujo) =>
            new Promise((resolver) => {
              flujo.once('end', resolver);
              flujo.once('close', resolver);
            }),
        ),
      ),
      new Promise((resolver) => {
        const limite = setTimeout(resolver, limiteMs);
        if (limite.unref) limite.unref();
      }),
    ]);
  };

  const cerrarLog = () =>
    new Promise((resolver) => {
      if (!flujoLog) return resolver();
      let resuelto = false;
      let limite = null;
      const terminar = () => {
        if (resuelto) return;
        resuelto = true;
        if (limite) clearTimeout(limite);
        resolver();
      };
      limite = setTimeout(terminar, 2000);
      try {
        flujoLog.end(terminar);
      } catch {
        terminar();
      }
    });

  const listarSeguro = async () => {
    if (process.env.PROCESOS_PRUEBA_FALLA_LISTA === '1') {
      avisar('no se pudo listar procesos: falla simulada');
      return null;
    }
    try {
      return await listarProcesos();
    } catch (error) {
      avisar(`no se pudo listar procesos: ${error.message}`);
      return null;
    }
  };

  let cerrados = 0;
  let falloLista = false;

  const salir = (codigo) => {
    process.exitCode = codigo;
    if (hijo) {
      for (const flujo of [hijo.stdout, hijo.stderr]) {
        if (flujo && !flujo.destroyed) {
          try {
            flujo.destroy();
          } catch {
            // El flujo ya estaba cerrado.
          }
        }
      }
    }
    const limite = setTimeout(() => process.exit(codigo), 3000);
    if (limite.unref) limite.unref();
  };

  const finalizar = (motivo) => {
    if (fase !== 'corriendo') return promesaFinal;
    fase = 'terminando';

    const codigoProbable =
      motivo === 'tiempo' ? 124 : motivo === 'senal' ? 130 : codigoHijo === null ? 1 : codigoHijo;
    const tope = setTimeout(() => {
      process.exit(codigoProbable);
    }, 30000);
    if (tope.unref) tope.unref();

    promesaFinal = (async () => {
      try {
        if (temporizador) clearTimeout(temporizador);
        if (intervaloRegistro) clearInterval(intervaloRegistro);
        observador.detener();
        try {
          await promesaEscritura;
        } catch {
          // La escritura fallo; el registro puede no existir.
        }

        let lista = await listarSeguro();
        falloLista = lista === null;
        if (falloLista) {
          // El registro queda: que tenga lo ultimo que vio el observador.
          await encolarEscritura();
          avisar(
            'no se pudo listar procesos al terminar; el registro queda para huerfanos.mjs',
          );
        }

        // Si mataron o vencieron al comando, cerrar su arbol.
        if (motivo !== 'normal' && hijo) {
          if (falloLista) {
            // Sin lista no se puede confirmar el inicio, pero Node mantiene
            // reservado el PID del hijo mientras no lo recoja: es seguro.
            if (codigoHijo === null && (await cerrarProceso(hijo.pid))) cerrados++;
          } else {
            const objetivoHijo = lista.find(
              (proceso) =>
                proceso.pid === hijo.pid &&
                (raiz ? mismoInicio(proceso.inicioMs, raiz.inicioMs) : proceso.inicioMs >= inicioLanzamiento - 2000),
            );
            if (objetivoHijo) {
              if (await cerrarProceso(hijo.pid)) cerrados++;
              const resultado = await esperarQueMueran([objetivoHijo], { limiteMs: 5000 });
              if (resultado.lista) lista = resultado.lista;
            }
          }
        }

        // Ultima lista y descendientes registrados que sigan vivos. El comando
        // (la raiz) no se cierra aca: con tiempo agotado o una senal ya se cerro
        // arriba, y en una salida normal ya termino.
        const todos = new Map(observados);
        for (const proceso of lista || []) todos.set(`${proceso.pid}|${proceso.inicioMs}`, proceso);
        const descendientes = descendientesConRaiz([...todos.values()]);

        const cerradosAhora = [];
        if (lista) {
          for (const descendiente of descendientes) {
            if (esRaizRegistrada(descendiente)) continue;
            const vivo = lista.some(
              (proceso) =>
                proceso.pid === descendiente.pid &&
                mismoInicio(proceso.inicioMs, descendiente.inicioMs),
            );
            if (!vivo) continue;
            if (await cerrarProceso(descendiente.pid)) {
              cerrados++;
              cerradosAhora.push(descendiente);
            }
          }
        }
        if (cerradosAhora.length > 0) {
          await esperarQueMueran(cerradosAhora, { limiteMs: 4000 });
        }

        if (!falloLista) {
          try {
            await borrarRegistro(archivo);
          } catch (error) {
            avisar(`no se pudo borrar el registro: ${error.message}`);
          }
        }

        await esperarFinSalida(3000);

        const codigo = codigoProbable;
        const segundos = Math.max(0, Math.round((Date.now() - inicio) / 1000));
        if (motivo === 'tiempo') {
          const linea = `[con-limite] tiempo agotado tras ${config.minutosTexto} min\n`;
          if (flujoLog) flujoLog.write(linea);
          else process.stderr.write(linea);
        }
        if (flujoLog) {
          flujoLog.write(
            `[con-limite] fin codigo=${codigo} segundos=${segundos} cerrados=${cerrados}\n`,
          );
          await cerrarLog();
        }
        salir(codigo);
      } catch (error) {
        avisar(`error al terminar: ${error.message}`);
        if (!falloLista) {
          try {
            await borrarRegistro(archivo);
          } catch {
            // Nada mas que hacer.
          }
        }
        salir(codigoProbable);
      }
    })();

    return promesaFinal;
  };

  intervaloRegistro = setInterval(() => {
    encolarEscritura();
  }, pollMs);

  if (hijo) {
    hijo.stdout.pipe(destinoSalida, { end: false });
    hijo.stderr.pipe(destinoErrores, { end: false });

    hijo.on('exit', (codigo) => {
      codigoHijo = codigo === null ? 1 : codigo;
      if (fase === 'corriendo') finalizar('normal');
    });
    hijo.on('error', (error) => {
      avisar(`error del comando: ${error.message}`);
      if (codigoHijo === null) codigoHijo = 127;
      if (fase === 'corriendo') finalizar('normal');
    });
  } else if (fase === 'corriendo') {
    finalizar('normal');
  }

  if (config.minutos) {
    temporizador = setTimeout(() => {
      if (fase === 'corriendo') finalizar('tiempo');
    }, config.minutos * 60000);
  }

  const senales = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') senales.push('SIGBREAK');
  for (const senal of senales) {
    process.on(senal, () => {
      if (fase === 'corriendo') finalizar('senal');
    });
  }
}

main();

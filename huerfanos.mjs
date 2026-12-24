#!/usr/bin/env node
// Encuentra lo que quedo vivo de corridas de con-limite que murieron de golpe,
// y los navegadores headless abandonados. Los lista o los cierra.

import { fileURLToPath } from 'node:url';
import {
  borrarRegistro,
  carpetaEstado,
  cerrarProceso,
  edadNavegadorMs,
  elegirHuerfanos,
  esperarQueMueran,
  leerRegistros,
  listarProcesos,
  mismoInicio,
  propiosDe,
} from './lib/procesos.mjs';

const RUTA = fileURLToPath(import.meta.url);

const USO = 'uso: node huerfanos.mjs [--cerrar | --resumen]';

function recortar(texto, limite = 120) {
  const valor = typeof texto === 'string' ? texto : '';
  return valor.slice(0, limite);
}

function minutosVivo(ahoraMs, inicioMs) {
  if (!Number.isFinite(inicioMs)) return 0;
  return Math.max(0, Math.floor((ahoraMs - inicioMs) / 60000));
}

async function main() {
  const argumentos = process.argv.slice(2);
  const desconocido = argumentos.find(
    (argumento) => argumento !== '--cerrar' && argumento !== '--resumen',
  );
  if (desconocido !== undefined) {
    process.stderr.write(`huerfanos: argumento desconocido: ${desconocido}\n${USO}\n`);
    process.exitCode = 2;
    return;
  }
  const modoCerrar = argumentos.includes('--cerrar');
  const modoResumen = argumentos.includes('--resumen');
  if (modoCerrar && modoResumen) {
    process.stderr.write(`huerfanos: --cerrar y --resumen no van juntos\n${USO}\n`);
    process.exitCode = 2;
    return;
  }

  const estado = carpetaEstado();
  const { registros, errores } = await leerRegistros(estado);
  for (const error of errores) process.stderr.write(`${error}\n`);

  let procesos = null;
  try {
    procesos = await listarProcesos();
  } catch (error) {
    process.stderr.write(`no se pudo obtener la lista de procesos: ${error.message}\n`);
  }

  const ahoraMs = Date.now();
  const limiteEdad = edadNavegadorMs();
  const propios = procesos ? [...propiosDe(process.pid, procesos)] : [process.pid];

  const huerfanos = elegirHuerfanos({
    registros,
    procesos: procesos || [],
    ahoraMs,
    edadNavegadorMs: limiteEdad,
    propios,
  });

  if (modoCerrar) {
    let cerradosOk = 0;
    for (const huerfano of huerfanos) {
      if (await cerrarProceso(huerfano.pid)) cerradosOk++;
    }

    let cerrados = cerradosOk;
    let listaParaBorrar = procesos;
    if (huerfanos.length > 0) {
      // La lista de antes de cerrar ya no sirve: sin la de despues no se borra nada.
      const { lista, error } = await esperarQueMueran(huerfanos, { limiteMs: 5000, intervaloMs: 200 });
      listaParaBorrar = lista;
      if (lista) {
        cerrados = huerfanos.filter(
          (huerfano) =>
            !lista.some(
              (proceso) =>
                proceso.pid === huerfano.pid && mismoInicio(proceso.inicioMs, huerfano.inicioMs),
            ),
        ).length;
      } else {
        process.stderr.write(
          `no se pudo listar procesos despues de cerrar; los registros quedan: ${error.message}\n`,
        );
      }
    }

    // Borrar los registros abandonados (tambien los que ya no tienen procesos vivos).
    // Nunca se borra el registro de un con-limite vivo ni un registro invalido.
    for (const registro of registros) {
      if (!listaParaBorrar) break;
      const conLimiteVivo = listaParaBorrar.some(
        (proceso) =>
          proceso.pid === registro.pid && mismoInicio(proceso.inicioMs, registro.inicioMs),
      );
      if (conLimiteVivo) continue;
      // El registro es lo unico que dice que esos procesos eran nuestros.
      const vivos = registro.descendientes.filter(
        (descendiente) =>
          descendiente &&
          listaParaBorrar.some(
            (proceso) =>
              proceso.pid === descendiente.pid &&
              mismoInicio(proceso.inicioMs, descendiente.inicioMs),
          ),
      );
      if (vivos.length > 0) {
        const cuales = vivos.map((vivo) => `${vivo.pid} ${vivo.nombre || ''}`.trim()).join(', ');
        process.stderr.write(`siguen vivos y su registro queda: ${cuales}\n`);
        continue;
      }
      try {
        await borrarRegistro(registro.archivo);
      } catch (error) {
        process.stderr.write(`no se pudo borrar ${registro.archivo}: ${error.message}\n`);
      }
    }

    process.stdout.write(`cerrados: ${cerrados}\n`);
    return;
  }

  if (modoResumen) {
    if (huerfanos.length > 0) {
      const nombres = [];
      for (const huerfano of huerfanos) {
        if (huerfano.nombre && !nombres.includes(huerfano.nombre)) nombres.push(huerfano.nombre);
      }
      process.stdout.write(
        `Procesos huerfanos de corridas anteriores: ${huerfanos.length} (${nombres.join(', ')}). ` +
          `Cierralos con: node "${RUTA}" --cerrar\n`,
      );
    }
    return;
  }

  for (const huerfano of huerfanos) {
    const minutos = minutosVivo(ahoraMs, huerfano.inicioMs);
    process.stdout.write(
      `${huerfano.pid} ${huerfano.nombre} ${minutos} min ${huerfano.origen} ${recortar(huerfano.comando)}\n`,
    );
  }
  process.stdout.write(`${huerfanos.length} procesos huerfanos\n`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exitCode = 1;
});

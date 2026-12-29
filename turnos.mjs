#!/usr/bin/env node
// Muestra quien tiene cada turno, desde cuando, que corre y quien sigue.

import { TURNOS, abrirTurnos, haceCuanto } from './lib/turnos.mjs';

async function main() {
  if (process.argv.length > 2) {
    process.stderr.write('uso: node turnos.mjs\n');
    process.exitCode = 2;
    return;
  }
  const turnos = abrirTurnos();
  const vivos = [];
  // Los de una corrida que va dentro de otra no se muestran: son parte de la de afuera.
  for (const uno of await turnos.leerFila()) if (uno.ambito === '0' && (await turnos.estaVivo(uno.id))) vivos.push(uno);

  const describir = async ({ id, pid }) => {
    const { etiqueta, comando = 'comando desconocido', carpeta = 'carpeta desconocida' } = (await turnos.leerPapel(id)) ?? {};
    return `${etiqueta ? `${etiqueta}: ` : ''}${comando.slice(0, 120)} (pid ${pid}, en ${carpeta})`;
  };
  const hace = (ms) => haceCuanto(Date.now() - ms);

  for (const turno of TURNOS) {
    const fila = vivos.filter((uno) => uno.turno === turno);
    const dueno = fila.find((uno) => uno.marca);
    if (dueno) {
      const marca = await turnos.leerMarca(dueno.id);
      process.stdout.write(`${turno}: lo tiene hace ${hace(marca?.desdeMs ?? dueno.llegadaMs)}, ${await describir(dueno)}\n`);
    } else {
      process.stdout.write(`${turno}: ${fila.length > 0 ? 'por empezar' : 'libre'}\n`);
    }
    let puesto = 0;
    for (const uno of fila) {
      if (uno !== dueno) process.stdout.write(`  ${++puesto}. espera hace ${hace(uno.llegadaMs)}, ${await describir(uno)}\n`);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`no se pudieron leer los turnos: ${error.message}\n`);
  process.exitCode = 1;
});

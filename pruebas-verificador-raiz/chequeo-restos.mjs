// Chequeo puntual: no deben quedar procesos vivos de las pruebas.
// Nada de lo que lista aqui debe tener rastro de los scripts de prueba.
import { listarProcesos } from '../lib/procesos.mjs';

const PATRONES = [
  /procesos-prueba-/i,
  /nieto\.mjs/i,
  /lanza-y-muere/i,
  /intermediario/i,
  /duerme(-hijo)?\.mjs/i,
  /setInterval\(\(\)=>\{\},1000\)/i,
];

const lista = await listarProcesos();
const restos = lista.filter((p) => PATRONES.some((r) => r.test(p.comando || '')));
if (restos.length > 0) {
  for (const r of restos) console.log(`${r.pid} ${r.nombre} ${r.comando}`);
  console.log(`RESTOS: ${restos.length}`);
  process.exit(1);
}
console.log('SIN-RESTOS');

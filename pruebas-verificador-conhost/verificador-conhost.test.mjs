// Comprobacion directa del verificador del bloque r1-conhost-esperas: C1 tal
// como esta escrito en verificacion.md, contra la funcion real exportada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { esHostDeConsola } from '../lib/procesos.mjs';

test('C1 verificador: formas que dan true', () => {
  const casos = [
    '\\??\\C:\\windows\\system32\\conhost.exe 0x4',
    'C:\\Windows\\System32\\CONHOST.EXE 0xffffffff',
    'conhost.exe 0x4',
    '\\??\\D:\\x\\conhost.exe 0xA',
  ];
  for (const comando of casos) {
    assert.equal(esHostDeConsola({ nombre: 'conhost.exe', comando }), true, comando);
  }
});

test('C1 verificador: formas que dan false', () => {
  const casos = [
    'conhost.exe --headless cmd.exe',
    '\\??\\C:\\windows\\system32\\conhost.exe 0x4 extra',
    'conhost.exe 0x',
    'conhost.exe 0xG',
    'conhost.exe  0x4',
    'C:\\x\\miconhost.exe 0x4',
    'C:/windows/system32/conhost.exe 0x4',
    'C:\\windows\\system32\\conhost.exe0x4',
    '',
  ];
  for (const comando of casos) {
    assert.equal(esHostDeConsola({ nombre: 'conhost.exe', comando }), false, comando);
  }
  assert.equal(esHostDeConsola({ nombre: 'node.exe', comando: 'conhost.exe 0x4' }), false);
  assert.equal(esHostDeConsola(null), false);
  assert.equal(esHostDeConsola(undefined), false);
  assert.equal(esHostDeConsola({}), false);
});

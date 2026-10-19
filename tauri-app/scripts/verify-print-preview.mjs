// Run with Node 22.18+ / 24: node scripts/verify-print-preview.mjs [generated.gcode]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspectPrintProgram, workPosition } from '../src/lib/printPreview.ts';

const manual = `G21
G90
M82
M103
G92 E0
G92 X10 Y10 Z0.35
; layer 1, Z = 0.350
G1 X0 Y0 F720
M101
G1 X10 Y0 Z0.35 E1 F180
M103
G1 Z0.70 F180
M101
; layer 2, Z = 0.700
G1 X0 Y0 Z0.70 E2 F360
M103
M400
`;
const parsed = inspectPrintProgram(manual);
assert.deepEqual(parsed.errors, []);
assert.deepEqual(parsed.moves[0].from, [10,10,0.35]);
assert.deepEqual(parsed.moves[0].to, [0,0,0.35]);
assert.equal(parsed.moves[0].extrusion, false, 'approach must remain visible');
assert.equal(parsed.moves[1].line, 9, 'motion is linked to the exact source line');
assert.equal(parsed.moves[3].layer, 2);
assert.equal(parsed.moves[3].to[2] - parsed.moves[1].to[2], 0.35);

const homed = inspectPrintProgram('G28\nG1 Z0.35 F180\nG1 X0 Y0 F720\nM101\nG1 X10 E1 F360');
assert.equal(homed.home,true);
assert.deepEqual(homed.moves[0].from,[null,null,null]);
assert.deepEqual(homed.moves[1].from,[null,null,0.35]);
assert.deepEqual(homed.errors,[]);
assert(inspectPrintProgram('G91\nG1 X1 F100').errors.some(e=>e.includes('unsupported command')));
assert(inspectPrintProgram('G92 X0 Y0 Z0\nM101\nG1 X2 F100').errors.some(e=>e.includes('travel while feed is on')));
assert(inspectPrintProgram('M101\nG1 X1 E1 F100').errors.some(e=>e.includes('unknown start')));
assert(inspectPrintProgram('G1 XNaN F100').errors.some(e=>e.includes('non-finite')));

const profile = {
  bed_size:[200,200,200], work_offset:[2,3,4], axes:[
    {controller_axis:'y',motion:'toolhead',invert:false},
    {controller_axis:'x',motion:'bed',invert:false},
    {controller_axis:'z',motion:'toolhead',invert:true},
  ],
};
assert.deepEqual(workPosition([177,17,195.65],profile).map(v=>Math.round(v*1000)/1000),[15,20,0.35]);
assert.deepEqual(workPosition([null,null,null],profile),[null,null,null]);
if (process.argv[2]) {
  const real=inspectPrintProgram(readFileSync(process.argv[2],'utf8'));
  assert.deepEqual(real.errors,[]);
  assert.equal(real.home,false);
  assert.equal(real.moves[0].extrusion,false);
  assert.equal(real.moves[0].from[2],real.moves[0].to[2]);
  console.log(`Real generated file: ${real.moves.length} moves, approach included, no homing, no extra lift.`);
}
console.log('Print preview regression checks passed.');

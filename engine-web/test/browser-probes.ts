import { readFile } from 'node:fs/promises';
import ts from 'typescript';

// Only the named test modules are served. The browser imports the real
// engine from the built package, with no bundling into the test code.
const modules = [
	'gpu-probe', 'chunk-probe', 'pixel-comparison', 'surface', 'canvas-tiles', 'straight-alpha',
	'overlay-transitions', 'font-aliases', 'fallback-size', 'mask-budget', 'matrix-color',
	'mask-fixture', 'delayed-font', 'startup-errors',
	'parts-probe',
];

export const probes = new Map<string, string>();

for (const name of modules) {
	const source = await readFile('test/' + name + '.ts', 'utf8');

	const script = ts.transpileModule(source, {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
	});

	probes.set('/checks/' + name + '.js', script.outputText);
}

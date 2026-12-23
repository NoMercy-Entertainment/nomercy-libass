import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const maximumLines = 40;

function checkLength(path: string, file: ts.SourceFile, node: ts.Node) {
	if (!ts.isFunctionLike(node) || !('body' in node) || !node.body) return;

	const start = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
	const end = file.getLineAndCharacterOfPosition(node.getEnd()).line;
	const length = end - start + 1;

	if (length > maximumLines)
		throw Error(`${path}:${start + 1} function spans ${length} lines (maximum ${maximumLines})`);
}

function checkSource(path: string, code: string, api: boolean) {
	const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);

	function visit(node: ts.Node): void {
		checkLength(path, file, node);

		if (!api) {
			ts.forEachChild(node, visit);

			return;
		}

		const cast = ts.isAsExpression(node) && node.type.getText(file) !== 'const';

		if (cast || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) ||
			node.kind === ts.SyntaxKind.AnyKeyword)
			throw Error('Unchecked TypeScript in ' + path + ': ' + node.getText(file));

		if (ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
			const value = node.right;

			if (ts.isLiteralExpression(value) || ts.isArrayLiteralExpression(value) ||
				ts.isObjectLiteralExpression(value) || value.kind === ts.SyntaxKind.NullKeyword ||
				value.kind === ts.SyntaxKind.TrueKeyword ||
				value.kind === ts.SyntaxKind.FalseKeyword)
				throw Error('Inline default in ' + path + ': ' + node.getText(file));
		}

		ts.forEachChild(node, visit);
	}

	visit(file);
}

const playerFile = /^(?:avc-playback|decoded-frame-monitor|media-source|mp4-.+|overlay-counter|presenter|seek-recovery)\./u;
const videoElement = /(?:createElement\(\s*['"`]video['"`]|<video\b)/iu;
const playerCode = /\b(?:MaskBackdrop|FramePresenter|HTMLVideoElement|HTMLMediaElement|VideoFrame|VideoDecoder|VideoEncoder|EncodedVideoChunk|MediaSource|MediaKeys|SourceBuffer|requestVideoFrameCallback|MP4|MSE|H\.?264)\b/iu;

for (const root of ['src', 'dist', 'scripts', 'test', '../contract']) {
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(entry.name)) continue;

		const path = join(entry.parentPath, entry.name);
		const code = readFileSync(path, 'utf8');

		if (root !== 'dist') {
			checkSource(path, code, root === 'src');
		}

		if (root !== 'src' && root !== 'dist') continue;

		const match = playerCode.exec(code) ?? videoElement.exec(code);

		if (playerFile.test(entry.name) || match) {
			throw Error('Player code in the subtitle package: ' + path + ' ' + (match?.[0] ?? entry.name));
		}
	}
}

console.log('Subtitle-only source, declarations and package output verified');
console.log('TypeScript function limit verified in source, tests, scripts and contract');

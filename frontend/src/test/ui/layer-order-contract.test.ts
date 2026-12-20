/// <reference types="node" />

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function readSource(filePath: string) {
	return readFileSync(resolve(srcRoot, filePath), "utf8");
}

function firstNumber(source: string, pattern: RegExp) {
	const match = source.match(pattern);
	if (!match) throw new Error(`Layer value not found for ${pattern}`);
	return Number(match[1]);
}

// Regression rationale: stacking order and fixed positioning are not observable in jsdom.
describe("overlay layer order contract", () => {
	const dialogLayer = firstNumber(readSource("ui/modal/AppModal.tsx"), /zIndex=\{(\d+)\}/);
	const lightboxLayer = firstNumber(readSource("components/Lightbox.module.css"), /z-index:\s*(\d+)/);
	const feedbackLayer = firstNumber(readSource("context/FeedbackContext.module.css"), /z-index:\s*(\d+)/);
	const tooltipLayer = firstNumber(readSource("ui/primitives/AppTooltip.module.css"), /z-index:\s*(\d+)/);
	const floatingLayer = firstNumber(readSource("ui/theme/mantineTheme.ts"), /floatingLayerZIndex = (\d+)/);

	it("renders global feedback above dialogs and the lightbox", () => {
		expect(feedbackLayer).toBeGreaterThan(dialogLayer);
		expect(feedbackLayer).toBeGreaterThan(lightboxLayer);
	});

	it("keeps tooltips and floating menus above global feedback", () => {
		expect(tooltipLayer).toBeGreaterThan(feedbackLayer);
		expect(floatingLayer).toBeGreaterThan(feedbackLayer);
	});

	it("moves feedback to the top on mobile while a dialog is open so footer actions stay reachable", () => {
		const css = readSource("context/FeedbackContext.module.css");

		expect(css).toMatch(/:global\(html\.modal-open\)\s*\.stack\s*\{[^}]*top:\s*0\.75rem;[^}]*bottom:\s*auto;/);
	});
});
